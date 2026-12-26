// What a learning run checks, and how the checked results change the guides (spec 9.4).
// approved: kept as is, kept with the draft's places, replaced by its draft for review, or set aside.
// disabled: never touched. Anything else: the draft, verified or with the reason it was not.
import type { ActionDef, Env, Manifest } from "./contract";
import { rowToGuide, rowToTarget, type Guide, type GuideRow, type Target, type TargetRow } from "./guides";
import type { Draft, DraftGuide } from "./learn-draft";

export type Box = { x: number; y: number; w: number; h: number };
export type CheckSource = "approved" | "draft" | "approved_with_draft_places";
export type CheckItem = { guide_id: string; source: CheckSource; steps: { page: string; path: string | undefined; target: Target }[] };
/**
 * missing: the places that were not there when their page opened, when an earlier press may bring them up and nothing else
 * was wrong (boxes: the others). unsure: and nothing could be pressed this time, so nobody knows.
 */
export type CheckResult = { ok: true; boxes: Record<string, Box> } | { ok: false; reason: string; missing?: Target[]; boxes?: Record<string, Box>; unsure?: true };
/** runs…: only for an app that lets Mimo operate its screens. runs_skipped: writes could not be stopped, so every run was left as it was. */
export type LearnSummary = { kept: number; updated_places: number; broken: number; drafts: number; unverified: number; runs?: number; runs_none?: number; runs_lost?: number; runs_skipped?: true };

export const REPLACED_NOTE = "前の手順は新しい版で通らなかったため、直した下書きです。";
const UNCHECKED = "確かめられませんでした。";

export function checkKey(guideId: string, source: CheckSource): string {
  return `${guideId}:${source}`;
}

/** The checks for one run: every approved guide as it is (and with the draft's places), and every draft not set aside by a person. */
export function planChecks(existing: { guides: Guide[]; targets: Map<string, Target> }, draft: Draft | null, m: Manifest): CheckItem[] {
  const path = new Map(m.pages.map((p) => [p.id, p.path]));
  const drafted = new Map((draft?.targets ?? []).map((t) => [t.id, t]));
  const items: CheckItem[] = [];
  const stepsOf = (steps: Guide["steps"], find: (id: string) => Target | undefined) => {
    const out: CheckItem["steps"] = [];
    for (const s of steps) {
      const t = find(s.target);
      if (!t) return null; // a step without its place cannot pass
      out.push({ page: s.page, path: path.get(s.page), target: t });
    }
    return out;
  };
  const status = new Map(existing.guides.map((g) => [g.id, g.status]));
  for (const g of existing.guides) {
    if (g.status !== "approved") continue;
    const now = stepsOf(g.steps, (id) => existing.targets.get(id));
    if (now) items.push({ guide_id: g.id, source: "approved", steps: now });
    if (g.steps.some((s) => drafted.has(s.target))) {
      const alt = stepsOf(g.steps, (id) => drafted.get(id) ?? existing.targets.get(id));
      if (alt) items.push({ guide_id: g.id, source: "approved_with_draft_places", steps: alt });
    }
  }
  for (const g of draft?.guides ?? []) {
    if (status.get(g.id) === "disabled") continue;
    const steps = stepsOf(g.steps, (id) => drafted.get(id));
    if (steps) items.push({ guide_id: g.id, source: "draft", steps });
  }
  return items;
}

/** Writes the run's outcome in one batch. actions: the app's, for the words of the buttons its guides are tied to. */
export async function applyLearning(
  env: Env,
  appId: string,
  version: string,
  draft: Draft | null,
  results: Map<string, CheckResult>,
  now: number,
  actions: ActionDef[] = [],
): Promise<LearnSummary> {
  const labelOf = (name: string | null | undefined) => {
    const a = actions.find((x) => x.name === name);
    return a ? [a.button_label_hint, a.description].filter(Boolean).join(" — ") : null;
  };
  const [gr, tr] = await env.DB.batch([
    env.DB.prepare("SELECT * FROM guides WHERE app_id = ?").bind(appId),
    env.DB.prepare("SELECT * FROM guide_targets WHERE app_id = ?").bind(appId),
  ]);
  const guides = new Map<string, Guide>();
  for (const r of gr.results as GuideRow[]) {
    try {
      guides.set(r.id, rowToGuide(r));
    } catch {
      /* an unreadable row is replaced by a draft of the same id, or left alone */
    }
  }
  const targets = new Map<string, Target>();
  for (const r of tr.results as TargetRow[]) {
    try {
      targets.set(r.id, rowToTarget(r));
    } catch {
      /* same */
    }
  }
  const drafted = new Map((draft?.targets ?? []).map((t) => [t.id, t]));
  const draftGuides = new Map((draft?.guides ?? []).map((g) => [g.id, g]));
  const result = (id: string, source: CheckSource): CheckResult => results.get(checkKey(id, source)) ?? { ok: false, reason: UNCHECKED };

  // Places that must stay as they are: used by an approved guide that still works where it is.
  // A guide a person set aside is never shown, and using it again needs a new check, so its places may move.
  const keep = new Set<string>();

  const summary: LearnSummary = { kept: 0, updated_places: 0, broken: 0, drafts: 0, unverified: 0 };
  const stmts: D1PreparedStatement[] = [];
  const boxes = new Map<string, Box>();
  const placeTargets = new Map<string, Target>(); // draft places to write
  const setBoxes = (r: CheckResult) => {
    if (r.ok) for (const [id, b] of Object.entries(r.boxes)) boxes.set(id, b);
  };
  const writeDraft = (g: DraftGuide, verified: boolean, note: string | null) => {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO guides (app_id, id, title, phrases, steps, pages, related_action, status, learned_version, learned_at, verified_version, note, status_at, updated_at, related_label)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'draft', ?8, ?9, ?10, ?11, ?9, ?9, ?12)
         ON CONFLICT (app_id, id) DO UPDATE SET title = excluded.title, phrases = excluded.phrases, steps = excluded.steps, pages = excluded.pages,
           related_action = excluded.related_action, related_label = excluded.related_label, status = 'draft', learned_version = excluded.learned_version, learned_at = excluded.learned_at,
           verified_version = excluded.verified_version, note = excluded.note, status_at = excluded.status_at, updated_at = excluded.updated_at`,
      ).bind(appId, g.id, g.title, JSON.stringify(g.phrases), JSON.stringify(g.steps), JSON.stringify([...new Set(g.steps.map((s) => s.page))]), g.related_action, version, now, verified ? version : null, note, labelOf(g.related_action)),
    );
    for (const s of g.steps) {
      const t = drafted.get(s.target);
      if (t) placeTargets.set(t.id, t);
    }
  };

  for (const g of guides.values()) {
    if (g.status !== "approved") continue;
    const asIs = result(g.id, "approved");
    // Checked again on this version: misses reported before now (status_at) no longer count toward "broken".
    if (asIs.ok) {
      summary.kept++;
      setBoxes(asIs);
      g.steps.forEach((s) => keep.add(s.target));
      stmts.push(env.DB.prepare("UPDATE guides SET verified_version = ?, status_at = ?, related_label = ? WHERE app_id = ? AND id = ?").bind(version, now, labelOf(g.related_action), appId, g.id));
      continue;
    }
    const moved = result(g.id, "approved_with_draft_places");
    if (moved.ok) {
      summary.updated_places++;
      setBoxes(moved);
      for (const s of g.steps) {
        const t = drafted.get(s.target);
        if (t) placeTargets.set(t.id, t);
      }
      stmts.push(
        env.DB.prepare("UPDATE guides SET verified_version = ?, note = NULL, status_at = ?, related_label = ? WHERE app_id = ? AND id = ?").bind(version, now, labelOf(g.related_action), appId, g.id),
      );
      continue;
    }
    if (asIs.unsure) {
      g.steps.forEach((s) => keep.add(s.target)); // left as it is
      continue;
    }
    summary.broken++;
    const dg = draftGuides.get(g.id);
    const fixed = dg ? result(g.id, "draft") : null;
    if (dg && fixed?.ok) {
      setBoxes(fixed);
      writeDraft(dg, true, REPLACED_NOTE);
    } else {
      stmts.push(
        env.DB.prepare("UPDATE guides SET status = 'broken', status_at = ?, note = ? WHERE app_id = ? AND id = ?").bind(now, asIs.reason, appId, g.id),
      );
    }
  }

  for (const g of draftGuides.values()) {
    const before = guides.get(g.id)?.status;
    if (before === "approved" || before === "disabled") continue;
    const r = result(g.id, "draft");
    if (r.ok) {
      summary.drafts++;
      setBoxes(r);
      writeDraft(g, true, null);
    } else {
      summary.unverified++;
      writeDraft(g, false, r.reason);
    }
  }

  for (const t of placeTargets.values()) {
    if (keep.has(t.id)) continue;
    stmts.push(
      env.DB.prepare(
        `INSERT INTO guide_targets (app_id, id, page, label, description, kind, locator, box) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (app_id, id) DO UPDATE SET page = excluded.page, label = excluded.label, description = excluded.description,
           kind = excluded.kind, locator = excluded.locator, box = excluded.box`,
      ).bind(appId, t.id, t.page, t.label, t.description, t.kind, JSON.stringify(t.locator), boxes.has(t.id) ? JSON.stringify(boxes.get(t.id)) : null),
    );
    boxes.delete(t.id);
  }
  for (const [id, b] of boxes) {
    if (!targets.has(id)) continue;
    stmts.push(env.DB.prepare("UPDATE guide_targets SET box = ? WHERE app_id = ? AND id = ?").bind(JSON.stringify(b), appId, id));
  }
  if (stmts.length) await env.DB.batch(stmts);
  return summary;
}

/**
 * A draft of a guide the app already has, under a new id, takes that guide's id (same title, spaces aside),
 * so it is checked and saved as that guide rather than as a second copy. The first draft for an id wins.
 */
export function alignDraftIds(draft: Draft, existing: Guide[]): Draft {
  const norm = (s: string) => s.replace(/[\s\u3000]+/g, " ").trim();
  const ids = new Set(existing.map((g) => g.id));
  const byTitle = new Map<string, string>();
  for (const g of existing) if (!byTitle.has(norm(g.title))) byTitle.set(norm(g.title), g.id);
  const seen = new Set<string>();
  const guides: Draft["guides"] = [];
  const taken = new Map<string, string>(); // the draft's id → the id it takes
  for (const g of draft.guides) {
    const id = ids.has(g.id) ? g.id : (byTitle.get(norm(g.title)) ?? g.id);
    taken.set(g.id, id);
    if (seen.has(id)) continue;
    seen.add(id);
    guides.push(id === g.id ? g : { ...g, id });
  }
  // The runs go with their guides, one for each.
  const follow = <T extends { guide_id: string }>(xs: T[]): T[] => {
    const had = new Set<string>();
    return xs.map((x) => ({ ...x, guide_id: taken.get(x.guide_id) ?? x.guide_id })).filter((x) => !had.has(x.guide_id) && had.add(x.guide_id));
  };
  return { ...draft, guides, ...(draft.runs && { runs: follow(draft.runs) }), ...(draft.bad_runs && { bad_runs: follow(draft.bad_runs) }) };
}
