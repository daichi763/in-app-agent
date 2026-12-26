// Wishes no guide, run or help article could meet. The AI only writes a card; the user decides to send it.
// Stored without the user (who asked is not needed to decide what to build), masked, for 180 days.
import type { Env, Passport } from "./contract";
import type { ProposalStore } from "./proposals";
import { redact } from "./redact";
import { RUN_TTL } from "./runs";

export const WISH_MAX = 200;
const KEEP_MS = 180 * 86_400_000;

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
/** The card can be answered until then, like a plan card. */
export const wishEnds = (w: Wish): number => w.createdAt + RUN_TTL.card;

/** The user pressed 「伝える」. Only the app and the company are kept beside the text. */
export async function saveRequest(env: Env, p: Passport, w: Wish, now: number): Promise<void> {
  await env.DB.prepare("INSERT INTO feature_requests (at, app_id, tenant_id, wish, purpose) VALUES (?, ?, ?, ?, ?)").bind(now, p.app_id, p.tenant_id, w.wish, w.purpose).run();
}

export async function purgeRequests(env: Env, now: number): Promise<void> {
  await env.DB.prepare("DELETE FROM feature_requests WHERE at < ?").bind(now - KEEP_MS).run();
}

// ---------- the admin screen ----------

export type AdminRequest = { id: number; at: number; tenant_id: string; wish: string; purpose: string; done: boolean };

/** One app's wishes, newest first. */
export async function listRequests(env: Env, appId: string): Promise<AdminRequest[]> {
  const rows = await env.DB.prepare("SELECT id, at, tenant_id, wish, purpose, done FROM feature_requests WHERE app_id = ? ORDER BY at DESC, id DESC LIMIT 100")
    .bind(appId)
    .all<Omit<AdminRequest, "done"> & { done: number }>();
  return rows.results.map((r) => ({ ...r, done: r.done === 1 }));
}

/** False when there is no such wish. */
export async function setRequestDone(env: Env, id: number, done: boolean): Promise<boolean> {
  const r = await env.DB.prepare("UPDATE feature_requests SET done = ? WHERE id = ?").bind(done ? 1 : 0, id).run();
  return r.meta.changes === 1;
}
