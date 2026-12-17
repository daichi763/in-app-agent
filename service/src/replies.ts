// Reply buttons under Mimo's message: pressing one only sends its text as the user's
// message. They change no data (that stays with the proposal cards and /v1/choose).
export const REPLY_LIMITS = { min: 2, max: 4, chars: 20 } as const;

export function validateReplies(input: unknown): { ok: true; replies: string[] } | { ok: false; error: string } {
  const list = typeof input === "object" && input !== null ? (input as { replies?: unknown }).replies : undefined;
  const bad = { ok: false as const, error: `replies は${REPLY_LIMITS.min}〜${REPLY_LIMITS.max}個の文字列（各1〜${REPLY_LIMITS.chars}文字）にしてください。` };
  if (!Array.isArray(list) || list.length < REPLY_LIMITS.min || list.length > REPLY_LIMITS.max) return bad;
  const replies = list.map((r) => (typeof r === "string" ? r.trim() : ""));
  if (replies.some((r) => !r || [...r].length > REPLY_LIMITS.chars)) return bad;
  return { ok: true, replies };
}
