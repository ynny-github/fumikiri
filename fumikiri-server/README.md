# fumikiri-server

A small server that stores the usage that [fumikiri](../README.md) shares between machines. It is the reference implementation of [schema/remote.v1.md](../schema/remote.v1.md). It needs Node.js 22.18 or later and has no dependencies.

## Running it

From the root of the repository:

```sh
FUMIKIRI_SERVER_KEY=my-key node fumikiri-server/main.ts
```

The URL is then `http://127.0.0.1:8787/claude-code`. Set it, and the key, on each machine as described in [Sharing usage between machines](../README.md#sharing-usage-between-machines).

The path is a name you choose, made of lowercase letters, digits, `-` and `_`. Each name is a separate document, so use one per account, such as `/work` and `/home`.

| Variable | Default | |
| --- | --- | --- |
| `FUMIKIRI_SERVER_KEY` | none | The key that every request must send. Without one, anyone who can reach the server can read and change the usage |
| `FUMIKIRI_SERVER_DATA` | `data` in the current folder | Where the documents are stored, as one JSON file each |
| `HOST` | `127.0.0.1` | The address to listen on. The default accepts only connections from the same machine. `0.0.0.0` accepts all |
| `PORT` | `8787` | |

The server speaks plain HTTP. Put it behind something that adds HTTPS, such as a reverse proxy, if it can be reached over a network you do not trust.

## Reading the usage over MCP

Each document can also be read over [MCP](https://modelcontextprotocol.io/), so that Claude and other clients can look up the usage. Add `/mcp` to the URL of the document: the usage of `/work` is at `/work/mcp`.

This is an extra of fumikiri-server. It is not part of [the contract](../schema/remote.v1.md), and other servers do not need it. fumikiri itself does not use it.

There is one tool, `get_usage`. It takes no arguments and only reads. For each quota window it returns the percentage used, the reset time, the time of the reading, and `hasReset`, which is true if the window has reset since then and the percentage is out of date. If nothing is stored yet, it says so.

The key is the same one, sent as `Authorization: Bearer <key>`. **MCP cannot write, but the key can:** anyone you give it to can also change the usage with a `PUT`. Without a key, anyone who can reach the server can read the usage over MCP too.

Requests with an `Origin` header get `403`, because browsers send it and web pages have no business here. The whole server answers at most 60 tool calls a minute.

It speaks Streamable HTTP without sessions, in the MCP versions 2026-07-28, 2025-11-25 and 2025-06-18.

### Claude Code

Keep the key in an environment variable, and add the server with single quotes, so that the variable's name is saved and not the key:

```sh
export FUMIKIRI_MCP_KEY=my-key
claude mcp add --transport http fumikiri-work https://usage.example.com/work/mcp \
  --header 'Authorization: Bearer ${FUMIKIRI_MCP_KEY}'
```

The variable must be set whenever Claude Code starts. Then ask, for example, "How much of my quota is used?"

### claude.ai

**Connecting from claude.ai has not been verified.** According to [its documentation](https://claude.com/docs/connectors/custom/remote-mcp), a custom connector can send fixed request headers, so it should work like this:

- Add a custom connector with the `https://` URL ending in `/mcp`, and the request header `Authorization` with the value `Bearer <key>`, including the word `Bearer`.
- The server must be reachable from the public internet over HTTPS on port 443, because claude.ai connects from Anthropic's servers and not from your machine.
- On Team and Enterprise plans, everyone in the organization who uses the connector uses the same key.

If claude.ai sends an `Origin` header, this server refuses it with `403`. Whether it does is not known. OAuth is not supported.

## Testing

```sh
npm test --prefix fumikiri-server
```

`tests/contract.test.ts` checks only what the contract asks for, so it also works for other implementations. **It overwrites the document at the URL**, so give it one that is not in use. Leave out `FUMIKIRI_TEST_KEY` if the server needs no key.

```sh
FUMIKIRI_TEST_URL=https://usage.example.com/test FUMIKIRI_TEST_KEY=my-key \
  node --test fumikiri-server/tests/contract.test.ts
```
