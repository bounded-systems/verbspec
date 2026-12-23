---
bump: minor
---
`dispatchNdjson` no longer answers a JSON-RPC notification (a request with no `id`): it runs the verb and returns `null`, so its return type is now `Promise<string | null>`. **Behavior break:** a read loop must skip `null` instead of writing it, and a client that omits `id` no longer gets a reply. An explicit `"id": null` is still answered, as are parse errors and invalid requests. The input `null` is now a -32600 invalid request from both `dispatchNdjson` and `handleJsonRpc`; it used to reject with a TypeError.
