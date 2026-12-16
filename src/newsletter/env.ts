/** Bindings and settings used by the newsletter (infolettre) feature. */
export interface NewsletterEnv {
  DB: D1Database;
  /** Public site URL, used to build confirmation / unsubscribe links. */
  SITE_URL: string;
  /** Sender address, e.g. infolettre@lingeriechristine.ca */
  NEWSLETTER_FROM: string;
  NEWSLETTER_FROM_NAME: string;
  /** Postal address printed in every email (required by CASL / anti-spam law). */
  NEWSLETTER_POSTAL_ADDRESS: string;
  /** Where mail received at infolettre@ is forwarded (must be a verified Email Routing destination). */
  NEWSLETTER_FORWARD_TO?: string;
  SMTP_HOST: string;
  SMTP_PORT: string;
  /** "true" for implicit TLS (port 465); otherwise STARTTLS is used. */
  SMTP_SECURE?: string;
  /** Secrets */
  SMTP_USER: string;
  SMTP_PASS: string;
  ADMIN_TOKEN: string;
}
