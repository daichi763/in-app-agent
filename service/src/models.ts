// The models Mimo can run on, with their provider and prices (USD per 1M tokens).
// The admin screen offers only these; the usage ledger prices calls from here.
import type { Trigger } from "./contract";

export type Provider = "anthropic" | "openai";
export type Rates = { input: number; write: number; read: number; output: number };
export type ModelInfo = {
  id: string;
  provider: Provider;
  label: string;
  /** Small, cheap model: short calls with no history and only the attention and card tools. */
  short: boolean;
  rates: Rates;
  /** Rates for the whole request once input (with cache) passes `over` tokens. */
  long?: { over: number; rates: Rates };
};
export type Routes = Record<Trigger["kind"], string>;

const times = (r: Rates, inMul: number, outMul: number): Rates => ({ input: r.input * inMul, write: r.write * inMul, read: r.read * inMul, output: r.output * outMul });
/** OpenAI: past 272K input tokens, input and cache rates double and output costs 1.5 times. */
const openai = (id: string, label: string, short: boolean, rates: Rates): ModelInfo => ({ id, provider: "openai", label, short, rates, long: { over: 272_000, rates: times(rates, 2, 1.5) } });

export const MODELS: ModelInfo[] = [
  { id: "claude-sonnet-5-5", provider: "anthropic", label: "Claude Sonnet 5.5", short: false, rates: { input: 2, write: 2.5, read: 0.1, output: 10 } },
  {
    id: "claude-haiku-5-5", provider: "anthropic", label: "Claude Haiku 5.5", short: true, rates: { input: 0.1, write: 0.125, read: 0.01, output: 0.5 },
    long: { over: 100_000, rates: { input: 0.5, write: 0.625, read: 0.05, output: 2.5 } },
  },
  { id: "claude-opus-5-5", provider: "anthropic", label: "Claude Opus 5.5", short: false, rates: { input: 4, write: 5, read: 0.2, output: 20 } },
  openai("gpt-6.2-sol", "GPT-6.2 Sol", false, { input: 2, write: 2.5, read: 0.1, output: 10 }),
  openai("gpt-6.1-terra", "GPT-6.1 Terra", false, { input: 1, write: 1.25, read: 0.05, output: 5 }),
  openai("gpt-6-luna", "GPT-6 Luna", true, { input: 0.1, write: 0.125, read: 0.01, output: 0.5 }),
];

/** The model an id names; a dated snapshot ("…-20261201") resolves to its family. */
export function modelInfo(id: string): ModelInfo | undefined {
  return MODELS.find((m) => id === m.id || id.startsWith(m.id + "-"));
}

/** Recommended models: a mid-size one where Mimo talks with the user, the small one for events and results. */
export const PRESETS: Record<Provider, Routes> = {
  anthropic: { login: "claude-sonnet-5-5", user_message: "claude-sonnet-5-5", external_event: "claude-haiku-5-5", action_result: "claude-haiku-5-5" },
  openai: { login: "gpt-6.1-terra", user_message: "gpt-6.1-terra", external_event: "gpt-6-luna", action_result: "gpt-6-luna" },
};
