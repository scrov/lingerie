// Minimal SMTP client on Cloudflare TCP sockets (no dependency), enough to send newsletters through any
// provider that offers SMTP submission: port 465 (implicit TLS) or 587 (STARTTLS), AUTH PLAIN or LOGIN.
// Port 25 is blocked from Workers.

export type SmtpSecurity = 'tls' | 'starttls' | 'none';

export interface SmtpConfig {
  host: string;
  port: number;
  /** tls = implicit TLS (465), starttls = upgrade after EHLO (587), none = local testing only. */
  security: SmtpSecurity;
  user: string;
  pass: string;
  /** Name sent with EHLO. */
  clientName: string;
}

export interface Address {
  email: string;
  name?: string;
}

export interface Mail {
  from: Address;
  to: Address;
  replyTo?: Address;
  subject: string;
  html: string;
  text: string;
  headers?: Record<string, string>;
}

export interface SmtpConnection {
  send(mail: Mail): Promise<void>;
  close(): Promise<void>;
}

interface Socket {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  opened: Promise<unknown>;
  startTls(): Socket;
  close(): Promise<void>;
}

const TIMEOUT_MS = 20_000;
const encoder = new TextEncoder();

export class SmtpError extends Error {
  constructor(
    message: string,
    readonly code?: number,
  ) {
    super(message);
  }
}

class Wire {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private writer: WritableStreamDefaultWriter<Uint8Array>;
  private buffer = '';
  private readonly decoder = new TextDecoder();

  constructor(private socket: Socket) {
    this.reader = socket.readable.getReader();
    this.writer = socket.writable.getWriter();
  }

  async upgrade(): Promise<void> {
    this.reader.releaseLock();
    this.writer.releaseLock();
    this.socket = this.socket.startTls();
    this.reader = this.socket.readable.getReader();
    this.writer = this.socket.writable.getWriter();
    this.buffer = '';
  }

  async write(data: string): Promise<void> {
    await this.writer.write(encoder.encode(data));
  }

  private async line(): Promise<string> {
    for (;;) {
      const i = this.buffer.indexOf('\r\n');
      if (i >= 0) {
        const line = this.buffer.slice(0, i);
        this.buffer = this.buffer.slice(i + 2);
        return line;
      }
      const chunk = await withTimeout(this.reader.read(), 'Le serveur SMTP ne répond pas');
      if (chunk.done) throw new SmtpError('Le serveur SMTP a fermé la connexion');
      this.buffer += this.decoder.decode(chunk.value, { stream: true });
    }
  }

  /** Reads one (possibly multi-line) reply and checks its code. */
  async reply(expect: number[]): Promise<{ code: number; lines: string[] }> {
    const lines: string[] = [];
    for (;;) {
      const line = await this.line();
      lines.push(line.slice(4));
      if (line[3] !== '-') {
        const code = Number(line.slice(0, 3));
        if (!expect.includes(code)) throw new SmtpError(`SMTP ${code} : ${lines.join(' ').slice(0, 300)}`, code);
        return { code, lines };
      }
    }
  }

  async command(cmd: string, expect: number[]) {
    await this.write(cmd + '\r\n');
    return this.reply(expect);
  }

  async close(): Promise<void> {
    try {
      await withTimeout(this.command('QUIT', [221]), 'QUIT', 3000);
    } catch {
      /* the server may already be gone */
    }
    await this.socket.close().catch(() => undefined);
  }
}

function withTimeout<T>(p: Promise<T>, message: string, ms = TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    p.finally(() => clearTimeout(timer)),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new SmtpError(message)), ms);
    }),
  ]);
}

function b64(s: string): string {
  const bytes = encoder.encode(s);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** RFC 2047 encoded word, only when the text isn't plain ASCII. */
function encodeWord(s: string): string {
  return /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`;
}

function formatAddress(a: Address): string {
  if (!a.name) return `<${a.email}>`;
  const name = /^[\x20-\x7e]*$/.test(a.name) ? `"${a.name.replace(/["\\]/g, '\\$&')}"` : encodeWord(a.name);
  return `${name} <${a.email}>`;
}

const wrap76 = (s: string) => s.replace(/.{1,76}/g, '$&\r\n');

/** Refuses CR/LF in anything that ends up in a header or an SMTP command. */
function safe(value: string, what: string): string {
  if (/[\r\n]/.test(value)) throw new SmtpError(`${what} invalide`);
  return value;
}

export function buildMessage(mail: Mail, domain: string): string {
  const boundary = `=_${crypto.randomUUID().replaceAll('-', '')}`;
  const headers: Record<string, string> = {
    From: formatAddress(mail.from),
    To: formatAddress(mail.to),
    ...(mail.replyTo ? { 'Reply-To': formatAddress(mail.replyTo) } : {}),
    Subject: encodeWord(mail.subject),
    Date: new Date().toUTCString().replace('GMT', '+0000'),
    'Message-ID': `<${crypto.randomUUID()}@${domain}>`,
    'MIME-Version': '1.0',
    ...mail.headers,
    'Content-Type': `multipart/alternative; boundary="${boundary}"`,
  };
  const head = Object.entries(headers)
    .map(([k, v]) => `${safe(k, 'En-tête')}: ${safe(v, k)}`)
    .join('\r\n');
  const part = (type: string, body: string) =>
    `--${boundary}\r\nContent-Type: ${type}; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrap76(b64(body))}`;
  return `${head}\r\n\r\n${part('text/plain', mail.text)}${part('text/html', mail.html)}--${boundary}--\r\n`;
}

export async function smtpConnect(cfg: SmtpConfig): Promise<SmtpConnection> {
  // Loaded lazily: the module only exists in the Workers runtime (tests run on plain Node).
  const { connect } = (await import('cloudflare:sockets')) as unknown as {
    connect(address: { hostname: string; port: number }, options: { secureTransport: 'on' | 'off' | 'starttls' }): Socket;
  };
  const socket = connect(
    { hostname: cfg.host, port: cfg.port },
    { secureTransport: cfg.security === 'tls' ? 'on' : cfg.security === 'starttls' ? 'starttls' : 'off' },
  );
  const wire = new Wire(socket);
  try {
    await withTimeout(socket.opened, `Connexion impossible à ${cfg.host}:${cfg.port}`);
    await wire.reply([220]);
    let ehlo = await wire.command(`EHLO ${cfg.clientName}`, [250]);
    if (cfg.security === 'starttls') {
      if (!ehlo.lines.some((l) => /^STARTTLS\b/i.test(l))) throw new SmtpError('Le serveur SMTP ne propose pas STARTTLS');
      await wire.command('STARTTLS', [220]);
      await wire.upgrade();
      ehlo = await wire.command(`EHLO ${cfg.clientName}`, [250]);
    }
    const auth = ehlo.lines.find((l) => /^AUTH\b/i.test(l))?.toUpperCase() ?? '';
    if (auth.includes('PLAIN') || !auth.includes('LOGIN')) {
      await wire.command(`AUTH PLAIN ${b64(`\0${cfg.user}\0${cfg.pass}`)}`, [235]);
    } else {
      await wire.command('AUTH LOGIN', [334]);
      await wire.command(b64(cfg.user), [334]);
      await wire.command(b64(cfg.pass), [235]);
    }
  } catch (err) {
    await wire.close();
    throw err;
  }

  const domain = cfg.clientName;
  return {
    async send(mail) {
      const message = buildMessage(mail, domain);
      try {
        await wire.command(`MAIL FROM:<${safe(mail.from.email, 'Expéditeur')}>`, [250]);
        await wire.command(`RCPT TO:<${safe(mail.to.email, 'Destinataire')}>`, [250, 251]);
        await wire.command('DATA', [354]);
        await wire.write(message.replace(/^\./gm, '..') + '.\r\n');
        await wire.reply([250]);
      } catch (err) {
        // Leave the connection usable for the next message when the server refused this one.
        if (err instanceof SmtpError && err.code) await wire.command('RSET', [250]).catch(() => undefined);
        throw err;
      }
    },
    close: () => wire.close(),
  };
}
