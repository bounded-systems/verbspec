---
bump: minor
---
A bare boolean flag no longer takes the argument after it: `myverb --loud alice` reads `alice` as a positional. A boolean word after the flag (`true`, `false`, `yes`, `no`, `on`, `off`, `1`, `0`, `y`, `n`, `enabled`, `disabled`) is still handed to the schema as its value.
