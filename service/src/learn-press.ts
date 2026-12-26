// What learning presses once writes are stopped, and the values it types. Only for an app that agreed (allow_run).
import type { Manifest, Page } from "./contract";
import type { Target } from "./guides";
import type { ScanItem, ScanPageResult } from "./learn-draft";
import type { RunDraft } from "./run-draft";
import type { GuideParam, RunStep } from "./runs";
import { isSensitive } from "./sensitive";

/** buttons, places: for one page; items: for one press; shots: for the whole app. */
export const PRESS_LIMITS = { buttons: 12, items: 40, places: 120, shots: 20 } as const;

/** Pressing it would end the learning account's session. */
const LEAVES = /ログアウト|サインアウト|log\s*-?out|sign\s*-?out/i;

/** The buttons to press, page by page: each once, none that may delete or log out, and none that an earlier page had too (a menu). */
export function toPress(m: Manifest, scans: Record<string, ScanPageResult>): { page: Page & { path: string }; buttons: ScanItem[] }[] {
  const had = new Set<string>();
  return m.pages.flatMap((p) => {
    const items = (scans[p.id]?.items ?? []).filter((x) => x.role === "button");
    const fresh = items.filter((x) => !had.has(JSON.stringify([x.name, x.near])));
    for (const x of items) had.add(JSON.stringify([x.name, x.near]));
    const buttons = fresh.filter((x) => !isSensitive(x.name) && !LEAVES.test(x.name)).slice(0, PRESS_LIMITS.buttons);
    return p.path && buttons.length ? [{ page: { ...p, path: p.path }, buttons }] : [];
  });
}

/** value: what learning types; none for a press, and for a choice the browser then makes itself. */
export type ReplayStep = { path: string; do: RunStep["do"]; target: Target | null; param?: string; value?: string | boolean };

const JST_MS = 9 * 3600_000;
/** The kind of value for a field the user fills in. */
const KIND: Partial<Record<string, GuideParam["kind"]>> = { textbox: "text", date: "date", checkbox: "bool" };

/** Values that mean nothing to anyone: today and this month in Japan, 「テスト」, the second choice, a tick. */
function trial(kind: GuideParam["kind"] | undefined, choices: string[] | undefined, now: number): string | boolean | undefined {
  const today = new Date(now + JST_MS).toISOString().slice(0, 10);
  if (kind === "date") return today;
  if (kind === "month") return today.slice(0, 7);
  if (kind === "text") return "テスト";
  if (kind === "bool") return true;
  return choices?.[1] ?? choices?.[0];
}

/** A run as the browser goes through it, or the first step (from 0) on a screen it cannot open. */
export function replaySteps(run: RunDraft, m: Manifest, now: number): ReplayStep[] | { lost: number } {
  const out: ReplayStep[] = [];
  for (const [i, s] of run.steps.entries()) {
    const path = m.pages.find((p) => p.id === s.page)?.path;
    if (!path) return { lost: i };
    const target = run.targets.find((t) => t.id === s.target) ?? null;
    const param = run.params.find((p) => p.name === s.param);
    const value = trial(s.do === "user" ? KIND[target?.locator.role ?? ""] : param?.kind, param?.choices, now);
    out.push({ path, do: s.do, target, ...(s.param && { param: s.param }), ...(value !== undefined && { value }) });
  }
  return out;
}
