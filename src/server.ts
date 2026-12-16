import { AngularAppEngine, createRequestHandler } from '@angular/ssr';
import type { NewsletterEnv } from './newsletter/env';
import { handleInboundEmail, handleNewsletter } from './newsletter/api';

const angularApp = new AngularAppEngine({
	// It is safe to set allow `localhost`, so that SSR can run in local development,
	// as, in production, Cloudflare will ensure that `localhost` is not the host.
	allowedHosts: ['localhost'],
});

/**
 * This is a request handler used by the Angular CLI (dev-server and during build).
 */
export const reqHandler = createRequestHandler(async (req) => {
	const res = await angularApp.handle(req);

	return res ?? new Response('Page not found.', { status: 404 });
});

export default {
	async fetch(req: Request, env: NewsletterEnv, ctx: ExecutionContext): Promise<Response> {
		// Newsletter (infolettre) public endpoints and admin API.
		const newsletter = await handleNewsletter(req, env, ctx);
		return newsletter ?? (await reqHandler(req)) ?? new Response("Page not found.", { status: 404 });
	},
	// Email Routing: mail sent to infolettre@lingeriechristine.ca is delivered here.
	async email(message: ForwardableEmailMessage, env: NewsletterEnv): Promise<void> {
		await handleInboundEmail(message, env);
	},
};
