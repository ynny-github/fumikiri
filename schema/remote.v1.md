# Sharing usage between machines, version 1

This is the contract between fumikiri and a server that stores usage, so that several machines on the same account can share it. Anyone can implement the server, on any platform. `fumikiri-server/` in this repository is a reference implementation.

"Must" marks what the contract depends on. "Should" marks what works better.

## Overview

- One URL stands for one tool on one account. It holds one JSON document, in the format of [usage.v1.schema.json](usage.v1.schema.json).
- `GET` returns the document. `PUT` replaces it.
- The server only stores. Clients decide which reading is newer.

The server chooses the shape of the URL. Clients use it exactly as configured and add nothing to it. The document does not say which account or tool it belongs to, so a second account or another tool needs its own URL. If two accounts share a URL, each is held for the other's usage.

## Requests

### GET

| Status | Meaning |
| --- | --- |
| `200` | The body is the document that was stored last |
| `404` | Nothing is stored yet |
| `401` or `403` | The key is missing or wrong |

A `200` response must have `Content-Type: application/json`, and should have `Cache-Control: no-store`. A cache in front of the server would return old usage.

### PUT

The request has `Content-Type: application/json`, and its body is a whole document.

| Status | Meaning |
| --- | --- |
| Any `2xx` | Stored. Clients ignore the body |
| `400` | The body is not a document in this format |
| `401` or `403` | The key is missing or wrong |
| `413` | The body is too large |

The server:

- must create the document if there is none, and otherwise replace all of it. It must not merge.
- must return every field it was given, including the ones it does not know. Whitespace and the order of fields may change.
- must never return a half-written document, even when requests arrive at the same time.
- must accept bodies of up to 64 KiB.
- should return the new document to every `GET` that starts after the `PUT` has succeeded.
- may check the body against the schema, and answer `400` if it does not match. It does not have to.
- may delete a document once every `resetsAt` in it has passed, and answer `404` from then on.

Clients use no other methods.

### Example

```http
PUT /claude-code HTTP/1.1
Host: usage.example.com
Authorization: Bearer my-key
Content-Type: application/json

{
  "schemaVersion": 1,
  "updatedAt": "2027-01-01T00:00:00.000Z",
  "windows": {
    "five_hour": {
      "percentUsed": 7,
      "resetsAt": "2027-01-01T04:40:00.000Z",
      "observedAt": "2027-01-01T00:00:00.000Z"
    }
  }
}
```

```http
HTTP/1.1 204 No Content
```

## Authentication

A server may require a key. A client that has one sends `Authorization: Bearer <key>` with every request. A client that has none sends no `Authorization` header. A server that needs no key must ignore the header.

Without a key, anyone who knows the URL can read the usage and change it, and a changed value can make sessions wait. Use a key on any server that others can reach, and HTTPS on any network you do not trust: over plain HTTP the key is readable on the way.

## What clients do

These rules apply to fumikiri and to any other program that writes to the same URL.

### Reading

- Check `schemaVersion` first. Do not use a document with a version you do not know.
- Ignore fields you do not know.
- Ignore a window if it does not match the schema, if its `observedAt` is in the future, if its `resetsAt` has passed, or if its `resetsAt` is further away than that window can last. The last rule keeps one broken value from holding requests for years.
- For each window, use the reading with the later `observedAt`, whether it is your own or the stored one.

Times come from the clock of each machine. Keep the clocks in sync: readings from a machine whose clock is ahead are ignored until that time comes.

### Writing

1. `GET` the document.
2. For each window, keep the newer reading, by the rules above. Keep fields you do not know, and windows you do not know until their `resetsAt` has passed.
3. Set `updatedAt` to the current time, and `PUT` the result.

After `404`, write your own readings. If the `200` body is not a usable document, replace it, so that broken data does not stay. There are two cases in which you must not write:

- The document has a `schemaVersion` you do not know. A newer client is using this URL.
- The `GET` failed in any other way. You would be overwriting something you have not seen.

Two machines can read at the same moment and then both write. The second `PUT` then replaces the first, and a reading can be lost. This is accepted: every response brings a new reading, so the next write corrects it, and the server can stay a plain store.

### Failures

Clients must keep working without the server. If it does not answer within a few seconds, or answers with anything not listed here, they go on with the readings they have.

Clients do not follow redirects, because that could send the key to another host. Configure the final URL.

### How often

A server can expect this from each fumikiri session:

- one `GET` before its first model request
- at most one `GET` per minute while it waits for a reset
- one `GET` and one `PUT` when a value changes, and otherwise at most once per minute while responses arrive

## Versions

This contract and the document format have separate versions. An incompatible change to this contract gets a new file, `remote.v2.md`. An incompatible change to the format raises `schemaVersion`. Either way, use a new URL, so that old and new clients do not overwrite each other.

## Testing an implementation

The tests of `fumikiri-server` can run against any URL. They need Node.js 22.18 or later.

```sh
FUMIKIRI_TEST_URL=https://usage.example.com/test FUMIKIRI_TEST_KEY=my-key \
  node --test fumikiri-server/tests/contract.test.ts
```

**They overwrite the document at that URL**, so give them one that is not in use. Leave out `FUMIKIRI_TEST_KEY` if the server needs no key.
