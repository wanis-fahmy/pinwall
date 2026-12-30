import { createHash } from 'node:crypto';
import type { Db } from '../auth/passkeys.ts';
import type { McpServerConfig } from '../config/types.ts';
import { decryptString, deriveKey, encryptString } from '../lib/crypto.ts';
import { PINWALL_VERSION } from '../version.ts';

/*
 * Finishing a viewer's connection to an outside account through Pinwall (design 2026-12-29,
 * §8.1). A runtime such as AgentCore binds a finished sign-in only with the very token that
 * started it, and only Pinwall holds that token and knows who is in the browser. So when a call
 * is refused with -32042, Pinwall keeps that token under the connect link's flow id, and the
 * runtime's return URL, which names the flow again, comes back through Pinwall. Pinwall sends on
 * the token of that flow kept for the person signed in, never for whoever holds the link, and a
 * return that names no flow of theirs uses nothing up.
 */

/** How long a refused token is kept: the runtime's connect window. */
export const PENDING_CONNECT_TTL_MS = 10 * 60 * 1000;
/** Connections under way per person and server; the oldest goes when another comes. */
export const MAX_PENDING_PER_SERVER = 5;
/** How long the completion request may take. */
export const CONNECT_COMPLETE_TIMEOUT_MS = 10_000;
/** The longest return-URL query sent on. */
export const MAX_RETURN_QUERY_CHARS = 8 * 1024;
/** The longest flow id kept. */
export const MAX_FLOW_CHARS = 512;

function sealKey(secret: Buffer | null): Buffer {
  if (secret === null) throw new Error('The instance secret is not loaded');
  return deriveKey(secret, 'mcp-pending-connect');
}

/**
 * The server settings a kept token may be sent under: after a change to where it goes, to whom
 * it was for, or how flows are named, a connection under way is started again.
 */
export function configHash(server: McpServerConfig): string {
  return createHash('sha256')
    .update(
      JSON.stringify([server.url, server.audience, server.connectCompleteUrl, server.connectFlow]),
    )
    .digest('base64url');
}

/**
 * The flow id the query parameter `param` gives: exactly one, not empty, at most
 * `MAX_FLOW_CHARS`. Null otherwise: with two, Pinwall and the completion endpoint could each read
 * another one.
 */
export function flowIn(params: URLSearchParams, param: string): string | null {
  const all = params.getAll(param);
  const flow = all.length === 1 ? all[0] : undefined;
  return flow !== undefined && flow.length > 0 && flow.length <= MAX_FLOW_CHARS ? flow : null;
}

export interface PendingConnect {
  userId: string;
  server: McpServerConfig;
  flow: string;
}

/**
 * Keeps `token` as the person's connection under way for the flow, alongside their others for
 * the server, dropping their oldest past `MAX_PENDING_PER_SERVER`. A flow already kept keeps its
 * first token.
 */
export async function keepPendingConnect(
  db: Db,
  secret: Buffer | null,
  p: PendingConnect & { token: string; now: number },
): Promise<void> {
  await db
    .insertInto('mcp_pending_connects')
    .values({
      user_id: p.userId,
      server: p.server.name,
      flow: p.flow,
      config: configHash(p.server),
      sealed_token: encryptString(sealKey(secret), p.token),
      expires_at: p.now + PENDING_CONNECT_TTL_MS,
    })
    .onConflict((oc) => oc.columns(['user_id', 'server', 'flow']).doNothing())
    .execute();
  const older = await db
    .selectFrom('mcp_pending_connects')
    .select('flow')
    .where('user_id', '=', p.userId)
    .where('server', '=', p.server.name)
    .orderBy('expires_at', 'desc')
    .limit(1000)
    .offset(MAX_PENDING_PER_SERVER)
    .execute();
  if (older.length === 0) return;
  await db
    .deleteFrom('mcp_pending_connects')
    .where('user_id', '=', p.userId)
    .where('server', '=', p.server.name)
    .where(
      'flow',
      'in',
      older.map((r) => r.flow),
    )
    .execute();
}

/** A kept token taken for one completion; `restore` puts it back as it was. */
export interface TakenConnect {
  token: string;
  restore(): Promise<void>;
}

/**
 * Takes the person's kept token for the flow and deletes it, so one return finishes it at most,
 * even two at once; null when there is none, it expired, or the server's settings changed since.
 */
export async function takePendingConnect(
  db: Db,
  secret: Buffer | null,
  p: PendingConnect & { now: number },
): Promise<TakenConnect | null> {
  const row = await db
    .deleteFrom('mcp_pending_connects')
    .where('user_id', '=', p.userId)
    .where('server', '=', p.server.name)
    .where('flow', '=', p.flow)
    .returningAll()
    .executeTakeFirst();
  if (row === undefined || row.expires_at <= p.now || row.config !== configHash(p.server)) {
    return null;
  }
  let token: string;
  try {
    token = decryptString(sealKey(secret), row.sealed_token);
  } catch {
    // Sealed under a secret that has since been rotated.
    return null;
  }
  return {
    token,
    restore: async () => {
      await db
        .insertInto('mcp_pending_connects')
        .values(row)
        .onConflict((oc) => oc.columns(['user_id', 'server', 'flow']).doNothing())
        .execute();
    },
  };
}

/** Deletes expired kept tokens; run hourly whether or not MCP tools are configured. */
export async function purgeExpiredConnects(db: Db, now: number): Promise<void> {
  await db.deleteFrom('mcp_pending_connects').where('expires_at', '<=', now).execute();
}

export type CompleteOutcome = 'ok' | 'refused' | 'unreachable' | 'timeout';

/**
 * `POST <url>` with `{ token, query }`, under the outbound rules of calls: no redirects (a 3xx
 * is a refusal, its target never asked), a time limit, and the answer's body never read. Any 2xx
 * is success. Nothing the endpoint says is passed on.
 */
export async function completeConnect(
  url: string,
  body: { token: string; query: string },
  timeoutMs = CONNECT_COMPLETE_TIMEOUT_MS,
): Promise<CompleteOutcome> {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': `Pinwall/${PINWALL_VERSION}`,
      },
      body: JSON.stringify(body),
      redirect: 'manual',
      signal,
    });
    await res.body?.cancel().catch(() => {});
    return res.status >= 200 && res.status < 300 ? 'ok' : 'refused';
  } catch {
    return signal.aborted ? 'timeout' : 'unreachable';
  }
}
