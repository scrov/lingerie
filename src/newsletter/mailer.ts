import type { NewsletterEnv } from './env';

export interface OutgoingMail {
  to: string;
  toName?: string | null;
  subject: string;
  html: string;
  text: string;
  headers?: Record<string, string>;
}

type Mailer = { send(mail: OutgoingMail): Promise<void>; close(): Promise<void> };

/** Opens one SMTP connection (Cloudflare TCP sockets) that can send several messages. */
export async function openMailer(env: NewsletterEnv): Promise<Mailer> {
  if (!env.SMTP_HOST || !env.SMTP_USER || !env.SMTP_PASS) {
    throw new Error('SMTP non configuré (SMTP_HOST, SMTP_USER, SMTP_PASS).');
  }
  // Loaded lazily: it imports `cloudflare:sockets`, which only exists in the Workers runtime.
  const { WorkerMailer } = await import('worker-mailer');
  const port = Number(env.SMTP_PORT || 587);
  const secure = env.SMTP_SECURE === 'true' || port === 465;
  const mailer = await WorkerMailer.connect({
    host: env.SMTP_HOST,
    port,
    secure,
    startTls: !secure,
    credentials: { username: env.SMTP_USER, password: env.SMTP_PASS },
    authType: ['plain', 'login'],
    name: new URL(env.SITE_URL).hostname,
  });
  const from = { name: env.NEWSLETTER_FROM_NAME, email: env.NEWSLETTER_FROM };
  return {
    async send(mail) {
      await mailer.send({
        from,
        to: mail.toName ? { name: mail.toName, email: mail.to } : mail.to,
        reply: from,
        subject: mail.subject,
        html: mail.html,
        text: mail.text,
        headers: mail.headers,
      });
    },
    async close() {
      await mailer.close().catch(() => undefined);
    },
  };
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/** Wraps campaign content with the brand header and the legally required footer. */
export function renderEmail(
  env: NewsletterEnv,
  body: { html: string; text: string },
  unsubscribeUrl: string,
): { html: string; text: string } {
  const name = escapeHtml(env.NEWSLETTER_FROM_NAME);
  const address = escapeHtml(env.NEWSLETTER_POSTAL_ADDRESS);
  const html = `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>
<body style="margin:0;background:#f4f1f4;font-family:Arial,Helvetica,sans-serif;color:#333">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#fff;border-radius:6px">
<tr><td style="padding:24px;text-align:center;border-bottom:1px solid #eee">
<img src="${env.SITE_URL}/uploads/site/logo2/fr/lingerie-et-maillots-christine-.png" alt="${name}" height="50" style="height:50px">
</td></tr>
<tr><td style="padding:24px;font-size:15px;line-height:1.6">${body.html}</td></tr>
<tr><td style="padding:16px 24px;font-size:12px;color:#888;border-top:1px solid #eee;text-align:center">
${name} · ${address}<br>
Vous recevez ce courriel parce que vous êtes abonnée à notre infolettre.<br>
<a href="${unsubscribeUrl}" style="color:#2e578c">Se désabonner</a>
</td></tr></table></td></tr></table></body></html>`;
  const text = `${body.text}\n\n--\n${env.NEWSLETTER_FROM_NAME} · ${env.NEWSLETTER_POSTAL_ADDRESS}\nSe désabonner : ${unsubscribeUrl}\n`;
  return { html, text };
}

export function unsubscribeHeaders(env: NewsletterEnv, url: string): Record<string, string> {
  return {
    'List-Unsubscribe': `<${url}>, <mailto:${env.NEWSLETTER_FROM}?subject=unsubscribe>`,
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  };
}
