---
bump: patch
---
Three JSON-RPC requests that made `handleJsonRpc` or `dispatchNdjson` throw are now answered. A method named after an inherited object member (`toString`, `constructor`) is a -32601. An input with an async refinement is awaited, so it validates instead of crashing, and an input schema that throws is a -32603. A result JSON cannot carry (a BigInt, a cycle) is a -32603 from `dispatchNdjson`.
