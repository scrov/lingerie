import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import worker from '../src/index';
import type { Env } from '../src/env';
import { transport } from '../src/content/newsletter';
import type { Mail } from '../src/newsletter/smtp';
import { ADMIN_TOKEN, makeEnv } from './fakes';

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');
const ORIGIN = 'https://cms.lingeriechristine.ca';
const SMTP = { SMTP_HOST: 'smtp.example.ca', SMTP_USER: 'u', SMTP_PASS: 'p' };

let env: Env;
let fakes: ReturnType<typeof makeEnv>;
let outbox: Mail[];
let failFor: Set<string>;
const realConnect = transport.connect;

beforeEach(() => {
  fakes = makeEnv(MIGRATIONS, SMTP);
  env = fakes.env;
  outbox = [];
  failFor = new Set();
  transport.connect = async () => ({
    async send(mail: Mail) {
      if (failFor.has(mail.to.email)) throw new Error('550 mailbox unavailable');
      outbox.push(mail);
    },
    async close() {},
  });
});
afterEach(() => {
  transport.connect = realConnect;
});

async function call(method: string, path: string, body?: unknown, token: string | null = path.startsWith('/api/admin') ? ADMIN_TOKEN : null) {
  const headers = new Headers();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (body !== undefined) headers.set('Content-Type', 'application/json');
  const res = await worker.fetch(new Request(ORIGIN + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env);
  const text = res.status === 204 ? '' : await res.text();
  let json: any = text;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { res, json, text };
}

/** What Email Routing hands the email() handler. */
function incoming(raw: string, envelopeFrom: string) {
  const forwarded: string[] = [];
  const msg = {
    from: envelopeFrom,
    to: 'infolettre@lingeriechristine.ca',
    headers: new Headers(),
    raw: new Blob([raw.replace(/\n/g, '\r\n')]).stream(),
    rawSize: raw.length,
    forward: async (to: string) => void forwarded.push(to),
    setReject() {},
  };
  return { msg: msg as unknown as ForwardableEmailMessage, forwarded };
}

const QUESTION = `From: Julie Tremblay <julie@exemple.ca>
To: infolettre@lingeriechristine.ca
Subject: Question sur les maillots
Message-ID: <q1@exemple.ca>
Date: Mon, 21 Dec 2026 10:00:00 -0500
MIME-Version: 1.0
Content-Type: multipart/mixed; boundary="b1"

--b1
Content-Type: multipart/related; boundary="b2"

--b2
Content-Type: text/html; charset=utf-8

<p>Bonjour, avez-vous ce modèle en 36D ?</p><img src="cid:photo1"><script>alert(1)</script>
--b2
Content-Type: image/png
Content-ID: <photo1>
Content-Disposition: inline; filename="photo.png"
Content-Transfer-Encoding: base64

iVBORw0KGgo=
--b2--
--b1
Content-Type: application/pdf; name="facture.pdf"
Content-Disposition: attachment; filename="facture.pdf"
Content-Transfer-Encoding: base64

JVBERi0xLjQK
--b1--
`;

const inFuture = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

async function runCron() {
  const waits: Promise<unknown>[] = [];
  await worker.scheduled({} as ScheduledController, env, { waitUntil: (p: Promise<unknown>) => void waits.push(p) } as unknown as ExecutionContext);
  await Promise.all(waits);
}

describe('mailbox: receiving', () => {
  test('stores the message, its attachments and the original; one copy per Message-ID; nothing public', async () => {
    const { msg, forwarded } = incoming(QUESTION, 'julie@exemple.ca');
    await worker.email(msg, env);
    await worker.email(incoming(QUESTION, 'julie@exemple.ca').msg, env); // delivered twice
    assert.deepEqual(forwarded, []);

    const list = await call('GET', '/api/admin/inbox');
    assert.equal(list.res.status, 200, list.text);
    assert.equal(list.json.total, 1);
    const t = list.json.data[0];
    assert.equal(t.subject, 'Question sur les maillots');
    assert.equal(t.contact_email, 'julie@exemple.ca');
    assert.equal(t.contact_name, 'Julie Tremblay');
    assert.equal(t.unread, 1);
    assert.equal(t.has_attachments, 1);
    assert.match(t.snippet, /36D/);
    assert.equal(list.json.counts.unread, 1);

    const keys = [...fakes.MEDIA.objects.keys()];
    assert.equal(keys.length, 3); // .eml + 2 attachments
    assert.ok(keys.every((k) => k.startsWith('_mail/')));
    // The public media route never serves mailbox objects.
    assert.equal((await call('GET', `/media/${keys[0]}`)).res.status, 404);

    const thread = await call('GET', `/api/admin/inbox/threads/${t.id}`);
    const m = thread.json.messages[0];
    assert.equal(m.direction, 'in');
    assert.equal(m.attachments.length, 2);
    const photo = m.attachments.find((a: any) => a.filename === 'photo.png');
    const pdf = m.attachments.find((a: any) => a.filename === 'facture.pdf');
    assert.ok(m.html_body.includes(photo.url), 'cid: image points to the signed link');
    assert.equal(m.raw_key, undefined);
    assert.equal((await call('GET', '/api/admin/inbox/counts')).json.unread, 0, 'opening marks it read');

    // Signed links: images inline, everything else downloaded, sandboxed; tampering or expiry refused.
    const img = await worker.fetch(new Request(photo.url), env);
    assert.equal(img.status, 200);
    assert.equal(img.headers.get('Content-Type'), 'image/png');
    const file = await worker.fetch(new Request(pdf.url), env);
    assert.equal(file.headers.get('Content-Type'), 'application/octet-stream');
    assert.match(file.headers.get('Content-Disposition')!, /^attachment; filename\*=UTF-8''facture\.pdf/);
    assert.match(file.headers.get('Content-Security-Policy')!, /sandbox/);
    assert.equal((await worker.fetch(new Request(pdf.url.replace(/sig=./, 'sig=0')), env)).status, 404);
    assert.equal((await worker.fetch(new Request(pdf.url.replace(/\/a\/\d+/, `/a/${photo.id}`)), env)).status, 404);
    const raw = await worker.fetch(new Request(m.raw_url), env);
    assert.match(await raw.text(), /Subject: Question sur les maillots/);
  });

  test('a reply lands in the same conversation and brings it back from the archive', async () => {
    await worker.email(incoming(QUESTION, 'julie@exemple.ca').msg, env);
    const t = (await call('GET', '/api/admin/inbox')).json.data[0];
    assert.equal((await call('PUT', `/api/admin/inbox/threads/${t.id}`, { folder: 'archive' })).json.folder, 'archive');
    assert.equal((await call('GET', '/api/admin/inbox')).json.total, 0);

    const followUp = `From: julie@exemple.ca\nTo: infolettre@lingeriechristine.ca\nSubject: RE: Question sur les maillots\nMessage-ID: <q2@exemple.ca>\nIn-Reply-To: <q1@exemple.ca>\nContent-Type: text/plain; charset=utf-8\n\nEt en 38D ?\n`;
    await worker.email(incoming(followUp, 'julie@exemple.ca').msg, env);
    const list = await call('GET', '/api/admin/inbox');
    assert.equal(list.json.total, 1);
    assert.equal(list.json.data[0].id, t.id);
    assert.equal(list.json.data[0].message_count, 2);
  });

  test('"désabonner" in the subject unsubscribes the envelope sender; the message is kept; optional forward copy', async () => {
    env = makeEnv(MIGRATIONS, { ...SMTP, NEWSLETTER_FORWARD_TO: 'boutique@exemple.ca' }).env;
    await call('POST', '/api/admin/newsletter/subscribers', { email: 'e@exemple.ca' });
    const { msg, forwarded } = incoming(`From: E <e@exemple.ca>\nSubject: Me désabonner SVP\n\nMerci\n`, 'E@exemple.ca');
    await worker.email(msg, env);
    assert.equal((await call('GET', '/api/admin/newsletter/status')).json.counts.unsubscribed, 1);
    assert.deepEqual(forwarded, ['boutique@exemple.ca']);
    const list = await call('GET', '/api/admin/inbox');
    assert.equal(list.json.total, 1);
    assert.equal(list.json.data[0].unread, 0);
  });
});

describe('mailbox: writing', () => {
  test('reply now: threaded headers, quoted message, signature; then the customer answers into the same thread', async () => {
    await worker.email(incoming(QUESTION, 'julie@exemple.ca').msg, env);
    const t = (await call('GET', '/api/admin/inbox')).json.data[0];
    const r = await call('POST', `/api/admin/inbox/threads/${t.id}/reply`, { html: '<p>Oui, en boutique !</p><img src="/uploads/m.jpg">' });
    assert.equal(r.res.status, 201, r.text);
    assert.equal(outbox.length, 1);
    const mail = outbox[0]!;
    assert.equal(mail.to.email, 'julie@exemple.ca');
    assert.equal(mail.from.email, 'infolettre@lingeriechristine.ca');
    assert.equal(mail.subject, 'Re: Question sur les maillots');
    assert.equal(mail.headers!['In-Reply-To'], '<q1@exemple.ca>');
    assert.equal(mail.headers!['References'], '<q1@exemple.ca>');
    assert.match(mail.html, /src="https:\/\/lingeriechristine\.ca\/uploads\/m\.jpg"/);
    assert.match(mail.html, /a écrit/);
    assert.match(mail.text, /^> Bonjour, avez-vous ce modèle en 36D \?/m);
    assert.match(mail.text, /--\nLingerie & Maillots Christine/);
    const out = r.json.messages[1];
    assert.equal(out.status, 'sent');
    assert.match(out.message_id, /^<.+@lingeriechristine\.ca>$/);

    const answer = `From: julie@exemple.ca\nSubject: Re: Re: Question sur les maillots\nMessage-ID: <q3@exemple.ca>\nIn-Reply-To: ${out.message_id}\n\nSuper merci\n`;
    await worker.email(incoming(answer, 'julie@exemple.ca').msg, env);
    const thread = await call('GET', `/api/admin/inbox/threads/${t.id}`);
    assert.equal(thread.json.messages.length, 3);
  });

  test('a failed send is kept and can be retried', async () => {
    failFor.add('nouvelle@exemple.ca');
    const r = await call('POST', '/api/admin/inbox/compose', { to: 'nouvelle@exemple.ca', subject: 'Bonjour', html: '<p>Allo</p>' });
    assert.equal(r.res.status, 502);
    const list = await call('GET', '/api/admin/inbox?box=sent');
    assert.equal(list.json.data[0].has_failed, 1);
    assert.equal(list.json.counts.failed, 1);
    const thread = await call('GET', `/api/admin/inbox/threads/${list.json.data[0].id}`);
    const m = thread.json.messages[0];
    assert.equal(m.status, 'failed');
    assert.match(m.error, /550/);
    failFor.clear();
    assert.equal((await call('POST', `/api/admin/inbox/messages/${m.id}/send`)).res.status, 200);
    assert.equal(outbox.length, 1);
    assert.equal((await call('POST', `/api/admin/inbox/messages/${m.id}/send`)).res.status, 409);
  });

  test('scheduled message: waits, can be moved or cancelled, goes out with the cron trigger', async () => {
    const past = await call('POST', '/api/admin/inbox/compose', { to: 'a@exemple.ca', subject: 'Plus tard', html: '<p>x</p>', send_at: '2020-01-01T10:00:00Z' });
    assert.equal(past.res.status, 400);
    const noZone = await call('POST', '/api/admin/inbox/compose', { to: 'a@exemple.ca', subject: 'Plus tard', html: '<p>x</p>', send_at: '2030-01-01T10:00' });
    assert.equal(noZone.res.status, 400);

    const r = await call('POST', '/api/admin/inbox/compose', { to: 'a@exemple.ca', subject: 'Plus tard', html: '<p>Rappel</p>', send_at: inFuture(60) });
    assert.equal(r.res.status, 201, r.text);
    const m = r.json.messages[0];
    assert.equal(m.status, 'scheduled');
    assert.equal(outbox.length, 0);
    assert.equal((await call('GET', '/api/admin/inbox?box=scheduled')).json.total, 1);

    await runCron();
    assert.equal(outbox.length, 0, 'not due yet');

    // Due now (as if the time had come).
    fakes.DB.raw.prepare(`UPDATE mail_messages SET send_at = '2000-01-01T00:00:00.000Z' WHERE id = ?`).run(m.id);
    await runCron();
    assert.equal(outbox.length, 1);
    assert.equal(outbox[0]!.subject, 'Plus tard');
    assert.equal((await call('DELETE', `/api/admin/inbox/messages/${m.id}`)).res.status, 409, 'sent: no cancelling');

    const second = await call('POST', '/api/admin/inbox/compose', { to: 'b@exemple.ca', subject: 'Annulé', html: '<p>x</p>', send_at: inFuture(60) });
    const id2 = second.json.messages[0].id;
    const moved = await call('PUT', `/api/admin/inbox/messages/${id2}`, { send_at: inFuture(120) });
    assert.equal(moved.res.status, 200);
    assert.equal((await call('DELETE', `/api/admin/inbox/messages/${id2}`)).res.status, 204);
    assert.equal((await call('GET', `/api/admin/inbox/threads/${second.json.id}`)).res.status, 404, 'empty conversation removed');
  });

  test('trash, permanent delete only from the trash, R2 cleaned up', async () => {
    await worker.email(incoming(QUESTION, 'julie@exemple.ca').msg, env);
    const t = (await call('GET', '/api/admin/inbox')).json.data[0];
    assert.equal((await call('DELETE', `/api/admin/inbox/threads/${t.id}`)).res.status, 409);
    await call('PUT', `/api/admin/inbox/threads/${t.id}`, { folder: 'trash', read: false, starred: true });
    assert.equal((await call('GET', '/api/admin/inbox?box=trash')).json.total, 1);
    assert.equal((await call('PUT', `/api/admin/inbox/threads/${t.id}`, { folder: 'spam' })).res.status, 400);
    const emptied = await call('POST', '/api/admin/inbox/empty-trash');
    assert.equal(emptied.json.deleted, 1);
    assert.equal(fakes.MEDIA.objects.size, 0);
  });

  test('admin token required everywhere but signed file links', async () => {
    for (const [m, p] of [['GET', '/api/admin/inbox'], ['POST', '/api/admin/inbox/compose'], ['GET', '/api/admin/inbox/threads/1']] as const) {
      assert.equal((await call(m, p, undefined, null)).res.status, 401, p);
    }
    assert.equal((await call('GET', '/api/mail-files/a/1')).res.status, 404);
  });
});

describe('campaign scheduling and the cron trigger', () => {
  async function campaign() {
    for (const e of ['a@exemple.ca', 'b@exemple.ca']) await call('POST', '/api/admin/newsletter/subscribers', { email: e });
    return (await call('POST', '/api/admin/newsletter/campaigns', { subject: 'Nouveautés', body: '<p>Bonjour</p>' })).json.id;
  }

  test('a scheduled campaign stays an editable draft, then the cron trigger sends it', async () => {
    const id = await campaign();
    const s = await call('PUT', `/api/admin/newsletter/campaigns/${id}/schedule`, { at: inFuture(30) });
    assert.equal(s.res.status, 200, s.text);
    assert.ok(s.json.scheduled_at);
    assert.equal((await call('PUT', `/api/admin/newsletter/campaigns/${id}`, { subject: 'Nouveautés d’hiver', body: '<p>Bonjour</p>' })).res.status, 200);
    assert.ok((await call('GET', '/api/admin/newsletter/campaigns')).json.data[0].scheduled_at);

    await runCron();
    assert.equal(outbox.length, 0);
    fakes.DB.raw.prepare(`UPDATE newsletter_campaign_jobs SET scheduled_at = '2000-01-01T00:00:00.000Z'`).run();
    await runCron();
    assert.deepEqual(outbox.map((m) => m.to.email), ['a@exemple.ca', 'b@exemple.ca']);
    assert.equal(outbox[0]!.subject, 'Nouveautés d’hiver');
    const c = await call('GET', `/api/admin/newsletter/campaigns/${id}`);
    assert.equal(c.json.status, 'sent');
    assert.equal(c.json.scheduled_at, null);
  });

  test('cancel a schedule; refuse past dates and sent campaigns', async () => {
    const id = await campaign();
    await call('PUT', `/api/admin/newsletter/campaigns/${id}/schedule`, { at: inFuture(30) });
    assert.equal((await call('PUT', `/api/admin/newsletter/campaigns/${id}/schedule`, { at: null })).json.scheduled_at, null);
    assert.equal((await call('PUT', `/api/admin/newsletter/campaigns/${id}/schedule`, { at: '2001-01-01T00:00:00Z' })).res.status, 400);
    await runCron();
    assert.equal(outbox.length, 0, 'cancelled schedule does nothing');
    await call('POST', `/api/admin/newsletter/campaigns/${id}/send`);
    assert.equal((await call('PUT', `/api/admin/newsletter/campaigns/${id}/schedule`, { at: inFuture(30) })).res.status, 409);
  });

  test('one sender at a time: a second batch while the lock is held is told it is busy', async () => {
    const id = await campaign();
    await call('POST', `/api/admin/newsletter/campaigns/${id}/send`);
    fakes.DB.raw
      .prepare(`INSERT INTO newsletter_campaign_jobs (campaign_id, lock_until) VALUES (?, '2999-01-01T00:00:00.000Z') ON CONFLICT (campaign_id) DO UPDATE SET lock_until = excluded.lock_until`)
      .run(id);
    const b = await call('POST', `/api/admin/newsletter/campaigns/${id}/batch`);
    assert.deepEqual(b.json, { sent: 0, failed: 0, remaining: 2, busy: true });
    assert.equal(outbox.length, 0);
    // An expired lock (crashed sender) is taken over.
    fakes.DB.raw.prepare(`UPDATE newsletter_campaign_jobs SET lock_until = '2000-01-01T00:00:00.000Z'`).run();
    await runCron();
    assert.equal(outbox.length, 2);
  });
});

describe('Cloudflare Email Service transport', () => {
  test('used when no SMTP secrets are set; Message-ID left to the service; error codes explained', async () => {
    const sent: any[] = [];
    let fail: unknown = null;
    const EMAIL = {
      async send(m: any) {
        if (fail) throw fail;
        sent.push(m);
        return { messageId: 'abc123@lingeriechristine.ca' };
      },
    };
    env = makeEnv(MIGRATIONS, { EMAIL } as unknown as Partial<Env>).env;
    assert.equal((await call('GET', '/api/admin/newsletter/status')).json.mail_mode, 'cloudflare');

    const r = await call('POST', '/cms/api/newsletter/subscribe', { email: 'z@exemple.ca', name: 'Zoé', consent: true });
    assert.equal(r.res.status, 200, r.text);
    assert.deepEqual(sent[0].from, { email: 'infolettre@lingeriechristine.ca', name: 'Lingerie & Maillots Christine' });
    assert.deepEqual(sent[0].to, { email: 'z@exemple.ca', name: 'Zoé' });
    assert.ok(sent[0].text && sent[0].html);

    const c = await call('POST', '/api/admin/inbox/compose', { to: 'y@exemple.ca', subject: 'Allo', html: '<p>x</p>' });
    assert.equal(c.json.messages[0].message_id, '<abc123@lingeriechristine.ca>');
    assert.equal(sent[1].to, 'y@exemple.ca');

    fail = Object.assign(new Error('domain'), { code: 'E_SENDER_DOMAIN_NOT_AVAILABLE' });
    const bad = await call('POST', '/api/admin/inbox/compose', { to: 'y@exemple.ca', subject: 'Allo', html: '<p>x</p>' });
    assert.equal(bad.res.status, 502);
    assert.match(bad.json.error.message, /Email Sending.*E_SENDER_DOMAIN_NOT_AVAILABLE/);
  });

  test('nothing configured: sign-up closed, sending refused with 503', async () => {
    env = makeEnv(MIGRATIONS).env;
    const st = await call('GET', '/api/admin/newsletter/status');
    assert.equal(st.json.sending_configured, false);
    assert.equal(st.json.mail_mode, null);
    assert.equal((await call('POST', '/api/admin/inbox/compose', { to: 'y@exemple.ca', subject: 'Allo', html: '<p>x</p>' })).res.status, 503);
  });
});
