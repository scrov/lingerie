# Infolettre (newsletter) — infolettre@lingeriechristine.ca

Built into the site Worker:

| Piece | Where |
|---|---|
| Signup form (double opt-in, consent checkbox, honeypot) | `public/index.html` → `#infolettre` |
| Public routes: subscribe, confirm, unsubscribe (incl. one-click `List-Unsubscribe-Post`) | `src/newsletter/api.ts` |
| Admin API — subscriber CRUD, CSV import/export, campaigns, test send, batched send | `/api/admin/infolettre/*` (Bearer `ADMIN_TOKEN`) |
| Admin dashboard | `/admin/infolettre/` (`public/admin/infolettre/index.html`) |
| SMTP sending (Cloudflare TCP sockets, `worker-mailer`) | `src/newsletter/mailer.ts` |
| Inbound mail to infolettre@ (Email Routing → Worker `email()`): "unsubscribe"/"désabonner" subjects unsubscribe the sender, everything else is forwarded to `NEWSLETTER_FORWARD_TO` | `src/server.ts` |
| D1 schema | `migrations/0001_newsletter.sql` |

## Deploy

```sh
npm ci
npx wrangler login                                   # or CLOUDFLARE_API_TOKEN
npm run deploy                                        # first deploy creates the D1 database automatically
npx wrangler d1 migrations apply lingerie-infolettre --remote

# SMTP provider for lingeriechristine.ca (any provider with SMTP on 587/465:
# Zoho, Google Workspace, Microsoft 365, Brevo, Postmark, SES, Mailgun, ...)
# Set SMTP_HOST / SMTP_PORT / SMTP_SECURE in wrangler.jsonc "vars", then:
npx wrangler secret put SMTP_USER
npx wrangler secret put SMTP_PASS
npx wrangler secret put ADMIN_TOKEN                   # long random string, e.g. `openssl rand -base64 32`

npm run deploy
```

Port 25 is blocked from Workers; use 587 (STARTTLS) or 465 (TLS).

### Domain / DNS for lingeriechristine.ca

1. Add the SPF/DKIM (and DMARC, e.g. `v=DMARC1; p=none; rua=mailto:infolettre@lingeriechristine.ca`) records your SMTP provider gives you, so mail from `infolettre@` is authenticated.
2. Receive mail at infolettre@: Cloudflare dashboard → Email → Email Routing → enable for the zone, verify the destination address you put in `NEWSLETTER_FORWARD_TO`, then add a rule `infolettre@lingeriechristine.ca → Send to Worker → web`.
   CLI: `npx wrangler email routing enable lingeriechristine.ca`.
3. Point the site at the Worker (Workers → web → Settings → Domains & Routes → add `lingeriechristine.ca` / `www`), and keep `SITE_URL` in sync.

### Protect the dashboard

The API already requires `ADMIN_TOKEN`. For a second layer, put `/admin/*` and `/api/admin/*`
behind Cloudflare Access (Zero Trust → Access → Applications → Self-hosted).

## Sending notes

- Campaigns are sent in batches of 20 per request; the dashboard loops until done and can resume after an error.
- Check your SMTP provider's hourly/daily sending limits against the list size.
- Every email includes the postal address and an unsubscribe link (CASL / LCAP).

## Local development

`.dev.vars` (git-ignored) holds `SITE_URL=http://localhost:8787`, the SMTP settings and `ADMIN_TOKEN`.

```sh
npx wrangler d1 migrations apply lingerie-infolettre --local
npm run build && npx wrangler dev
```
