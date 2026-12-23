# InControl MCP

A read-only [MCP](https://modelcontextprotocol.io) server for a Land Rover, using JLR's official
[Data Hub API](https://developer.jlr.com/docs/getting-started). Despite the name, it doesn't use
the private API behind the InControl app.

**Status:** in development. The server starts and answers `/healthz`; sign-in and tools are next.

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
