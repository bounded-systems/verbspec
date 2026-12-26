---
bump: minor
---
An array flag with no value (`--allow` at the end, or before another flag) is now the error `--allow needs a value`, as it already was for enum flags. Write `--allow=` for an empty list.
