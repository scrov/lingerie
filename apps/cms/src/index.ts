import { requireAdmin } from './auth';
import type { Env } from './env';
import { HttpError, PUBLIC_CACHE, errorResponse, json, notFound, preflight, readJsonObject, withCors } from './http';
import { SLUG_RE } from './validate';
import * as inbox from './content/inbox';
import * as media from './content/media';
import * as newsletter from './content/newsletter';
import * as pages from './content/pages';
import * as posts from './content/posts';
import * as settings from './content/settings';

export type { Env } from './env';

type Params = Record<string, string>;
type Handler = (req: Request, env: Env, params: Params, url: URL) => Promise<Response>;

interface Route {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string[];
  admin: boolean;
  handler: Handler;
}

const routes: Route[] = [];
const route = (method: Route['method'], path: string, handler: Handler) =>
  routes.push({ method, path: path.split('/').filter(Boolean), admin: path.startsWith('/api/admin'), handler });

const publicSlug = (raw: string | undefined) => {
  if (!raw || !SLUG_RE.test(raw)) throw notFound();
  return raw;
};

const noContent = () => new Response(null, { status: 204 });

// ---------- Public, read-only API (published content only) ----------

route('GET', '/api/health', async (_req, env) => {
  await env.DB.prepare('SELECT 1').first();
  return json({ ok: true });
});

route('GET', '/api/settings', async (_req, env) => json(await settings.getSettings(env.DB), { cache: PUBLIC_CACHE }));

route('GET', '/api/pages', async (_req, env) => json({ data: await pages.listPublishedPages(env.DB) }, { cache: PUBLIC_CACHE }));
route('GET', '/api/pages/:slug', async (_req, env, p) =>
  json(await pages.getPublishedPage(env.DB, publicSlug(p.slug)), { cache: PUBLIC_CACHE }),
);

route('GET', '/api/posts', async (_req, env, _p, url) => json(await posts.listPublishedPosts(env.DB, url), { cache: PUBLIC_CACHE }));
route('GET', '/api/post-categories', async (_req, env) =>
  json({ data: await posts.listPostCategories(env.DB) }, { cache: PUBLIC_CACHE }),
);
route('GET', '/api/posts/:slug', async (_req, env, p) =>
  json(await posts.getPublishedPost(env.DB, publicSlug(p.slug)), { cache: PUBLIC_CACHE }),
);

route('GET', '/media/*', async (req, env, p) => media.serveMedia(req, env, p['*']!));

// Infolettre. The storefront proxies these (POST included) at /cms/api/newsletter/…, so links in emails use its domain.
route('POST', '/api/newsletter/subscribe', async (req, env, _p, url) =>
  /^(application\/x-www-form-urlencoded|multipart\/form-data)/i.test(req.headers.get('Content-Type') ?? '')
    ? newsletter.subscribeForm(env, req, url.origin)
    : newsletter.subscribe(env, await readJsonObject(req), url.origin),
);
route('GET', '/api/newsletter/confirm', async (_req, env, _p, url) => newsletter.confirm(env, url));
route('GET', '/api/newsletter/unsubscribe', async (req, env, _p, url) => newsletter.unsubscribe(env, req, url));
route('POST', '/api/newsletter/unsubscribe', async (req, env, _p, url) => newsletter.unsubscribe(env, req, url));

// ---------- Admin API (Bearer ADMIN_TOKEN, same-origin only) ----------

route('GET', '/api/admin/me', async () => json({ ok: true }));

route('GET', '/api/admin/settings', async (_req, env) => json(await settings.getSettings(env.DB)));
route('PUT', '/api/admin/settings', async (req, env) => json(await settings.putSettings(env.DB, await readJsonObject(req))));

route('GET', '/api/admin/pages', async (_req, env) => json({ data: await pages.listAdminPages(env.DB) }));
route('POST', '/api/admin/pages', async (req, env) => json(await pages.createPage(env.DB, await readJsonObject(req)), { status: 201 }));
route('GET', '/api/admin/pages/:id', async (_req, env, p) => json(await pages.getAdminPage(env.DB, p.id)));
route('PUT', '/api/admin/pages/:id', async (req, env, p) => json(await pages.updatePage(env.DB, p.id, await readJsonObject(req))));
route('DELETE', '/api/admin/pages/:id', async (_req, env, p) => {
  await pages.deletePage(env.DB, p.id);
  return noContent();
});

route('GET', '/api/admin/posts', async (_req, env) => json({ data: await posts.listAdminPosts(env.DB) }));
route('POST', '/api/admin/posts', async (req, env) => json(await posts.createPost(env.DB, await readJsonObject(req)), { status: 201 }));
route('GET', '/api/admin/posts/:id', async (_req, env, p) => json(await posts.getAdminPost(env.DB, p.id)));
route('PUT', '/api/admin/posts/:id', async (req, env, p) => json(await posts.updatePost(env.DB, p.id, await readJsonObject(req))));
route('DELETE', '/api/admin/posts/:id', async (_req, env, p) => {
  await posts.deletePost(env.DB, p.id);
  return noContent();
});

route('GET', '/api/admin/media', async (_req, env, _p, url) => json({ data: await media.listMedia(env, url.origin) }));
route('POST', '/api/admin/media', async (req, env, _p, url) => json(await media.uploadMedia(req, env, url.origin), { status: 201 }));
route('PUT', '/api/admin/media/*', async (req, env, p, url) =>
  json(await media.updateMedia(env, p['*']!, await readJsonObject(req), url.origin)),
);
route('DELETE', '/api/admin/media/*', async (_req, env, p) => {
  await media.deleteMedia(env, p['*']!);
  return noContent();
});

route('GET', '/api/admin/newsletter/status', async (_req, env) => json(await newsletter.status(env)));
route('GET', '/api/admin/newsletter/subscribers', async (_req, env, _p, url) => json(await newsletter.listSubscribers(env, url)));
route('POST', '/api/admin/newsletter/subscribers', async (req, env) =>
  json(await newsletter.createSubscriber(env, await readJsonObject(req)), { status: 201 }),
);
route('PUT', '/api/admin/newsletter/subscribers/:id', async (req, env, p) =>
  json(await newsletter.updateSubscriber(env, p.id, await readJsonObject(req))),
);
route('DELETE', '/api/admin/newsletter/subscribers/:id', async (_req, env, p) => {
  await newsletter.deleteSubscriber(env, p.id);
  return noContent();
});
route('POST', '/api/admin/newsletter/import', async (req, env) => json(await newsletter.importSubscribers(env, await readJsonObject(req))));
route('GET', '/api/admin/newsletter/campaigns', async (_req, env) => json({ data: await newsletter.listCampaigns(env) }));
route('POST', '/api/admin/newsletter/campaigns', async (req, env) =>
  json(await newsletter.createCampaign(env, await readJsonObject(req)), { status: 201 }),
);
route('GET', '/api/admin/newsletter/campaigns/:id', async (_req, env, p) => json(await newsletter.getCampaign(env, p.id)));
route('PUT', '/api/admin/newsletter/campaigns/:id', async (req, env, p) =>
  json(await newsletter.updateCampaign(env, p.id, await readJsonObject(req))),
);
route('DELETE', '/api/admin/newsletter/campaigns/:id', async (_req, env, p) => {
  await newsletter.deleteCampaign(env, p.id);
  return noContent();
});
route('POST', '/api/admin/newsletter/campaigns/:id/test', async (req, env, p, url) =>
  json(await newsletter.testCampaign(env, p.id, await readJsonObject(req), url.origin)),
);
route('POST', '/api/admin/newsletter/campaigns/:id/send', async (_req, env, p) => json(await newsletter.startCampaign(env, p.id)));
route('POST', '/api/admin/newsletter/campaigns/:id/batch', async (_req, env, p, url) => json(await newsletter.sendBatch(env, p.id, url.origin)));
route('PUT', '/api/admin/newsletter/campaigns/:id/schedule', async (req, env, p) =>
  json(await newsletter.scheduleCampaign(env, p.id, await readJsonObject(req))),
);

// Mailbox of the newsletter address (infolettre@): conversations, replies, scheduled messages.
route('GET', '/api/admin/inbox', async (_req, env, _p, url) => json(await inbox.listThreads(env, url)));
route('GET', '/api/admin/inbox/counts', async (_req, env) => json(await inbox.counts(env)));
route('POST', '/api/admin/inbox/compose', async (req, env, _p, url) =>
  json(await inbox.composeMessage(env, await readJsonObject(req), url.origin), { status: 201 }),
);
route('POST', '/api/admin/inbox/empty-trash', async (_req, env) => json(await inbox.emptyTrash(env)));
route('GET', '/api/admin/inbox/threads/:id', async (_req, env, p, url) => json(await inbox.getThread(env, p.id, url.origin)));
route('PUT', '/api/admin/inbox/threads/:id', async (req, env, p) => json(await inbox.updateThread(env, p.id, await readJsonObject(req))));
route('DELETE', '/api/admin/inbox/threads/:id', async (_req, env, p) => {
  await inbox.deleteThread(env, p.id);
  return noContent();
});
route('POST', '/api/admin/inbox/threads/:id/reply', async (req, env, p, url) =>
  json(await inbox.replyToThread(env, p.id, await readJsonObject(req), url.origin), { status: 201 }),
);
route('PUT', '/api/admin/inbox/messages/:id', async (req, env, p) => json(await inbox.rescheduleMessage(env, p.id, await readJsonObject(req))));
route('POST', '/api/admin/inbox/messages/:id/send', async (_req, env, p) => json(await inbox.sendMessageNow(env, p.id)));
route('DELETE', '/api/admin/inbox/messages/:id', async (_req, env, p) => {
  await inbox.deleteMessage(env, p.id);
  return noContent();
});
// Attachments and original messages, by expiring signed link (see inbox.ts) rather than the admin token.
route('GET', '/api/mail-files/:kind/:id', async (_req, env, p, url) => inbox.serveMailFile(env, p.kind, p.id, url));

// ---------- Dispatch ----------

function match(pattern: string[], segments: string[]): Params | null {
  const params: Params = {};
  for (let i = 0; i < pattern.length; i++) {
    const part = pattern[i]!;
    if (part === '*') {
      const rest = segments.slice(i);
      if (!rest.length) return null;
      params['*'] = rest.join('/');
      return params;
    }
    const seg = segments[i];
    if (seg === undefined) return null;
    if (part.startsWith(':')) params[part.slice(1)] = seg;
    else if (part !== seg) return null;
  }
  return segments.length === pattern.length ? params : null;
}

function decodeSegments(pathname: string): string[] | null {
  try {
    return pathname.split('/').filter(Boolean).map(decodeURIComponent);
  } catch {
    return null;
  }
}

async function dispatch(req: Request, env: Env, url: URL): Promise<Response> {
  let segments = decodeSegments(url.pathname);
  if (!segments) throw notFound();
  // The storefront reaches the public API as /cms/api/… and /cms/media/… (same-origin proxy, service binding).
  if (segments[0] === 'cms' && (segments[1] === 'api' || segments[1] === 'media')) segments = segments.slice(1);
  const method = req.method === 'HEAD' ? 'GET' : req.method;
  const isApi = segments[0] === 'api' || segments[0] === 'media';

  if (!isApi) {
    if (url.pathname === '/' && method === 'GET') return Response.redirect(`${url.origin}/admin/`, 302);
    return env.ASSETS.fetch(req);
  }

  const isAdmin = segments[0] === 'api' && segments[1] === 'admin';
  if (method === 'OPTIONS' && !isAdmin) return preflight();

  const allowed: string[] = [];
  for (const r of routes) {
    const params = match(r.path, segments);
    if (!params) continue;
    if (r.method !== method) {
      allowed.push(r.method);
      continue;
    }
    if (r.admin) await requireAdmin(req, env);
    const res = await r.handler(req, env, params, url);
    return r.admin ? res : withCors(res);
  }
  if (allowed.length) {
    throw new HttpError(405, 'method_not_allowed', `Méthode non permise ; utilisez ${allowed.join(' ou ')}`);
  }
  throw notFound('Point d’accès');
}

/** Former addresses. Only /media/… is still served there (links saved in content); the rest redirects. */
const LEGACY_HOSTS = new Set(['lingerie-cms.scrov.app']);
const CANONICAL_ORIGIN = 'https://cms.lingeriechristine.ca';

/**
 * Migration 0005 without waiting for someone to run it: Workers Builds deploys but doesn't apply migrations.
 * Runs once per isolate; changes nothing unless site_url is still the old default.
 */
let domainMoved: Promise<unknown> | undefined;
function moveSiteUrl(env: Env): Promise<unknown> {
  domainMoved ??= env.DB.prepare(
    `UPDATE settings SET value = '"https://lingeriechristine.ca"', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     WHERE key = 'site_url' AND value IN ('"https://lingerie.scrov.app"', '"https://lingerie.scrov.app/"')`,
  )
    .run()
    .catch((err) => {
      domainMoved = undefined;
      console.error(JSON.stringify({ msg: 'site_url_update_failed', error: String(err) }));
    });
  return domainMoved;
}

export default {
  async fetch(req: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const started = Date.now();
    const url = new URL(req.url);
    if (LEGACY_HOSTS.has(url.hostname) && !url.pathname.startsWith('/media/')) {
      return Response.redirect(`${CANONICAL_ORIGIN}${url.pathname}${url.search}`, 301);
    }
    if (ctx) ctx.waitUntil(moveSiteUrl(env));
    else await moveSiteUrl(env);
    const requestId = req.headers.get('cf-ray') ?? crypto.randomUUID();
    let res: Response;
    try {
      res = await dispatch(req, env, url);
    } catch (err) {
      if (err instanceof HttpError) {
        res = errorResponse(err, requestId);
        if (!url.pathname.startsWith('/api/admin')) res = withCors(res);
      } else {
        console.error(
          JSON.stringify({
            msg: 'unhandled_error',
            request_id: requestId,
            method: req.method,
            path: url.pathname,
            error: err instanceof Error ? { name: err.name, message: err.message, stack: err.stack } : String(err),
          }),
        );
        res = errorResponse(new HttpError(500, 'internal', 'Une erreur est survenue'), requestId);
      }
    }
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/media/')) {
      console.log(
        JSON.stringify({ msg: 'request', request_id: requestId, method: req.method, path: url.pathname, status: res.status, ms: Date.now() - started }),
      );
    }
    return res;
  },

  // Email Routing: mail to infolettre@ (NEWSLETTER_FROM) is delivered here (Email → Routing rules → Send to Worker).
  async email(message: ForwardableEmailMessage, env: Env): Promise<void> {
    await inbox.inboundEmail(message, env);
  },

  // Cron trigger (every minute, wrangler.jsonc): scheduled messages, scheduled campaigns, campaigns being sent.
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const deadline = Date.now() + 45_000;
    ctx.waitUntil(
      (async () => {
        try {
          await inbox.sendDueMessages(env, deadline);
        } catch (err) {
          console.error(JSON.stringify({ msg: 'scheduled_messages_failed', error: String(err) }));
        }
        await newsletter.runScheduledCampaigns(env, CANONICAL_ORIGIN, deadline);
      })(),
    );
  },
} satisfies ExportedHandler<Env>;
