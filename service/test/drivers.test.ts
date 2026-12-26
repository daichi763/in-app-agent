import { expect, it } from "vitest";
import { anthropicDriver, openaiClient, openaiDriver, openaiParams, OpenAIApiError, type OpenAIResponse } from "../src/drivers";
import type { Tool } from "../src/prompt";

const tool: Tool = { name: "get_shifts", description: "シフト", input_schema: { type: "object", properties: { date: { type: "string" } } }, eager_input_streaming: true };

it("builds a stateless Responses API request: tools as functions, nothing stored, reasoning kept encrypted", () => {
  const p = openaiParams("gpt-6.1-terra", "SYS", [tool], [{ role: "user", content: "こんにちは" }]);
  expect(p).toEqual({
    model: "gpt-6.1-terra",
    instructions: "SYS",
    input: [{ role: "user", content: "こんにちは" }],
    tools: [{ type: "function", name: "get_shifts", description: "シフト", parameters: tool.input_schema, strict: false }],
    reasoning: { effort: "low" },
    store: false,
    include: ["reasoning.encrypted_content"],
    max_output_tokens: 16000,
  });
});

const response = (output: unknown[], over: Partial<OpenAIResponse> = {}): OpenAIResponse => ({
  model: "gpt-6.1-terra-2026-06-01",
  status: "completed",
  output,
  usage: { input_tokens: 5000, input_tokens_details: { cached_tokens: 3000, cache_write_tokens: 1000 }, output_tokens: 200 },
  ...over,
});
const fake = (r: OpenAIResponse, deltas: string[] = []) => {
  const bodies: any[] = [];
  return { bodies, client: { create: async (body: any, onText: (d: string) => void) => (bodies.push(body), deltas.forEach(onText), r) } };
};

it("reads function calls, text and usage from an OpenAI response", async () => {
  const reasoning = { type: "reasoning", id: "rs_1", encrypted_content: "xyz", summary: [] };
  const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "get_shifts", arguments: '{"date":"2026-12-16"}' };
  const broken = { type: "function_call", id: "fc_2", call_id: "call_2", name: "get_shifts", arguments: '{"date":' };
  const f = fake(response([reasoning, call, broken]), ["確認", "します。"]);
  const d = openaiDriver(f.client);
  const said: string[] = [];
  const step = await d.call("gpt-6.1-terra", "SYS", [tool], [d.userItem("明日のシフトは？")], (t) => said.push(t));
  expect(said.join("")).toBe("確認します。");
  expect(f.bodies[0].input).toEqual([{ role: "user", content: "明日のシフトは？" }]);
  expect(step.stop).toBe("tool_use");
  expect(step.toolUses).toEqual([
    { id: "call_1", name: "get_shifts", input: { date: "2026-12-16" } },
    { id: "call_2", name: "get_shifts", input: {}, badInput: true },
  ]);
  // Every output item goes back as it is, encrypted reasoning included.
  expect(step.assistant).toEqual([reasoning, call, broken]);
  // input_tokens includes cached and written tokens: only the rest is billed at the full rate.
  expect(step.usage).toEqual({ input_tokens: 1000, cache_read_input_tokens: 3000, cache_creation_input_tokens: 1000, output_tokens: 200 });
  expect(step.model).toBe("gpt-6.1-terra-2026-06-01");
  expect(d.toolResults([{ id: "call_1", content: "[]", isError: false }, { id: "call_2", content: "引数が読めません", isError: true }])).toEqual([
    { type: "function_call_output", call_id: "call_1", output: "[]" },
    { type: "function_call_output", call_id: "call_2", output: "エラー: 引数が読めません" },
  ]);
});

it("tells refusals, cut-off tool calls and plain replies apart", async () => {
  const refusal = response([{ type: "message", role: "assistant", content: [{ type: "refusal", refusal: "できません" }] }]);
  expect((await openaiDriver(fake(refusal).client).call("m", "S", [], [], () => {})).stop).toBe("refusal");
  const cut = response([{ type: "function_call", call_id: "c", name: "get_shifts", arguments: "{" }], { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } });
  expect((await openaiDriver(fake(cut).client).call("m", "S", [], [], () => {})).stop).toBe("max_tokens");
  const plain = response([{ type: "message", role: "assistant", content: [{ type: "output_text", text: "はい。" }] }]);
  const s = await openaiDriver(fake(plain).client).call("m", "S", [], [], () => {});
  expect(s.stop).toBe("end");
  expect(s.toolUses).toEqual([]);
});

const sse = (events: unknown[], cut = false) =>
  new Response(events.map((e) => `event: ${(e as any).type}\ndata: ${JSON.stringify(e)}\n\n`).join("") + (cut ? "data: {\"type\":\"response.output_text.del" : ""), { headers: { "Content-Type": "text/event-stream" } });

it("streams text deltas from the Responses API and returns the completed response", async () => {
  const done = response([{ type: "message", role: "assistant", content: [{ type: "output_text", text: "こんにちは" }] }]);
  const sent: Request[] = [];
  const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
    sent.push(new Request(input as RequestInfo, init));
    return sse([{ type: "response.created", response: {} }, { type: "response.output_text.delta", delta: "こん" }, { type: "response.output_text.delta", delta: "にちは" }, { type: "response.completed", response: done }]);
  };
  const deltas: string[] = [];
  const r = await openaiClient("sk-test", fetcher as typeof fetch).create({ model: "gpt-6-luna" }, (d) => deltas.push(d));
  expect(deltas).toEqual(["こん", "にちは"]);
  expect(r).toEqual(done);
  expect(sent[0].url).toBe("https://api.openai.com/v1/responses");
  expect(sent[0].headers.get("Authorization")).toBe("Bearer sk-test");
  expect(await sent[0].json()).toEqual({ model: "gpt-6-luna", stream: true });
});

it("API errors end the turn; a cut stream may be retried", async () => {
  const d = openaiDriver(openaiClient("k", (async () => Response.json({ error: { message: "bad key" } }, { status: 401 })) as typeof fetch));
  const e1 = await d.call("m", "S", [], [], () => {}).catch((e) => e);
  expect(e1).toBeInstanceOf(OpenAIApiError);
  expect(d.isApiError(e1)).toBe(true);
  const failed = openaiDriver(openaiClient("k", (async () => sse([{ type: "response.failed", response: { error: { message: "server_error" } } }])) as typeof fetch));
  expect(d.isApiError(await failed.call("m", "S", [], [], () => {}).catch((e) => e))).toBe(true);
  const cut = openaiDriver(openaiClient("k", (async () => sse([{ type: "response.output_text.delta", delta: "a" }], true)) as typeof fetch));
  const e3 = await cut.call("m", "S", [], [], () => {}).catch((e) => e);
  expect(e3).toBeInstanceOf(Error);
  expect(d.isApiError(e3)).toBe(false);
});

it("wraps the Anthropic client in the same shape", async () => {
  const msg = { id: "m", type: "message", role: "assistant", model: "claude-sonnet-5-5", stop_reason: "tool_use", usage: { input_tokens: 10, output_tokens: 2 },
    content: [{ type: "text", text: "見ます" }, { type: "tool_use", id: "t1", name: "get_shifts", input: { date: "x" } }] };
  const d = anthropicDriver({ create: async (_p, onText) => (onText("見ます"), msg as any) });
  const s = await d.call("claude-sonnet-5-5", "S", [], [d.userItem("q")], () => {});
  expect(s).toMatchObject({ stop: "tool_use", toolUses: [{ id: "t1", name: "get_shifts", input: { date: "x" } }], assistant: [{ role: "assistant", content: msg.content }], usage: msg.usage });
  expect(d.toolResults([{ id: "t1", content: "ok", isError: false }, { id: "t2", content: "ng", isError: true }])).toEqual([
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }, { type: "tool_result", tool_use_id: "t2", content: "ng", is_error: true }] },
  ]);
  const refused = anthropicDriver({ create: async () => ({ ...msg, stop_reason: "refusal", content: [] }) as any });
  expect((await refused.call("m", "S", [], [], () => {})).stop).toBe("refusal");
});

it("puts screenshots before the text, in each provider's shape", () => {
  const img = [{ mime: "image/jpeg" as const, data: "QUJD" }];
  expect(anthropicDriver({} as any).userImages("見て", img)).toEqual({
    role: "user",
    content: [{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: "QUJD" } }, { type: "text", text: "見て" }],
  });
  expect(openaiDriver({} as any).userImages("見て", img)).toEqual({
    role: "user",
    content: [{ type: "input_image", image_url: "data:image/jpeg;base64,QUJD" }, { type: "input_text", text: "見て" }],
  });
});

it("a longer answer can be asked for, for the draft of an app whose screens Mimo operates", async () => {
  const f = fake(response([]));
  await openaiDriver(f.client, 32000).call("m", "S", [], [], () => {});
  await openaiDriver(f.client).call("m", "S", [], [], () => {});
  expect(f.bodies.map((b) => b.max_output_tokens)).toEqual([32000, 16000]);
  const sent: any[] = [];
  const client = { create: async (p: any) => (sent.push(p), { model: "m", content: [], usage: {}, stop_reason: "end_turn" }) } as any;
  await anthropicDriver(client, 32000).call("m", "S", [], [], () => {});
  await anthropicDriver(client).call("m", "S", [], [], () => {});
  expect(sent.map((p) => p.max_tokens)).toEqual([32000, 16000]);
});
