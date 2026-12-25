import { describe, expect, test } from "bun:test";
import { z } from "zod";

import {
  defineVerb,
  dispatchNdjson,
  handleJsonRpc,
  toOpenRpcDocument,
  toOpenRpcMethod,
  type JsonRpcResponse,
  type Registry,
} from "./index.ts";

// A tiny registry standing in for a daemon's verbs (cf. keeperd's
// sign/verify/status): one spaced id to exercise token resolution, and a verb
// that throws to exercise the internal-error mapping.
const sign = defineVerb({
  id: "sign",
  summary: "sign a payload",
  actor: "keeper",
  input: z.object({ payload: z.string() }),
  output: z.object({ signature: z.string() }),
  run: ({ payload }) => ({ signature: `sig:${payload}` }),
});

const planSession = defineVerb({
  id: "plan session",
  summary: "open a plan session",
  actor: "planner",
  input: z.object({ unit: z.string() }),
  output: z.object({ ok: z.boolean() }),
  run: () => ({ ok: true }),
});

const boom = defineVerb({
  id: "boom",
  summary: "always throws",
  actor: "keeper",
  input: z.object({}),
  output: z.object({}),
  run: () => {
    throw new Error("kaboom");
  },
});

const reg: Registry = { sign, "plan session": planSession, boom };

describe("OpenRPC projection", () => {
  test("a verb projects to an OpenRPC Method Object with by-name params + result", () => {
    const m = toOpenRpcMethod(sign) as Record<string, unknown>;
    expect(m.name).toBe("sign");
    expect(m.summary).toBe("sign a payload");
    expect(m["x-prx-actor"]).toBe("keeper");
    expect(m.params).toEqual([
      { name: "payload", required: true, schema: expect.objectContaining({ type: "string" }) },
    ]);
    expect(m.result).toMatchObject({ name: "sign_result" });
  });

  test("a spaced id is tokenized in the method name", () => {
    expect((toOpenRpcMethod(planSession) as { name: string }).name).toBe("plan_session");
  });

  test("the registry projects to an OpenRPC document", () => {
    const doc = toOpenRpcDocument(reg, { title: "keeperd", version: "1.2.3" }) as Record<
      string,
      unknown
    >;
    expect(doc.openrpc).toBe("1.3.2");
    expect(doc.info).toEqual({ title: "keeperd", version: "1.2.3" });
    expect((doc.methods as { name: string }[]).map((m) => m.name)).toEqual([
      "sign",
      "plan_session",
      "boom",
    ]);
  });
});

describe("JSON-RPC / NDJSON projection", () => {
  const ok = (r: JsonRpcResponse) => (r as { result: unknown }).result;
  const error = (r: JsonRpcResponse) => (r as { error: { code: number; message: string } }).error;

  test("a valid request runs the verb and returns a result", async () => {
    const r = await handleJsonRpc(reg, {
      jsonrpc: "2.0",
      id: 1,
      method: "sign",
      params: { payload: "abc" },
    });
    expect(ok(r)).toEqual({ signature: "sig:abc" });
    expect((r as { id: unknown }).id).toBe(1);
  });

  test("a spaced verb id resolves by its token", async () => {
    const r = await handleJsonRpc(reg, { id: 2, method: "plan_session", params: { unit: "u1" } });
    expect(ok(r)).toEqual({ ok: true });
  });

  test("an unknown method is a -32601", async () => {
    const r = await handleJsonRpc(reg, { id: 3, method: "nope", params: {} });
    expect(error(r).code).toBe(-32601);
  });

  test("bad params surface as -32602 with the Zod issues as data", async () => {
    const r = await handleJsonRpc(reg, { id: 4, method: "sign", params: { payload: 123 } });
    expect(error(r).code).toBe(-32602);
    expect((r as { error: { data: unknown[] } }).error.data).toBeArray();
  });

  test("a throwing verb maps to a -32603 internal error", async () => {
    const r = await handleJsonRpc(reg, { id: 5, method: "boom", params: {} });
    expect(error(r)).toMatchObject({ code: -32603, message: "kaboom" });
  });

  test("dispatchNdjson round-trips a line and emits a single response line", async () => {
    const line = await dispatchNdjson(
      reg,
      JSON.stringify({ id: 6, method: "sign", params: { payload: "z" } }),
    );
    expect(line).not.toContain("\n");
    expect(JSON.parse(line)).toMatchObject({
      jsonrpc: "2.0",
      id: 6,
      result: { signature: "sig:z" },
    });
  });

  test("a malformed line is a -32700 parse error with a null id", async () => {
    const r = JSON.parse(await dispatchNdjson(reg, "{not json")) as JsonRpcResponse;
    expect(r.id).toBeNull();
    expect(error(r).code).toBe(-32700);
  });

  describe("answers instead of throwing", () => {
    const mk = (input: z.ZodType, run: (i: any) => unknown = () => ({ ran: true })) => ({
      v: defineVerb({ id: "v", summary: "v", actor: "keeper", input, output: z.any(), run }),
    });
    const send = async (r: Registry, params?: unknown) =>
      JSON.parse(await dispatchNdjson(r, JSON.stringify({ id: 9, method: "v", params }))) as JsonRpcResponse;

    test("a method named after an inherited object member is unknown", async () => {
      for (const method of ["toString", "constructor", "__proto__", "valueOf"]) {
        const r = await handleJsonRpc(reg, { id: 9, method });
        expect(error(r)).toMatchObject({ code: -32601, message: `unknown method: ${method}` });
      }
    });

    test("a verb that really is called toString still runs", async () => {
      const own = { toString: { ...mk(z.object({})).v, id: "toString" } } as unknown as Registry;
      expect(ok(await handleJsonRpc(own, { id: 9, method: "toString" }))).toEqual({ ran: true });
    });

    test("an async refinement is awaited, and decides", async () => {
      const r = mk(z.object({ n: z.number() }).refine(async ({ n }) => n > 0));
      expect(ok(await send(r, { n: 1 }))).toEqual({ ran: true });
      expect(error(await send(r, { n: 0 })).code).toBe(-32602);
    });

    test("an input schema that throws is a -32603", async () => {
      const r = mk(
        z.object({}).refine(() => {
          throw new Error("schema blew up");
        }),
      );
      expect(error(await send(r))).toMatchObject({ code: -32603, message: "schema blew up" });
    });

    test("a result JSON cannot carry is a -32603 with the request's id", async () => {
      const cycle: Record<string, unknown> = {};
      cycle.self = cycle;
      for (const result of [{ big: 1n }, cycle]) {
        const r = await send(mk(z.object({}), () => result));
        expect(r.id).toBe(9);
        expect(error(r).code).toBe(-32603);
        expect(error(r).message).toStartWith("result is not JSON-serializable");
      }
    });

    test("bad params stay a -32602 when the issue itself holds a BigInt", async () => {
      const r = await send(mk(z.object({ n: z.coerce.bigint().min(5n) })), { n: 1 });
      expect(r.id).toBe(9);
      expect(error(r)).toEqual({ code: -32602, message: "invalid params" });
    });
  });
});
