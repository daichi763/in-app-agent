import { expect, it } from "vitest";
import { MODELS, PRESETS, modelInfo } from "../src/models";

it("lists the Claude and OpenAI models Mimo can use, each with its provider and prices", () => {
  expect(MODELS.map((m) => m.id)).toEqual(["claude-sonnet-5-5", "claude-haiku-5-5", "claude-opus-5-5", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"]);
  expect(modelInfo("gpt-6.1-terra")).toMatchObject({ provider: "openai", short: false, rates: { input: 1, read: 0.05, write: 1.25, output: 5 } });
  expect(modelInfo("gpt-6-luna")).toMatchObject({ provider: "openai", short: true });
  expect(modelInfo("claude-haiku-5-5")).toMatchObject({ provider: "anthropic", short: true });
  // Dated snapshots resolve to their family; unknown ids are not in the list.
  expect(modelInfo("claude-sonnet-5-5-20261201")?.id).toBe("claude-sonnet-5-5");
  expect(modelInfo("gpt-6-luna-2026-05-18")?.id).toBe("gpt-6-luna");
  expect(modelInfo("mystery")).toBeUndefined();
});

it("has a recommended set of models per provider for every trigger", () => {
  expect(PRESETS.anthropic).toEqual({ login: "claude-sonnet-5-5", user_message: "claude-sonnet-5-5", external_event: "claude-haiku-5-5", action_result: "claude-haiku-5-5" });
  expect(PRESETS.openai).toEqual({ login: "gpt-6.1-terra", user_message: "gpt-6.1-terra", external_event: "gpt-6-luna", action_result: "gpt-6-luna" });
});
