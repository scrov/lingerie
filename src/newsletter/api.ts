import type { NewsletterEnv } from './env';
import { escapeHtml, openMailer, renderEmail, unsubscribeHeaders } from './mailer';

const EMAIL_RE = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]{2,}$/;
const STATUSES = ['pending', 'subscribed', 'unsubscribed', 'bounced'] as const;
/** Messages sent per batch call; keeps each request well inside Worker limits. */
const BATCH_SIZE = 20;

interface Subscriber {
  id: number;
  email: string;
  name: string | null;
  status: string;
  token: string;
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
const fail = (message: string, status = 400) => json({ error: message }, status);

function page(title: string, message: string, status = 200): Response {
  return new Response(
    `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${escapeHtml(title)}</title><meta name="robots" content="noindex"></head>
<body style="font-family:Arial,sans-serif;max-width:560px;margin:80px auto;padding:0 16px;text-align:center;color:#333">
<h1 style="color:#2e578c;font-size:24px">${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>
<p><a href="/" style="color:#2e578c">Retour au site</a></p></body></html>`,
    { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } },
  );
}

function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function normEmail(v: unknown): string | null {
  const e = String(v ?? '').trim().toLowerCase();
  return e.length <= 254 && EMAIL_RE.test(e) ? e : null;
}

function normName(v: unknown): string | null {
  const n = String(v ?? '').trim().slice(0, 200);
  return n || null;
}

async function readBody(req: Request): Promise<Record<string, unknown>> {
  const type = req.headers.get('content-type') ?? '';
  if (type.includes('application/json')) return ((await req.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
  if (type.includes('form')) return Object.fromEntries((await req.formData()).entries());
  return {};
}

const unsubscribeUrl = (env: NewsletterEnv, token: string) =>
  `${env.SITE_URL}/infolettre/desabonnement?token=${encodeURIComponent(token)}`;

async function timingSafeEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  const x = new Uint8Array(ha);
  const y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

async function isAdmin(req: Request, env: NewsletterEnv): Promise<boolean> {
  const token = env.ADMIN_TOKEN;
  const auth = req.headers.get('authorization') ?? '';
  if (!token || token.length < 16 || !auth.startsWith('Bearer ')) return false;
  return timingSafeEqual(auth.slice(7), token);
}

async function sendConfirmation(env: NewsletterEnv, sub: Subscriber): Promise<void> {
  const confirmUrl = `${env.SITE_URL}/infolettre/confirmation?token=${encodeURIComponent(sub.token)}`;
  const body = renderEmail(
    env,
    {
      html: `<p>Bonjour${sub.name ? ' ' + escapeHtml(sub.name) : ''},</p>
<p>Merci de votre intérêt pour l'infolettre de ${escapeHtml(env.NEWSLETTER_FROM_NAME)}&nbsp;!
Veuillez confirmer votre inscription en cliquant sur le bouton ci-dessous.</p>
<p style="text-align:center;margin:28px 0"><a href="${confirmUrl}" style="background:#2e578c;color:#fff;padding:12px 24px;border-radius:4px;text-decoration:none">Confirmer mon inscription</a></p>
<p style="font-size:13px;color:#888">Si vous n'avez pas demandé cette inscription, ignorez simplement ce courriel.</p>`,
      text: `Bonjour,\n\nMerci de votre intérêt pour l'infolettre de ${env.NEWSLETTER_FROM_NAME}. Confirmez votre inscription :\n${confirmUrl}\n\nSi vous n'avez pas demandé cette inscription, ignorez ce courriel.`,
    },
    unsubscribeUrl(env, sub.token),
  );
  const mailer = await openMailer(env);
  try {
    await mailer.send({ to: sub.email, toName: sub.name, subject: 'Confirmez votre inscription à notre infolettre', ...body });
  } finally {
    await mailer.close();
  }
}

/* ------------------------------------------------------------------ */
/* Public endpoints                                                    */
/* ------------------------------------------------------------------ */

async function subscribe(req: Request, env: NewsletterEnv, ctx: ExecutionContext): Promise<Response> {
  const body = await readBody(req);
  const wantsJson = (req.headers.get('accept') ?? '').includes('application/json');
  const reply = (ok: boolean, msg: string, status = 200) =>
    wantsJson ? json(ok ? { ok, message: msg } : { error: msg }, status) : page(ok ? 'Infolettre' : 'Erreur', msg, status);

  // Honeypot: bots fill every field.
  if (String(body['website'] ?? '')) return reply(true, 'Merci! Vérifiez votre boîte de réception pour confirmer.');
  const email = normEmail(body['email']);
  if (!email) return reply(false, 'Adresse courriel invalide.', 400);
  if (body['consent'] !== 'on' && body['consent'] !== true && body['consent'] !== 'true') {
    return reply(false, 'Veuillez accepter de recevoir notre infolettre.', 400);
  }
  const name = normName(body['name']);

  const existing = await env.DB.prepare('SELECT id, email, name, status, token FROM subscribers WHERE email = ?')
    .bind(email)
    .first<Subscriber>();
  if (existing?.status === 'subscribed') return reply(true, 'Vous êtes déjà abonnée. Merci!');

  let sub: Subscriber;
  if (existing) {
    sub = (await env.DB.prepare(
      `UPDATE subscribers SET status = 'pending', name = COALESCE(?, name), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
       WHERE id = ? RETURNING id, email, name, status, token`,
    )
      .bind(name, existing.id)
      .first<Subscriber>())!;
  } else {
    sub = (await env.DB.prepare(
      `INSERT INTO subscribers (email, name, status, source, token) VALUES (?, ?, 'pending', 'site', ?)
       RETURNING id, email, name, status, token`,
    )
      .bind(email, name, newToken())
      .first<Subscriber>())!;
  }
  ctx.waitUntil(sendConfirmation(env, sub).catch((e) => console.error('confirmation email failed', email, e)));
  return reply(true, 'Merci! Vérifiez votre boîte de réception pour confirmer votre inscription.');
}

async function confirm(url: URL, env: NewsletterEnv): Promise<Response> {
  const token = url.searchParams.get('token') ?? '';
  const row = await env.DB.prepare(
    `UPDATE subscribers SET status = 'subscribed', consent_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
     WHERE token = ? AND status IN ('pending', 'subscribed') RETURNING id`,
  )
    .bind(token)
    .first();
  return row
    ? page('Inscription confirmée', 'Merci! Vous êtes maintenant abonnée à notre infolettre.')
    : page('Lien invalide', 'Ce lien de confirmation est invalide ou expiré.', 404);
}

async function unsubscribe(req: Request, url: URL, env: NewsletterEnv): Promise<Response> {
  const token = url.searchParams.get('token') ?? '';
  if (req.method === 'GET') {
    // Do not unsubscribe on GET (link scanners prefetch links); show a confirmation button instead.
    const exists = await env.DB.prepare('SELECT 1 FROM subscribers WHERE token = ?').bind(token).first();
    if (!exists) return page('Lien invalide', 'Ce lien de désabonnement est invalide.', 404);
    return new Response(
      `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="robots" content="noindex"><title>Se désabonner</title></head>
<body style="font-family:Arial,sans-serif;max-width:560px;margin:80px auto;padding:0 16px;text-align:center;color:#333">
<h1 style="color:#2e578c;font-size:24px">Se désabonner de l'infolettre</h1>
<form method="post"><button style="background:#2e578c;color:#fff;border:0;padding:12px 24px;border-radius:4px;font-size:15px;cursor:pointer">Confirmer le désabonnement</button></form>
</body></html>`,
      { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } },
    );
  }
  await env.DB.prepare(
    `UPDATE subscribers SET status = 'unsubscribed', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE token = ?`,
  )
    .bind(token)
    .run();
  return page('Désabonnement effectué', 'Vous ne recevrez plus notre infolettre.');
}

/* ------------------------------------------------------------------ */
/* Admin API (Bearer ADMIN_TOKEN)                                      */
/* ------------------------------------------------------------------ */

async function listSubscribers(url: URL, env: NewsletterEnv): Promise<Response> {
  const q = (url.searchParams.get('q') ?? '').trim();
  const status = url.searchParams.get('status') ?? '';
  const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 50, 1), 500);
  const offset = Math.max(Number(url.searchParams.get('offset')) || 0, 0);
  const where: string[] = [];
  const args: unknown[] = [];
  if (q) {
    where.push('(email LIKE ? OR name LIKE ?)');
    args.push(`%${q}%`, `%${q}%`);
  }
  if ((STATUSES as readonly string[]).includes(status)) {
    where.push('status = ?');
    args.push(status);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const [rows, total, counts] = await env.DB.batch([
    env.DB.prepare(
      `SELECT id, email, name, status, source, consent_at, created_at, updated_at FROM subscribers ${clause}
       ORDER BY created_at DESC LIMIT ? OFFSET ?`,
    ).bind(...args, limit, offset),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM subscribers ${clause}`).bind(...args),
    env.DB.prepare('SELECT status, COUNT(*) AS n FROM subscribers GROUP BY status'),
  ]);
  return json({
    subscribers: rows.results,
    total: (total.results[0] as { n: number }).n,
    counts: Object.fromEntries((counts.results as { status: string; n: number }[]).map((r) => [r.status, r.n])),
  });
}

async function createSubscriber(req: Request, env: NewsletterEnv): Promise<Response> {
  const body = await readBody(req);
  const email = normEmail(body['email']);
  if (!email) return fail('Adresse courriel invalide.');
  const status = (STATUSES as readonly string[]).includes(String(body['status'])) ? String(body['status']) : 'subscribed';
  const row = await env.DB.prepare(
    `INSERT INTO subscribers (email, name, status, source, token, consent_at)
     VALUES (?, ?, ?, 'admin', ?, CASE WHEN ? = 'subscribed' THEN strftime('%Y-%m-%dT%H:%M:%fZ','now') END)
     ON CONFLICT (email) DO NOTHING RETURNING id, email, name, status`,
  )
    .bind(email, normName(body['name']), status, newToken(), status)
    .first();
  return row ? json(row, 201) : fail('Cette adresse existe déjà.', 409);
}

async function updateSubscriber(id: number, req: Request, env: NewsletterEnv): Promise<Response> {
  const body = await readBody(req);
  const sets: string[] = [];
  const args: unknown[] = [];
  if ('email' in body) {
    const email = normEmail(body['email']);
    if (!email) return fail('Adresse courriel invalide.');
    sets.push('email = ?');
    args.push(email);
  }
  if ('name' in body) {
    sets.push('name = ?');
    args.push(normName(body['name']));
  }
  if ('status' in body) {
    if (!(STATUSES as readonly string[]).includes(String(body['status']))) return fail('Statut invalide.');
    sets.push('status = ?');
    args.push(String(body['status']));
  }
  if (!sets.length) return fail('Aucun champ à modifier.');
  try {
    const row = await env.DB.prepare(
      `UPDATE subscribers SET ${sets.join(', ')}, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
       WHERE id = ? RETURNING id, email, name, status`,
    )
      .bind(...args, id)
      .first();
    return row ? json(row) : fail('Introuvable.', 404);
  } catch (e) {
    if (String(e).includes('UNIQUE')) return fail('Cette adresse existe déjà.', 409);
    throw e;
  }
}

async function deleteSubscriber(id: number, env: NewsletterEnv): Promise<Response> {
  const r = await env.DB.prepare('DELETE FROM subscribers WHERE id = ?').bind(id).run();
  return r.meta.changes ? json({ ok: true }) : fail('Introuvable.', 404);
}

async function exportCsv(env: NewsletterEnv): Promise<Response> {
  const { results } = await env.DB.prepare(
    'SELECT email, name, status, source, consent_at, created_at FROM subscribers ORDER BY created_at',
  ).all<Record<string, string | null>>();
  const cell = (v: string | null) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = ['email,name,status,source,consent_at,created_at'];
  for (const r of results) lines.push([r['email'], r['name'], r['status'], r['source'], r['consent_at'], r['created_at']].map(cell).join(','));
  return new Response('\uFEFF' + lines.join('\r\n'), {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': 'attachment; filename="abonnees-infolettre.csv"',
      'cache-control': 'no-store',
    },
  });
}

async function importCsv(req: Request, env: NewsletterEnv): Promise<Response> {
  const body = await readBody(req);
  const lines = String(body['csv'] ?? '').split(/\r?\n/);
  const stmts: D1PreparedStatement[] = [];
  let skipped = 0;
  for (const line of lines) {
    const [rawEmail, ...rest] = line.split(/[,;\t]/).map((s) => s.trim().replace(/^"|"$/g, ''));
    const email = normEmail(rawEmail);
    if (!email) {
      if (line.trim()) skipped++;
      continue;
    }
    stmts.push(
      env.DB.prepare(
        `INSERT INTO subscribers (email, name, status, source, token, consent_at)
         VALUES (?, ?, 'subscribed', 'import', ?, strftime('%Y-%m-%dT%H:%M:%fZ','now')) ON CONFLICT (email) DO NOTHING`,
      ).bind(email, normName(rest[0]), newToken()),
    );
  }
  let imported = 0;
  for (let i = 0; i < stmts.length; i += 100) {
    const res = await env.DB.batch(stmts.slice(i, i + 100));
    imported += res.reduce((n: number, r: D1Result) => n + (r.meta.changes ?? 0), 0);
  }
  return json({ imported, duplicates: stmts.length - imported, invalid: skipped });
}

async function listCampaigns(env: NewsletterEnv): Promise<Response> {
  const { results } = await env.DB.prepare(
    `SELECT c.id, c.subject, c.status, c.created_at, c.sent_at,
       (SELECT COUNT(*) FROM campaign_recipients r WHERE r.campaign_id = c.id) AS total,
       (SELECT COUNT(*) FROM campaign_recipients r WHERE r.campaign_id = c.id AND r.status = 'sent') AS sent,
       (SELECT COUNT(*) FROM campaign_recipients r WHERE r.campaign_id = c.id AND r.status = 'failed') AS failed
     FROM campaigns c ORDER BY c.created_at DESC LIMIT 100`,
  ).all();
  return json({ campaigns: results });
}

async function getCampaign(id: number, env: NewsletterEnv): Promise<Response> {
  const row = await env.DB.prepare('SELECT * FROM campaigns WHERE id = ?').bind(id).first();
  return row ? json(row) : fail('Introuvable.', 404);
}

function campaignFields(body: Record<string, unknown>) {
  const subject = String(body['subject'] ?? '').trim().slice(0, 300);
  const html = String(body['html'] ?? '').trim();
  const text =
    String(body['text'] ?? '').trim() ||
    html.replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim();
  return { subject, html, text };
}

async function saveCampaign(id: number | null, req: Request, env: NewsletterEnv): Promise<Response> {
  const { subject, html, text } = campaignFields(await readBody(req));
  if (!subject || !html) return fail('Sujet et contenu requis.');
  if (id === null) {
    const row = await env.DB.prepare('INSERT INTO campaigns (subject, html, text) VALUES (?, ?, ?) RETURNING id')
      .bind(subject, html, text)
      .first();
    return json(row, 201);
  }
  const row = await env.DB.prepare(
    `UPDATE campaigns SET subject = ?, html = ?, text = ? WHERE id = ? AND status = 'draft' RETURNING id`,
  )
    .bind(subject, html, text, id)
    .first();
  return row ? json(row) : fail('Seuls les brouillons peuvent être modifiés.', 409);
}

async function deleteCampaign(id: number, env: NewsletterEnv): Promise<Response> {
  const r = await env.DB.prepare(`DELETE FROM campaigns WHERE id = ? AND status <> 'sending'`).bind(id).run();
  return r.meta.changes ? json({ ok: true }) : fail('Introuvable ou envoi en cours.', 404);
}

async function testCampaign(id: number, req: Request, env: NewsletterEnv): Promise<Response> {
  const to = normEmail((await readBody(req))['to']);
  if (!to) return fail('Adresse de test invalide.');
  const c = await env.DB.prepare('SELECT subject, html, text FROM campaigns WHERE id = ?')
    .bind(id)
    .first<{ subject: string; html: string; text: string }>();
  if (!c) return fail('Introuvable.', 404);
  const url = `${env.SITE_URL}/infolettre/desabonnement?token=test`;
  const mailer = await openMailer(env);
  try {
    await mailer.send({ to, subject: `[TEST] ${c.subject}`, ...renderEmail(env, c, url) });
  } finally {
    await mailer.close();
  }
  return json({ ok: true });
}

/** Snapshots the current subscribed list as the campaign's recipients. */
async function startCampaign(id: number, env: NewsletterEnv): Promise<Response> {
  const c = await env.DB.prepare(`UPDATE campaigns SET status = 'sending' WHERE id = ? AND status = 'draft' RETURNING id`)
    .bind(id)
    .first();
  if (!c) return fail('Campagne introuvable ou déjà envoyée.', 409);
  const r = await env.DB.prepare(
    `INSERT OR IGNORE INTO campaign_recipients (campaign_id, subscriber_id)
     SELECT ?, id FROM subscribers WHERE status = 'subscribed'`,
  )
    .bind(id)
    .run();
  return json({ ok: true, recipients: r.meta.changes });
}

/** Sends the next batch of queued recipients. The dashboard calls this repeatedly until `remaining` is 0. */
async function sendBatch(id: number, env: NewsletterEnv): Promise<Response> {
  const c = await env.DB.prepare(`SELECT subject, html, text, status FROM campaigns WHERE id = ?`)
    .bind(id)
    .first<{ subject: string; html: string; text: string; status: string }>();
  if (!c) return fail('Introuvable.', 404);
  if (c.status !== 'sending') return json({ sent: 0, failed: 0, remaining: 0 });

  const { results: batch } = await env.DB.prepare(
    `SELECT s.id, s.email, s.name, s.token FROM campaign_recipients r JOIN subscribers s ON s.id = r.subscriber_id
     WHERE r.campaign_id = ? AND r.status = 'queued' AND s.status = 'subscribed' LIMIT ?`,
  )
    .bind(id, BATCH_SIZE)
    .all<Subscriber>();

  let sent = 0;
  let failed = 0;
  if (batch.length) {
    const mailer = await openMailer(env);
    try {
      for (const s of batch) {
        const url = unsubscribeUrl(env, s.token);
        try {
          await mailer.send({
            to: s.email,
            toName: s.name,
            subject: c.subject,
            headers: unsubscribeHeaders(env, url),
            ...renderEmail(env, c, url),
          });
          sent++;
          await env.DB.prepare(
            `UPDATE campaign_recipients SET status = 'sent', sent_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
             WHERE campaign_id = ? AND subscriber_id = ?`,
          )
            .bind(id, s.id)
            .run();
        } catch (e) {
          failed++;
          await env.DB.prepare(
            `UPDATE campaign_recipients SET status = 'failed', error = ? WHERE campaign_id = ? AND subscriber_id = ?`,
          )
            .bind(String(e).slice(0, 500), id, s.id)
            .run();
        }
      }
    } finally {
      await mailer.close();
    }
  }
  // Recipients who unsubscribed after the snapshot are dropped from the queue.
  await env.DB.prepare(
    `UPDATE campaign_recipients SET status = 'failed', error = 'désabonnée'
     WHERE campaign_id = ? AND status = 'queued'
       AND subscriber_id IN (SELECT id FROM subscribers WHERE status <> 'subscribed')`,
  )
    .bind(id)
    .run();
  const left = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM campaign_recipients WHERE campaign_id = ? AND status = 'queued'`,
  )
    .bind(id)
    .first<{ n: number }>();
  const remaining = left?.n ?? 0;
  if (!remaining) {
    await env.DB.prepare(
      `UPDATE campaigns SET status = 'sent', sent_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`,
    )
      .bind(id)
      .run();
  }
  return json({ sent, failed, remaining });
}

/* ------------------------------------------------------------------ */
/* Router                                                              */
/* ------------------------------------------------------------------ */

/** Returns a Response for newsletter routes, or null to let the site handle the request. */
export async function handleNewsletter(
  req: Request,
  env: NewsletterEnv,
  ctx: ExecutionContext,
): Promise<Response | null> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, '');
  const m = req.method;

  try {
    if (path === '/api/infolettre/abonnement' && m === 'POST') return await subscribe(req, env, ctx);
    if (path === '/infolettre/confirmation' && m === 'GET') return await confirm(url, env);
    if (path === '/infolettre/desabonnement' && (m === 'GET' || m === 'POST')) return await unsubscribe(req, url, env);

    if (!path.startsWith('/api/admin/infolettre')) return null;
    if (!(await isAdmin(req, env))) return fail('Non autorisé.', 401);

    const rest = path.slice('/api/admin/infolettre'.length).split('/').filter(Boolean);
    const id = rest[1] !== undefined && /^\d+$/.test(rest[1]) ? Number(rest[1]) : null;

    if (rest[0] === 'abonnees') {
      if (rest.length === 1 && m === 'GET') return await listSubscribers(url, env);
      if (rest.length === 1 && m === 'POST') return await createSubscriber(req, env);
      if (rest[1] === 'export' && m === 'GET') return await exportCsv(env);
      if (rest[1] === 'import' && m === 'POST') return await importCsv(req, env);
      if (rest.length === 2 && id !== null && (m === 'PUT' || m === 'PATCH')) return await updateSubscriber(id, req, env);
      if (rest.length === 2 && id !== null && m === 'DELETE') return await deleteSubscriber(id, env);
    }
    if (rest[0] === 'campagnes') {
      if (rest.length === 1 && m === 'GET') return await listCampaigns(env);
      if (rest.length === 1 && m === 'POST') return await saveCampaign(null, req, env);
      if (id !== null && rest.length === 2) {
        if (m === 'GET') return await getCampaign(id, env);
        if (m === 'PUT') return await saveCampaign(id, req, env);
        if (m === 'DELETE') return await deleteCampaign(id, env);
      }
      if (id !== null && rest.length === 3 && m === 'POST') {
        if (rest[2] === 'test') return await testCampaign(id, req, env);
        if (rest[2] === 'envoyer') return await startCampaign(id, env);
        if (rest[2] === 'lot') return await sendBatch(id, env);
      }
    }
    return fail('Route inconnue.', 404);
  } catch (e) {
    console.error('newsletter error', e);
    return fail(e instanceof Error ? e.message : 'Erreur serveur.', 500);
  }
}

/** Inbound mail to infolettre@: handle "unsubscribe" requests, forward the rest. */
export async function handleInboundEmail(message: ForwardableEmailMessage, env: NewsletterEnv): Promise<void> {
  const subject = (message.headers.get('subject') ?? '').toLowerCase();
  if (/(unsubscribe|d[ée]sabonn|d[ée]sinscri)/.test(subject)) {
    await env.DB.prepare(
      `UPDATE subscribers SET status = 'unsubscribed', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE email = ?`,
    )
      .bind(message.from.toLowerCase())
      .run();
    return;
  }
  if (env.NEWSLETTER_FORWARD_TO) {
    await message.forward(env.NEWSLETTER_FORWARD_TO);
  } else {
    message.setReject('Boîte non surveillée.');
  }
}
