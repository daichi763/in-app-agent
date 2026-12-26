// Wishes no guide, run or help article could meet. The AI only writes a card; the user decides to send it.
// Stored without the user (who asked is not needed to decide what to build), masked, for 180 days.
import type { ProposalStore } from "./proposals";
import { redact } from "./redact";

export const WISH_MAX = 200;

export type Wish = { id: string; wish: string; purpose: string; createdAt: number };
export type ClientWish = { id: string; wish: string; purpose: string };

/** Keeps the wish the card shows, exactly as it would be sent. A new one replaces the card before it. */
export function makeWish(store: ProposalStore, input: unknown, now: number): { ok: true; wish: Wish } | { ok: false; error: string } {
  const i = (input ?? {}) as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === "string" && v.trim() && [...v.trim()].length <= WISH_MAX ? redact(v.trim()) : null);
  const wish = text(i.wish);
  const purpose = text(i.purpose);
  if (wish === null || purpose === null) return { ok: false, error: `wish（やりたいこと）と purpose（何のためか）は、それぞれ1〜${WISH_MAX}文字の文にしてください。` };
  store.wish = { id: `q${++store.seq}`, wish, purpose, createdAt: now };
  return { ok: true, wish: store.wish };
}

export const toClientWish = (w: Wish): ClientWish => ({ id: w.id, wish: w.wish, purpose: w.purpose });
