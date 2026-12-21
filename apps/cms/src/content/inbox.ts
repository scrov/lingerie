// Mailbox of the newsletter address (infolettre@…): mail received through Email Routing is stored here, grouped in
// conversations, and answered from the admin, now or at a scheduled time (sent by the cron trigger).
//
// Storage: D1 holds threads, messages and attachment metadata; R2 (the media bucket) holds the original .eml and the
// attachments under "_mail/…". Keys starting with "_" are never served by the public /media/ route.
import PostalMime, { type Address as ParsedAddress, type Email as ParsedEmail } from 'postal-mime';
import type { Env } from '../env';
import { HttpError, badRequest, notFound } from '../http';
import { NOW_SQL } from '../db';
import { has, idParam, oneOf, onlyKeys, str } from '../validate';
import { escapeHtml, htmlToText, mailMode, openMailer, senderAddress } from '../mail/transport';
import { UNSUBSCRIBE_SUBJECT, absolutize, brand, futureDate, unsubscribeAddress } from './newsletter';

const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const FOLDERS = ['inbox', 'archive', 'trash'] as const;
const BOXES = ['inbox', 'unread', 'scheduled', 'sent', 'archive', 'trash'] as const;
const PAGE = 50;
/** D1 rows are limited to 2 MB: longer bodies are cut (the original stays in R2). */
const MAX_HTML = 900_000;
const MAX_TEXT = 300_000;
const MAX_ATTACHMENTS = 50;
/** Signed links to attachments (images in a message, downloads) stay valid this long. */
const LINK_SECONDS = 4 * 3600;
/** Images an attachment link may show inline; anything else is always downloaded. */
const INLINE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif']);

// ---------- schema ----------

// Same statements as migrations/0006_mailbox.sql (created on first use, see newsletter.ts).
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS mail_threads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    subject TEXT NOT NULL DEFAULT '',
    contact_email TEXT NOT NULL COLLATE NOCASE,
    contact_name TEXT NOT NULL DEFAULT '',
    folder TEXT NOT NULL DEFAULT 'inbox' CHECK (folder IN ('inbox', 'archive', 'trash')),
    starred INTEGER NOT NULL DEFAULT 0 CHECK (starred IN (0, 1)),
    last_message_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')))`,
  `CREATE INDEX IF NOT EXISTS mail_threads_folder ON mail_threads (folder, last_message_at)`,
  `CREATE INDEX IF NOT EXISTS mail_threads_contact ON mail_threads (contact_email, last_message_at)`,
  `CREATE TABLE IF NOT EXISTS mail_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id INTEGER NOT NULL REFERENCES mail_threads (id) ON DELETE CASCADE,
    direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
    status TEXT NOT NULL CHECK (status IN ('received', 'scheduled', 'sending', 'sent', 'failed')),
    message_id TEXT,
    in_reply_to TEXT,
    refs TEXT NOT NULL DEFAULT '',
    from_email TEXT NOT NULL,
    from_name TEXT NOT NULL DEFAULT '',
    reply_to TEXT NOT NULL DEFAULT '',
    to_email TEXT NOT NULL,
    to_name TEXT NOT NULL DEFAULT '',
    cc TEXT NOT NULL DEFAULT '',
    subject TEXT NOT NULL DEFAULT '',
    text_body TEXT NOT NULL DEFAULT '',
    html_body TEXT NOT NULL DEFAULT '',
    snippet TEXT NOT NULL DEFAULT '',
    raw_key TEXT,
    size INTEGER NOT NULL DEFAULT 0,
    is_read INTEGER NOT NULL DEFAULT 0 CHECK (is_read IN (0, 1)),
    send_at TEXT,
    sent_at TEXT,
    error TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')))`,
  `CREATE INDEX IF NOT EXISTS mail_messages_thread ON mail_messages (thread_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS mail_messages_message_id ON mail_messages (message_id)`,
  `CREATE INDEX IF NOT EXISTS mail_messages_due ON mail_messages (status, send_at)`,
  `CREATE TABLE IF NOT EXISTS mail_attachments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id INTEGER NOT NULL REFERENCES mail_messages (id) ON DELETE CASCADE,
    filename TEXT NOT NULL,
    content_type TEXT NOT NULL,
    size INTEGER NOT NULL,
    content_id TEXT,
    inline INTEGER NOT NULL DEFAULT 0 CHECK (inline IN (0, 1)),
    r2_key TEXT NOT NULL UNIQUE)`,
  `CREATE INDEX IF NOT EXISTS mail_attachments_message ON mail_attachments (message_id)`,
];

let schemaReady: Promise<void> | undefined;
export function ensureMailSchema(db: D1Database): Promise<void> {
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

interface ThreadRow {
  id: number;
  subject: string;
  contact_email: string;
  contact_name: string;
  folder: string;
  starred: number;
  last_message_at: string;
}

interface MessageRow {
  id: number;
  thread_id: number;
  direction: 'in' | 'out';
  status: string;
  message_id: string | null;
  in_reply_to: string | null;
  refs: string;
  from_email: string;
  from_name: string;
  reply_to: string;
  to_email: string;
  to_name: string;
  cc: string;
  subject: string;
  text_body: string;
  html_body: string;
  snippet: string;
  raw_key: string | null;
  size: number;
  is_read: number;
  send_at: string | null;
  sent_at: string | null;
  error: string | null;
  created_at: string;
}

interface AttachmentRow {
  id: number;
  message_id: number;
  filename: string;
  content_type: string;
  size: number;
  content_id: string | null;
  inline: number;
  r2_key: string;
}

const mailbox = (a: ParsedAddress | undefined): { address: string; name: string } | null => {
  if (!a) return null;
  if (a.address) return { address: a.address.toLowerCase(), name: a.name || '' };
  const first = a.group?.[0];
  return first ? { address: first.address.toLowerCase(), name: first.name || '' } : null;
};

/** "<a@b> <c@d>" → ["<a@b>", "<c@d>"] (the last 20, enough to find the conversation). */
const messageIds = (...values: (string | null | undefined)[]) =>
  [...new Set(values.flatMap((v) => (v ?? '').match(/<[^<>\s]+>/g) ?? []))].slice(-20);

const REPLY_PREFIX = /^\s*((re|fwd?|tr|réf|ref|rép|rep)\s*(\[\d+\])?\s*:\s*)+/i;
const baseSubject = (s: string) => s.replace(REPLY_PREFIX, '').trim();

const snippetOf = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, 200);

function r2Key(suffix: string): string {
  const now = new Date();
  return `_mail/${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${crypto.randomUUID()}${suffix}`;
}

function bytesOf(content: ArrayBuffer | Uint8Array | string): Uint8Array {
  if (typeof content === 'string') return new TextEncoder().encode(content);
  return content instanceof Uint8Array ? content : new Uint8Array(content);
}

function addressField(body: Record<string, unknown>, key: string): string {
  const e = str(body, key, { min: 1, max: 254 }).toLowerCase();
  if (!EMAIL_RE.test(e)) throw badRequest(`${key} : adresse courriel invalide`, { field: key });
  return e;
}

// ---------- signed links ----------

async function hmacKey(env: Env): Promise<CryptoKey> {
  if (!env.ADMIN_TOKEN) throw new HttpError(503, 'not_configured', 'ADMIN_TOKEN n’est pas configuré');
  return crypto.subtle.importKey('raw', new TextEncoder().encode(`mail-files:${env.ADMIN_TOKEN}`), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
    'verify',
  ]);
}

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

/**
 * Attachment and original-message links carry an expiring signature instead of the admin token, so an <img> in a
 * message (shown in a sandboxed frame) or a plain download link can load them.
 */
async function signedUrl(env: Env, origin: string, kind: 'a' | 'm', id: number): Promise<string> {
  const exp = Math.floor(Date.now() / 1000) + LINK_SECONDS;
  const sig = hex(await crypto.subtle.sign('HMAC', await hmacKey(env), new TextEncoder().encode(`${kind}:${id}:${exp}`)));
  return `${origin}/api/mail-files/${kind}/${id}?exp=${exp}&sig=${sig}`;
}

export async function serveMailFile(env: Env, kind: string | undefined, rawId: string | undefined, url: URL): Promise<Response> {
  const id = idParam(rawId);
  const exp = Number(url.searchParams.get('exp'));
  const sig = url.searchParams.get('sig') ?? '';
  if ((kind !== 'a' && kind !== 'm') || !/^[0-9a-f]{64}$/.test(sig) || !Number.isInteger(exp)) throw notFound('Fichier');
  if (exp < Date.now() / 1000) throw new HttpError(410, 'expired', 'Ce lien a expiré : rouvrez le message dans l’administration');
  const bytes = new Uint8Array(sig.match(/../g)!.map((b) => parseInt(b, 16)));
  const ok = await crypto.subtle.verify('HMAC', await hmacKey(env), bytes, new TextEncoder().encode(`${kind}:${id}:${exp}`));
  if (!ok) throw notFound('Fichier');

  await ensureMailSchema(env.DB);
  let key: string | null;
  let filename: string;
  let type: string;
  if (kind === 'a') {
    const a = await env.DB.prepare('SELECT * FROM mail_attachments WHERE id = ?').bind(id).first<AttachmentRow>();
    if (!a) throw notFound('Fichier');
    key = a.r2_key;
    filename = a.filename;
    type = a.content_type.toLowerCase();
  } else {
    const m = await env.DB.prepare('SELECT raw_key FROM mail_messages WHERE id = ?').bind(id).first<{ raw_key: string | null }>();
    key = m?.raw_key ?? null;
    filename = `message-${id}.eml`;
    type = 'message/rfc822';
  }
  const obj = key ? await env.MEDIA.get(key) : null;
  if (!obj || !('body' in obj) || !obj.body) throw notFound('Fichier');
  const inline = INLINE_TYPES.has(type);
  return new Response(obj.body, {
    headers: {
      'Content-Type': inline ? type : 'application/octet-stream',
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(filename)}`,
      'Content-Length': String(obj.size),
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    },
  });
}

// ---------- receiving ----------

/** Email Routing hands mail for infolettre@ to the Worker's email() handler, which calls this. */
export async function inboundEmail(message: ForwardableEmailMessage, env: Env): Promise<void> {
  const raw = new Uint8Array(await new Response(message.raw).arrayBuffer());
  const parsed = await PostalMime.parse(raw, { attachmentEncoding: 'arraybuffer' });
  // Unsubscribing by email keeps working. The envelope sender is the address the mail server vouched for.
  const unsubscribed = UNSUBSCRIBE_SUBJECT.test(parsed.subject ?? '') ? await unsubscribeAddress(env, message.from) : false;
  await storeInbound(env, raw, parsed, { envelopeFrom: message.from, to: message.to, unsubscribed });
  if (env.NEWSLETTER_FORWARD_TO) {
    await message.forward(env.NEWSLETTER_FORWARD_TO).catch((err: unknown) =>
      console.error(JSON.stringify({ msg: 'mail_forward_failed', error: String(err) })),
    );
  }
}

export async function storeInbound(
  env: Env,
  raw: Uint8Array,
  parsed: ParsedEmail,
  envelope: { envelopeFrom: string; to: string; unsubscribed?: boolean },
): Promise<number> {
  await ensureMailSchema(env.DB);
  const db = env.DB;
  const messageId = messageIds(parsed.messageId)[0] ?? null;
  if (messageId) {
    // Email Routing may deliver the same message twice; keep one copy.
    const dup = await db.prepare(`SELECT id FROM mail_messages WHERE message_id = ? AND direction = 'in'`).bind(messageId).first<{ id: number }>();
    if (dup) return dup.id;
  }
  const from = mailbox(parsed.from) ?? { address: envelope.envelopeFrom.toLowerCase(), name: '' };
  const replyTo = mailbox(parsed.replyTo?.[0])?.address ?? '';
  const cc = (parsed.cc ?? []).map(mailbox).filter(Boolean).map((a) => a!.address).join(', ');
  const subject = (parsed.subject ?? '').trim().slice(0, 998);
  const refs = messageIds(parsed.references, parsed.inReplyTo);
  const html = (parsed.html ?? '').slice(0, MAX_HTML);
  const text = (parsed.text ?? '').trim() ? (parsed.text ?? '').slice(0, MAX_TEXT) : htmlToText(html).slice(0, MAX_TEXT);

  // The conversation: a message it answers, else (for "Re:" subjects) a recent one with the same person and subject.
  let threadId: number | null = null;
  if (refs.length) {
    const hit = await db
      .prepare(`SELECT thread_id FROM mail_messages WHERE message_id IN (${refs.map(() => '?').join(', ')}) ORDER BY id DESC LIMIT 1`)
      .bind(...refs)
      .first<{ thread_id: number }>();
    threadId = hit?.thread_id ?? null;
  }
  if (!threadId && REPLY_PREFIX.test(subject)) {
    const hit = await db
      .prepare(
        `SELECT id FROM mail_threads WHERE contact_email = ? AND lower(subject) = lower(?) AND folder <> 'trash'
         AND last_message_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days') ORDER BY last_message_at DESC LIMIT 1`,
      )
      .bind(replyTo || from.address, baseSubject(subject))
      .first<{ id: number }>();
    threadId = hit?.id ?? null;
  }
  if (threadId) {
    // A new message brings an archived conversation back to the inbox.
    await db
      .prepare(`UPDATE mail_threads SET folder = CASE WHEN folder = 'archive' THEN 'inbox' ELSE folder END, last_message_at = ${NOW_SQL}, updated_at = ${NOW_SQL} WHERE id = ?`)
      .bind(threadId)
      .run();
  } else {
    const t = await db
      .prepare('INSERT INTO mail_threads (subject, contact_email, contact_name) VALUES (?, ?, ?) RETURNING id')
      .bind(baseSubject(subject).slice(0, 300) || '(sans objet)', replyTo || from.address, from.name.slice(0, 200))
      .first<{ id: number }>();
    threadId = t!.id;
  }

  const rawKey = r2Key('.eml');
  await env.MEDIA.put(rawKey, raw, { httpMetadata: { contentType: 'message/rfc822' } });
  const row = await db
    .prepare(
      `INSERT INTO mail_messages (thread_id, direction, status, message_id, in_reply_to, refs, from_email, from_name, reply_to, to_email,
         cc, subject, text_body, html_body, snippet, raw_key, size, is_read)
       VALUES (?, 'in', 'received', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .bind(
      threadId,
      messageId,
      messageIds(parsed.inReplyTo)[0] ?? null,
      refs.join(' '),
      from.address,
      from.name.slice(0, 200),
      replyTo,
      envelope.to.toLowerCase(),
      cc.slice(0, 2000),
      subject,
      text,
      html,
      snippetOf(text) || (envelope.unsubscribed ? 'Désabonnement' : ''),
      rawKey,
      raw.byteLength,
      envelope.unsubscribed ? 1 : 0,
    )
    .first<{ id: number }>();
  const id = row!.id;

  for (const [i, a] of parsed.attachments.slice(0, MAX_ATTACHMENTS).entries()) {
    const bytes = bytesOf(a.content);
    const key = r2Key(`-${i}`);
    const type = (a.mimeType || 'application/octet-stream').toLowerCase().slice(0, 100);
    await env.MEDIA.put(key, bytes, { httpMetadata: { contentType: type } });
    await db
      .prepare('INSERT INTO mail_attachments (message_id, filename, content_type, size, content_id, inline, r2_key) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(
        id,
        (a.filename || `piece-jointe-${i + 1}`).replace(/[\r\n"\\/]/g, '_').slice(0, 200),
        type,
        bytes.byteLength,
        a.contentId ? a.contentId.replace(/^<|>$/g, '').slice(0, 300) : null,
        a.disposition === 'inline' && a.contentId ? 1 : 0,
        key,
      )
      .run();
  }
  return id;
}

// ---------- admin: reading ----------

export async function counts(env: Env): Promise<Record<string, number>> {
  await ensureMailSchema(env.DB);
  const r = await env.DB.prepare(
    `SELECT
       (SELECT COUNT(DISTINCT m.thread_id) FROM mail_messages m JOIN mail_threads t ON t.id = m.thread_id
          WHERE t.folder = 'inbox' AND m.direction = 'in' AND m.is_read = 0) AS unread,
       (SELECT COUNT(*) FROM mail_messages WHERE status = 'scheduled') AS scheduled,
       (SELECT COUNT(*) FROM mail_messages WHERE status = 'failed') AS failed`,
  ).first<Record<string, number>>();
  return r ?? { unread: 0, scheduled: 0, failed: 0 };
}

export async function listThreads(env: Env, url: URL): Promise<Record<string, unknown>> {
  await ensureMailSchema(env.DB);
  const box = (BOXES as readonly string[]).includes(url.searchParams.get('box') ?? '') ? url.searchParams.get('box')! : 'inbox';
  const q = (url.searchParams.get('q') ?? '').trim().slice(0, 200);
  const offset = Math.max(Number(url.searchParams.get('offset')) || 0, 0);
  const where: string[] = [];
  const args: unknown[] = [];
  switch (box) {
    case 'inbox':
    case 'archive':
    case 'trash':
      where.push('t.folder = ?');
      args.push(box);
      break;
    case 'unread':
      where.push(`t.folder = 'inbox' AND EXISTS (SELECT 1 FROM mail_messages m WHERE m.thread_id = t.id AND m.direction = 'in' AND m.is_read = 0)`);
      break;
    case 'scheduled':
      where.push(`EXISTS (SELECT 1 FROM mail_messages m WHERE m.thread_id = t.id AND m.status = 'scheduled')`);
      break;
    case 'sent':
      where.push(`t.folder <> 'trash' AND EXISTS (SELECT 1 FROM mail_messages m WHERE m.thread_id = t.id AND m.direction = 'out')`);
      break;
  }
  if (q) {
    const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
    where.push(
      `(t.subject LIKE ? ESCAPE '\\' OR t.contact_email LIKE ? ESCAPE '\\' OR t.contact_name LIKE ? ESCAPE '\\'
        OR EXISTS (SELECT 1 FROM mail_messages m WHERE m.thread_id = t.id AND m.text_body LIKE ? ESCAPE '\\'))`,
    );
    args.push(like, like, like, like);
  }
  const clause = `WHERE ${where.join(' AND ')}`;
  const [rows, total] = await Promise.all([
    env.DB.prepare(
      `SELECT t.id, t.subject, t.contact_email, t.contact_name, t.folder, t.starred, t.last_message_at,
         (SELECT COUNT(*) FROM mail_messages m WHERE m.thread_id = t.id) AS message_count,
         (SELECT COUNT(*) FROM mail_messages m WHERE m.thread_id = t.id AND m.direction = 'in' AND m.is_read = 0) AS unread,
         (SELECT m.snippet FROM mail_messages m WHERE m.thread_id = t.id ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS snippet,
         (SELECT m.direction FROM mail_messages m WHERE m.thread_id = t.id ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS last_direction,
         (SELECT MIN(m.send_at) FROM mail_messages m WHERE m.thread_id = t.id AND m.status = 'scheduled') AS next_send_at,
         EXISTS (SELECT 1 FROM mail_messages m WHERE m.thread_id = t.id AND m.status = 'failed') AS has_failed,
         EXISTS (SELECT 1 FROM mail_attachments a JOIN mail_messages m ON m.id = a.message_id WHERE m.thread_id = t.id AND a.inline = 0) AS has_attachments
       FROM mail_threads t ${clause} ORDER BY t.last_message_at DESC, t.id DESC LIMIT ? OFFSET ?`,
    )
      .bind(...args, PAGE, offset)
      .all(),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM mail_threads t ${clause}`).bind(...args).first<{ n: number }>(),
  ]);
  return { data: rows.results, total: total?.n ?? 0, page: PAGE, counts: await counts(env) };
}

async function threadRow(env: Env, id: number): Promise<ThreadRow> {
  const t = await env.DB.prepare('SELECT * FROM mail_threads WHERE id = ?').bind(id).first<ThreadRow>();
  if (!t) throw notFound('Conversation');
  return t;
}

/** The conversation with every message; opening it marks received messages as read. */
export async function getThread(env: Env, rawId: string | undefined, origin: string): Promise<Record<string, unknown>> {
  await ensureMailSchema(env.DB);
  const id = idParam(rawId);
  const thread = await threadRow(env, id);
  await env.DB.prepare(`UPDATE mail_messages SET is_read = 1 WHERE thread_id = ? AND direction = 'in' AND is_read = 0`).bind(id).run();
  const { results: messages } = await env.DB.prepare('SELECT * FROM mail_messages WHERE thread_id = ? ORDER BY created_at, id').bind(id).all<MessageRow>();
  const { results: files } = await env.DB.prepare(
    'SELECT a.* FROM mail_attachments a JOIN mail_messages m ON m.id = a.message_id WHERE m.thread_id = ? ORDER BY a.id',
  )
    .bind(id)
    .all<AttachmentRow>();
  const out = [];
  for (const m of messages) {
    const attachments = [];
    let html = m.html_body;
    for (const a of files.filter((f) => f.message_id === m.id)) {
      const url = await signedUrl(env, origin, 'a', a.id);
      if (a.content_id) html = html.split(`cid:${a.content_id}`).join(url);
      attachments.push({ id: a.id, filename: a.filename, content_type: a.content_type, size: a.size, inline: Boolean(a.inline), url });
    }
    const { raw_key, ...rest } = m;
    out.push({ ...rest, html_body: html, attachments, raw_url: raw_key ? await signedUrl(env, origin, 'm', m.id) : null });
  }
  return { ...thread, messages: out };
}

// ---------- admin: organizing ----------

export async function updateThread(env: Env, rawId: string | undefined, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  await ensureMailSchema(env.DB);
  const id = idParam(rawId);
  onlyKeys(body, ['folder', 'starred', 'read']);
  await threadRow(env, id);
  const stmts: D1PreparedStatement[] = [];
  if (has(body, 'folder')) {
    stmts.push(env.DB.prepare(`UPDATE mail_threads SET folder = ?, updated_at = ${NOW_SQL} WHERE id = ?`).bind(oneOf(body, 'folder', FOLDERS), id));
  }
  if (has(body, 'starred')) {
    if (typeof body['starred'] !== 'boolean') throw badRequest('starred : vrai ou faux', { field: 'starred' });
    stmts.push(env.DB.prepare(`UPDATE mail_threads SET starred = ?, updated_at = ${NOW_SQL} WHERE id = ?`).bind(body['starred'] ? 1 : 0, id));
  }
  if (has(body, 'read')) {
    if (typeof body['read'] !== 'boolean') throw badRequest('read : vrai ou faux', { field: 'read' });
    // "Unread" flags the latest received message only, like a mail client.
    stmts.push(
      body['read']
        ? env.DB.prepare(`UPDATE mail_messages SET is_read = 1 WHERE thread_id = ? AND direction = 'in'`).bind(id)
        : env.DB.prepare(
            `UPDATE mail_messages SET is_read = 0 WHERE id = (SELECT id FROM mail_messages WHERE thread_id = ? AND direction = 'in' ORDER BY created_at DESC, id DESC LIMIT 1)`,
          ).bind(id),
    );
  }
  if (!stmts.length) throw badRequest('Rien à mettre à jour');
  await env.DB.batch(stmts);
  return { ...(await threadRow(env, id)) };
}

async function removeThreads(env: Env, ids: number[]): Promise<number> {
  if (!ids.length) return 0;
  const marks = ids.map(() => '?').join(', ');
  const { results: keys } = await env.DB.prepare(
    `SELECT raw_key AS k FROM mail_messages WHERE thread_id IN (${marks}) AND raw_key IS NOT NULL
     UNION ALL SELECT a.r2_key FROM mail_attachments a JOIN mail_messages m ON m.id = a.message_id WHERE m.thread_id IN (${marks})`,
  )
    .bind(...ids, ...ids)
    .all<{ k: string }>();
  await env.DB.prepare(`DELETE FROM mail_threads WHERE id IN (${marks})`).bind(...ids).run();
  for (const { k } of keys) {
    await env.MEDIA.delete(k).catch((err: unknown) => console.error(JSON.stringify({ msg: 'orphaned_r2_object', key: k, error: String(err) })));
  }
  return ids.length;
}

/** Deletes for good: only conversations already in the trash. */
export async function deleteThread(env: Env, rawId: string | undefined): Promise<void> {
  await ensureMailSchema(env.DB);
  const t = await threadRow(env, idParam(rawId));
  if (t.folder !== 'trash') throw new HttpError(409, 'not_in_trash', 'Mettez d’abord la conversation à la corbeille');
  await removeThreads(env, [t.id]);
}

export async function emptyTrash(env: Env): Promise<{ deleted: number }> {
  await ensureMailSchema(env.DB);
  const { results } = await env.DB.prepare(`SELECT id FROM mail_threads WHERE folder = 'trash' LIMIT 500`).all<{ id: number }>();
  return { deleted: await removeThreads(env, results.map((r) => r.id)) };
}

// ---------- admin: writing ----------

function quote(m: MessageRow): { html: string; text: string } {
  const when = new Intl.DateTimeFormat('fr-CA', { dateStyle: 'long', timeStyle: 'short', timeZone: 'America/Toronto' }).format(new Date(m.created_at));
  const who = m.from_name ? `${m.from_name} <${m.from_email}>` : m.from_email;
  const body = m.text_body.slice(0, 20_000);
  return {
    html: `<p style="margin:24px 0 6px;color:#6d6a73;font-size:13px">Le ${escapeHtml(when)}, ${escapeHtml(who)} a écrit&nbsp;:</p>
<blockquote style="margin:0;padding-left:12px;border-left:3px solid #ddd;color:#555">${escapeHtml(body).replace(/\n/g, '<br>')}</blockquote>`,
    text: `\n\nLe ${when}, ${who} a écrit :\n${body.split('\n').map((l) => `> ${l}`).join('\n')}`,
  };
}

/** Body written in the admin, signed with the shop's name and address, plus the quoted message for a reply. */
async function compose(env: Env, origin: string, bodyHtml: string, quoted: MessageRow | null) {
  const b = await brand(env, origin);
  const body = absolutize(bodyHtml, b);
  const signature = [b.siteName, b.address, b.siteUrl.replace(/^https?:\/\//, '')].filter(Boolean);
  const q = quoted ? quote(quoted) : null;
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.6;color:#1d2233">${body}
<p style="margin-top:20px;color:#6d6a73;font-size:13px">--<br>${signature.map(escapeHtml).join('<br>')}</p>${q?.html ?? ''}</div>`;
  const text = `${htmlToText(body)}\n\n--\n${signature.join('\n')}${q?.text ?? ''}`;
  return { html, text, snippet: snippetOf(htmlToText(body)), b };
}

function sendAt(body: Record<string, unknown>): string | null {
  return has(body, 'send_at') && body['send_at'] !== null ? futureDate(body, 'send_at') : null;
}

async function insertOutbound(
  env: Env,
  threadId: number,
  m: { to: string; toName: string; subject: string; html: string; text: string; snippet: string; inReplyTo: string | null; refs: string; sendAt: string | null; from: string; fromName: string },
): Promise<number> {
  const row = await env.DB.prepare(
    `INSERT INTO mail_messages (thread_id, direction, status, in_reply_to, refs, from_email, from_name, to_email, to_name, subject,
       text_body, html_body, snippet, is_read, send_at)
     VALUES (?, 'out', 'scheduled', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, COALESCE(?, ${NOW_SQL})) RETURNING id`,
  )
    .bind(threadId, m.inReplyTo, m.refs, m.from, m.fromName, m.to, m.toName, m.subject, m.text, m.html, m.snippet, m.sendAt)
    .first<{ id: number }>();
  await env.DB.prepare(`UPDATE mail_threads SET last_message_at = ${NOW_SQL}, updated_at = ${NOW_SQL} WHERE id = ?`).bind(threadId).run();
  return row!.id;
}

/** New conversation. Sent at once, or by the cron trigger at `send_at`. */
export async function composeMessage(env: Env, body: Record<string, unknown>, origin: string): Promise<Record<string, unknown>> {
  await ensureMailSchema(env.DB);
  onlyKeys(body, ['to', 'to_name', 'subject', 'html', 'send_at']);
  const to = addressField(body, 'to');
  const toName = has(body, 'to_name') && body['to_name'] !== null ? str(body, 'to_name', { max: 200 }) : '';
  const subject = str(body, 'subject', { min: 1, max: 300 });
  const html = str(body, 'html', { min: 1, max: 500_000, trim: false });
  const at = sendAt(body);
  if (!mailMode(env)) await openMailer(env); // 503 before anything is stored
  const c = await compose(env, origin, html, null);
  const t = await env.DB.prepare(`INSERT INTO mail_threads (subject, contact_email, contact_name, folder) VALUES (?, ?, ?, 'archive') RETURNING id`)
    .bind(subject, to, toName)
    .first<{ id: number }>();
  const id = await insertOutbound(env, t!.id, { to, toName, subject, ...c, inReplyTo: null, refs: '', sendAt: at, from: c.b.from, fromName: c.b.siteName });
  if (!at) await deliver(env, id, { throwOnError: true });
  return getThread(env, String(t!.id), origin);
}

/** Answer in a conversation: to the last person who wrote (their Reply-To if any), threaded with In-Reply-To. */
export async function replyToThread(env: Env, rawId: string | undefined, body: Record<string, unknown>, origin: string): Promise<Record<string, unknown>> {
  await ensureMailSchema(env.DB);
  const id = idParam(rawId);
  onlyKeys(body, ['html', 'send_at']);
  const html = str(body, 'html', { min: 1, max: 500_000, trim: false });
  const at = sendAt(body);
  if (!mailMode(env)) await openMailer(env);
  const thread = await threadRow(env, id);
  const last = await env.DB.prepare(`SELECT * FROM mail_messages WHERE thread_id = ? AND direction = 'in' ORDER BY created_at DESC, id DESC LIMIT 1`)
    .bind(id)
    .first<MessageRow>();
  const previous = await env.DB.prepare(`SELECT * FROM mail_messages WHERE thread_id = ? AND status <> 'scheduled' ORDER BY created_at DESC, id DESC LIMIT 1`)
    .bind(id)
    .first<MessageRow>();
  const to = last ? last.reply_to || last.from_email : thread.contact_email;
  const toName = last && !last.reply_to ? last.from_name : thread.contact_name;
  const subject = /^\s*re\s*:/i.test(last?.subject || thread.subject) ? last?.subject || thread.subject : `Re: ${last?.subject || thread.subject}`;
  const c = await compose(env, origin, html, previous);
  const parentId = previous?.message_id ?? null;
  const refs = [...messageIds(previous?.refs), ...(parentId ? [parentId] : [])].slice(-20).join(' ');
  const msgId = await insertOutbound(env, id, {
    to,
    toName,
    subject: subject.slice(0, 998),
    ...c,
    inReplyTo: parentId,
    refs,
    sendAt: at,
    from: c.b.from,
    fromName: c.b.siteName,
  });
  if (thread.folder === 'trash') await env.DB.prepare(`UPDATE mail_threads SET folder = 'inbox' WHERE id = ?`).bind(id).run();
  if (!at) await deliver(env, msgId, { throwOnError: true });
  return getThread(env, String(id), origin);
}

/**
 * Sends one outgoing message (scheduled, due, or a retry). The status flip to "sending" is the claim: two callers
 * (cron and admin) can't send the same message twice.
 */
async function deliver(env: Env, id: number, opts: { throwOnError?: boolean } = {}): Promise<boolean> {
  const m = await env.DB.prepare(
    `UPDATE mail_messages SET status = 'sending', error = NULL, updated_at = ${NOW_SQL} WHERE id = ? AND direction = 'out' AND status IN ('scheduled', 'failed') RETURNING *`,
  )
    .bind(id)
    .first<MessageRow>();
  if (!m) return false;
  try {
    const headers: Record<string, string> = {};
    if (m.in_reply_to) headers['In-Reply-To'] = m.in_reply_to;
    if (m.refs) headers['References'] = m.refs;
    const mailer = await openMailer(env);
    let messageId: string | null;
    try {
      ({ messageId } = await mailer.send({
        from: { email: m.from_email || senderAddress(env), name: m.from_name },
        to: { email: m.to_email, name: m.to_name || undefined },
        subject: m.subject,
        html: m.html_body,
        text: m.text_body,
        headers,
      }));
    } finally {
      await mailer.close();
    }
    await env.DB.batch([
      env.DB.prepare(`UPDATE mail_messages SET status = 'sent', sent_at = ${NOW_SQL}, message_id = ?, updated_at = ${NOW_SQL} WHERE id = ?`).bind(messageId, id),
      env.DB.prepare(`UPDATE mail_threads SET last_message_at = ${NOW_SQL}, updated_at = ${NOW_SQL} WHERE id = ?`).bind(m.thread_id),
    ]);
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await env.DB.prepare(`UPDATE mail_messages SET status = 'failed', error = ?, updated_at = ${NOW_SQL} WHERE id = ?`).bind(message.slice(0, 500), id).run();
    console.error(JSON.stringify({ msg: 'mail_send_failed', message_id: id, error: message }));
    if (opts.throwOnError) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(502, 'send_failed', `Le courriel n’a pas pu être envoyé : ${message}. Il est conservé dans la conversation : vous pouvez réessayer.`);
    }
    return false;
  }
}

async function outboundRow(env: Env, rawId: string | undefined): Promise<MessageRow> {
  await ensureMailSchema(env.DB);
  const m = await env.DB.prepare(`SELECT * FROM mail_messages WHERE id = ? AND direction = 'out'`).bind(idParam(rawId)).first<MessageRow>();
  if (!m) throw notFound('Message');
  return m;
}

/** Changes the time of a scheduled (or failed) message. */
export async function rescheduleMessage(env: Env, rawId: string | undefined, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const m = await outboundRow(env, rawId);
  onlyKeys(body, ['send_at']);
  const at = futureDate(body, 'send_at');
  const row = await env.DB.prepare(
    `UPDATE mail_messages SET status = 'scheduled', send_at = ?, error = NULL, updated_at = ${NOW_SQL} WHERE id = ? AND status IN ('scheduled', 'failed') RETURNING id, status, send_at`,
  )
    .bind(at, m.id)
    .first();
  if (!row) throw new HttpError(409, 'already_sent', 'Ce message est déjà parti');
  return row;
}

export async function sendMessageNow(env: Env, rawId: string | undefined): Promise<Record<string, unknown>> {
  const m = await outboundRow(env, rawId);
  if (m.status !== 'scheduled' && m.status !== 'failed') throw new HttpError(409, 'already_sent', 'Ce message est déjà parti');
  await deliver(env, m.id, { throwOnError: true });
  return { ok: true };
}

/** Cancels a message that hasn't gone out (scheduled or failed). An emptied conversation goes too. */
export async function deleteMessage(env: Env, rawId: string | undefined): Promise<void> {
  const m = await outboundRow(env, rawId);
  const row = await env.DB.prepare(`DELETE FROM mail_messages WHERE id = ? AND status IN ('scheduled', 'failed') RETURNING id`).bind(m.id).first();
  if (!row) throw new HttpError(409, 'already_sent', 'Ce message est déjà parti et ne peut plus être annulé');
  await env.DB.prepare('DELETE FROM mail_threads WHERE id = ? AND NOT EXISTS (SELECT 1 FROM mail_messages WHERE thread_id = ?)').bind(m.thread_id, m.thread_id).run();
}

// ---------- cron trigger ----------

/** Sends messages whose time has come. A send cut off mid-way (Worker stopped) is marked failed, to be retried by hand. */
export async function sendDueMessages(env: Env, deadline: number): Promise<number> {
  await ensureMailSchema(env.DB);
  await env.DB.prepare(
    `UPDATE mail_messages SET status = 'failed', error = 'Envoi interrompu : vérifiez si le message est parti avant de réessayer', updated_at = ${NOW_SQL}
     WHERE status = 'sending' AND updated_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-10 minutes')`,
  ).run();
  const { results } = await env.DB.prepare(`SELECT id FROM mail_messages WHERE status = 'scheduled' AND send_at <= ${NOW_SQL} ORDER BY send_at, id LIMIT 25`).all<{
    id: number;
  }>();
  let sent = 0;
  for (const { id } of results) {
    if (Date.now() > deadline) break;
    if (await deliver(env, id)) sent++;
  }
  return sent;
}

