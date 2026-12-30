# MCP tools

How to let a published page show live data from the viewer's own accounts, such as their open
Linear issues, by calling read-only tools through an MCP runtime you run. Each call is made as the
person viewing the page, never as the publisher or as Pinwall.

- [How it works](#how-it-works)
- [What the runtime must do](#what-the-runtime-must-do)
- [Configure Pinwall](#configure-pinwall)
- [Declare tools in a page](#declare-tools-in-a-page)
- [What viewers see](#what-viewers-see)
- [Limits](#limits)
- [Example: AWS AgentCore Gateway](#example-aws-agentcore-gateway)
- [Troubleshooting](#troubleshooting)

## How it works

A page names the tools it calls in its entry page, and calls them from its scripts:

```js
const result = await window.cowork.callMcpTool('mcp__Linear__list_issues', { assignee: 'me' });
```

The call goes from the page to the review viewer, and from the viewer to the Pinwall server, which
checks it and then calls the tool on the MCP runtime itself. For each call Pinwall signs a short
token (ES256, 120 seconds) that names the viewer (`sub`, their Pinwall user id), the runtime
(`aud`) and the one tool (`pinwall_tool`). The runtime checks that token, holds each viewer's own
sign-in to the outside service (their Linear OAuth grant, for example) and makes the call. Pinwall
never holds an outside account's credentials, and the token never reaches a browser.

A viewer allows a page once, in Pinwall's own dialog. The approval covers the page's tools for later
versions from the same publisher; a version from someone else asks again. Approvals name the page's
tools, not the runtime behind them: when you point a tool at another runtime or another runtime
tool, approvals stay, as the dialog tells viewers. To have viewers approve again, give the tool a new
name in `tools`, which pages then declare.

Pages call tools only in the review viewer, for people signed in to Pinwall. A share link, a raw
link and an API token never call tools. The database gets one new table, `artifact_grants`, for the
approvals.

## What the runtime must do

Pinwall cannot see what the runtime enforces, so this is the contract. The runtime must:

- verify the token's issuer, its ES256 signature against Pinwall's published keys, its audience
  and its expiry;
- refuse a call unless the token's `pinwall_tool` claim equals the tool called;
- keep viewers' outside sign-ins apart by `sub`;
- bind a finished outside sign-in only to the viewer whose token started it.

The runtime is trusted: it holds every viewer's outside sign-in. Allow only tools that read, and
only those whose results you are happy for a page's scripts to see: a page the viewer allowed can
read what the tool returns and could send it elsewhere. Pinwall does not trust a tool's own
`readOnlyHint`.

Pinwall publishes the token issuer while the feature is on:

| | |
| --- | --- |
| Issuer | `<PINWALL_PUBLIC_ORIGIN>/viewer-tokens` |
| Discovery | `<PINWALL_PUBLIC_ORIGIN>/viewer-tokens/.well-known/openid-configuration` |
| Keys | `<PINWALL_PUBLIC_ORIGIN>/viewer-tokens/jwks.json` |
| `client_id` claim | `pinwall` |

**Admin, Configuration** shows them under **MCP tools**. The signing key comes from
`PINWALL_SECRET_KEY`: rotating that key rotates this one, and calls fail until the runtime fetches
the keys again (most cache them for up to an hour).

## Configure Pinwall

`PINWALL_MCP_SERVERS` is JSON with one key, `servers`, a list of at most 20 runtimes and 200 tools,
at most 64 KiB in all. It is a secret setting, so it can be given as `PINWALL_MCP_SERVERS_FILE`.
Unset means off. Changing it takes a restart.

```json
{
  "servers": [
    {
      "name": "Linear",
      "title": "Linear",
      "url": "https://gateway.example/mcp",
      "audience": "https://gateway.example",
      "tools": {
        "list_issues": "linear___list_issues",
        "get_issue": "linear___get_issue"
      },
      "connect_origins": ["https://connect.gateway.example"],
      "connect_complete_url": "https://connect-complete.internal.example/complete",
      "connect_flow": { "link_param": "request_uri", "return_param": "session_id" }
    }
  ]
}
```

| Field | |
| --- | --- |
| `name` | The `<server>` in page tool names: letters and digits, with single `-` or `_` between them, at most 40. Unique, ignoring case. |
| `title` | What viewers see in the dialog. Default: `name`. |
| `url` | The runtime's MCP endpoint, `https:` only. `http:` needs `PINWALL_MCP_ALLOW_HTTP=true`, for local development. |
| `audience` | The token's `aud`. Default: `url`, so each runtime gets its own audience. Servers may share an audience only at the same origin, and only when they are one runtime (targets of one gateway): a token for one is good at the other. Give separate runtimes behind one proxy their own audiences. |
| `tools` | The allowlist: the page's tool name → the runtime's name for it. A tool not listed cannot be called. |
| `connect_origins` | Optional. Origins of the runtime's "connect your account" links that Pinwall may show viewers (at most 10). Without them, viewers are told to connect but get no button. |
| `connect_complete_url` | Optional. Where Pinwall finishes a viewer's connection, for runtimes that bind a sign-in only with the token that started it (see below). Same URL rules as `url`. Without it, the runtime finishes connections on its own. |
| `connect_flow` | With `connect_complete_url`, and only with it: `link_param`, the query parameter of the connect link that names its flow, and `return_param`, the one of the return URL that names it again. |

A bad value stops Pinwall at startup, naming the server and the field.

### Finishing a connection through Pinwall

Some runtimes, AgentCore among them, bind a viewer's finished outside sign-in only with the very
token that started it, and only Pinwall has that token. With `connect_complete_url` set:

1. When a call is refused because the viewer must connect, and the connect link is one Pinwall
   shows (its origin is in `connect_origins`), Pinwall keeps the token it sent under the link's
   flow (`link_param`): sealed with a key derived from `PINWALL_SECRET_KEY`, for 10 minutes, at
   most five per viewer and server, in the `mcp_pending_connects` table, with a hash of the
   server's `url`, `audience` and `connect_complete_url`. Backups leave that table out, and an
   hourly job deletes expired rows.
2. Set the runtime's return URL for the outside service to
   `<PINWALL_PUBLIC_ORIGIN>/viewer-tokens/return/<name>`.
3. There Pinwall asks the person to sign in if they are not, takes **their** kept token for the
   flow the return names (`return_param`), deletes it, and sends `POST <connect_complete_url>`
   with `{"token": "…", "query": "…"}`, the return URL's query as it arrived. Any 2xx means
   connected; the page says so, or says to start again. When the endpoint cannot be reached or
   does not answer in 10 seconds, the token is kept, and reloading the page tries again.

Each connect link finishes with the token that started it, so two tools or two tabs connecting at
once do not get in each other's way. A forwarded link finishes nothing: whoever comes back signed
in as someone else has no token kept for that flow, so nothing is sent and nothing of theirs or
the sender's is used up. A return naming no flow of the person's, or naming one twice, uses
nothing up either. A token kept under other server settings is not sent. A connect link without
exactly one flow id gets no Connect button, and is logged.

The flow id is in the connect link, so the person who started a flow knows it. Pinwall cannot
tell whether the sign-in at the outside service happened in their browser: someone could forward
their link, let another person sign in, then open the return URL themselves. The runtime must
close that gap with a proof that only reaches the browser that signed in, and the endpoint must
require it and pass it on. On AgentCore that is `completion_code`.

The token may still be valid for calls for up to two minutes. The endpoint must use it only to
finish the sign-in, and must not log it or the request body.

## Declare tools in a page

Name the tools in the entry page's `<head>`, separated by spaces, at most 32:

```html
<meta name="pinwall:mcp-tools" content="mcp__Linear__list_issues mcp__Linear__get_issue">
```

A name is `mcp__<server>__<tool>`, as in Claude Desktop. Pinwall reads the tag when the version is
published; a name it cannot use is dropped with a publish warning. A tool the admin has not
configured is not refused at publish, so a page can be published before the runtime is ready.

The page then has two functions, defined before its own scripts run, in the top page of the review
frame only:

- `window.cowork.callMcpTool(name, args)`, as Claude Desktop gives pages. A page that defines its
  own `window.cowork` keeps it.
- `window.pinwall.mcp.callTool(name, args)`.

Each resolves to the tool's MCP `CallToolResult` (`content`, maybe `structuredContent`, and
`isError: true` for the tool's own error) and rejects with an `Error` whose `code` is one of
`not_approved`, `auth_required`, `tool_unavailable`, `rate_limited` or `failed`. Write the page so
that it still works without them: on a share link, a raw link, or a server without tools, they are
not there.

```js
async function load() {
  if (!window.cowork) return showSample();
  try {
    const r = await window.cowork.callMcpTool('mcp__Linear__list_issues', { assignee: 'me' });
    if (r.isError) return showSample();
    show(r.structuredContent ?? JSON.parse(r.content[0].text));
  } catch {
    showSample();
  }
}
```

## What viewers see

- **The first call** shows a bar over the page: "This page wants to use your accounts", with
  **Review**. The dialog opens only from that button, so a page cannot time a dialog to catch a
  click. It names the artifact, its publisher and each tool, and says that the page can read what
  the tools return. **Allow** allows every tool the page declares that you configured; the calls that
  waited then go through every check again. **Not now** fails them.
- **An account to connect** shows "Connect *Linear* to see live data on this page". **Connect at
  *host*** opens the runtime's link in a new tab, only when it is an http(s) link without
  credentials whose origin is in `connect_origins`; the bar then offers **Reload page**.
- **Not now** holds until the viewer reloads or opens another version: the page's later calls fail
  with `not_approved` without asking again.
- **Settings, Connected pages** lists the pages a person allowed and revokes one or all. Revoking
  does not sign them out of the outside service.

## Limits

- 60 calls per person per artifact per minute, and 300 per person; 4 at once per person and 32 per
  Pinwall process. More are refused with `rate_limited`.
- 30 seconds and 1 MiB of answer per call. A call's request, arguments included, is at most 64 KiB.
- No retries. The runtime's own error text is not passed on: a refusal is logged on the server
  with what to check, and the page gets `failed`.
- One line is logged per call with the ids, server, tool, outcome, duration and the token's `jti`,
  never the arguments, the result or the token. `pinwall_mcp_tool_calls_total{outcome}` counts calls.

## Example: AWS AgentCore Gateway

1. Create the gateway with a custom JWT authorizer: discovery URL as above, allowed audience the
   server's `audience`, allowed client `pinwall`.
2. Add the outside service as a target with an OAuth credential provider, so each viewer signs in
   to it once and the gateway keeps that sign-in by the token's `sub`.
3. Enforce `pinwall_tool` with a Cedar policy per allowed tool:

   ```cedar
   permit(
     principal is AgentCore::OAuthUser,
     action == AgentCore::Action::"linear___list_issues",
     resource == AgentCore::Gateway::"<gateway ARN>"
   ) when {
     principal.hasTag("pinwall_tool") && principal.getTag("pinwall_tool") == "linear___list_issues"
   };
   ```

4. Add the gateway to `PINWALL_MCP_SERVERS` with the gateway's names for its tools, and the
   gateway's authorization host (`https://bedrock-agentcore.<region>.amazonaws.com`) in
   `connect_origins`.
5. Set the credential provider's return URL to Pinwall's (above), and run a small endpoint at
   `connect_complete_url` that calls `CompleteResourceTokenAuth` with the query's `session_id` as
   the session URI, its `completion_code` as `completionCode` (refuse a return without one), and
   `{ userToken: token }` as the user, and answers 2xx only when that call succeeds. Its role needs `bedrock-agentcore:CompleteResourceTokenAuth` and
   `secretsmanager:GetSecretValue` on the `bedrock-agentcore-identity*` secrets, since the call
   reads the credential provider's client secret. It holds no state. Reach it from Pinwall only, on a private network; a secret in its
   URL would show in access logs. Set `connect_flow` to `request_uri` and `session_id`, the
   parameters that carry the session in the connect link and in the return. Also keep return-URL
   queries out of load balancer and proxy logs.

A runtime that cannot enforce `pinwall_tool` can still be used, but a token leaked from its logs
would then open the viewer's other tools for two minutes. Use such a runtime for read-only targets
only.

## Troubleshooting

| What happens | Check |
| --- | --- |
| The page has no `window.cowork` | The page is opened in the review viewer, signed in, and its entry page declares tools. `PINWALL_MCP_SERVERS` is set. |
| `tool_unavailable` | The name is in the page's tag and in the server's `tools`, and the version's publisher still has an account. |
| `failed`, logged as `refused` | The runtime refused the token: issuer, audience, client id, or keys cached from before a secret key rotation. |
| `failed`, logged as `unreachable` or `timeout` | The runtime's URL from the Pinwall server, and its response time. |
| "Start again to connect" after signing in | More than 10 minutes passed, the link was used already, or another person started it. The viewer reloads the page and chooses **Connect** again. If it happens every time, `connect_flow` does not name the parameters that carry the same flow id in the link and the return. |
| "could not be connected" | `connect_complete_url` answered other than 2xx, or could not be reached: logged as `MCP connection not finished` with the outcome. |
