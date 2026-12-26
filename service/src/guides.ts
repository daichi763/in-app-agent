// Screen guides: places on an app's screens (targets) and step-by-step guides that point at them.
// Only guides that fit the user's own manifest are offered (GuideSet): approved, verified on the
// manifest's current version, on pages the user can see, with every target present on its page.
import type { Env, Manifest, Passport } from "./contract";
import { adminRun, loadRuns, type AdminRun, type RunDef, type RunEffect } from "./runs";
import { isSensitive } from "./sensitive";

export type GuideStatus = "draft" | "approved" | "broken" | "disabled";
export type Role = "button" | "link" | "textbox" | "checkbox" | "combobox" | "date";
export type Locator = { mark?: string; role?: Role; name?: string; near?: string; css?: string };
export type Target = { id: string; page: string; label: string; description: string; kind: "one" | "scope"; locator: Locator };
export type GuideStep = { page: string; target: string; say: string; advance: "click" | "next" };
export type Guide = {
  id: string;
  title: string;
  phrases: string[];
  steps: GuideStep[];
  pages: string[];
  related_action?: string;
  status: GuideStatus;
  learned_version?: string;
  learned_at?: number;
  verified_version?: string;
  status_at: number;
  updated_at: number;
};
/** runs: the guides Mimo may operate itself, by guide id (runs.ts). */
export type GuideSet = { guides: Guide[]; targets: Map<string, Target>; runs?: Map<string, RunDef> };
export type ClientGuide = {
  id: string;
  title: string;
  /** Said before the first step's words, in the same balloon. */
  lead?: string;
  point?: true;
  /** Its steps are not the stored guide's: a place not found is not reported. */
  quiet?: true;
  steps: {
    page: { id: string; name: string; path?: string };
    target: { id: string; label: string; kind: "one" | "scope"; locator: Locator };
    say: string;
    advance: "click" | "next";
  }[];
};

export const EMPTY_GUIDES: GuideSet = { guides: [], targets: new Map() };

export type GuideRow = {
  id: string; title: string; phrases: string; steps: string; pages: string; related_action: string | null; status: GuideStatus;
  learned_version: string | null; learned_at: number | null; verified_version: string | null; status_at: number; updated_at: number;
  note?: string | null; related_label?: string | null;
};
export type TargetRow = { id: string; page: string; label: string; description: string; kind: "one" | "scope"; locator: string };

export function rowToGuide(r: GuideRow): Guide {
  const g: Guide = {
    id: r.id,
    title: r.title,
    phrases: JSON.parse(r.phrases),
    steps: JSON.parse(r.steps),
    pages: JSON.parse(r.pages),
    status: r.status,
    status_at: r.status_at,
    updated_at: r.updated_at,
  };
  if (!Array.isArray(g.phrases) || !Array.isArray(g.steps) || !Array.isArray(g.pages)) throw new Error("not a list");
  if (r.related_action !== null) g.related_action = r.related_action;
  if (r.learned_version !== null) g.learned_version = r.learned_version;
  if (r.learned_at !== null) g.learned_at = r.learned_at;
  if (r.verified_version !== null) g.verified_version = r.verified_version;
  return g;
}

export function rowToTarget(r: TargetRow): Target {
  const locator = JSON.parse(r.locator);
  if (typeof locator !== "object" || locator === null || Array.isArray(locator)) throw new Error("not an object");
  return { id: r.id, page: r.page, label: r.label, description: r.description, kind: r.kind, locator };
}

/** Rows with JSON that does not parse are left out (and logged), never fail the turn. */
function parseRows<R extends { id: string }, T>(rows: R[], parse: (r: R) => T, what: string): T[] {
  const out: T[] = [];
  for (const r of rows) {
    try {
      out.push(parse(r));
    } catch (e) {
      console.error(`[mimo] ${what} ${r.id}: unreadable row (${(e as Error).message})`);
    }
  }
  return out;
}

/** The guides this user may be offered, ordered by id. */
export async function loadGuideSet(env: Env, appId: string, m: Manifest): Promise<GuideSet> {
  const [g, t] = await env.DB.batch([
    env.DB.prepare("SELECT * FROM guides WHERE app_id = ? AND status = 'approved' AND verified_version = ? ORDER BY id").bind(appId, m.version),
    env.DB.prepare("SELECT id, page, label, description, kind, locator FROM guide_targets WHERE app_id = ?").bind(appId),
  ]);
  const all = new Map(parseRows(t.results as TargetRow[], rowToTarget, "target").map((x) => [x.id, x]));
  const pages = new Set(m.pages.map((p) => p.id));
  const guides = parseRows(g.results as GuideRow[], rowToGuide, "guide").filter(
    (x) =>
      x.status === "approved" &&
      x.verified_version === m.version &&
      x.steps.length > 0 &&
      x.pages.every((p) => pages.has(p)) &&
      x.steps.every((s) => pages.has(s.page) && all.get(s.target)?.page === s.page),
  );
  const targets = new Map<string, Target>();
  for (const x of guides) for (const s of x.steps) targets.set(s.target, all.get(s.target)!);
  const runs = await loadRuns(env, appId, m);
  for (const id of runs.keys()) if (!guides.some((x) => x.id === id)) runs.delete(id);
  return runs.size ? { guides, targets, runs } : { guides, targets };
}

/** An operation Mimo only points at. A run the operator allowed was seen to change nothing, whatever its title sounds like. */
export const isCareful = (g: Guide, set: GuideSet): boolean => isSensitive(g.title) && !set.runs?.has(g.id);
export const CAREFUL_LEAD = "大切な操作のため、場所のご案内だけします。";

/**
 * The widget's shape: page names and paths from the user's manifest, no status or learning fields.
 * asked: the user asked for it in words. The chat closes as a guide starts, so the balloon says why Mimo only points.
 */
export function toClientGuide(g: Guide, set: GuideSet, m: Manifest, { asked = false } = {}): ClientGuide {
  return {
    id: g.id,
    title: g.title,
    ...(asked && isCareful(g, set) ? { lead: CAREFUL_LEAD } : {}),
    steps: g.steps.map((s) => {
      const p = m.pages.find((x) => x.id === s.page)!;
      const t = set.targets.get(s.target)!;
      const page = p.path === undefined ? { id: p.id, name: p.name } : { id: p.id, name: p.name, path: p.path };
      return { page, target: { id: t.id, label: t.label, kind: t.kind, locator: t.locator }, say: s.say, advance: s.advance };
    }),
  };
}

/** Places in the offered guides whose label, description or page name holds words of the query; at most 5, best first. */
export function findPlaces(query: string, set: GuideSet, m: Manifest): { target_id: string; label: string; page: string; description: string }[] {
  const words = query.split(/[\s、,，。]+/).filter(Boolean);
  if (!words.length) return [];
  const scored = [...set.targets.values()].map((t) => {
    const page = m.pages.find((p) => p.id === t.page)?.name ?? t.page;
    const hay = `${t.label} ${t.description} ${page}`;
    return { score: words.filter((w) => hay.includes(w)).length, place: { target_id: t.id, label: t.label, page, description: t.description } };
  });
  return scored
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 5)
    .map((x) => x.place);
}

/** Two-character pieces of each run of kanji, katakana or letters and digits (a one-character run counts as itself). */
function grams(text: string): Set<string> {
  const out = new Set<string>();
  const runs = text.normalize("NFKC").toLowerCase().match(/[\p{Script=Han}\p{Script=Katakana}ー々a-z0-9]+/gu) ?? [];
  for (const r of runs) {
    const chars = [...r];
    if (chars.length === 1) out.add(chars[0]);
    for (let i = 0; i + 1 < chars.length; i++) out.add(chars[i] + chars[i + 1]);
  }
  return out;
}

/**
 * The guide whose title or a phrase is (almost) all in the question, for turns without the AI.
 * Only used when the AI is not reachable: a question in hiragana or very different words may not match.
 */
export function matchGuide(text: string, set: GuideSet): Guide | undefined {
  const q = grams(text);
  let best: { g: Guide; score: number } | undefined;
  for (const g of [...set.guides].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    for (const phrase of [g.title, ...g.phrases]) {
      const p = grams(phrase);
      if (p.size < 2) continue;
      let hit = 0;
      for (const x of p) if (q.has(x)) hit++;
      const score = hit / p.size;
      if (score >= 0.8 && (!best || score > best.score)) best = { g, score };
    }
  }
  return best?.g;
}

export function guideForAction(set: GuideSet, action: string): Guide | undefined {
  return set.guides.find((g) => g.related_action === action);
}

/** Remembers the version the app last answered with. Only writes when it changed. */
/** Saves the app's manifest version. True when it changed. */
export async function recordManifestVersion(env: Env, appId: string, version: string, now: number): Promise<boolean> {
  const r = await env.DB.prepare("UPDATE apps SET manifest_version = ?, manifest_seen_at = ? WHERE app_id = ? AND (manifest_version IS NOT ?)")
    .bind(version, now, appId, version)
    .run();
  return r.meta.changes > 0;
}

const DAY_MS = 24 * 60 * 60_000;
/** A guide is set aside for review when this many misses come in a day, from this many companies. */
const BREAK_MISSES = 3;
const BREAK_TENANTS = 2;

/**
 * Records that the widget could not find a guide's place (only the guide, the step and who).
 * An approved guide missed often enough, by more than one company, since it was last put in use, becomes "broken".
 */
export async function recordMiss(env: Env, p: Passport, guideId: string, step: number, now: number): Promise<"ok" | "unknown" | "bad_step"> {
  const row = await env.DB.prepare("SELECT steps FROM guides WHERE app_id = ? AND id = ?").bind(p.app_id, guideId).first<{ steps: string }>();
  if (!row) return "unknown";
  let steps: unknown;
  try {
    steps = JSON.parse(row.steps);
  } catch {
    return "unknown";
  }
  if (!Array.isArray(steps) || step >= steps.length) return "bad_step";
  await env.DB.prepare("INSERT INTO guide_misses (app_id, guide_id, step, tenant_id, user_id, at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(p.app_id, guideId, step, p.tenant_id, p.user_id, now)
    .run();
  // One statement, so two reports at once cannot both read "approved" and lose the change.
  await env.DB.prepare(
    `UPDATE guides SET status = 'broken', status_at = ?1
     WHERE app_id = ?2 AND id = ?3 AND status = 'approved'
       -- a guide shown from an older version (the manifest cache, a relearn not done yet) is not judged by its misses
       AND verified_version = (SELECT manifest_version FROM apps WHERE app_id = ?2)
       AND (SELECT COUNT(*) FROM guide_misses m WHERE m.app_id = ?2 AND m.guide_id = ?3 AND m.at > guides.status_at AND m.at > ?4) >= ?5
       AND (SELECT COUNT(DISTINCT tenant_id) FROM guide_misses m WHERE m.app_id = ?2 AND m.guide_id = ?3 AND m.at > guides.status_at AND m.at > ?4) >= ?6`,
  )
    .bind(now, p.app_id, guideId, now - DAY_MS, BREAK_MISSES, BREAK_TENANTS)
    .run();
  return "ok";
}

/** Misses hold tenant and user ids: kept for 30 days. */
export async function purgeMisses(env: Env, now: number): Promise<void> {
  await env.DB.prepare("DELETE FROM guide_misses WHERE at < ?").bind(now - 30 * DAY_MS).run();
}

// ---------- the admin screen ----------

export type AdminGuideRow = {
  id: string; title: string; status: GuideStatus; steps: number;
  learned_version: string | null; learned_at: number | null; verified_version: string | null; misses: number;
  /** Why learning could not verify it, or what it replaced. */
  note: string | null;
  /** Doing it for the user: allowed, waiting for the operator, guidance only, or not learned. */
  run: "allowed" | "waiting" | "none" | null;
};
export type AdminGuideDetail = Omit<AdminGuideRow, "steps" | "run"> & {
  phrases: string[];
  /** The Mimo button whose card also starts this guide, and that button's words (null until a learning has kept them). */
  related_action: string | null;
  related_label: string | null;
  steps: {
    page: string;
    target: { id: string; label: string; description: string; kind: "one" | "scope"; box: { x: number; y: number; w: number; h: number } | null } | null;
    say: string;
    advance: "click" | "next";
    misses: number;
    /** The latest learning screenshot of the step's page (served at /v1/admin/learn/<app>/shots/<page>). */
    shot: { page: string; width: number; height: number } | null;
  }[];
  run: AdminRun | null;
};
/** related_action: null takes the tie to a button off; only learning ties one. */
export type GuidePatch = { status?: "approved" | "disabled"; title?: string; phrases?: string[]; says?: string[]; related_action?: null };

export const GUIDE_LIMITS = { say: 60, title: 40, phrases: 10, phrase: 40 } as const;

const stepCount = (steps: string) => {
  try {
    const s = JSON.parse(steps);
    return Array.isArray(s) ? s.length : 0;
  } catch {
    return 0;
  }
};

/** The guides of one app (the first registered app when none is named), with 30 days of misses. */
export async function adminGuideList(env: Env, appId: string | null, now: number) {
  const apps = (await env.DB.prepare("SELECT app_id, manifest_version FROM apps ORDER BY app_id").all<{ app_id: string; manifest_version: string | null }>()).results;
  const app = appId ?? apps[0]?.app_id ?? null;
  const current = apps.find((a) => a.app_id === app)?.manifest_version ?? null;
  if (app === null) return { apps, app, current_version: null, stale: 0, guides: [] as AdminGuideRow[] };
  const rows = await env.DB.prepare(
    `SELECT g.id, g.title, g.status, g.steps, g.learned_version, g.learned_at, g.verified_version, g.note,
       (SELECT COUNT(*) FROM guide_misses m WHERE m.app_id = g.app_id AND m.guide_id = g.id AND m.at >= ?2) AS misses, r.effect, r.allowed
     FROM guides g LEFT JOIN guide_runs r ON r.app_id = g.app_id AND r.guide_id = g.id WHERE g.app_id = ?1 ORDER BY g.id`,
  )
    .bind(app, now - 30 * DAY_MS)
    .all<Omit<AdminGuideRow, "steps" | "run"> & { steps: string; effect: RunEffect | null; allowed: number | null }>();
  const guides: AdminGuideRow[] = rows.results.map(({ effect, allowed, ...r }) => ({
    ...r,
    steps: stepCount(r.steps),
    run: effect === null ? null : effect === "none" ? "none" : allowed === 1 ? "allowed" : "waiting",
  }));
  const stale = guides.filter((x) => x.status === "approved" && x.verified_version !== current).length;
  return { apps, app, current_version: current, stale, guides };
}

/** One guide with each step's place and misses; null when the app has no such guide (or its row cannot be read). */
export async function adminGuideDetail(env: Env, appId: string, id: string, now: number): Promise<AdminGuideDetail | null> {
  const r = await env.DB.prepare("SELECT * FROM guides WHERE app_id = ? AND id = ?").bind(appId, id).first<GuideRow>();
  if (!r) return null;
  let g: Guide;
  try {
    g = rowToGuide(r);
  } catch (e) {
    console.error(`[mimo] guide ${id}: unreadable row (${(e as Error).message})`);
    return null;
  }
  const [targets, misses, shots] = await env.DB.batch([
    env.DB.prepare("SELECT id, page, label, description, kind, locator, box FROM guide_targets WHERE app_id = ?").bind(appId),
    env.DB.prepare("SELECT step, COUNT(*) AS n FROM guide_misses WHERE app_id = ? AND guide_id = ? AND at >= ? GROUP BY step").bind(appId, id, now - 30 * DAY_MS),
    env.DB.prepare("SELECT page, width, height FROM learn_shots WHERE app_id = ?").bind(appId),
  ]);
  const byId = new Map((targets.results as (TargetRow & { box: string | null })[]).map((t) => [t.id, t]));
  const shotOf = new Map((shots.results as { page: string; width: number; height: number }[]).map((x) => [x.page, x]));
  const boxOf = (raw: string | null) => {
    try {
      const b = raw ? JSON.parse(raw) : null;
      return b && [b.x, b.y, b.w, b.h].every((n) => typeof n === "number") ? { x: b.x, y: b.y, w: b.w, h: b.h } : null;
    } catch {
      return null;
    }
  };
  const perStep = new Map((misses.results as { step: number; n: number }[]).map((m) => [m.step, m.n]));
  return {
    id: g.id,
    title: g.title,
    status: g.status,
    learned_version: g.learned_version ?? null,
    learned_at: g.learned_at ?? null,
    verified_version: g.verified_version ?? null,
    misses: [...perStep.values()].reduce((a, b) => a + b, 0),
    note: r.note ?? null,
    phrases: g.phrases,
    related_action: g.related_action ?? null,
    related_label: r.related_label ?? null,
    steps: g.steps.map((s, i) => {
      const t = byId.get(s.target);
      return {
        page: s.page,
        target: t ? { id: t.id, label: t.label, description: t.description, kind: t.kind, box: boxOf(t.box) } : null,
        say: s.say,
        advance: s.advance,
        misses: perStep.get(i) ?? 0,
        shot: shotOf.get(s.page) ?? null,
      };
    }),
    run: await adminRun(env, appId, id, now),
  };
}

/** Applies an admin's edit. Places and their order never change here (only by learning again). */
export async function adminGuideUpdate(
  env: Env,
  appId: string,
  id: string,
  patch: GuidePatch,
  now: number,
): Promise<"ok" | "not_found" | "bad_says" | "unverified"> {
  const r = await env.DB.prepare("SELECT steps, verified_version FROM guides WHERE app_id = ? AND id = ?").bind(appId, id).first<{ steps: string; verified_version: string | null }>();
  if (!r) return "not_found";
  // A guide nobody has seen work on the screens cannot be offered to users.
  if (patch.status === "approved" && !r.verified_version) return "unverified";
  let steps: GuideStep[];
  try {
    steps = JSON.parse(r.steps);
  } catch {
    return "not_found";
  }
  if (patch.says && (!Array.isArray(steps) || patch.says.length !== steps.length)) return "bad_says";
  const sets: string[] = ["updated_at = ?"];
  const binds: unknown[] = [now];
  if (patch.status !== undefined) sets.push("status = ?", "status_at = ?"), binds.push(patch.status, now);
  if (patch.title !== undefined) sets.push("title = ?"), binds.push(patch.title);
  if (patch.phrases !== undefined) sets.push("phrases = ?"), binds.push(JSON.stringify(patch.phrases));
  if (patch.related_action === null) sets.push("related_action = NULL", "related_label = NULL");
  if (patch.says !== undefined) sets.push("steps = ?"), binds.push(JSON.stringify(steps.map((s, i) => ({ ...s, say: patch.says![i] }))));
  await env.DB.prepare(`UPDATE guides SET ${sets.join(", ")} WHERE app_id = ? AND id = ?`).bind(...binds, appId, id).run();
  return "ok";
}
