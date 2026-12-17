import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import worker from '../src/index';
import type { Env } from '../src/env';
import { transport } from '../src/content/newsletter';
import { buildMessage, type Mail } from '../src/newsletter/smtp';
import { ADMIN_TOKEN, makeEnv } from './fakes';

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');
const ORIGIN = 'https://cms.lingeriechristine.ca';
const SMTP = { SMTP_HOST: 'smtp.example.ca', SMTP_USER: 'u', SMTP_PASS: 'p' };

let env: Env;
let outbox: Mail[];
let failFor: Set<string>;
const realConnect = transport.connect;

beforeEach(() => {
  env = makeEnv(MIGRATIONS, SMTP).env;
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
    /* HTML page */
  }
  return { res, json, text };
}

const tokenFrom = (mail: Mail, kind: 'confirm' | 'unsubscribe') =>
  decodeURIComponent(new RegExp(`newsletter/${kind}\\?token=([\\w%-]+)`).exec(mail.html)![1]!);

describe('newsletter: public sign-up', () => {
  test('double opt-in: subscribe, confirmation email, confirm', async () => {
    const r = await call('POST', '/cms/api/newsletter/subscribe', { email: 'Marie@Exemple.ca', name: 'Marie', consent: true });
    assert.equal(r.res.status, 200, r.text);
    assert.equal(outbox.length, 1);
    const mail = outbox[0]!;
    assert.equal(mail.to.email, 'marie@exemple.ca');
    assert.equal(mail.from.email, 'infolettre@lingeriechristine.ca');
    assert.match(mail.html, /https:\/\/lingeriechristine\.ca\/cms\/api\/newsletter\/confirm\?token=/);
    assert.match(mail.text, /Saint-Jérôme/);

    let status = await call('GET', '/api/admin/newsletter/status');
    assert.equal(status.json.counts.pending, 1);

    const page = await call('GET', `/cms/api/newsletter/confirm?token=${encodeURIComponent(tokenFrom(mail, 'confirm'))}`);
    assert.equal(page.res.status, 200);
    assert.match(page.text, /Inscription confirmée/);
    status = await call('GET', '/api/admin/newsletter/status');
    assert.deepEqual(status.json.counts, { pending: 0, subscribed: 1, unsubscribed: 0, bounced: 0 });

    const again = await call('POST', '/api/newsletter/subscribe', { email: 'marie@exemple.ca', consent: true });
    assert.match(again.json.message, /déjà abonnée/);
    assert.equal(outbox.length, 1);
  });

  test('validation, consent, honeypot and resend cooldown', async () => {
    assert.equal((await call('POST', '/api/newsletter/subscribe', { email: 'pas-un-courriel', consent: true })).res.status, 400);
    const noConsent = await call('POST', '/api/newsletter/subscribe', { email: 'a@exemple.ca' });
    assert.equal(noConsent.res.status, 400);
    assert.equal(noConsent.json.error.details.field, 'consent');
    const bot = await call('POST', '/api/newsletter/subscribe', { email: 'bot@exemple.ca', consent: true, website: 'http://spam' });
    assert.equal(bot.res.status, 200);
    await call('POST', '/api/newsletter/subscribe', { email: 'b@exemple.ca', consent: true });
    await call('POST', '/api/newsletter/subscribe', { email: 'b@exemple.ca', consent: true });
    assert.deepEqual(outbox.map((m) => m.to.email), ['b@exemple.ca']);
  });

  test('plain HTML form post (no JavaScript) gets a page back', async () => {
    const post = (fields: Record<string, string>) =>
      worker.fetch(new Request(ORIGIN + '/cms/api/newsletter/subscribe', { method: 'POST', body: new URLSearchParams(fields) }), env);
    const ok = await post({ email: 'f@exemple.ca', name: 'F', consent: 'on' });
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get('Content-Type')!, /text\/html/);
    assert.match(await ok.text(), /Vérifiez votre boîte de réception/);
    const refused = await post({ email: 'g@exemple.ca' });
    assert.equal(refused.status, 400);
    assert.match(await refused.text(), /veuillez accepter/);
    assert.deepEqual(outbox.map((m) => m.to.email), ['f@exemple.ca']);
  });

  test('without SMTP settings, sign-up is refused and nothing is stored', async () => {
    env = makeEnv(MIGRATIONS).env;
    const r = await call('POST', '/api/newsletter/subscribe', { email: 'c@exemple.ca', consent: true });
    assert.equal(r.res.status, 503);
    assert.equal((await call('GET', '/api/admin/newsletter/status')).json.counts.pending, 0);
    assert.equal((await call('GET', '/api/admin/newsletter/status')).json.smtp_configured, false);
  });

  test('unsubscribe: GET asks, POST (one-click) unsubscribes', async () => {
    await call('POST', '/api/newsletter/subscribe', { email: 'd@exemple.ca', consent: true });
    const token = encodeURIComponent(tokenFrom(outbox[0]!, 'unsubscribe'));
    const ask = await call('GET', `/api/newsletter/unsubscribe?token=${token}`);
    assert.match(ask.text, /<form method="post">/);
    assert.equal((await call('GET', '/api/admin/newsletter/status')).json.counts.unsubscribed, 0);
    const done = await call('POST', `/api/newsletter/unsubscribe?token=${token}`);
    assert.match(done.text, /Désabonnement effectué/);
    assert.equal((await call('GET', '/api/admin/newsletter/status')).json.counts.unsubscribed, 1);
    assert.equal((await call('GET', '/api/newsletter/unsubscribe?token=nope')).res.status, 404);
  });
});

describe('newsletter: admin', () => {
  test('requires the admin token', async () => {
    assert.equal((await call('GET', '/api/admin/newsletter/subscribers', undefined, null)).res.status, 401);
  });

  test('subscriber CRUD, search, import', async () => {
    const created = await call('POST', '/api/admin/newsletter/subscribers', { email: 'julie@exemple.ca', name: 'Julie' });
    assert.equal(created.res.status, 201);
    assert.equal(created.json.status, 'subscribed');
    assert.equal((await call('POST', '/api/admin/newsletter/subscribers', { email: 'JULIE@exemple.ca' })).res.status, 409);

    const imp = await call('POST', '/api/admin/newsletter/import', { csv: 'courriel,nom\na@exemple.ca, Anne\nb@exemple.ca;B\nnot-an-email\njulie@exemple.ca' });
    assert.deepEqual(imp.json, { imported: 2, duplicates: 1, invalid: 1 });

    const list = await call('GET', '/api/admin/newsletter/subscribers?q=anne');
    assert.equal(list.json.total, 1);
    const anne = list.json.data[0];
    assert.equal(anne.email, 'a@exemple.ca');

    const upd = await call('PUT', `/api/admin/newsletter/subscribers/${anne.id}`, { status: 'unsubscribed', name: 'Anne T.' });
    assert.equal(upd.json.status, 'unsubscribed');
    assert.equal((await call('PUT', `/api/admin/newsletter/subscribers/${anne.id}`, { email: 'julie@exemple.ca' })).res.status, 409);
    assert.equal((await call('PUT', `/api/admin/newsletter/subscribers/${anne.id}`, { color: 'red' })).res.status, 400);
    assert.equal((await call('DELETE', `/api/admin/newsletter/subscribers/${anne.id}`)).res.status, 204);
    assert.equal((await call('DELETE', `/api/admin/newsletter/subscribers/${anne.id}`)).res.status, 404);
    assert.equal((await call('GET', '/api/admin/newsletter/subscribers?status=subscribed')).json.total, 2);
  });

  test('campaign: draft, test send, batched send with unsubscribe headers, locked once sent', async () => {
    for (const e of ['a@exemple.ca', 'b@exemple.ca', 'c@exemple.ca']) await call('POST', '/api/admin/newsletter/subscribers', { email: e });
    await call('POST', '/api/admin/newsletter/subscribers', { email: 'gone@exemple.ca', status: 'unsubscribed' });
    failFor.add('c@exemple.ca');

    const c = await call('POST', '/api/admin/newsletter/campaigns', { subject: 'Soldes d’hiver', body: '<p>-20 %</p><img src="/uploads/x.jpg"><img src="https://cms.lingeriechristine.ca/media/2026/y.jpg"><img src="https://lingerie-cms.scrov.app/media/2026/z.jpg">' });
    assert.equal(c.res.status, 201);
    const id = c.json.id;

    const t = await call('POST', `/api/admin/newsletter/campaigns/${id}/test`, { to: 'moi@exemple.ca' });
    assert.equal(t.res.status, 200);
    assert.equal(outbox[0]!.subject, '[TEST] Soldes d’hiver');
    assert.match(outbox[0]!.html, /src="https:\/\/lingeriechristine\.ca\/uploads\/x\.jpg"/);
    assert.match(outbox[0]!.html, /src="https:\/\/lingeriechristine\.ca\/cms\/media\/2026\/y\.jpg"/);
    assert.match(outbox[0]!.html, /src="https:\/\/lingeriechristine\.ca\/cms\/media\/2026\/z\.jpg"/);

    const start = await call('POST', `/api/admin/newsletter/campaigns/${id}/send`);
    assert.equal(start.json.recipients, 3);
    const batch = await call('POST', `/api/admin/newsletter/campaigns/${id}/batch`);
    assert.deepEqual(batch.json, { sent: 2, failed: 1, remaining: 0 });
    const sent = outbox.slice(1);
    assert.deepEqual(sent.map((m) => m.to.email), ['a@exemple.ca', 'b@exemple.ca']);
    assert.match(sent[0]!.headers!['List-Unsubscribe']!, /^<https:\/\/lingeriechristine\.ca\/cms\/api\/newsletter\/unsubscribe\?token=/);
    assert.equal(sent[0]!.headers!['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');

    const list = await call('GET', '/api/admin/newsletter/campaigns');
    assert.deepEqual([list.json.data[0].status, list.json.data[0].sent, list.json.data[0].failed], ['sent', 2, 1]);
    assert.equal((await call('PUT', `/api/admin/newsletter/campaigns/${id}`, { subject: 'x', body: '' })).res.status, 409);
    assert.equal((await call('POST', `/api/admin/newsletter/campaigns/${id}/send`)).res.status, 409);
  });
});

describe('newsletter: inbound email', () => {
  test('unsubscribe requests by email, everything else forwarded', async () => {
    env = makeEnv(MIGRATIONS, { ...SMTP, NEWSLETTER_FORWARD_TO: 'boutique@exemple.ca' }).env;
    await call('POST', '/api/admin/newsletter/subscribers', { email: 'e@exemple.ca' });
    const forwarded: string[] = [];
    const msg = (from: string, subject: string) =>
      ({ from, to: 'infolettre@lingeriechristine.ca', headers: new Headers({ subject }), forward: async (to: string) => forwarded.push(to), setReject() {} }) as any;
    await worker.email(msg('E@exemple.ca', 'Me désabonner SVP'), env);
    assert.equal((await call('GET', '/api/admin/newsletter/status')).json.counts.unsubscribed, 1);
    await worker.email(msg('x@exemple.ca', 'Question sur une commande'), env);
    assert.deepEqual(forwarded, ['boutique@exemple.ca']);
  });
});

describe('smtp message', () => {
  test('MIME structure, encoded headers, no header injection', () => {
    const raw = buildMessage(
      { from: { email: 'infolettre@lingeriechristine.ca', name: 'Lingerie & Maillots Christine' }, to: { email: 'a@exemple.ca' }, subject: 'Été 2027', html: '<p>Bonjour</p>', text: 'Bonjour' },
      'lingeriechristine.ca',
    );
    assert.match(raw, /^From: "Lingerie & Maillots Christine" <infolettre@lingeriechristine\.ca>\r$/m);
    assert.match(buildMessage({ from: { email: 'a@b.ca', name: 'Équipe' }, to: { email: 'c@d.ca' }, subject: 's', html: '', text: '' }, 'b.ca'), /^From: =\?UTF-8\?B\?/m);
    assert.match(raw, /^Subject: =\?UTF-8\?B\?/m);
    assert.match(raw, /Content-Type: multipart\/alternative; boundary="=_/);
    assert.match(raw, /Message-ID: <[\w-]+@lingeriechristine\.ca>/);
    const sneaky = buildMessage({ from: { email: 'a@b.ca' }, to: { email: 'c@d.ca' }, subject: 'x\r\nBcc: e@f.ca', html: '', text: '' }, 'b.ca');
    assert.doesNotMatch(sneaky, /^Bcc:/m);
    assert.throws(() => buildMessage({ from: { email: 'a@b.ca' }, to: { email: 'c@d.ca>\r\nBcc: <e@f.ca' }, subject: 's', html: '', text: '' }, 'b.ca'));
  });
});
