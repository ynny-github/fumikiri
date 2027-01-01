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

## Testing

```sh
npm test --prefix fumikiri-server
```

`tests/contract.test.ts` checks only what the contract asks for, so it also works for other implementations. **It overwrites the document at the URL**, so give it one that is not in use. Leave out `FUMIKIRI_TEST_KEY` if the server needs no key.

```sh
FUMIKIRI_TEST_URL=https://usage.example.com/test FUMIKIRI_TEST_KEY=my-key \
  node --test fumikiri-server/tests/contract.test.ts
```
