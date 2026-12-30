import { McpCallResult, McpOffer } from '@pinwall/shared';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { UserRow } from '../../src/db/schema.ts';
import { createShareLink } from '../../src/domain/shares.ts';
import { PENDING_CONNECT_TTL_MS, purgeExpiredConnects } from '../../src/mcp-tools/connect.ts';
import { viewerTokenIssuer } from '../../src/mcp-tools/viewer-token.ts';
import { apiInit, createSignedInUser, createUserToken } from '../helpers/auth.ts';
import { createTestContext, type TestContext } from '../helpers/context.ts';
import { dialects } from '../helpers/db.ts';
import { type FakeRuntime, startFakeRuntime } from '../helpers/mcp-runtime.ts';
import { publishFiles } from '../helpers/publish.ts';
import { type ErrorJson, restClient } from '../helpers/rest.ts';

const CONNECT_ORIGIN = 'https://connect.example.test';
const TOOLS = 'mcp__Linear__list_issues mcp__Linear__get_issue mcp__Linear__delete_issue';
const page = (tools = TOOLS) =>
  `<!doctype html><head><meta name="pinwall:mcp-tools" content="${tools}"></head><p>x</p>`;

describe.each(dialects)('MCP tool calls on %s', (dialect) => {
  let ctx: TestContext;
  let runtime: FakeRuntime;
  let logs: string[];

  async function start(servers?: (url: string) => unknown[]) {
    logs = [];
    runtime = await startFakeRuntime({
      jwks: async () =>
        (await (await ctx.request('/viewer-tokens/jwks.json')).json()) as {
          keys: Record<string, unknown>[];
        },
      issuer: 'http://pinwall.test/viewer-tokens',
    });
    const list = servers?.(runtime.url) ?? [
      {
        name: 'Linear',
        title: 'Linear',
        url: runtime.url,
        // delete_issue is declared by the page but not allowed by the admin.
        tools: { list_issues: 'list_issues', get_issue: 'get_issue', boom: 'boom' },
        connect_origins: [CONNECT_ORIGIN],
      },
    ];
    ctx = await createTestContext({
      dialect,
      log: (line) => logs.push(line),
      env: {
        PINWALL_PUBLIC_ORIGIN: 'http://pinwall.test',
        PINWALL_MCP_ALLOW_HTTP: 'true',
        PINWALL_MCP_SERVERS: JSON.stringify({ servers: list }),
      },
    });
  }

  beforeEach(() => start());
  afterEach(async () => {
    await runtime.close();
    await ctx.close();
  });

  async function setUp(html = page()) {
    const owner = await createSignedInUser(ctx, { name: 'Ada' });
    const viewer = await createSignedInUser(ctx, { kind: 'oidc', name: 'Vera' });
    const { artifact, version } = await publishFiles(ctx, owner.user, { 'index.html': html });
    return { owner, viewer, artifact, versionId: version.id };
  }

  const call = (cookie: string, id: string, body: unknown) =>
    restClient(ctx, cookie).post<ErrorJson & McpCallResult>(`/artifacts/${id}/mcp-call`, body);
  const allow = (cookie: string, id: string, body: unknown) =>
    restClient(ctx, cookie).post<ErrorJson>(`/artifacts/${id}/grants`, body);

  /** Calls, and allows what the `not_approved` answer offers. */
  async function approve(cookie: string, id: string, versionId: string) {
    const refused = await call(cookie, id, {
      version_id: versionId,
      tool: 'mcp__Linear__list_issues',
    });
    expect(refused.status).toBe(403);
    const offer = McpOffer.parse(refused.body.error.details);
    expect((await allow(cookie, id, { version_id: versionId, offer: offer.offer })).status).toBe(
      204,
    );
    return offer;
  }

  test('a viewer is asked first, then the call runs as them with a token for that one tool', async () => {
    const { viewer, artifact, versionId } = await setUp();

    const refused = await call(viewer.cookie, artifact.id, {
      version_id: versionId,
      tool: 'mcp__Linear__list_issues',
      arguments: { team: 'ENG' },
    });
    expect(refused.status).toBe(403);
    expect(refused.body.error.details).toMatchObject({ reason: 'not_approved' });
    // The dialog shows the declared tools the admin allows, and who published the version.
    expect(McpOffer.parse(refused.body.error.details)).toMatchObject({
      artifact_name: artifact.name,
      publisher_name: 'Ada',
      servers: [{ name: 'Linear', title: 'Linear', tools: ['list_issues', 'get_issue'] }],
    });
    // Nothing reached the runtime before the viewer allowed it.
    expect(runtime.authorizations).toEqual([]);

    await approve(viewer.cookie, artifact.id, versionId);
    const before = Math.floor(ctx.deps.clock.now() / 1000);
    const ok = await call(viewer.cookie, artifact.id, {
      version_id: versionId,
      tool: 'mcp__Linear__list_issues',
      arguments: { team: 'ENG' },
    });
    expect(ok.status).toBe(200);
    expect(McpCallResult.parse(ok.body).content).toEqual([
      { type: 'text', text: JSON.stringify({ sub: viewer.user.id, arguments: { team: 'ENG' } }) },
    ]);
    expect(runtime.calls).toEqual(['list_issues']);

    const [claims] = runtime.claims;
    expect(claims).toMatchObject({
      iss: viewerTokenIssuer(ctx.deps.config),
      sub: viewer.user.id,
      aud: runtime.url,
      client_id: 'pinwall',
      pinwall_artifact: artifact.id,
      pinwall_version: versionId,
      pinwall_tool: 'list_issues',
    });
    expect(Object.keys(claims ?? {}).sort()).toEqual(
      [
        'aud',
        'client_id',
        'exp',
        'iat',
        'iss',
        'jti',
        'pinwall_artifact',
        'pinwall_tool',
        'pinwall_version',
        'sub',
      ].sort(),
    );
    expect(Number(claims?.exp) - Number(claims?.iat)).toBe(120);
    expect(Number(claims?.iat)).toBeGreaterThanOrEqual(before);
    // Every request of the call carried the same token, and it never left the server otherwise.
    const tokens = new Set(runtime.authorizations);
    expect(tokens.size).toBe(1);
    const token = [...tokens][0]?.replace('Bearer ', '') ?? '';
    expect(JSON.stringify(ok.body)).not.toContain(token);
    expect(logs.join('\n')).not.toContain(token);
    expect(logs.join('\n')).not.toContain('ENG');
    expect(logs.some((line) => line.includes(claims?.jti ?? 'none'))).toBe(true);
  });

  test("the viewer's pages get the MCP functions; a share link's do not", async () => {
    const { owner, viewer, artifact } = await setUp();
    const plain = await publishFiles(ctx, owner.user, { 'index.html': '<p>no tools</p>' });
    const served = async (id: string, cookie: string) => {
      const grant = await restClient(ctx, cookie).get<{ url: string; mcp_key?: string }>(
        `/artifacts/${id}/versions/1/preview`,
      );
      expect(grant.status).toBe(200);
      return { key: grant.body.mcp_key, html: await (await ctx.request(grant.body.url)).text() };
    };
    // The page's tag and the viewer's grant carry the same key, for this one grant only.
    const mine = await served(artifact.id, viewer.cookie);
    expect(mine.key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(mine.html).toContain(`data-pinwall-mcp="${mine.key}"`);
    const renewed = await served(artifact.id, viewer.cookie);
    expect(renewed.key).toBeDefined();
    expect(renewed.key).not.toBe(mine.key);
    expect(renewed.html).toContain(`data-pinwall-mcp="${renewed.key}"`);
    const theirs = await served(artifact.id, owner.cookie);
    expect(theirs.key).toBeDefined();
    expect(theirs.key).not.toBe(mine.key);
    // An API token gets the grant, but no key: its pages' ports would be refused.
    const apiToken = await createUserToken(ctx, viewer.user.id);
    const bearer = await ctx.request(
      `/api/v1/artifacts/${artifact.id}/versions/1/preview`,
      apiInit(ctx, { method: 'GET', bearer: apiToken }),
    );
    expect(bearer.status).toBe(200);
    expect(await bearer.json()).not.toHaveProperty('mcp_key');
    const without = await served(plain.artifact.id, viewer.cookie);
    expect(without.key).toBeUndefined();
    expect(without.html).toContain('data-pinwall-annotator');
    expect(without.html).not.toContain('data-pinwall-mcp');
    const raw = await restClient(ctx, viewer.cookie).get<{ mcp_key?: string }>(
      `/artifacts/${artifact.id}/versions/1/preview?mode=raw`,
    );
    expect(raw.body.mcp_key).toBeUndefined();

    const { token } = await createShareLink(ctx.deps, owner.user, artifact.id, {
      versionId: null,
      password: null,
      expiresAt: null,
      // With comments the link's page is a review grant, with the annotator.
      allowComments: true,
    });
    const open = await ctx.request(`/api/v1/share/${token}`);
    expect(open.status).toBe(200);
    const url = ((await open.json()) as { content: { url: string } }).content.url;
    const page = await (await ctx.request(url)).text();
    expect(page).toContain('data-pinwall-annotator');
    expect(page).not.toContain('data-pinwall-mcp');
    expect(page).not.toContain(mine.key);
  });

  test('the issuer publishes its discovery document and keys', async () => {
    const discovery = await ctx.request('/viewer-tokens/.well-known/openid-configuration');
    expect(discovery.status).toBe(200);
    expect(discovery.headers.get('cache-control')).toBe('public, max-age=3600');
    expect(await discovery.json()).toEqual({
      issuer: 'http://pinwall.test/viewer-tokens',
      jwks_uri: 'http://pinwall.test/viewer-tokens/jwks.json',
      id_token_signing_alg_values_supported: ['ES256'],
      subject_types_supported: ['public'],
      response_types_supported: ['id_token'],
    });
    const jwks = (await (await ctx.request('/viewer-tokens/jwks.json')).json()) as {
      keys: Record<string, unknown>[];
    };
    expect(jwks.keys).toHaveLength(1);
    expect(jwks.keys[0]).toMatchObject({ kty: 'EC', crv: 'P-256', alg: 'ES256', use: 'sig' });
    expect(jwks.keys[0]).not.toHaveProperty('d');
    const pub = (await (await ctx.request('/api/v1/config/public')).json()) as Record<
      string,
      unknown
    >;
    expect(pub.mcp_tools).toBe(true);
  });

  test('checks run in order and nothing reaches the runtime before every one passes', async () => {
    const { owner, viewer, artifact, versionId } = await setUp();
    const stranger = await createSignedInUser(ctx, { kind: 'oidc' });
    const body = { version_id: versionId, tool: 'mcp__Linear__list_issues' };

    // 1. The artifact and the version.
    expect((await call(viewer.cookie, 'art_nope', body)).status).toBe(404);
    const other = await publishFiles(ctx, owner.user, { 'index.html': page() });
    expect(
      (await call(viewer.cookie, artifact.id, { ...body, version_id: other.version.id })).status,
    ).toBe(404);
    // 2. The body.
    expect((await call(viewer.cookie, artifact.id, { version_id: versionId })).status).toBe(400);
    // 3. Declared and allowed.
    for (const tool of [
      'mcp__Linear__delete_issue',
      'mcp__Linear__boom',
      'mcp__Other__x',
      'nope',
    ]) {
      const res = await call(viewer.cookie, artifact.id, { ...body, tool });
      expect(res.status, tool).toBe(409);
      expect(res.body.error.details).toEqual({ reason: 'tool_unavailable' });
    }
    // 5. Approval, per viewer.
    await approve(viewer.cookie, artifact.id, versionId);
    expect((await call(stranger.cookie, artifact.id, body)).status).toBe(403);
    expect(runtime.authorizations).toEqual([]);
    expect((await call(viewer.cookie, artifact.id, body)).status).toBe(200);
  });

  test('only a browser session may call or allow', async () => {
    const { viewer, artifact, versionId } = await setUp();
    const token = await createUserToken(ctx, viewer.user.id);
    for (const path of [`/artifacts/${artifact.id}/mcp-call`, `/artifacts/${artifact.id}/grants`]) {
      const res = await ctx.request(
        `/api/v1${path}`,
        apiInit(ctx, {
          method: 'POST',
          bearer: token,
          body: { version_id: versionId, tool: 'mcp__Linear__list_issues', offer: 'x' },
        }),
      );
      expect(res.status, path).toBe(403);
    }
  });

  test('a grant needs the offer the dialog showed', async () => {
    const { viewer, artifact, versionId } = await setUp();
    const stale = await allow(viewer.cookie, artifact.id, {
      version_id: versionId,
      offer: 'stale',
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error.details).toMatchObject({ reason: 'offer_changed' });
    // A renamed artifact changes what the dialog would show.
    const offer = (
      await call(viewer.cookie, artifact.id, {
        version_id: versionId,
        tool: 'mcp__Linear__list_issues',
      })
    ).body.error.details as McpOffer;
    await ctx.deps.db.db
      .updateTable('artifacts')
      .set({ name: 'Renamed' })
      .where('id', '=', artifact.id)
      .execute();
    const changed = await allow(viewer.cookie, artifact.id, {
      version_id: versionId,
      offer: offer.offer,
    });
    expect(changed.status).toBe(409);
    expect(changed.body.error.details).toMatchObject({
      reason: 'offer_changed',
      artifact_name: 'Renamed',
    });
  });

  test('the same publisher passes, another asks again, and publishers taking turns are asked once each', async () => {
    const { owner, viewer, artifact, versionId } = await setUp();
    const body = { version_id: versionId, tool: 'mcp__Linear__list_issues' };
    await approve(viewer.cookie, artifact.id, versionId);

    const publish = async (actor: UserRow, expected: string) => {
      const { version } = await publishFiles(
        ctx,
        actor,
        { 'index.html': page() },
        {
          kind: 'new_version',
          artifactId: artifact.id,
          expectedVersionId: expected,
        },
      );
      return version.id;
    };
    const v2 = await publish(owner.user, versionId);
    expect((await call(viewer.cookie, artifact.id, { ...body, version_id: v2 })).status).toBe(200);

    const editor = await createSignedInUser(ctx, { name: 'Ed' });
    const v3 = await publish(editor.user, v2);
    const asked = await call(viewer.cookie, artifact.id, { ...body, version_id: v3 });
    expect(asked.status).toBe(403);
    expect(asked.body.error.details).toMatchObject({
      reason: 'not_approved',
      publisher_name: 'Ed',
    });
    await approve(viewer.cookie, artifact.id, v3);

    const v4 = await publish(owner.user, v3);
    const v5 = await publish(editor.user, v4);
    for (const v of [v4, v5]) {
      expect((await call(viewer.cookie, artifact.id, { ...body, version_id: v })).status).toBe(200);
    }
    // Older versions call under the same rule.
    expect((await call(viewer.cookie, artifact.id, body)).status).toBe(200);
  });

  test('a version whose publisher is gone cannot call', async () => {
    const { viewer, artifact, versionId } = await setUp();
    await approve(viewer.cookie, artifact.id, versionId);
    await ctx.deps.db.db
      .updateTable('versions')
      .set({ created_by: null })
      .where('id', '=', versionId)
      .execute();
    const res = await call(viewer.cookie, artifact.id, {
      version_id: versionId,
      tool: 'mcp__Linear__list_issues',
    });
    expect(res.status).toBe(409);
  });

  test('an account to connect: the URL is shown only from an allowed origin', async () => {
    const { viewer, artifact, versionId } = await setUp();
    await approve(viewer.cookie, artifact.id, versionId);
    const body = { version_id: versionId, tool: 'mcp__Linear__list_issues' };

    runtime.tools.list_issues = {
      kind: 'connect',
      url: `${CONNECT_ORIGIN}/authorize?request_uri=x`,
    };
    const res = await call(viewer.cookie, artifact.id, body);
    expect(res.status).toBe(403);
    expect(res.body.error.details).toEqual({
      reason: 'auth_required',
      server: 'Linear',
      title: 'Linear',
      connect_url: `${CONNECT_ORIGIN}/authorize?request_uri=x`,
    });

    const host = new URL(CONNECT_ORIGIN).host;
    for (const url of [
      'https://evil.example/phish',
      // Same origin, but not a web page, or with credentials in it.
      `blob:${CONNECT_ORIGIN}/0b7c1c9e-0000-4000-8000-000000000000`,
      `${CONNECT_ORIGIN.replace('//', '//user:pw@')}/authorize`,
      `https://${host}.evil.example/authorize`,
    ]) {
      runtime.tools.list_issues = { kind: 'connect', url };
      const hidden = await call(viewer.cookie, artifact.id, body);
      expect(hidden.body.error.details, url).toMatchObject({
        reason: 'auth_required',
        connect_url: null,
      });
    }
  });

  test("the tool's own error is its answer; a refusal or too much is a setup problem", async () => {
    const { viewer, artifact, versionId } = await setUp();
    await approve(viewer.cookie, artifact.id, versionId);
    const body = { version_id: versionId, tool: 'mcp__Linear__list_issues' };

    runtime.tools.list_issues = { kind: 'error' };
    const failed = await call(viewer.cookie, artifact.id, body);
    expect(failed.status).toBe(200);
    expect(failed.body.isError).toBe(true);

    runtime.tools.list_issues = { kind: 'policy' };
    const policy = await call(viewer.cookie, artifact.id, body);
    expect(policy.status).toBe(502);
    expect(policy.body.error.details).toEqual({ outcome: 'refused' });
    expect(policy.body.error.message).not.toContain('policy');

    runtime.tools.list_issues = { kind: 'huge' };
    const huge = await call(viewer.cookie, artifact.id, body);
    expect(huge.status).toBe(502);
    expect(huge.body.error.details).toEqual({ outcome: 'too_large' });

    runtime.refuseAll = true;
    const refused = await call(viewer.cookie, artifact.id, body);
    expect(refused.status).toBe(502);
    expect(refused.body.error.details).toEqual({ outcome: 'refused' });
    expect(logs.some((line) => line.includes('check its token settings'))).toBe(true);
  });

  test('a session the runtime keeps is ended after the call', async () => {
    const { viewer, artifact, versionId } = await setUp();
    await approve(viewer.cookie, artifact.id, versionId);
    runtime.sessionful = true;
    const res = await call(viewer.cookie, artifact.id, {
      version_id: versionId,
      tool: 'mcp__Linear__list_issues',
    });
    expect(res.status).toBe(200);
    expect(runtime.ended).toEqual(['session-1']);
  });

  test('a runtime that cannot be reached', async () => {
    const { viewer, artifact, versionId } = await setUp();
    await approve(viewer.cookie, artifact.id, versionId);
    await runtime.close();
    const res = await call(viewer.cookie, artifact.id, {
      version_id: versionId,
      tool: 'mcp__Linear__list_issues',
    });
    expect(res.status).toBe(502);
    expect(res.body.error.details).toEqual({ outcome: 'unreachable' });
  });

  test('listing and revoking approvals; revoking stops calls', async () => {
    const { viewer, artifact, versionId } = await setUp();
    await approve(viewer.cookie, artifact.id, versionId);
    const api = restClient(ctx, viewer.cookie);
    const listed = await api.get<{ items: unknown[] }>('/me/grants');
    expect(listed.body.items).toEqual([
      {
        artifact_id: artifact.id,
        artifact_name: artifact.name,
        publishers: ['Ada'],
        capabilities: ['mcp:Linear/get_issue', 'mcp:Linear/list_issues'],
        created_at: expect.any(Number),
      },
    ]);
    expect((await api.del(`/me/grants/${artifact.id}`)).status).toBe(204);
    expect((await api.get<{ items: unknown[] }>('/me/grants')).body.items).toEqual([]);
    const res = await call(viewer.cookie, artifact.id, {
      version_id: versionId,
      tool: 'mcp__Linear__list_issues',
    });
    expect(res.status).toBe(403);

    await approve(viewer.cookie, artifact.id, versionId);
    expect((await api.del('/me/grants')).status).toBe(204);
    expect((await api.get<{ items: unknown[] }>('/me/grants')).body.items).toEqual([]);
  });

  test('at most 60 calls per person per artifact per minute', async () => {
    const { viewer, artifact, versionId } = await setUp();
    const body = { version_id: versionId, tool: 'mcp__Linear__list_issues' };
    for (let i = 0; i < 60; i++) {
      expect((await call(viewer.cookie, artifact.id, body)).status).toBe(403);
    }
    expect((await call(viewer.cookie, artifact.id, body)).status).toBe(429);
  });

  describe('finishing a connection through Pinwall', () => {
    /** Restarts with `connect_complete_url` set; every call then needs a connection. */
    async function withComplete(extra: Record<string, unknown> = {}) {
      await runtime.close();
      await ctx.close();
      await start((url) => [
        {
          name: 'Linear',
          url,
          tools: { list_issues: 'list_issues', get_issue: 'get_issue' },
          connect_origins: [CONNECT_ORIGIN],
          connect_complete_url: runtime.completeUrl,
          connect_flow: { link_param: 'request_uri', return_param: 'session_id' },
          ...extra,
        },
      ]);
      runtime.tools.list_issues = {
        kind: 'connect',
        url: `${CONNECT_ORIGIN}/authorize?request_uri={flow}`,
      };
      runtime.tools.get_issue = {
        kind: 'connect',
        url: `${CONNECT_ORIGIN}/authorize?request_uri={flow}`,
      };
    }
    /** The person's call, refused for a connection: the flow of the link they are shown. */
    async function connectLink(
      cookie: string,
      id: string,
      versionId: string,
      tool = 'list_issues',
    ) {
      const res = await call(cookie, id, { version_id: versionId, tool: `mcp__Linear__${tool}` });
      expect(res.body.error.details).toMatchObject({ reason: 'auth_required' });
      const link = new URL(String((res.body.error.details as { connect_url: string }).connect_url));
      return link.searchParams.get('request_uri') ?? '';
    }
    const back = (flow: string | null, cookie?: string, extra = '') =>
      ctx.request(
        `/viewer-tokens/return/Linear?${flow === null ? '' : `session_id=${encodeURIComponent(flow)}&`}completion_code=c${extra}`,
        cookie === undefined ? {} : { headers: { cookie } },
      );
    const pending = () => ctx.deps.db.db.selectFrom('mcp_pending_connects').selectAll().execute();
    const finished = () => [...runtime.flows.values()].filter((f) => f.finished).length;

    async function twoViewers() {
      await withComplete();
      const { owner, viewer, artifact, versionId } = await setUp();
      await approve(viewer.cookie, artifact.id, versionId);
      await approve(owner.cookie, artifact.id, versionId);
      return { owner, viewer, artifact, versionId };
    }

    test('the exact token that started a flow finishes it, once, for the person who comes back', async () => {
      const { viewer, artifact, versionId } = await twoViewers();
      const flow = await connectLink(viewer.cookie, artifact.id, versionId);
      const rows = await pending();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ user_id: viewer.user.id, server: 'Linear', flow });
      const started = runtime.flows.get(flow)?.token ?? '';
      expect(rows[0]?.sealed_token).not.toContain(started.split('.')[1]);

      // Signed out: sign in first, then back here; nothing is used up on the way.
      const signedOut = await back(flow);
      expect(signedOut.status).toBe(302);
      expect(signedOut.headers.get('location')).toContain('/signin?return_to=');
      expect(await pending()).toHaveLength(1);

      const done = await back(flow, viewer.cookie);
      expect(done.status).toBe(200);
      expect(done.headers.get('cache-control')).toBe('no-store');
      expect(await done.text()).toContain('Linear is connected');
      expect(runtime.completions.at(-1)?.token).toBe(started);
      expect(finished()).toBe(1);
      expect(await pending()).toEqual([]);

      expect((await back(flow, viewer.cookie)).status).toBe(410);
      expect(runtime.completions).toHaveLength(1);
      expect(logs.join('\n')).not.toContain(started);
    });

    test('two tools, two tabs: each link finishes with its own token, in any order', async () => {
      const { viewer, artifact, versionId } = await twoViewers();
      const first = await connectLink(viewer.cookie, artifact.id, versionId);
      const second = await connectLink(viewer.cookie, artifact.id, versionId, 'get_issue');
      expect(first).not.toBe(second);
      expect((await back(second, viewer.cookie)).status).toBe(200);
      expect((await back(first, viewer.cookie)).status).toBe(200);
      expect(finished()).toBe(2);
    });

    test('a forwarded link finishes nothing, both ways, and both people can still finish their own', async () => {
      const { owner, viewer, artifact, versionId } = await twoViewers();
      const vera = await connectLink(viewer.cookie, artifact.id, versionId);
      const ada = await connectLink(owner.cookie, artifact.id, versionId);

      expect((await back(vera, owner.cookie)).status).toBe(410);
      expect((await back(ada, viewer.cookie)).status).toBe(410);
      expect(runtime.completions).toEqual([]);
      expect(await pending()).toHaveLength(2);

      expect((await back(vera, viewer.cookie)).status).toBe(200);
      expect((await back(ada, owner.cookie)).status).toBe(200);
      expect(finished()).toBe(2);
    });

    test('a return naming no flow, or a stale one, uses nothing up', async () => {
      const { viewer, artifact, versionId } = await twoViewers();
      const flow = await connectLink(viewer.cookie, artifact.id, versionId);
      expect((await back(null, viewer.cookie)).status).toBe(400);
      expect((await back('', viewer.cookie)).status).toBe(400);
      expect((await back('urn:flow:999', viewer.cookie)).status).toBe(410);
      expect((await back(flow, viewer.cookie, `&pad=${'x'.repeat(9000)}`)).status).toBe(400);
      // Two flow ids: Pinwall and the endpoint might each read another.
      expect((await back(flow, viewer.cookie, '&session_id=urn%3Aflow%3A2')).status).toBe(400);
      expect(runtime.completions).toEqual([]);
      expect((await back(flow, viewer.cookie)).status).toBe(200);
    });

    test('two returns at once finish the flow once', async () => {
      const { viewer, artifact, versionId } = await twoViewers();
      const flow = await connectLink(viewer.cookie, artifact.id, versionId);
      const answers = await Promise.all([back(flow, viewer.cookie), back(flow, viewer.cookie)]);
      expect(answers.map((r) => r.status).sort()).toEqual([200, 410]);
      expect(runtime.completions).toHaveLength(1);
    });

    test('expired, or kept under other settings: not sent', async () => {
      const { viewer, artifact, versionId } = await twoViewers();
      const flow = await connectLink(viewer.cookie, artifact.id, versionId);
      await ctx.deps.db.db.updateTable('mcp_pending_connects').set({ expires_at: 0 }).execute();
      expect((await back(flow, viewer.cookie)).status).toBe(410);

      const again = await connectLink(viewer.cookie, artifact.id, versionId);
      await ctx.deps.db.db.updateTable('mcp_pending_connects').set({ config: 'other' }).execute();
      expect((await back(again, viewer.cookie)).status).toBe(410);
      expect(runtime.completions).toEqual([]);
    });

    test('a refusal or a redirect says to start again; the redirect is not followed', async () => {
      const { viewer, artifact, versionId } = await twoViewers();
      runtime.completeStatus = 302;
      const flow = await connectLink(viewer.cookie, artifact.id, versionId);
      const res = await back(flow, viewer.cookie);
      expect(res.status).toBe(502);
      expect(await res.text()).toContain('could not be connected');
      expect(runtime.completions).toHaveLength(1);
    });

    test('a completion endpoint that does not answer leaves the flow to try again', async () => {
      await withComplete({ connect_complete_url: 'http://127.0.0.1:1/complete' });
      const { viewer, artifact, versionId } = await setUp();
      await approve(viewer.cookie, artifact.id, versionId);
      const flow = await connectLink(viewer.cookie, artifact.id, versionId);
      expect((await back(flow, viewer.cookie)).status).toBe(502);
      expect(await pending()).toHaveLength(1);
    });

    test('a bearer token cannot finish a connection', async () => {
      const { viewer, artifact, versionId } = await twoViewers();
      const flow = await connectLink(viewer.cookie, artifact.id, versionId);
      const apiToken = await createUserToken(ctx, viewer.user.id);
      const res = await ctx.request(
        `/viewer-tokens/return/Linear?session_id=${encodeURIComponent(flow)}`,
        apiInit(ctx, { bearer: apiToken }),
      );
      expect(res.status).not.toBe(200);
      expect(runtime.completions).toEqual([]);
    });

    test('nothing is kept for a link the viewer is not shown, and at most five per server', async () => {
      const { viewer, artifact, versionId } = await twoViewers();
      runtime.tools.list_issues = {
        kind: 'connect',
        url: 'https://evil.example/a?request_uri={flow}',
      };
      await call(viewer.cookie, artifact.id, {
        version_id: versionId,
        tool: 'mcp__Linear__list_issues',
      });
      expect(await pending()).toEqual([]);

      // A shown link without exactly one flow id: no Connect button, nothing kept.
      for (const url of [
        `${CONNECT_ORIGIN}/authorize`,
        `${CONNECT_ORIGIN}/authorize?request_uri={flow}&request_uri=other`,
      ]) {
        runtime.tools.list_issues = { kind: 'connect', url };
        const res = await call(viewer.cookie, artifact.id, {
          version_id: versionId,
          tool: 'mcp__Linear__list_issues',
        });
        expect(res.body.error.details, url).toMatchObject({ connect_url: null });
      }
      expect(await pending()).toEqual([]);
      expect(logs.join('\n')).toContain('no single flow id');

      runtime.tools.list_issues = {
        kind: 'connect',
        url: `${CONNECT_ORIGIN}/authorize?request_uri={flow}`,
      };
      for (let i = 0; i < 7; i += 1) {
        await connectLink(viewer.cookie, artifact.id, versionId);
      }
      expect(await pending()).toHaveLength(5);
    });

    test('expired kept tokens are swept', async () => {
      const { viewer, artifact, versionId } = await twoViewers();
      await connectLink(viewer.cookie, artifact.id, versionId);
      await purgeExpiredConnects(ctx.deps.db.db, Date.now() + PENDING_CONNECT_TTL_MS + 1);
      expect(await pending()).toEqual([]);
    });
  });
  test('without connect_complete_url nothing is kept and there is no return route', async () => {
    const { viewer, artifact, versionId } = await setUp();
    await approve(viewer.cookie, artifact.id, versionId);
    runtime.tools.list_issues = { kind: 'connect', url: `${CONNECT_ORIGIN}/authorize` };
    await call(viewer.cookie, artifact.id, {
      version_id: versionId,
      tool: 'mcp__Linear__list_issues',
    });
    expect(await ctx.deps.db.db.selectFrom('mcp_pending_connects').selectAll().execute()).toEqual(
      [],
    );
    expect(
      (await ctx.request('/viewer-tokens/return/Linear', { headers: { cookie: viewer.cookie } }))
        .status,
    ).toBe(404);
  });
});

describe('MCP tools switched off', () => {
  let ctx: TestContext;
  beforeEach(async () => {
    ctx = await createTestContext();
  });
  afterEach(() => ctx.close());

  test('no issuer is published and no tool can be called', async () => {
    expect((await ctx.request('/viewer-tokens/jwks.json')).status).toBe(404);
    expect((await ctx.request('/viewer-tokens/.well-known/openid-configuration')).status).toBe(404);
    const pub = (await (await ctx.request('/api/v1/config/public')).json()) as Record<
      string,
      unknown
    >;
    expect(pub).not.toHaveProperty('mcp_tools');
    const owner = await createSignedInUser(ctx);
    const { artifact, version } = await publishFiles(ctx, owner.user, { 'index.html': page() });
    const res = await restClient(ctx, owner.cookie).post<ErrorJson>(
      `/artifacts/${artifact.id}/mcp-call`,
      { version_id: version.id, tool: 'mcp__Linear__list_issues' },
    );
    expect(res.status).toBe(409);
    expect(res.body.error.details).toEqual({ reason: 'tool_unavailable' });
  });
});
