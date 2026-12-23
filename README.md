# InControl MCP

A read-only [MCP](https://modelcontextprotocol.io) server for a Land Rover, using JLR's official
[Data Hub API](https://developer.jlr.com/docs/getting-started). Despite the name, it doesn't use
the private API behind the InControl app.

**Status:** in development. Sign-in is built, but isn't served until the JLR client
is added. Tools are next.

## How sign-in works

1. Your MCP client opens this server's sign-in page, which asks for the server's passphrase.
2. The page starts a JLR device-code sign-in. You approve it on JLR's site with your Land Rover
   account, whose password never reaches this server.
3. The server checks that JLR's token covers the one car in `ALLOWED_VIN`, and refuses it if not.
   The check runs again on every token refresh, and the setting is checked on every request.

There is no database. JLR's tokens are encrypted with `OAUTH_TOKEN_KEY` inside the tokens your MCP
client holds. A few are kept in memory for up to 5 minutes, so a lost answer or a repeated refresh
doesn't end the sign-in. JLR's access tokens last about 5 minutes, so clients refresh often.

## Development

Needs Node 22 or later.

```sh
npm ci
npm run check   # typecheck, lint, format check, tests
npm run dev     # http://localhost:3000, with the settings below in the environment
```

Settings are described in [`.env.example`](.env.example). `PUBLIC_URL`, `OAUTH_TOKEN_KEY`,
`SIGNIN_PASSPHRASE`, `JLR_CLIENT_KEY` and `JLR_DPOP_KEY` are required. Sign-in also needs
`JLR_CLIENT_ID` and `ALLOWED_VIN`, which come from data.jlr.com.
