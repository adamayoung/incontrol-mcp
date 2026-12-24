# CLAUDE.md

Read-only MCP server for a Land Rover, on JLR's official Data Hub API. TypeScript, ESM, Node >= 22,
v2 of the official MCP SDK (`@modelcontextprotocol/server`), Express 5, zod 4, vitest. Modelled on
`adamayoung/tado-mcp` (same auth, deploy and tool patterns).

## Commands

```sh
npm run check        # typecheck + lint + format:check + tests: run before every commit
npx vitest run test/jlr   # one area
npm run format       # prettier --write
npm run build        # tsc -> dist/
```

`npm run dev` needs the settings in `.env.example` in the environment; the tests need none.

## Rules

1. **Read-only.** The Data Hub has no commands. Only GET from its REST API.
2. **Public repo: no personal data.** No real VIN, number plate, coordinates, email, domain or
   Azure resource names, in tests too. Use `SALTEST0000000000` and `mcp.example.com`.
3. **Never log or return** VINs, number plates, tokens, device codes or keys. Don't log locations
   or readings either. `JlrSession` redacts itself.
4. **`/mcp` is never served without sign-in**, and sign-in is refused while `JLR_CLIENT_ID` or
   `ALLOWED_VIN` is unset. Unset means nobody, never anybody.
5. **Say how old data is.** The car reports when it wants to, and nothing can wake it.
   `SignalSnapshot.reportedAt` belongs in every tool result.
6. **A missing signal means "not reported"**, never "closed", "off" or zero.
7. **Don't trust JLR's units.** `src/vehicle/units.ts` turns a reading that no car could have into
   `null`. Add a range check with every new number.
8. **Refresh JLR's tokens only in `exchangeRefreshToken`**, once per refresh. JLR may revoke the old
   refresh token, so refreshing anywhere else could leave the client holding a dead one.

## Adding a tool

1. Add it to the matching file in `src/tools/`, or to a new module listed in `src/tools/index.ts`.
2. Register it with `READ_ONLY`, run its body in `runTool`, and read through `src/tools/shared.ts`
   so that calls share the cache. Spread `freshness(result)` into the result.
3. Test it through `test/tools/harness.ts`, and update the list of tools in
   `test/tools/tools.test.ts` and the table in `README.md`.

## Deploying

Merging to `main` deploys to production once CI passes. `infra/` is separate: changes there only
apply when an Owner re-runs `infra/setup.sh`. Read `docs/deploy.md` first.

## Layout

```
src/config.ts         env vars, validated with zod
src/http/app.ts       Express app: /healthz, sign-in and /mcp
src/oauth/            our OAuth server, on the SDK's frozen v1 router (server-legacy): provider.ts
                      (codes, tokens), router.ts (passphrase and device-code sign-in),
                      loginPage.ts, sealer.ts
src/auth/             middleware.ts (bearer tokens only), rate and tool call limits
src/jlr/types.ts      the JLR client's interface: JlrAuth (sign-in), JlrApi (data)
src/jlr/client.ts     createJlrClient: builds auth.ts (sign-in) and api.ts (data) on http.ts (DPoP)
src/jlr/payloads.ts   JLR's JSON -> SignalSnapshot, JourneyPage
src/jlr/session.ts    the signed-in caller and its one car; also cache.ts, errors.ts, jwt.ts, vin.ts
src/mcp/              context.ts (what tools receive), server.ts (rate limits, audit wrapper),
                      handler.ts (HTTP, for clients on the 2026-07-28 protocol and older ones)
src/audit/            one log line per tool call and sign-in event
src/vehicle/          from JLR's signal names to tool results: signals.ts (checked reads, drops
                      the VIN and plate), units.ts (range-checked conversions), status.ts and
                      journeys.ts (mappers)
src/tools/            shared.ts (cached reads, freshness), one file per group of tools, index.ts
                      (list of tool modules), result.ts (jsonResult, runTool)
infra/                Bicep and setup scripts for Azure; docs/deploy.md explains them
test/env.ts           settings and made-up ids for tests
test/jlr/fakeJlr.ts   a fake JLR over fetch that checks assertions, PKCE and DPoP proofs
test/http/            endToEnd.test.ts: from sign-in to a tool call, over the fake JLR;
                      protocol.test.ts: clients on the 2026-07-28 protocol and older ones
test/vehicle/         fixtures.ts: a made-up diesel's status, location and details
test/tools/harness.ts an MCP client over a fake JLR
```

## Style

Prettier (single quotes, 100 columns), type-only imports, `.js` on relative imports. TypeScript is
pinned to `~6.0`, matching the sibling servers.
