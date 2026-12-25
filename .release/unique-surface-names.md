---
bump: minor
---
`toMcpToolset`, `toOpenRpcDocument` and `toOpenApiPaths` now throw when two registry entries project to the same name (`plan session` and `plan_session` are both `plan_session`), naming both ids and keys. The check is exported as `assertUniqueTokens` for servers that want it at startup. **Behavior break:** a registry with such a clash, including one verb listed under two keys, used to yield a document with duplicate names. `handleJsonRpc` and `dispatchNdjson` answer an ambiguous method with a -32603 error instead of running whichever verb came first; an exact registry key still wins, and CLI `dispatch` is unchanged.
