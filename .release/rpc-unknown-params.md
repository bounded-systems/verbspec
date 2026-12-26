---
bump: minor
---
`handleJsonRpc` and `dispatchNdjson` now reject a top-level param the verb's input does not declare with -32602 and an `unrecognized_keys` issue, as `parseArgs` already does for an unknown flag; it used to be dropped and the verb run without it. **Behavior break:** clients that send extra params now get an error. Declare the input with `z.looseObject` or `.catchall()` to keep accepting them. Union and intersection inputs, and nested objects, still follow Zod's own rules.
