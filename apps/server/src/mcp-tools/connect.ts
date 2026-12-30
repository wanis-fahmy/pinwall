import type { Db } from '../auth/passkeys.ts';
import { decryptString, deriveKey, encryptString } from '../lib/crypto.ts';
import { PINWALL_VERSION } from '../version.ts';

/*
 * Finishing a viewer's connection to an outside account through Pinwall (design 2026-12-29,
 * §8.1). A runtime such as AgentCore binds a finished sign-in only with the very token that
 * started it, and only Pinwall holds that token and knows who is in the browser. So when a call
 * is refused with -32042, Pinwall keeps that token for the viewer and server, and the runtime's
 * return URL comes back through Pinwall, which sends it on for the person signed in, never for
 * whoever holds the link.
 */

/** How long a refused token is kept: the runtime's connect window. */
export const PENDING_CONNECT_TTL_MS = 10 * 60 * 1000;
/** How long the completion request may take. */
export const CONNECT_COMPLETE_TIMEOUT_MS = 10_000;
/** The longest return-URL query sent on. */
export const MAX_RETURN_QUERY_CHARS = 8 * 1024;

function sealKey(secret: Buffer | null): Buffer {
  if (secret === null) throw new Error('The instance secret is not loaded');
  return deriveKey(secret, 'mcp-pending-connect');
}

/**
 * Keeps `token`, sealed, as the person's connection under way for `server`, replacing an older
 * one, and drops every expired one while at it.
 */
export async function keepPendingConnect(
  db: Db,
  secret: Buffer | null,
  p: { userId: string; server: string; token: string; now: number },
): Promise<void> {
  const row = {
    user_id: p.userId,
    server: p.server,
    sealed_token: encryptString(sealKey(secret), p.token),
    expires_at: p.now + PENDING_CONNECT_TTL_MS,
  };
  await db.deleteFrom('mcp_pending_connects').where('expires_at', '<=', p.now).execute();
  await db
    .insertInto('mcp_pending_connects')
    .values(row)
    .onConflict((oc) =>
      oc
        .columns(['user_id', 'server'])
        .doUpdateSet({ sealed_token: row.sealed_token, expires_at: row.expires_at }),
    )
    .execute();
}

/**
 * Takes the person's kept token for `server` and deletes it, so it finishes one connection at
 * most; null when there is none or it expired.
 */
export async function takePendingConnect(
  db: Db,
  secret: Buffer | null,
  p: { userId: string; server: string; now: number },
): Promise<string | null> {
  const row = await db
    .deleteFrom('mcp_pending_connects')
    .where('user_id', '=', p.userId)
    .where('server', '=', p.server)
    .returning(['sealed_token', 'expires_at'])
    .executeTakeFirst();
  if (row === undefined || row.expires_at <= p.now) return null;
  try {
    return decryptString(sealKey(secret), row.sealed_token);
  } catch {
    // Sealed under a secret that has since been rotated.
    return null;
  }
}

export type CompleteOutcome = 'ok' | 'refused' | 'unreachable' | 'timeout';

/**
 * `POST <url>` with `{ token, query }`, under the outbound rules of calls: no redirects, a time
 * limit, and the answer's body never read. Any 2xx is success. Nothing the endpoint says is
 * passed on.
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
