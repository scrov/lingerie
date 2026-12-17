// Infolettre (newsletter): public subscribe / confirm / unsubscribe, subscriber CRUD, campaigns sent over SMTP.
import type { Env } from '../env';
import { HttpError, badRequest, json, mapDbError, notFound } from '../http';
import { NOW_SQL } from '../db';
import { has, idParam, oneOf, onlyKeys, str } from '../validate';
import { getSettings } from './settings';
import { smtpConnect, type SmtpConnection, type SmtpSecurity } from '../newsletter/smtp';

export const STATUSES = ['pending', 'subscribed', 'unsubscribed', 'bounced'] as const;
const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
/** Messages per batch request: one SMTP connection, well inside a Worker request's limits. */
const BATCH_SIZE = 25;
/** A pending address gets at most one confirmation email per this many minutes. */
const RESEND_MINUTES = 10;

// ---------- schema ----------

// Same statements as migrations/0004_newsletter.sql. Workers Builds deploys without applying migrations,
// so the tables are created on first use; both are idempotent.
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS newsletter_subscribers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE CHECK (length(email) BETWEEN 3 AND 254),
    name TEXT NOT NULL DEFAULT '' CHECK (length(name) <= 200),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'subscribed', 'unsubscribed', 'bounced')),
    source TEXT NOT NULL DEFAULT 'site' CHECK (source IN ('site', 'admin', 'import')),
    token TEXT NOT NULL UNIQUE,
    consent_at TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')))`,
  `CREATE INDEX IF NOT EXISTS newsletter_subscribers_status ON newsletter_subscribers (status)`,
  `CREATE TABLE IF NOT EXISTS newsletter_campaigns (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    subject TEXT NOT NULL CHECK (length(subject) BETWEEN 1 AND 300),
    body TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'sending', 'sent')),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    sent_at TEXT)`,
  `CREATE TABLE IF NOT EXISTS newsletter_deliveries (
    campaign_id INTEGER NOT NULL REFERENCES newsletter_campaigns (id) ON DELETE CASCADE,
    subscriber_id INTEGER NOT NULL REFERENCES newsletter_subscribers (id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'failed')),
    error TEXT,
    sent_at TEXT,
    PRIMARY KEY (campaign_id, subscriber_id))`,
  `CREATE INDEX IF NOT EXISTS newsletter_deliveries_queue ON newsletter_deliveries (campaign_id, status)`,
];

let schemaReady: Promise<void> | undefined;
export function ensureSchema(db: D1Database): Promise<void> {
  schemaReady ??= db
    .batch(SCHEMA.map((sql) => db.prepare(sql)))
    .then(() => undefined)
    .catch((err) => {
      schemaReady = undefined;
      throw err;
    });
  return schemaReady;
}

// ---------- helpers ----------

interface Subscriber {
  id: number;
  email: string;
  name: string;
  status: string;
  token: string;
}

interface Brand {
  /** Origin of this CMS request: media library URLs start with it. */
  cmsOrigin: string;
  siteName: string;
  siteUrl: string;
  address: string;
  from: string;
}

function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function email(body: Record<string, unknown>, key = 'email'): string {
  const e = str(body, key, { min: 1, max: 254 }).toLowerCase();
  if (!EMAIL_RE.test(e)) throw badRequest(`${key} : adresse courriel invalide`, { field: key });
  return e;
}

const optionalName = (body: Record<string, unknown>) => (has(body, 'name') && body['name'] !== null ? str(body, 'name', { max: 200 }) : '');

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

async function brand(env: Env, origin: string): Promise<Brand> {
  const s = await getSettings(env.DB);
  const text = (k: string) => (typeof s[k] === 'string' ? (s[k] as string).trim() : '');
  return {
    cmsOrigin: origin,
    siteName: text('site_name') || 'Lingerie & Maillots Christine',
    siteUrl: (text('site_url') || origin).replace(/\/+$/, ''),
    address: text('address'),
    from: env.NEWSLETTER_FROM || 'infolettre@lingeriechristine.ca',
  };
}

/** Links in emails go through the storefront's /cms proxy, on the public site's domain. */
const confirmUrl = (b: Brand, token: string) => `${b.siteUrl}/cms/api/newsletter/confirm?token=${encodeURIComponent(token)}`;
const unsubscribeUrl = (b: Brand, token: string) => `${b.siteUrl}/cms/api/newsletter/unsubscribe?token=${encodeURIComponent(token)}`;

/** Indirection so tests can capture mail instead of opening a socket. */
export const transport = { connect: smtpConnect };

export function smtpConfigured(env: Env): boolean {
  return Boolean(env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS);
}

async function openSmtp(env: Env, b: Brand): Promise<SmtpConnection> {
  if (!smtpConfigured(env)) {
    throw new HttpError(503, 'smtp_not_configured', 'L’envoi de courriels n’est pas configuré (secrets SMTP_HOST, SMTP_USER, SMTP_PASS)');
  }
  const port = Number(env.SMTP_PORT || 587);
  const security = (['tls', 'starttls', 'none'].includes(env.SMTP_SECURITY ?? '') ? env.SMTP_SECURITY : port === 465 ? 'tls' : 'starttls') as SmtpSecurity;
  try {
    return await transport.connect({
      host: env.SMTP_HOST!,
      port,
      security,
      user: env.SMTP_USER!,
      pass: env.SMTP_PASS!,
      clientName: b.from.split('@')[1] || 'localhost',
    });
  } catch (err) {
    throw new HttpError(502, 'smtp_failed', `Connexion au serveur d’envoi impossible : ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * In an email, relative links and images (/uploads/…) point to the public site, and media library images
 * (https://<cms>/media/…) go through the storefront's /cms proxy: the CMS hostname may challenge mail clients.
 */
function absolutize(html: string, b: Brand): string {
  let out = html.replace(/(src|href)="\/(?!\/)/g, `$1="${b.siteUrl}/`);
  // Media links saved with the CMS's own address (current or former) become links through the public site.
  for (const origin of new Set([b.cmsOrigin, 'https://lingerie-cms.scrov.app'])) {
    if (origin && origin !== b.siteUrl) out = out.split(`"${origin}/media/`).join(`"${b.siteUrl}/cms/media/`);
  }
  return out;
}

function htmlToText(html: string): string {
  return html
    .replace(/<(br|\/p|\/h[1-6]|\/li|\/div)\s*\/?>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<a [^>]*href="([^"]+)"[^>]*>(.*?)<\/a>/gi, '$2 ($1)')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&rsquo;/g, '’')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Brand header and the footer the law requires (sender, postal address, unsubscribe link). */
export function renderEmail(b: Brand, bodyHtml: string, unsubscribe: string): { html: string; text: string } {
  const name = escapeHtml(b.siteName);
  const address = escapeHtml(b.address);
  const body = absolutize(bodyHtml, b);
  const html = `<!doctype html><html lang="fr-CA"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${name}</title></head>
<body style="margin:0;background:#f6f1ec;font-family:Georgia,'Times New Roman',serif;color:#1d2233">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:28px 12px">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#fffdfa;border-radius:10px;overflow:hidden">
<tr><td style="background:#0a2a88;padding:22px 28px;text-align:center"><a href="${b.siteUrl}" style="color:#fff;text-decoration:none;font-size:22px;letter-spacing:.02em">${name}</a></td></tr>
<tr><td style="padding:28px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.65">${body}</td></tr>
<tr><td style="padding:18px 28px;border-top:1px solid #eee4da;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.6;color:#6d6a73;text-align:center">
${name}${address ? `<br>${address}` : ''}<br>Vous recevez ce courriel parce que vous êtes abonnée à notre infolettre.<br>
<a href="${unsubscribe}" style="color:#0a2a88">Se désabonner</a></td></tr>
</table></td></tr></table></body></html>`;
  const text = `${htmlToText(body)}\n\n--\n${b.siteName}${b.address ? `\n${b.address}` : ''}\nSe désabonner : ${unsubscribe}\n`;
  return { html, text };
}

function htmlPage(b: Brand, title: string, message: string, extra = '', status = 200): Response {
  return new Response(
    `<!doctype html><html lang="fr-CA"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>${escapeHtml(title)} · ${escapeHtml(b.siteName)}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#fdfbf8;color:#1d2233;font:16px/1.6 system-ui,sans-serif;text-align:center;padding:24px}h1{color:#0a2a88;font:600 28px/1.2 Georgia,serif;margin:0 0 10px}a{color:#0a2a88}button{background:#0a2a88;color:#fff;border:0;border-radius:999px;padding:12px 26px;font:inherit;cursor:pointer}</style>
</head><body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>${extra}<p><a href="${b.siteUrl}/">Retour au site</a></p></main></body></html>`,
    { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' } },
  );
}

// ---------- public ----------

/** Plain HTML form post (no JavaScript yet, or none at all): same rules, answered with a page. */
export async function subscribeForm(env: Env, req: Request, origin: string): Promise<Response> {
  const form = await req.formData();
  const field = (k: string) => {
    const v = form.get(k);
    return typeof v === 'string' ? v : '';
  };
  const b = await brand(env, origin);
  try {
    const res = await subscribe(env, { email: field('email'), name: field('name'), website: field('website'), consent: form.get('consent') !== null }, origin);
    const { message } = (await res.json()) as { message: string };
    return htmlPage(b, 'Infolettre', message);
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
    return htmlPage(b, 'Inscription impossible', err.message.replace(/^(consent|email) : /, ''), '', err.status);
  }
}

export async function subscribe(env: Env, body: Record<string, unknown>, origin: string): Promise<Response> {
  await ensureSchema(env.DB);
  // Honeypot field, invisible to people: bots that fill it get a normal-looking answer and nothing is stored.
  if (typeof body['website'] === 'string' && body['website'].trim()) return json({ ok: true, message: 'Merci ! Vérifiez votre boîte de réception pour confirmer.' });
  const address = email(body);
  if (body['consent'] !== true) throw badRequest('consent : veuillez accepter de recevoir l’infolettre', { field: 'consent' });
  const name = optionalName(body);

  const existing = await env.DB.prepare(
    `SELECT id, email, name, status, token, updated_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-${RESEND_MINUTES} minutes') AS recent
     FROM newsletter_subscribers WHERE email = ?`,
  )
    .bind(address)
    .first<Subscriber & { recent: number }>();
  if (existing?.status === 'subscribed') return json({ ok: true, message: 'Vous êtes déjà abonnée. Merci !' });
  if (existing?.status === 'pending' && existing.recent) {
    return json({ ok: true, message: 'Un courriel de confirmation vous a déjà été envoyé. Vérifiez votre boîte de réception (et les indésirables).' });
  }
  if (!smtpConfigured(env)) throw new HttpError(503, 'smtp_not_configured', 'L’infolettre n’est pas encore ouverte aux inscriptions. Réessayez bientôt.');

  const sub = existing
    ? await env.DB.prepare(
        `UPDATE newsletter_subscribers SET status = 'pending', name = CASE WHEN ? <> '' THEN ? ELSE name END, updated_at = ${NOW_SQL}
         WHERE id = ? RETURNING id, email, name, status, token`,
      )
        .bind(name, name, existing.id)
        .first<Subscriber>()
    : await env.DB.prepare(
        `INSERT INTO newsletter_subscribers (email, name, status, source, token) VALUES (?, ?, 'pending', 'site', ?)
         RETURNING id, email, name, status, token`,
      )
        .bind(address, name, newToken())
        .first<Subscriber>();

  const b = await brand(env, origin);
  const smtp = await openSmtp(env, b);
  try {
    const link = confirmUrl(b, sub!.token);
    const mail = renderEmail(
      b,
      `<p>Bonjour${sub!.name ? ' ' + escapeHtml(sub!.name) : ''},</p>
<p>Merci de votre intérêt pour l’infolettre de ${escapeHtml(b.siteName)}&nbsp;! Pour recevoir nos nouveautés, conseils et promotions, confirmez votre inscription&nbsp;:</p>
<p style="text-align:center;margin:28px 0"><a href="${link}" style="background:#0a2a88;color:#fff;padding:13px 28px;border-radius:999px;text-decoration:none;display:inline-block">Confirmer mon inscription</a></p>
<p style="font-size:13px;color:#6d6a73">Vous n’avez rien demandé&nbsp;? Ignorez simplement ce courriel&nbsp;: vous ne serez pas inscrite.</p>`,
      unsubscribeUrl(b, sub!.token),
    );
    await smtp.send({
      from: { email: b.from, name: b.siteName },
      to: { email: sub!.email, name: sub!.name || undefined },
      subject: `Confirmez votre inscription à l’infolettre`,
      ...mail,
    });
  } catch (err) {
    console.error(JSON.stringify({ msg: 'newsletter_confirmation_failed', error: String(err) }));
    throw new HttpError(502, 'send_failed', 'Le courriel de confirmation n’a pas pu être envoyé. Réessayez dans quelques minutes.');
  } finally {
    await smtp.close();
  }
  return json({ ok: true, message: 'Merci ! Vérifiez votre boîte de réception pour confirmer votre inscription.' });
}

export async function confirm(env: Env, url: URL): Promise<Response> {
  await ensureSchema(env.DB);
  const b = await brand(env, url.origin);
  const row = await env.DB.prepare(
    `UPDATE newsletter_subscribers SET status = 'subscribed', consent_at = COALESCE(consent_at, ${NOW_SQL}), updated_at = ${NOW_SQL}
     WHERE token = ? AND status IN ('pending', 'subscribed') RETURNING id`,
  )
    .bind(url.searchParams.get('token') ?? '')
    .first();
  return row
    ? htmlPage(b, 'Inscription confirmée', 'Merci ! Vous recevrez désormais notre infolettre.')
    : htmlPage(b, 'Lien invalide', 'Ce lien de confirmation est invalide ou n’est plus valable.', '', 404);
}

/** GET shows a button (link scanners must not unsubscribe anyone); POST unsubscribes, including RFC 8058 one-click. */
export async function unsubscribe(env: Env, req: Request, url: URL): Promise<Response> {
  await ensureSchema(env.DB);
  const b = await brand(env, url.origin);
  const token = url.searchParams.get('token') ?? '';
  const found = await env.DB.prepare('SELECT id FROM newsletter_subscribers WHERE token = ?').bind(token).first();
  if (!found) return htmlPage(b, 'Lien invalide', 'Ce lien de désabonnement est invalide.', '', 404);
  if (req.method !== 'POST') {
    return htmlPage(b, 'Se désabonner', 'Vous ne recevrez plus notre infolettre.', `<form method="post"><button type="submit">Confirmer le désabonnement</button></form>`);
  }
  await env.DB.prepare(`UPDATE newsletter_subscribers SET status = 'unsubscribed', updated_at = ${NOW_SQL} WHERE token = ?`).bind(token).run();
  return htmlPage(b, 'Désabonnement effectué', 'C’est fait : vous ne recevrez plus notre infolettre.');
}

/** Mail to infolettre@: "unsubscribe" / "désabonner" in the subject unsubscribes the sender; the rest is forwarded. */
export async function inboundEmail(message: ForwardableEmailMessage, env: Env): Promise<void> {
  await ensureSchema(env.DB);
  const subject = (message.headers.get('subject') ?? '').toLowerCase();
  if (/unsubscribe|d[ée]sabonn|d[ée]sinscri/.test(subject)) {
    await env.DB.prepare(`UPDATE newsletter_subscribers SET status = 'unsubscribed', updated_at = ${NOW_SQL} WHERE email = ?`)
      .bind(message.from.toLowerCase())
      .run();
    return;
  }
  if (env.NEWSLETTER_FORWARD_TO) await message.forward(env.NEWSLETTER_FORWARD_TO);
  else message.setReject('Cette adresse n’est pas surveillée.');
}

// ---------- admin: subscribers ----------

export async function status(env: Env): Promise<Record<string, unknown>> {
  await ensureSchema(env.DB);
  const { results } = await env.DB.prepare('SELECT status, COUNT(*) AS n FROM newsletter_subscribers GROUP BY status').all<{ status: string; n: number }>();
  return {
    smtp_configured: smtpConfigured(env),
    from: env.NEWSLETTER_FROM || 'infolettre@lingeriechristine.ca',
    counts: Object.fromEntries(STATUSES.map((s) => [s, results.find((r) => r.status === s)?.n ?? 0])),
  };
}

export async function listSubscribers(env: Env, url: URL): Promise<Record<string, unknown>> {
  await ensureSchema(env.DB);
  const q = (url.searchParams.get('q') ?? '').trim().slice(0, 200);
  const st = url.searchParams.get('status') ?? '';
  const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 50, 1), 1000);
  const offset = Math.max(Number(url.searchParams.get('offset')) || 0, 0);
  const where: string[] = [];
  const args: unknown[] = [];
  if (q) {
    where.push(`(email LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\')`);
    const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
    args.push(like, like);
  }
  if ((STATUSES as readonly string[]).includes(st)) {
    where.push('status = ?');
    args.push(st);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const [rows, total] = await Promise.all([
    env.DB.prepare(
      `SELECT id, email, name, status, source, consent_at, created_at, updated_at FROM newsletter_subscribers ${clause}
       ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
    )
      .bind(...args, limit, offset)
      .all(),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM newsletter_subscribers ${clause}`).bind(...args).first<{ n: number }>(),
  ]);
  return { data: rows.results, total: total?.n ?? 0 };
}

export async function createSubscriber(env: Env, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  await ensureSchema(env.DB);
  onlyKeys(body, ['email', 'name', 'status']);
  const st = has(body, 'status') ? oneOf(body, 'status', STATUSES) : 'subscribed';
  try {
    const row = await env.DB.prepare(
      `INSERT INTO newsletter_subscribers (email, name, status, source, token, consent_at)
       VALUES (?, ?, ?, 'admin', ?, CASE WHEN ? = 'subscribed' THEN ${NOW_SQL} END)
       RETURNING id, email, name, status, source, created_at`,
    )
      .bind(email(body), optionalName(body), st, newToken(), st)
      .first();
    return row!;
  } catch (err) {
    mapDbError(err);
  }
}

export async function updateSubscriber(env: Env, rawId: string | undefined, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  await ensureSchema(env.DB);
  const id = idParam(rawId);
  onlyKeys(body, ['email', 'name', 'status']);
  const sets: string[] = [];
  const args: unknown[] = [];
  if (has(body, 'email')) sets.push('email = ?'), args.push(email(body));
  if (has(body, 'name')) sets.push('name = ?'), args.push(optionalName(body));
  if (has(body, 'status')) {
    const st = oneOf(body, 'status', STATUSES);
    sets.push('status = ?', `consent_at = CASE WHEN ? = 'subscribed' THEN COALESCE(consent_at, ${NOW_SQL}) ELSE consent_at END`);
    args.push(st, st);
  }
  if (!sets.length) throw badRequest('Rien à mettre à jour');
  let row: Record<string, unknown> | null;
  try {
    row = await env.DB.prepare(
      `UPDATE newsletter_subscribers SET ${sets.join(', ')}, updated_at = ${NOW_SQL} WHERE id = ? RETURNING id, email, name, status, source, created_at`,
    )
      .bind(...args, id)
      .first();
  } catch (err) {
    mapDbError(err);
  }
  if (!row) throw notFound('Abonnée');
  return row;
}

export async function deleteSubscriber(env: Env, rawId: string | undefined): Promise<void> {
  await ensureSchema(env.DB);
  const row = await env.DB.prepare('DELETE FROM newsletter_subscribers WHERE id = ? RETURNING id').bind(idParam(rawId)).first();
  if (!row) throw notFound('Abonnée');
}

/** One address per line, optionally followed by a name: "marie@exemple.ca, Marie Tremblay". */
export async function importSubscribers(env: Env, body: Record<string, unknown>): Promise<Record<string, number>> {
  await ensureSchema(env.DB);
  onlyKeys(body, ['csv']);
  const lines = str(body, 'csv', { max: 2_000_000, trim: false }).split(/\r?\n/);
  let imported = 0;
  let duplicates = 0;
  let invalid = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    const [rawEmail = '', rawName = ''] = line.split(/[,;\t]/).map((c) => c.trim().replace(/^"|"$/g, ''));
    const address = rawEmail.toLowerCase();
    if (!EMAIL_RE.test(address) || address.length > 254) {
      if (address !== 'email' && address !== 'courriel') invalid++;
      continue;
    }
    const r = await env.DB.prepare(
      `INSERT INTO newsletter_subscribers (email, name, status, source, token, consent_at)
       VALUES (?, ?, 'subscribed', 'import', ?, ${NOW_SQL}) ON CONFLICT (email) DO NOTHING`,
    )
      .bind(address, rawName.slice(0, 200), newToken())
      .run();
    if (r.meta.changes) imported++;
    else duplicates++;
  }
  return { imported, duplicates, invalid };
}

// ---------- admin: campaigns ----------

export async function listCampaigns(env: Env): Promise<unknown[]> {
  await ensureSchema(env.DB);
  const { results } = await env.DB.prepare(
    `SELECT c.id, c.subject, c.status, c.created_at, c.updated_at, c.sent_at,
       (SELECT COUNT(*) FROM newsletter_deliveries d WHERE d.campaign_id = c.id) AS total,
       (SELECT COUNT(*) FROM newsletter_deliveries d WHERE d.campaign_id = c.id AND d.status = 'sent') AS sent,
       (SELECT COUNT(*) FROM newsletter_deliveries d WHERE d.campaign_id = c.id AND d.status = 'failed') AS failed
     FROM newsletter_campaigns c ORDER BY c.created_at DESC, c.id DESC LIMIT 200`,
  ).all();
  return results;
}

export async function getCampaign(env: Env, rawId: string | undefined): Promise<Record<string, unknown>> {
  await ensureSchema(env.DB);
  const row = await env.DB.prepare('SELECT * FROM newsletter_campaigns WHERE id = ?').bind(idParam(rawId)).first();
  if (!row) throw notFound('Campagne');
  return row;
}

function campaignFields(body: Record<string, unknown>) {
  onlyKeys(body, ['subject', 'body']);
  return { subject: str(body, 'subject', { min: 1, max: 300 }), body: str(body, 'body', { max: 500_000, trim: false }) };
}

export async function createCampaign(env: Env, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  await ensureSchema(env.DB);
  const f = campaignFields(body);
  const row = await env.DB.prepare('INSERT INTO newsletter_campaigns (subject, body) VALUES (?, ?) RETURNING *').bind(f.subject, f.body).first();
  return row!;
}

export async function updateCampaign(env: Env, rawId: string | undefined, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  await ensureSchema(env.DB);
  const id = idParam(rawId);
  const f = campaignFields(body);
  const row = await env.DB.prepare(
    `UPDATE newsletter_campaigns SET subject = ?, body = ?, updated_at = ${NOW_SQL} WHERE id = ? AND status = 'draft' RETURNING *`,
  )
    .bind(f.subject, f.body, id)
    .first();
  if (row) return row;
  await getCampaign(env, rawId);
  throw new HttpError(409, 'already_sent', 'Une campagne envoyée ne peut plus être modifiée');
}

export async function deleteCampaign(env: Env, rawId: string | undefined): Promise<void> {
  await ensureSchema(env.DB);
  const row = await env.DB.prepare(`DELETE FROM newsletter_campaigns WHERE id = ? AND status <> 'sending' RETURNING id`).bind(idParam(rawId)).first();
  if (!row) throw new HttpError(409, 'conflict', 'Campagne introuvable ou en cours d’envoi');
}

export async function testCampaign(env: Env, rawId: string | undefined, body: Record<string, unknown>, origin: string): Promise<{ ok: true }> {
  const c = await getCampaign(env, rawId);
  onlyKeys(body, ['to']);
  const to = email(body, 'to');
  const b = await brand(env, origin);
  const smtp = await openSmtp(env, b);
  try {
    await smtp.send({
      from: { email: b.from, name: b.siteName },
      to: { email: to },
      subject: `[TEST] ${c['subject']}`,
      ...renderEmail(b, String(c['body']), `${b.siteUrl}/`),
    });
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(502, 'send_failed', `Envoi refusé : ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    await smtp.close();
  }
  return { ok: true };
}

/** Queues every confirmed subscriber; the admin then calls sendBatch until nothing remains. */
export async function startCampaign(env: Env, rawId: string | undefined): Promise<Record<string, unknown>> {
  await ensureSchema(env.DB);
  const id = idParam(rawId);
  if (!smtpConfigured(env)) await openSmtp(env, await brand(env, ''));
  const c = await env.DB.prepare(`UPDATE newsletter_campaigns SET status = 'sending', updated_at = ${NOW_SQL} WHERE id = ? AND status = 'draft' RETURNING id`)
    .bind(id)
    .first();
  if (!c) {
    await getCampaign(env, rawId);
    throw new HttpError(409, 'already_sent', 'Cette campagne est déjà envoyée ou en cours d’envoi');
  }
  await env.DB.prepare(
    `INSERT OR IGNORE INTO newsletter_deliveries (campaign_id, subscriber_id) SELECT ?, id FROM newsletter_subscribers WHERE status = 'subscribed'`,
  )
    .bind(id)
    .run();
  const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM newsletter_deliveries WHERE campaign_id = ?').bind(id).first<{ n: number }>();
  return { ok: true, recipients: n?.n ?? 0 };
}

export async function sendBatch(env: Env, rawId: string | undefined, origin: string): Promise<Record<string, number>> {
  const c = await getCampaign(env, rawId);
  const id = c['id'] as number;
  if (c['status'] !== 'sending') return { sent: 0, failed: 0, remaining: 0 };

  // People who unsubscribed after the campaign started are skipped.
  await env.DB.prepare(
    `UPDATE newsletter_deliveries SET status = 'failed', error = 'désabonnée' WHERE campaign_id = ? AND status = 'queued'
     AND subscriber_id IN (SELECT id FROM newsletter_subscribers WHERE status <> 'subscribed')`,
  )
    .bind(id)
    .run();
  const { results: batch } = await env.DB.prepare(
    `SELECT s.id, s.email, s.name, s.token FROM newsletter_deliveries d JOIN newsletter_subscribers s ON s.id = d.subscriber_id
     WHERE d.campaign_id = ? AND d.status = 'queued' ORDER BY s.id LIMIT ?`,
  )
    .bind(id, BATCH_SIZE)
    .all<Subscriber>();

  let sent = 0;
  let failed = 0;
  if (batch.length) {
    const b = await brand(env, origin);
    const smtp = await openSmtp(env, b);
    try {
      for (const s of batch) {
        const unsub = unsubscribeUrl(b, s.token);
        try {
          await smtp.send({
            from: { email: b.from, name: b.siteName },
            to: { email: s.email, name: s.name || undefined },
            subject: String(c['subject']),
            headers: {
              'List-Unsubscribe': `<${unsub}>, <mailto:${b.from}?subject=unsubscribe>`,
              'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
            },
            ...renderEmail(b, String(c['body']), unsub),
          });
          sent++;
          await env.DB.prepare(`UPDATE newsletter_deliveries SET status = 'sent', sent_at = ${NOW_SQL}, error = NULL WHERE campaign_id = ? AND subscriber_id = ?`)
            .bind(id, s.id)
            .run();
        } catch (err) {
          failed++;
          await env.DB.prepare(`UPDATE newsletter_deliveries SET status = 'failed', error = ? WHERE campaign_id = ? AND subscriber_id = ?`)
            .bind(String(err instanceof Error ? err.message : err).slice(0, 500), id, s.id)
            .run();
        }
      }
    } finally {
      await smtp.close();
    }
  }
  const left = await env.DB.prepare(`SELECT COUNT(*) AS n FROM newsletter_deliveries WHERE campaign_id = ? AND status = 'queued'`).bind(id).first<{ n: number }>();
  const remaining = left?.n ?? 0;
  if (!remaining) {
    await env.DB.prepare(`UPDATE newsletter_campaigns SET status = 'sent', sent_at = ${NOW_SQL}, updated_at = ${NOW_SQL} WHERE id = ?`).bind(id).run();
  }
  return { sent, failed, remaining };
}
