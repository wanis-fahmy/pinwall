import type { Hono } from 'hono';
import type { AppEnv } from '../app.ts';
import { safeReturnTo } from '../auth/oidc/return-to.ts';
import { resolveAuth } from '../auth/resolve.ts';
import { publicUrl } from '../http/public-url.ts';
import { renderConnectPage } from '../pages/mcp-connect.tsx';
import {
  completeConnect,
  MAX_FLOW_CHARS,
  MAX_RETURN_QUERY_CHARS,
  takePendingConnect,
} from './connect.ts';
import { viewerTokenDiscovery, viewerTokenJwks } from './viewer-token.ts';

/** Runtimes refetch the keys now and then; an hour keeps a rotation short. */
const PUBLIC_CACHE = 'public, max-age=3600';

/**
 * The viewer tokens' issuer: its discovery document and keys, public and cached for an hour.
 * Both answer 404 while `PINWALL_MCP_SERVERS` is unset, so an instance without the feature
 * advertises no issuer.
 */
export function mountViewerTokens(app: Hono<AppEnv>): void {
  app.get('/viewer-tokens/.well-known/openid-configuration', (c) => {
    const { config } = c.var.deps;
    if (config.mcpServers.length === 0) return c.notFound();
    return c.json(viewerTokenDiscovery(config), 200, { 'Cache-Control': PUBLIC_CACHE });
  });
  app.get('/viewer-tokens/jwks.json', (c) => {
    const { config } = c.var.deps;
    if (config.mcpServers.length === 0 || config.secretKey === null) return c.notFound();
    return c.json(viewerTokenJwks(config.secretKey), 200, { 'Cache-Control': PUBLIC_CACHE });
  });

  // The runtime's return URL (design §8.1): finishes the flow it names for the person signed in
  // here, with the token Pinwall kept for them and that flow, whoever's link it was. A return
  // naming no flow of theirs uses nothing up. A browser session only.
  app.get(
    '/viewer-tokens/return/:server',
    resolveAuth({ bearer: [], cookies: true }),
    async (c) => {
      const { deps, auth, requestId } = c.var;
      const server = deps.config.mcpServers.find(
        (m) => m.name === c.req.param('server') && m.connectCompleteUrl !== null,
      );
      if (
        server === undefined ||
        server.connectCompleteUrl === null ||
        server.connectFlow === null
      ) {
        return c.notFound();
      }
      c.header('Cache-Control', 'no-store');
      c.header('Referrer-Policy', 'no-referrer');
      const page = (kind: 'connected' | 'expired' | 'failed', status: 200 | 400 | 410 | 502) =>
        c.html(renderConnectPage({ kind, title: server.title, requestId }), status);
      const url = new URL(c.req.url);
      const query = url.search.replace(/^\?/, '');
      const flow = url.searchParams.get(server.connectFlow.returnParam);
      if (
        query.length > MAX_RETURN_QUERY_CHARS ||
        flow === null ||
        flow.length === 0 ||
        flow.length > MAX_FLOW_CHARS
      ) {
        return page('expired', 400);
      }
      if (auth === null || auth.via !== 'session') {
        const returnTo = safeReturnTo(url.pathname + url.search, deps.config.publicOrigin);
        return c.redirect(
          publicUrl(deps.config, `/signin?return_to=${encodeURIComponent(returnTo)}`),
          302,
        );
      }

      const taken = await takePendingConnect(deps.db.db, deps.config.secretKey, {
        userId: auth.user.id,
        server,
        flow,
        now: deps.clock.now(),
      });
      if (taken === null) {
        deps.logger.info(
          { userId: auth.user.id, server: server.name, outcome: 'expired' },
          'MCP connection not finished: nothing kept for this person and flow',
        );
        return page('expired', 410);
      }
      const outcome = await completeConnect(server.connectCompleteUrl, {
        token: taken.token,
        query,
      });
      // Not answered: the flow may still be good, so a reload of this page tries again.
      if (outcome === 'unreachable' || outcome === 'timeout') await taken.restore();
      deps.logger.info(
        { userId: auth.user.id, server: server.name, outcome },
        outcome === 'ok'
          ? 'MCP connection finished'
          : 'MCP connection not finished: check connect_complete_url and the runtime',
      );
      return outcome === 'ok' ? page('connected', 200) : page('failed', 502);
    },
  );
}
