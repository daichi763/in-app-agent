// One model call, in the shape the agent loop needs, for each provider.
// The loop keeps the history as the provider's own items and only reads Steps.
import type { Usage } from "./budget";
import { isApiError as isAnthropicError, type ModelClient } from "./model";
import { modelInfo, type Provider } from "./models";
import type { Tool } from "./prompt";

export type ToolUse = { id: string; name: string; input: unknown; /** the arguments were not valid JSON */ badInput?: boolean };
export type ImagePart = { mime: "image/jpeg"; data: string /* base64 */ };
export type ToolResult = { id: string; content: string; isError: boolean };
export type Step = {
  model: string;
  usage: Usage;
  stop: "end" | "tool_use" | "refusal" | "pause" | "max_tokens";
  toolUses: ToolUse[];
  /** The reply, as history items to append. */
  assistant: unknown[];
};

export interface Driver {
  provider: Provider;
  userItem(text: string): unknown;
  /** A user message with screenshots, then the text. */
  userImages(text: string, images: ImagePart[]): unknown;
  call(model: string, system: string, tools: Tool[], history: unknown[], onText: (delta: string) => void): Promise<Step>;
  toolResults(results: ToolResult[]): unknown[];
  /** API errors end the turn; anything else (a dropped stream) may be retried. */
  isApiError(e: unknown): boolean;
}

// ---------- Anthropic (Messages API) ----------

/** The longest reply (thinking included), unless a driver is made with another. */
const MAX_TOKENS = 16_000;

export function requestParams(model: string, system: string, tools: Tool[], messages: unknown[], maxTokens = MAX_TOKENS): Record<string, unknown> {
  const short = modelInfo(model)?.short ?? false;
  return {
    model,
    max_tokens: maxTokens,
    // Haiku 5.5 has no server-side fallback: a refusal there is shown to the user.
    ...(short ? {} : { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" }),
    output_config: { effort: "medium" },
    cache_control: { type: "ephemeral" },
    system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
    tools,
    messages,
  };
}

export function anthropicDriver(client: ModelClient, maxTokens?: number): Driver {
  return {
    provider: "anthropic",
    userItem: (text) => ({ role: "user", content: text }),
    userImages: (text, images) => ({
      role: "user",
      content: [...images.map((i) => ({ type: "image", source: { type: "base64", media_type: i.mime, data: i.data } })), { type: "text", text }],
    }),
    async call(model, system, tools, history, onText) {
      const m = await client.create(requestParams(model, system, tools, history, maxTokens), onText);
      const toolUses = m.content.filter((b) => b.type === "tool_use").map((b: any) => ({ id: b.id, name: b.name, input: b.input }));
      const stop: Step["stop"] =
        m.stop_reason === "refusal" ? "refusal" : m.stop_reason === "pause_turn" ? "pause" : !toolUses.length ? "end" : m.stop_reason === "max_tokens" ? "max_tokens" : "tool_use";
      return { model: m.model, usage: m.usage as Usage, stop, toolUses, assistant: [{ role: "assistant", content: m.content }] };
    },
    toolResults: (results) => [
      { role: "user", content: results.map((r) => ({ type: "tool_result", tool_use_id: r.id, content: r.content, ...(r.isError ? { is_error: true } : {}) })) },
    ],
    isApiError: isAnthropicError,
  };
}

// ---------- OpenAI (Responses API) ----------

export type OpenAIResponse = {
  model: string;
  status: string;
  output: any[];
  usage?: { input_tokens: number; input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number }; output_tokens: number };
  incomplete_details?: { reason?: string } | null;
};

export interface OpenAIClient {
  /** Streams the reply; text deltas go to onText. Resolves with the finished response. */
  create(body: Record<string, unknown>, onText: (delta: string) => void): Promise<OpenAIResponse>;
}

export class OpenAIApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/**
 * Stateless: nothing is stored at OpenAI (store: false), so the full history is sent each time,
 * with the reasoning items kept as encrypted content.
 */
export function openaiParams(model: string, system: string, tools: Tool[], input: unknown[], maxTokens = MAX_TOKENS): Record<string, unknown> {
  return {
    model,
    instructions: system,
    input,
    tools: tools.map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.input_schema, strict: false })),
    reasoning: { effort: "low" },
    store: false,
    include: ["reasoning.encrypted_content"],
    max_output_tokens: maxTokens,
  };
}

export function openaiClient(apiKey: string, fetcher: typeof fetch = (...a) => fetch(...a)): OpenAIClient {
  return {
    async create(body, onText) {
      const res = await fetcher("https://api.openai.com/v1/responses", {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, stream: true }),
      });
      if (!res.ok || !res.body) throw new OpenAIApiError(res.status, `OpenAI ${res.status}: ${(await res.text()).slice(0, 300)}`);
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += value;
        let at: number;
        while ((at = buf.indexOf("\n\n")) >= 0) {
          const chunk = buf.slice(0, at);
          buf = buf.slice(at + 2);
          const data = chunk.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
          if (!data || data === "[DONE]") continue;
          const e = JSON.parse(data);
          if (e.type === "response.output_text.delta") onText(e.delta);
          else if (e.type === "response.completed" || e.type === "response.incomplete") return e.response;
          else if (e.type === "response.failed") throw new OpenAIApiError(500, `OpenAI failed: ${e.response?.error?.message ?? "unknown"}`);
          else if (e.type === "error") throw new OpenAIApiError(500, `OpenAI error: ${e.message ?? e.error?.message ?? "unknown"}`);
        }
      }
      throw new Error("OpenAI stream ended before the response was complete");
    },
  };
}

export function openaiDriver(client: OpenAIClient, maxTokens?: number): Driver {
  return {
    provider: "openai",
    userItem: (text) => ({ role: "user", content: text }),
    userImages: (text, images) => ({
      role: "user",
      content: [...images.map((i) => ({ type: "input_image", image_url: `data:${i.mime};base64,${i.data}` })), { type: "input_text", text }],
    }),
    async call(model, system, tools, history, onText) {
      const r = await client.create(openaiParams(model, system, tools, history, maxTokens), onText);
      const toolUses: ToolUse[] = r.output
        .filter((o) => o.type === "function_call")
        .map((o) => {
          try {
            return { id: o.call_id, name: o.name, input: JSON.parse(o.arguments || "{}") };
          } catch {
            return { id: o.call_id, name: o.name, input: {}, badInput: true };
          }
        });
      const refused = r.output.some((o) => o.type === "message" && (o.content ?? []).some((c: any) => c.type === "refusal"));
      const cut = r.status === "incomplete" && r.incomplete_details?.reason === "max_output_tokens";
      const stop: Step["stop"] = refused ? "refusal" : !toolUses.length ? "end" : cut ? "max_tokens" : "tool_use";
      // input_tokens counts cached and newly cached tokens too; only the rest is billed at the full rate.
      const u = r.usage ?? { input_tokens: 0, output_tokens: 0 };
      const read = u.input_tokens_details?.cached_tokens ?? 0;
      const write = u.input_tokens_details?.cache_write_tokens ?? 0;
      const usage: Usage = { input_tokens: Math.max(0, u.input_tokens - read - write), cache_read_input_tokens: read, cache_creation_input_tokens: write, output_tokens: u.output_tokens };
      return { model: r.model, usage, stop, toolUses, assistant: r.output };
    },
    toolResults: (results) => results.map((r) => ({ type: "function_call_output", call_id: r.id, output: r.isError ? `エラー: ${r.content}` : r.content })),
    isApiError: (e) => e instanceof OpenAIApiError,
  };
}
