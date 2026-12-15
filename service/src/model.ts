// Thin wrapper around the Anthropic SDK, so tests can replace the model.
import Anthropic from "@anthropic-ai/sdk";

export type Message = Anthropic.Beta.BetaMessage;

export interface ModelClient {
  /** Streams the reply; text deltas go to onText. Resolves with the final message. */
  create(params: Record<string, unknown>, onText: (delta: string) => void): Promise<Message>;
}

export function anthropicModelClient(apiKey: string): ModelClient {
  const client = new Anthropic({ apiKey });
  return {
    async create(params, onText) {
      const stream = client.beta.messages.stream(params as unknown as Anthropic.Beta.Messages.MessageCreateParamsStreaming);
      stream.on("text", onText);
      return stream.finalMessage();
    },
  };
}

/** API errors (4xx/5xx from Anthropic) end the turn; anything else (a dropped stream) may be retried. */
export function isApiError(e: unknown): boolean {
  return e instanceof Anthropic.APIError;
}
