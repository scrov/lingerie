// Outgoing mail for the newsletter and the inbox. Two ways out, chosen from the Worker's configuration:
//   - Cloudflare Email Service (the `EMAIL` send_email binding), from an address of the onboarded domain;
//   - an SMTP server, when the SMTP_HOST / SMTP_USER / SMTP_PASS secrets are set (they take precedence).
import type { Env } from '../env';
import { HttpError } from '../http';
import { SmtpError, smtpConnect, type Mail, type SmtpSecurity } from '../newsletter/smtp';

export type { Address, Mail } from '../newsletter/smtp';

export type MailMode = 'cloudflare' | 'smtp';

export interface Mailer {
  mode: MailMode;
  /** Resolves with the Message-ID the message went out with, when it is known. */
  send(mail: Mail): Promise<{ messageId: string | null }>;
  close(): Promise<void>;
}

/** Indirection so tests can capture mail instead of opening a socket or calling the binding. */
export const transport = { connect: smtpConnect };

export function mailMode(env: Env): MailMode | null {
  if (env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS) return 'smtp';
  if (env.EMAIL) return 'cloudflare';
  return null;
}

export const senderAddress = (env: Env) => env.NEWSLETTER_FROM || 'infolettre@lingeriechristine.ca';

const NOT_CONFIGURED =
  'L’envoi de courriels n’est pas configuré : activez Email Sending pour le domaine (liaison EMAIL) ou ajoutez les secrets SMTP_HOST, SMTP_USER et SMTP_PASS';

/** Readable French messages for Email Service error codes; the code stays in the message for support. */
const CLOUDFLARE_ERRORS: Record<string, string> = {
  E_SENDER_DOMAIN_NOT_AVAILABLE: 'le domaine expéditeur n’est pas activé dans Cloudflare Email Sending',
  E_SENDER_DOMAIN_NOT_CONFIGURED: 'le domaine expéditeur n’est pas configuré dans Cloudflare Email Sending',
  E_EMAIL_SENDING_NOT_READY: 'l’activation d’Email Sending n’est pas terminée, réessayez dans quelques minutes',
  E_SENDER_NOT_VERIFIED: 'cette adresse d’expédition n’est pas autorisée',
  E_RECIPIENT_NOT_ALLOWED: 'ce destinataire n’est pas autorisé',
  E_RECIPIENT_PLAN_RESTRICTED: 'le forfait Cloudflare n’autorise que les adresses vérifiées',
  E_RECIPIENT_SUPPRESSED: 'cette adresse est sur la liste de suppression (rebond ou plainte)',
  E_RATE_LIMIT_EXCEEDED: 'trop d’envois en peu de temps, réessayez plus tard',
  E_DAILY_LIMIT_EXCEEDED: 'la limite quotidienne d’envoi est atteinte',
  E_DELIVERY_FAILED: 'le serveur du destinataire a refusé le message',
  E_CONTENT_TOO_LARGE: 'le message est trop volumineux',
  E_VALIDATION_ERROR: 'message invalide',
};

export class SendError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

function cloudflareError(err: unknown): SendError {
  const code = err && typeof err === 'object' && 'code' in err ? String((err as { code: unknown }).code) : undefined;
  const raw = err instanceof Error ? err.message : String(err);
  const known = code ? CLOUDFLARE_ERRORS[code] : undefined;
  return new SendError(known ? `${known} (${code})` : code ? `${raw} (${code})` : raw, code);
}

const domainOf = (address: string) => address.split('@')[1] || 'localhost';

/** Opens a mailer, or throws 503 when none is configured and 502 when the SMTP server can't be reached. */
export async function openMailer(env: Env): Promise<Mailer> {
  const mode = mailMode(env);
  if (mode === 'cloudflare') {
    const binding = env.EMAIL!;
    return {
      mode,
      async send(mail) {
        try {
          const res = await binding.send({
            from: { email: mail.from.email, name: mail.from.name ?? '' },
            to: mail.to.name ? { email: mail.to.email, name: mail.to.name } : mail.to.email,
            ...(mail.replyTo ? { replyTo: mail.replyTo.name ? { email: mail.replyTo.email, name: mail.replyTo.name } : mail.replyTo.email } : {}),
            subject: mail.subject,
            html: mail.html,
            text: mail.text,
            // Message-ID is set by Email Service and may not be passed.
            ...(mail.headers ? { headers: Object.fromEntries(Object.entries(mail.headers).filter(([k]) => k.toLowerCase() !== 'message-id')) } : {}),
          });
          const id = res?.messageId ? String(res.messageId) : null;
          return { messageId: id ? (id.startsWith('<') ? id : `<${id}>`) : null };
        } catch (err) {
          throw cloudflareError(err);
        }
      },
      async close() {},
    };
  }
  if (mode === 'smtp') {
    const port = Number(env.SMTP_PORT || 587);
    const security = (['tls', 'starttls', 'none'].includes(env.SMTP_SECURITY ?? '') ? env.SMTP_SECURITY : port === 465 ? 'tls' : 'starttls') as SmtpSecurity;
    const domain = domainOf(senderAddress(env));
    let conn;
    try {
      conn = await transport.connect({ host: env.SMTP_HOST!, port, security, user: env.SMTP_USER!, pass: env.SMTP_PASS!, clientName: domain });
    } catch (err) {
      throw new HttpError(502, 'smtp_failed', `Connexion au serveur d’envoi impossible : ${err instanceof Error ? err.message : String(err)}`);
    }
    return {
      mode,
      async send(mail) {
        // Our own Message-ID, so replies to this message can be threaded in the inbox.
        const messageId = mail.headers?.['Message-ID'] ?? `<${crypto.randomUUID()}@${domainOf(mail.from.email)}>`;
        try {
          await conn.send({ ...mail, headers: { ...mail.headers, 'Message-ID': messageId } });
        } catch (err) {
          throw err instanceof SmtpError ? new SendError(err.message, err.code ? String(err.code) : undefined) : err;
        }
        return { messageId };
      },
      close: () => conn.close(),
    };
  }
  throw new HttpError(503, 'mail_not_configured', NOT_CONFIGURED);
}

/** Sends one message on its own connection. */
export async function sendOne(env: Env, mail: Mail): Promise<{ messageId: string | null }> {
  const mailer = await openMailer(env);
  try {
    return await mailer.send(mail);
  } finally {
    await mailer.close();
  }
}

const ENTITIES: Record<string, string> = {
  nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', laquo: '«', raquo: '»',
  hellip: '…', ndash: '–', mdash: '—', euro: '€', copy: '©', reg: '®', deg: '°', middot: '·', bull: '•',
  agrave: 'à', aacute: 'á', acirc: 'â', auml: 'ä', ccedil: 'ç', egrave: 'è', eacute: 'é', ecirc: 'ê', euml: 'ë',
  icirc: 'î', iuml: 'ï', ocirc: 'ô', ouml: 'ö', ugrave: 'ù', ucirc: 'û', uuml: 'ü', oelig: 'œ', aelig: 'æ',
  Agrave: 'À', Acirc: 'Â', Ccedil: 'Ç', Egrave: 'È', Eacute: 'É', Ecirc: 'Ê', Icirc: 'Î', Ocirc: 'Ô', Ucirc: 'Û', OElig: 'Œ',
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e] ?? m;
  });
}

export function htmlToText(html: string): string {
  const text = html
    .replace(/<(head|style|script|title)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<(br|\/p|\/h[1-6]|\/li|\/div|\/tr|\/blockquote)\s*\/?>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<a [^>]*href="([^"]+)"[^>]*>(.*?)<\/a>/gi, (_m, href: string, label: string) => (label.replace(/<[^>]+>/g, '') === href ? href : `${label} (${href})`))
    .replace(/<[^>]+>/g, '');
  return decodeEntities(text)
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}
