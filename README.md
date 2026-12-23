# InControl MCP

A read-only [MCP](https://modelcontextprotocol.io) server for a Land Rover, using JLR's official
[Data Hub API](https://developer.jlr.com/docs/getting-started). Despite the name, it doesn't use
the private API behind the InControl app.

**Status:** in development. The server starts and answers `/healthz`; sign-in and the JLR
client are next.

## Tools

| Tool                  | Answers                                                              |
| --------------------- | -------------------------------------------------------------------- |
| `get_vehicle`         | What car is this?                                                    |
| `get_security_status` | Is it locked, and is anything open?                                  |
| `get_fuel_and_range`  | How much fuel is left, how far will it go, and what's the mileage?   |
| `get_vehicle_health`  | Any warnings? Tyres, AdBlue, fluids, 12 V battery, next service      |
| `get_location`        | Where is it parked?                                                  |
| `get_data_status`     | How old is the data, and which signals and categories are available? |

Results are what the car last reported, usually at the end of a trip, and say how old that is.
Distances are in miles and tyre pressures in psi. The VIN and number plate are never returned.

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
