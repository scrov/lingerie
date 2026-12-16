export interface Env {
  /** Content database (D1: lingerie-cms). */
  DB: D1Database;
  /** Uploaded images (R2: lingerie-media). */
  MEDIA: R2Bucket;
  /** Static admin UI from ./public. */
  ASSETS: Fetcher;
  /** Secret. Bearer token for /api/admin/*. Set with `wrangler secret put ADMIN_TOKEN`. */
  ADMIN_TOKEN?: string;

  // ---- Infolettre (newsletter) ----
  /** Sender address, e.g. infolettre@lingeriechristine.ca (var in wrangler.jsonc). */
  NEWSLETTER_FROM?: string;
  /** Secret, optional. Where mail received at NEWSLETTER_FROM is forwarded (verified Email Routing destination). */
  NEWSLETTER_FORWARD_TO?: string;
  /** Secrets. SMTP submission server of the sending domain. */
  SMTP_HOST?: string;
  /** 465 (implicit TLS) or 587 (STARTTLS). Default 587. */
  SMTP_PORT?: string;
  /** tls | starttls | none (local tests only). Default: tls on port 465, starttls otherwise. */
  SMTP_SECURITY?: string;
  SMTP_USER?: string;
  SMTP_PASS?: string;
}
