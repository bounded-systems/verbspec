/**
 * SPIKE — spec-driven CLI: author a verb ONCE, project it everywhere.
 *
 * Today `prx`'s surface is a ~25k-line `cli.ts` of hand-rolled handlers + a
 * `registry.data.ts` that lists commands but carries no per-verb arg/output
 * schema (the GH-974/975 gap). This flips it: each verb is a `VerbSpec` whose
 * input/output are Zod schemas, and every surface is a pure projection:
 *
 *   VerbSpec (Zod, canonical)
 *     └─ z.toJSONSchema ──▶ JSON Schema (the interchange IR)
 *           ├─ toCli      ──▶ argv parser + `--help`   (thin router + printer)
 *           ├─ toMcpTool  ──▶ MCP tool { name, description, inputSchema }
 *           ├─ toAnthropicTool ──▶ tool-use { name, description, input_schema }
 *           ├─ toOpenApiOperation ──▶ POST /{id}  (the HTTP surface)
 *           ├─ toOpenRpcMethod ──▶ OpenRPC method  (the JSON-RPC surface)
 *           └─ dispatchNdjson ──▶ line-delimited JSON-RPC 2.0  (daemon transport)
 *
 * `cli.ts` collapses to: resolve verb → parse argv (validated by the Zod input)
 * → `run` → pretty-print. No per-verb handler boilerplate, no drift between the
 * CLI, the MCP server, the OpenAPI doc, and the agent tool schemas — they are
 * the same schema seen from four sides.
 */

import { z, type ZodType } from "zod";

/**
 * A verb authored once: typed input/output zod schemas, the owning actor, the
 * run implementation, and optional CLI projections. The `to*` functions project
 * it to every surface (CLI / MCP / OpenAPI / Anthropic tool) — author once, run
 * everywhere.
 */
export type VerbSpec<I extends ZodType = ZodType, O extends ZodType = ZodType, C = unknown> = {
  /** Stable verb id — the CLI subcommand, MCP tool name, OpenAPI operationId. */
  id: string;
  summary: string;
  /** The owning actor (binds to the capability/permission model). */
  actor: string;
  input: I;
  output: O;
  /** Input keys parsed as positionals (in order) rather than `--flags`. */
  positionals?: readonly string[];
  /**
   * Build the verb's default capability/deps slice — the real implementations
   * the CLI / MCP / OpenAPI surfaces run with. Omit for pure verbs (whose only
   * side effects are the fs/proc capabilities they import directly). This is the
   * per-verb seam that replaces the cli.ts 188-field `CliDeps` bag: each verb
   * declares the small slice it needs, defaults it to reals here, and a test
   * passes its own slice straight to `run`. Surfaces never see it — the
   * MCP/OpenAPI/Anthropic projections consume only `input`/`output`.
   */
  deps?: () => C;
  run: (input: z.infer<I>, deps?: C) => Promise<z.infer<O>> | z.infer<O>;
  /**
   * Optional CLI projection of the structured output. The `output` schema is the
   * canonical, multi-surface contract (MCP result / OpenAPI response); `render`
   * is the human-facing CLI view. When absent the CLI prints JSON. MCP/OpenAPI
   * never use `render` — they consume `output`.
   */
  render?: (output: z.infer<O>, input: z.infer<I>) => string;
  /**
   * Raw/binary stdout projection — exact bytes, no trailing newline (e.g.
   * `plan load --format=raw`). Takes precedence over `render` when it returns a
   * Buffer; return null to defer to `render`. CLI-only.
   */
  renderRaw?: (output: z.infer<O>, input: z.infer<I>) => Buffer | null;
  /**
   * Optional CLI exit code derived from a *successful* run's output — for verbs
   * with "success but non-zero" semantics (e.g. a refusal, or a check that
   * found drift) that the legacy handlers expressed by returning a code rather
   * than throwing. Defaults to 0. CLI-only: thrown errors still exit 1, and the
   * MCP/OpenAPI surfaces never consult it (they return `output`).
   */
  exitCode?: (output: z.infer<O>, input: z.infer<I>) => number;
  /**
   * Optional CLI stderr lines derived from a *successful* run — operator
   * warnings/notes/diagnostics that the legacy handlers wrote to `output.error`
   * alongside the stdout result (e.g. `--skip-validate` warnings, persist-on-
   * failure notes). The bridge writes each line to stderr before `render`'s
   * stdout. CLI-only: MCP/OpenAPI consume `output` and never see these (the
   * data they convey should also live in `output`).
   */
  warnings?: (output: z.infer<O>, input: z.infer<I>) => readonly string[];
};

/** Identity helper that preserves input/output/deps inference. */
export function defineVerb<I extends ZodType, O extends ZodType, C = unknown>(
  spec: VerbSpec<I, O, C>,
): VerbSpec<I, O, C> {
  return spec;
}

/** A JSON Schema object — the projected shape of a verb's input or output. */
export type JsonSchema = Record<string, unknown>;

/**
 * A verb whose input/output are supplied as *pre-computed JSON Schema* rather
 * than Zod — the seam for non-Zod contract sources (e.g. a Cap'n Proto schema
 * projected to JSON Schema). It feeds the OpenRPC / MCP / OpenAPI surfaces
 * exactly like a Zod {@link VerbSpec} (the projectors already operate on JSON
 * Schema), but it is **projection-only**: `parseArgs` / `dispatch` /
 * `dispatchNdjson` need Zod's `parse`/`safeParse` for runtime validation, so a
 * JSON-Schema verb is not runtime-dispatchable until a JSON Schema validator is
 * wired. Discriminated from {@link VerbSpec} by the presence of `inputSchema`.
 */
export type JsonSchemaVerbSpec = {
  id: string;
  summary: string;
  actor: string;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
};

/** Any verb that can be PROJECTED to a surface — Zod-backed ({@link VerbSpec})
 *  or JSON-Schema-first ({@link JsonSchemaVerbSpec}). The dispatch surfaces
 *  ({@link dispatch} / {@link Registry}) stay Zod-only; only the doc/tool
 *  projections accept this wider type. */
export type ProjectableVerb = AnyVerbSpec | JsonSchemaVerbSpec;

/**
 * A verb-thrown error carrying an explicit CLI exit code. The bridge
 * (`runSpecVerb`) maps it to `output.error(message)` + that code, with NO
 * stdout — for verbs that distinguish "the check ran and refused" from "the
 * check could not run" (e.g. `plan preflight` uses exit 2 for a thrown
 * network/parse error vs exit 1 for a refusal). CLI-only.
 */
export class CliExitError extends Error {
  /** Create the error with `message` and the CLI `exitCode` it should exit with. */
  constructor(
    message: string,
    readonly exitCode: number,
  ) {
    super(message);
    this.name = "CliExitError";
  }
}

/**
 * MCP/OpenAPI-safe token for a verb id: spaces → `_` (MCP tool names and
 * OpenAPI operationIds can't contain spaces). `plan session` → `plan_session`;
 * single-token ids are unchanged.
 */
export const verbToken = (id: string): string => id.replace(/\s+/g, "_");

/** The verb's input schema as a JSON Schema. Zod verbs convert via
 *  `z.toJSONSchema`; a {@link JsonSchemaVerbSpec} supplies it directly. */
export const toInputJsonSchema = (v: ProjectableVerb): JsonSchema =>
  "inputSchema" in v ? v.inputSchema : (z.toJSONSchema(v.input) as JsonSchema);
/** The verb's output schema as a JSON Schema (see {@link toInputJsonSchema}). */
export const toOutputJsonSchema = (v: ProjectableVerb): JsonSchema =>
  "outputSchema" in v ? v.outputSchema : (z.toJSONSchema(v.output) as JsonSchema);

// ── projections ─────────────────────────────────────────────────────────────

/** An MCP tool descriptor (name + description + input schema). */
export type McpTool = { name: string; description: string; inputSchema: JsonSchema };
/** Project a {@link VerbSpec} to an MCP tool descriptor. */
export const toMcpTool = (v: ProjectableVerb): McpTool => ({
  name: verbToken(v.id),
  description: v.summary,
  inputSchema: toInputJsonSchema(v),
});

/** An Anthropic tool descriptor (name + description + `input_schema`). */
export type AnthropicTool = { name: string; description: string; input_schema: JsonSchema };
/** Project a {@link VerbSpec} to an Anthropic tool descriptor. */
export const toAnthropicTool = (v: ProjectableVerb): AnthropicTool => ({
  name: verbToken(v.id),
  description: v.summary,
  input_schema: toInputJsonSchema(v),
});

/** Project a {@link VerbSpec} to an OpenAPI operation object. */
export const toOpenApiOperation = (v: ProjectableVerb): JsonSchema => ({
  operationId: verbToken(v.id),
  summary: v.summary,
  "x-prx-actor": v.actor,
  requestBody: {
    required: true,
    content: { "application/json": { schema: toInputJsonSchema(v) } },
  },
  responses: {
    "200": {
      description: "ok",
      content: { "application/json": { schema: toOutputJsonSchema(v) } },
    },
  },
});

/** Project a whole registry to an OpenAPI `paths` object (ids → `/a/b` paths). */
export const toOpenApiPaths = (reg: Record<string, ProjectableVerb>): JsonSchema =>
  Object.fromEntries(
    Object.values(reg).map((v) => [
      `/${v.id.split(" ").join("/")}`,
      { post: toOpenApiOperation(v) },
    ]),
  );

/** Project a whole registry to an MCP toolset. */
export const toMcpToolset = (reg: Record<string, ProjectableVerb>): McpTool[] =>
  Object.values(reg).map(toMcpTool);

// ── OpenRPC projection (the JSON-RPC analogue of OpenAPI) ─────────────────────
//
// OpenRPC describes a JSON-RPC service the way OpenAPI describes an HTTP one.
// It's the natural document for a verb registry exposed over a JSON-RPC /
// NDJSON transport (e.g. a daemon protocol): each verb is a Method Object whose
// `params` are Content Descriptors projected from the input schema's top-level
// properties, and whose `result` wraps the output schema — the same Zod source
// the CLI/MCP/OpenAPI surfaces already read, seen from one more side.

/** An OpenRPC content descriptor — a named, schema-typed parameter or result. */
export type ContentDescriptor = { name: string; required: boolean; schema: JsonSchema };

/** Top-level input properties → OpenRPC Content Descriptors (by-name params). */
const toContentDescriptors = (v: ProjectableVerb): ContentDescriptor[] => {
  const js = toInputJsonSchema(v) as {
    properties?: Record<string, JsonSchema>;
    required?: string[];
  };
  const props = js.properties ?? {};
  const required = new Set(js.required ?? []);
  return Object.entries(props).map(([name, schema]) => ({
    name,
    required: required.has(name),
    schema,
  }));
};

/** Project one verb to an OpenRPC Method Object. */
export const toOpenRpcMethod = (v: ProjectableVerb): JsonSchema => ({
  name: verbToken(v.id),
  summary: v.summary,
  "x-prx-actor": v.actor,
  params: toContentDescriptors(v),
  result: { name: `${verbToken(v.id)}_result`, schema: toOutputJsonSchema(v) },
});

/** Project a whole registry to an OpenRPC document. */
export const toOpenRpcDocument = (
  reg: Record<string, ProjectableVerb>,
  info: { title: string; version: string } = { title: "verbspec", version: "0.0.0" },
): JsonSchema => ({
  openrpc: "1.3.2",
  info,
  methods: Object.values(reg).map(toOpenRpcMethod),
});

// ── JSON-RPC / NDJSON projection (the daemon transport) ───────────────────────
//
// A line-delimited JSON-RPC 2.0 surface over the same registry: read a request
// `{ method, params }`, resolve the verb (by its token), validate `params`
// against the verb's Zod input (the single source of validation, as in the CLI's
// `parseArgs`; and as there, a param the input does not declare is an error, not
// dropped), `run`, and answer `{ result }` / `{ error }`. The
// daemon protocol becomes one more projection — its client types derive from
// the same `output` schema, so there is no drift between server and client.

/** A JSON-RPC 2.0 request/response id. */
export type JsonRpcId = string | number | null;
/** A JSON-RPC 2.0 request (method + optional params/id). */
export type JsonRpcRequest = { jsonrpc?: "2.0"; id?: JsonRpcId; method: string; params?: unknown };
/** A JSON-RPC 2.0 error object (code + message + optional data). */
export type JsonRpcError = { code: number; message: string; data?: unknown };
/** A JSON-RPC 2.0 response — either a `result` or an `error`. */
export type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: JsonRpcId; result: unknown }
  | { jsonrpc: "2.0"; id: JsonRpcId; error: JsonRpcError };

// Standard JSON-RPC 2.0 error codes.
const RPC = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
} as const;

const err = (id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcResponse => ({
  jsonrpc: "2.0",
  id,
  ...(data === undefined ? { error: { code, message } } : { error: { code, message, data } }),
});

/** Resolve a JSON-RPC method name (verb token) back to its registry entry. */
const resolveByToken = (reg: Registry, method: string): AnyVerbSpec | undefined =>
  reg[method] ?? Object.values(reg).find((v) => verbToken(v.id) === method);

/**
 * The top-level params a plain `z.object` input would silently strip. Reads the
 * Zod object itself, through wrappers such as `.default()` and `.transform()`,
 * rather than its JSON Schema: that conversion throws on inputs dispatch accepts
 * (a `z.date()` field), and a union has no single property list. Returns none
 * where Zod already decides — a loose, strict or catchall object — and for any
 * input that is not an object at the top level.
 */
const strippedParams = (input: ZodType, params: unknown): string[] => {
  if (typeof params !== "object" || params === null || Array.isArray(params)) return [];
  type Def = { type: string; shape?: object; catchall?: unknown; innerType?: Node; in?: Node };
  type Node = { _zod?: { def: Def } };
  let def = (input as Node)._zod?.def;
  while (def && def.type !== "object") def = (def.innerType ?? def.in)?._zod?.def;
  if (!def?.shape || def.catchall) return [];
  const { shape } = def;
  return Object.keys(params).filter((k) => !Object.hasOwn(shape, k));
};

/**
 * Handle a single JSON-RPC request against the registry. Never throws: a verb
 * that throws maps to an internal error (a `CliExitError` carries no transport
 * meaning here — the daemon reports it as a normal failure with its message).
 */
export async function handleJsonRpc(reg: Registry, req: JsonRpcRequest): Promise<JsonRpcResponse> {
  const id = req.id ?? null;
  if (typeof req?.method !== "string") return err(id, RPC.invalidRequest, "missing method");
  const v = resolveByToken(reg, req.method);
  if (!v) return err(id, RPC.methodNotFound, `unknown method: ${req.method}`);
  const params = req.params ?? {};
  const parsed = v.input.safeParse(params);
  const keys = strippedParams(v.input, params);
  if (!parsed.success || keys.length) {
    const issues: unknown[] = parsed.success ? [] : [...parsed.error.issues];
    // The issue `z.strictObject` itself reports, so clients see one shape.
    if (keys.length) {
      const names = keys.map((k) => JSON.stringify(k)).join(", ");
      const message = `Unrecognized key${keys.length > 1 ? "s" : ""}: ${names}`;
      issues.push({ code: "unrecognized_keys", keys, path: [], message });
    }
    return err(id, RPC.invalidParams, "invalid params", issues);
  }
  try {
    const result = await v.run(parsed.data, v.deps?.());
    return { jsonrpc: "2.0", id, result };
  } catch (e) {
    return err(id, RPC.internal, e instanceof Error ? e.message : String(e));
  }
}

/**
 * Drive one NDJSON line: parse → handle → serialize to a single response line
 * (no trailing newline). A malformed line is a JSON-RPC parse error with a null
 * id. This is the whole daemon read-loop body: `for await (line) write(await
 * dispatchNdjson(reg, line) + "\n")`.
 */
export async function dispatchNdjson(reg: Registry, line: string): Promise<string> {
  let req: JsonRpcRequest;
  try {
    req = JSON.parse(line) as JsonRpcRequest;
  } catch {
    return JSON.stringify(err(null, RPC.parse, "parse error"));
  }
  return JSON.stringify(await handleJsonRpc(reg, req));
}

// ── CLI projection: help + argv parser ───────────────────────────────────────

type JsonProp = {
  type?: string;
  description?: string;
  default?: unknown;
  /** Present when the field is a `z.enum([...])` — the members it accepts. */
  enum?: unknown[];
  /** Present when the field is an array; carries the item's own `type`/`enum`. */
  items?: { type?: string; enum?: unknown[] };
};

type JsonProps = {
  properties?: Record<string, JsonProp>;
  required?: string[];
};

/**
 * The members a `z.enum([...])` input accepts, or `undefined` for any other
 * field. `z.toJSONSchema` puts them in `enum` beside a `type` — on the property
 * itself for a scalar enum, and on `items` for `z.array(z.enum([...]))`, which
 * is the same one-axis choice repeated. Both are read here so the CLI's two
 * enum-aware behaviours (the help placeholder and the missing-value error)
 * cannot disagree about what counts as an enum.
 *
 * An EMPTY `enum` is treated as no enum: it constrains the field to nothing, so
 * there is no member list worth printing and no value the arity check could
 * suggest. Zod rejects the value either way — this only decides whether the CLI
 * layer has something useful to say first.
 */
const enumMembersOf = (meta: JsonProp | undefined): unknown[] | undefined => {
  const carrier = meta?.type === "array" ? meta.items : meta;
  const members = carrier?.enum;
  return Array.isArray(members) && members.length > 0 ? members : undefined;
};

/**
 * Enum members as they are written on a command line: `changed|all`. Strings
 * appear bare (that is what the user types); anything else — a numeric enum,
 * say — is JSON-encoded so the rendering stays unambiguous.
 */
const renderMembers = (members: readonly unknown[]): string =>
  members.map((m) => (typeof m === "string" ? m : JSON.stringify(m))).join("|");

/**
 * The `--no-<field>` negations for a verb's boolean inputs, as a map from the
 * derived flag name to the input field it turns off. `--no-changedOnly` is how
 * a `z.boolean().default(true)` is opted out of on the command line, so one
 * boolean input covers both directions and an author no longer has to declare a
 * second override flag to express "on by default".
 *
 * These names are DERIVED, not declared: `no-changedOnly` is deliberately not an
 * input key, so this set must never be folded into the set that gates positional
 * names — `positionals: ["no-changedOnly"]` stays the spec error it is today.
 *
 * EVERY boolean gets one, not only the `default(true)` ones. Which spelling an
 * author reaches for follows from the default, but the default is a value the
 * verb may change: if `--no-x` existed only while `x` defaulted to true,
 * flipping that default would silently delete a flag from every script using it.
 */
const negationsFor = (
  props: Record<string, { type?: string } | undefined>,
  id: string,
): Map<string, string> => {
  const negations = new Map<string, string>();
  for (const [field, meta] of Object.entries(props)) {
    if (meta?.type !== "boolean") continue;
    const flag = `no-${field}`;
    // An input field literally named `no-x` alongside a boolean `x` shadows the
    // negation: `--no-x` binds the declared field and `x` becomes impossible to
    // turn off, with no error. Halt on the spec itself — same reason as the
    // undeclared-positional check, so it fails on every invocation rather than
    // only the ones that happen to pass the flag.
    if (props[flag] !== undefined) {
      throw new Error(
        `invalid spec for '${id}': input field '${flag}' collides with the generated ` +
          `negation of boolean field '${field}'. Rename one — '--${flag}' cannot mean both.`,
      );
    }
    negations.set(flag, field);
  }
  return negations;
};

/** Render a {@link VerbSpec} as CLI `--help` text (usage, positionals, flags) for `bin`. */
export function toHelp(v: VerbSpec, bin = "prx"): string {
  const js = toInputJsonSchema(v) as JsonProps;
  const props = js.properties ?? {};
  const required = new Set(js.required ?? []);
  const pos = v.positionals ?? [];
  const usagePos = pos.map((p) => (required.has(p) ? `<${p}>` : `[${p}]`)).join(" ");
  const flags = Object.keys(props).filter((k) => !pos.includes(k));
  const lines = [`${bin} ${v.id} ${usagePos}`.trimEnd(), "", `  ${v.summary}`, ""];
  if (flags.length) {
    lines.push("Flags:");
    const negationOf = new Map(
      [...negationsFor(props, v.id)].map(([flag, field]) => [field, flag] as const),
    );
    for (const f of flags) {
      const meta = props[f] ?? {};
      // `z.toJSONSchema` lists a defaulted field in `required` (the parsed OUTPUT
      // always carries it), but on a command line a field with a default is
      // exactly the one you may omit. Printing "(required) (default: true)" says
      // both at once; the default is the truthful half.
      const req = required.has(f) && meta.default === undefined ? " (required)" : "";
      const desc = meta.description ? ` — ${meta.description}` : "";
      const neg = negationOf.get(f);
      // Shown for every defaulted field, because dropping the (wrong) "required"
      // marker above would otherwise leave them annotated with nothing at all —
      // and for a boolean the default is what decides which of the two spellings
      // the reader actually needs.
      const dflt = meta.default === undefined ? "" : ` (default: ${JSON.stringify(meta.default)})`;
      // An enum's whole content is its member list, so `<string>` — technically
      // true — is the one placeholder that tells the reader nothing. Print the
      // members instead: `--scope <changed|all>` is the one-axis choice this
      // flag exists to express, and a repeated enum (`z.array(z.enum([...]))`)
      // gets the same list with the comma form that `parseArgs` accepts.
      const members = enumMembersOf(meta);
      const placeholder = members
        ? `${renderMembers(members)}${meta.type === "array" ? ",..." : ""}`
        : (meta.type ?? "value");
      const name = neg ? `--${f} / --${neg}` : `--${f} <${placeholder}>`;
      lines.push(`  ${name}${req}${desc}${dflt}`);
    }
  }
  return lines.join("\n");
}

// Words read as a boolean flag's value when they follow it as their own token.
// Any other token after a boolean flag is the next argument, not a value.
const BOOLEAN_WORD = /^(?:true|false|1|0|yes|no|on|off|y|n|enabled|disabled)$/i;

/**
 * Parse argv into the verb's input, validated by its Zod schema. CLI-isms stay
 * here, not in the schemas: `--k v` / `--k=v` / boolean `--flag` and its
 * `--no-flag` negation / positionals, and comma-split for array-typed fields
 * (detected from the JSON Schema). The Zod `parse` does coercion
 * (`z.coerce.number`) and is the single validation.
 */
export function parseArgs<I extends ZodType>(
  v: VerbSpec<I, ZodType>,
  argv: readonly string[],
): z.infer<I> {
  const js = toInputJsonSchema(v) as JsonProps;
  const props = js.properties ?? {};
  const isArray = (key: string) => props[key]?.type === "array";
  // TWO sets, deliberately not one. `known` answers "is this a declared input
  // field?" — it gates positional names and supplies the negation targets.
  // `knownFlags` answers "is this an accepted flag name?" and is the only one
  // carrying the derived `--no-` names, so widening the CLI vocabulary cannot
  // quietly make `positionals: ["no-x"]` legal.
  const known = new Set(Object.keys(props));
  const negations = negationsFor(props, v.id);
  const knownFlags = new Set([...known, ...negations.keys()]);
  const unknownFlags: string[] = [];

  // `positionals` SELECTS input fields to read positionally — it does not declare
  // them. A name with no matching input field binds a value that `input.parse`
  // then strips as an unknown key, so the token vanishes with no error: the same
  // silent-drop the unmapped-flag/extra-positional checks below exist to stop,
  // reached through a typo'd spec instead of a typo'd command line. Check the
  // spec itself, so it halts on every invocation rather than only the ones that
  // happen to supply a value.
  const undeclared = (v.positionals ?? []).filter((p) => !known.has(p));
  if (undeclared.length) {
    const names = undeclared.join(", ");
    const fields = [...known].join(", ") || "(none)";
    throw new Error(
      `invalid spec for '${v.id}': positional(s) ${names} name no input field. ` +
        `'positionals' selects fields declared in 'input' (${fields}) to be read ` +
        `positionally; it does not declare new ones.`,
    );
  }

  const raw: Record<string, unknown> = {};
  const positionalValues: string[] = [];
  // Array fields accumulate repeated occurrences (`--k a --k b`); scalars take
  // the last value. Either form also comma-splits below (`--k a,b`).
  const setRaw = (key: string, value: string | true) => {
    if (isArray(key) && value !== true) {
      const prev = raw[key];
      raw[key] = Array.isArray(prev) ? [...prev, value] : [value];
    } else {
      raw[key] = value;
    }
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const key = eq >= 0 ? a.slice(2, eq) : a.slice(2);
      if (!knownFlags.has(key) && !unknownFlags.includes(key)) unknownFlags.push(key);
      const negated = negations.get(key);
      if (negated !== undefined) {
        // `--no-x` IS the value; it never consumes the next token, and it never
        // accumulates (a boolean is a scalar — `--x --no-x` is last-wins, the
        // same rule every other scalar flag follows).
        if (eq >= 0) {
          throw new Error(
            `--${key} takes no value: it sets '${negated}' to false. ` +
              `Write '--${key}' on its own, or '--${negated}' to set it true.`,
          );
        }
        raw[negated] = false;
        continue;
      }
      if (eq >= 0) {
        setRaw(key, a.slice(eq + 1));
      } else {
        const next = argv[i + 1];
        const endsHere =
          next === undefined ||
          next.startsWith("--") ||
          (props[key]?.type === "boolean" && !BOOLEAN_WORD.test(next));
        if (endsHere) {
          // A bare flag means `true` — right for a boolean, never right for an
          // enum, which has no valueless spelling. Left to fall through, the
          // `true` reaches Zod and comes back as "Invalid option: expected one
          // of ...", which describes a WRONG VALUE to someone who passed none —
          // pointing at the member list when the actual fix is to supply a
          // value at all. The CLI layer already knows the difference here, so
          // it says so; the members still come along, since the next thing the
          // reader needs is which one to write.
          const members = enumMembersOf(props[key]);
          if (members) {
            const one = renderMembers([members[0]]);
            throw new Error(
              `--${key} needs a value: one of ${renderMembers(members)}. ` +
                `Write '--${key} ${one}' or '--${key}=${one}'. See --help.`,
            );
          }
          // A list has no valueless spelling either. An empty list is written
          // `--k=`, so a missing value is never read as one.
          if (isArray(key)) {
            throw new Error(
              `--${key} needs a value. Write '--${key} <value>' or '--${key}=<value>'. See --help.`,
            );
          }
          setRaw(key, true);
        } else {
          setRaw(key, next);
          i++;
        }
      }
    } else {
      positionalValues.push(a);
    }
  }
  const pos = v.positionals ?? [];
  pos.forEach((name, idx) => {
    if (isArray(name)) {
      // A variadic (array-typed) positional collects every positional from its
      // index onward, merged ahead of any same-name flag occurrences
      // (`cmd a b --name c` → [a, b, c]). Only sensible as the last positional.
      const rest = positionalValues.slice(idx);
      if (rest.length) {
        const prev = raw[name];
        raw[name] = Array.isArray(prev) ? [...rest, ...prev] : rest;
      }
    } else if (positionalValues[idx] !== undefined) {
      raw[name] = positionalValues[idx];
    }
  });
  // STRICT MAPPING: an arg that maps to nothing the verb declares must halt, not
  // fall through. A dropped `--flag` or positional silently reverts the verb to
  // its defaults — that is exactly how `spd deploy on_hand_location_freshness`
  // (filter is a `--slug` flag; the verb declares no positionals) became a live
  // deploy of EVERY card instead of one. Report both leak paths together so a
  // caller fixes the whole line at once.
  const validFlags = [...knownFlags].map((k) => `--${k}`).join(", ") || "(none)";
  // The positional message suggests somewhere to PUT a value, so it names input
  // fields only — a `--no-x` accepts none.
  const valid = [...known].map((k) => `--${k}`).join(", ") || "(none)";
  if (unknownFlags.length) {
    const flags = unknownFlags.map((k) => `--${k}`).join(", ");
    throw new Error(
      `unknown flag(s) for '${v.id}': ${flags}. Valid flags: ${validFlags}. See --help.`,
    );
  }
  // A trailing variadic (array-typed) positional absorbs every remaining value,
  // so it can never overflow; any other shape caps at the declared count.
  const lastVariadic = pos.length > 0 && isArray(pos[pos.length - 1]!);
  if (!lastVariadic && positionalValues.length > pos.length) {
    const extra = positionalValues.slice(pos.length).join(", ");
    const takes =
      pos.length === 0
        ? "takes no positional arguments"
        : `takes ${pos.length} positional argument(s) (${pos.join(", ")})`;
    throw new Error(
      `unexpected positional argument(s) for '${v.id}': ${extra}. '${v.id}' ${takes}. ` +
        `Pass values as named flags (${valid}) instead. See --help.`,
    );
  }

  // comma-split array fields (a CLI-ism, kept out of the schema), flattening the
  // accumulated occurrences so repeated and comma forms compose.
  for (const [k, val] of Object.entries(raw)) {
    if (!isArray(k)) continue;
    const items = Array.isArray(val) ? val : typeof val === "string" ? [val] : [];
    raw[k] = items.flatMap((s) => (typeof s === "string" ? s.split(",") : [])).filter(Boolean);
  }
  return v.input.parse(raw);
}

// ── the thin router ───────────────────────────────────────────────────────────

// Verbs in a registry carry heterogeneous input/output/deps types; erase them
// at the registry boundary (each verb's `run` only ever sees its own parsed
// input and its own `deps()` default, so the registry never needs the precise
// per-verb types — `defineVerb` keeps those for authoring).
/** A {@link VerbSpec} with its input/output/deps types erased — what a {@link Registry} holds. */
export type AnyVerbSpec = VerbSpec<any, any, any>;
/** A set of verbs keyed by id — the dispatch surface. */
export type Registry = Record<string, AnyVerbSpec>;

/** The outcome of dispatching argv against a {@link Registry}: help text, an ok result, or (below) an error/exit. */
export type DispatchResult =
  | { kind: "help"; text: string }
  | { kind: "ok"; id: string; output: unknown; input: unknown };

const resolveCliVerb = (
  reg: Registry,
  argv: readonly string[],
): { verb: AnyVerbSpec; id: string; rest: readonly string[] } | undefined => {
  for (let end = argv.length; end > 0; end--) {
    const id = argv.slice(0, end).join(" ");
    const verb = reg[id];
    if (verb) return { verb, id, rest: argv.slice(end) };
  }
  return undefined;
};

/** Resolve verb → parse → run. This is ALL `cli.ts` needs to be. */
export async function dispatch(
  reg: Registry,
  argv: readonly string[],
  bin = "prx",
): Promise<DispatchResult> {
  if (!argv.length) throw new Error("no verb given");
  const resolved = resolveCliVerb(reg, argv);
  if (!resolved) throw new Error(`unknown verb: ${argv[0]}`);
  const { verb: v, id, rest } = resolved;
  if (rest.includes("--help") || rest.includes("-h")) return { kind: "help", text: toHelp(v, bin) };
  const input = parseArgs(v, rest);
  // Each verb runs against its own default deps slice (reals); pure verbs omit
  // `deps` and ignore the argument.
  const output = await v.run(input, v.deps?.());
  return { kind: "ok", id, output, input };
}

/** Default pretty-printer (a verb may carry its own later). */
export const render = (output: unknown): string => JSON.stringify(output, null, 2);
