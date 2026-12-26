import { describe, expect, test } from "bun:test";
import { z } from "zod";

import {
  defineVerb,
  dispatch,
  dispatchNdjson,
  handleJsonRpc,
  type JsonRpcRequest,
  type Registry,
} from "@bounded-systems/verbspec";

// Bad input to the JSON-RPC surface gets a JSON-RPC error answer; the promise
// resolves, it never rejects (a rejection here ends a consumer's read loop).

const echo = defineVerb({
  id: "echo",
  summary: "test-only verb that returns its input",
  actor: "work",
  input: z.object({ s: z.string().default("") }),
  output: z.object({ s: z.string() }),
  run: (i) => ({ s: i.s }),
});

const big = defineVerb({
  id: "big",
  summary: "test-only verb whose result cannot be serialized",
  actor: "work",
  input: z.object({}),
  output: z.unknown(),
  run: () => ({ n: 1n }),
});

const reg: Registry = { echo, big };
const asReq = (x: unknown) => x as JsonRpcRequest;

describe("handleJsonRpc answers bad input instead of rejecting", () => {
  for (const [name, req] of [
    ["null", null],
    ["an array", []],
    ["a number", 1],
    ["a string", "echo"],
  ] as const) {
    test(`a request that is ${name} is a -32600 with a null id`, async () => {
      await expect(handleJsonRpc(reg, asReq(req))).resolves.toMatchObject({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600 },
      });
    });
  }

  for (const method of ["toString", "__proto__", "hasOwnProperty", "constructor"]) {
    test(`a method named after Object.prototype member ${method} is a -32601`, async () => {
      await expect(handleJsonRpc(reg, { id: 7, method, params: {} })).resolves.toMatchObject({
        id: 7,
        error: { code: -32601 },
      });
    });
  }

  test("a real verb still answers", async () => {
    await expect(handleJsonRpc(reg, { id: 8, method: "echo", params: { s: "x" } })).resolves.toEqual({
      jsonrpc: "2.0",
      id: 8,
      result: { s: "x" },
    });
  });
});

describe("dispatchNdjson answers bad input instead of rejecting", () => {
  test("a line that parses to null is a -32600 with a null id", async () => {
    const line = await dispatchNdjson(reg, "null");
    expect(JSON.parse(line)).toMatchObject({ id: null, error: { code: -32600 } });
  });

  test("a prototype-member method is a -32601 that keeps the id", async () => {
    const line = await dispatchNdjson(reg, JSON.stringify({ id: "a", method: "toString" }));
    expect(JSON.parse(line)).toMatchObject({ id: "a", error: { code: -32601 } });
  });

  test("a result that cannot serialize is a -32603 that keeps the id", async () => {
    const line = await dispatchNdjson(reg, JSON.stringify({ id: 9, method: "big" }));
    expect(JSON.parse(line)).toMatchObject({ id: 9, error: { code: -32603 } });
  });
});

describe("dispatch: a prototype-member argv is an unknown verb", () => {
  test("toString is reported as an unknown verb, not a TypeError", async () => {
    await expect(dispatch(reg, ["toString"])).rejects.toThrow("unknown verb: toString");
  });
});
