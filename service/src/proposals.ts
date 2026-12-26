// Proposal cards. The model (or the rules) writes them; they are checked against
// the app's manifest and kept in the session. The browser only ever sees ids
// and labels; the action's params stay here.
import { Validator } from "@cfworker/json-schema";
import type { AttentionItem, AttentionList, ClientProposal, Manifest, Priority, Proposal, ProposalOption } from "./contract";
import type { Wish } from "./requests";
import type { RunPlan } from "./runs";

export const LIMITS = { proposals: 5, options: 3, label: 20, title: 40, summary: 300 } as const;
export const BUILTIN_ACTIONS = ["open_page", "dismiss"] as const;
export const SOURCE_ID_MAX = 100;
export const GUIDE_OPTION_LABEL = "自分で操作する";
/** 「後で」 hides a card for this long. */
export const SNOOZE_MS = 3 * 3_600_000;
export const KEEP_DECLINED = 200;

export type ProposalInput = {
  title: string;
  summary: string;
  priority: Priority;
  options: Omit<ProposalOption, "id">[];
  kind?: string;
};
/**
 * An item the user declined (「断る」): facts is a key of the app's text for it then, when it could be read.
 * changed: the app's text differs now, so the item may be shown again (a new card for it ends the decline).
 */
export type Declined = { kind: string; facts?: string; at: number; changed?: boolean };
/**
 * logins: how many times the user logged in to this room (done cards block their item until the next one).
 * declined: items kept away until their facts change.
 * plan / wish: the one plan card and the one wish card (never among the proposals: they are not counted, put off or declined).
 */
export type ProposalStore = { seq: number; proposals: Map<string, Proposal>; logins?: number; declined?: Declined[]; plan?: RunPlan; wish?: Wish };

const PRIORITIES = new Set(["high", "normal", "low"]);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown, max: number) => typeof v === "string" && v.trim().length > 0 && [...v].length <= max;

const validators = new WeakMap<Manifest, Map<string, Validator>>();
function validatorFor(m: Manifest, action: string): Validator | undefined {
  let byName = validators.get(m);
  if (!byName) {
    byName = new Map(m.actions.map((a) => [a.name, new Validator(a.params as any, "2020-12", false)]));
    validators.set(m, byName);
  }
  return byName.get(action);
}

/** True when params still fit the action's schema in this manifest (false when the action is gone). */
export function paramsFit(m: Manifest, action: string, params: Record<string, unknown> | undefined): boolean {
  const v = validatorFor(m, action);
  return !!v && v.validate(params ?? {}).valid;
}

export function validateProposals(input: unknown, m: Manifest): { ok: true; proposals: ProposalInput[] } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const list = isObj(input) ? input.proposals : undefined;
  if (!Array.isArray(list) || list.length < 1 || list.length > LIMITS.proposals) {
    return { ok: false, errors: [`proposals は1〜${LIMITS.proposals}件の配列にしてください。`] };
  }
  const pages = new Set(m.pages.map((p) => p.id));
  const out: ProposalInput[] = [];
  list.forEach((p, i) => {
    const at = `proposals[${i}]`;
    if (!isObj(p)) return void errors.push(`${at}: オブジェクトではありません。`);
    if (!text(p.title, LIMITS.title)) errors.push(`${at}.title: 1〜${LIMITS.title}文字にしてください。`);
    if (!text(p.summary, LIMITS.summary)) errors.push(`${at}.summary: 1〜${LIMITS.summary}文字にしてください。`);
    if (!PRIORITIES.has(p.priority as string)) errors.push(`${at}.priority: high / normal / low のどれかにしてください。`);
    if (p.source_id !== undefined && !(typeof p.source_id === "string" && p.source_id.trim() && [...p.source_id].length <= SOURCE_ID_MAX)) {
      errors.push(`${at}.source_id: 1〜${SOURCE_ID_MAX}文字の文字列にしてください。`);
    }
    const opts = p.options;
    if (!Array.isArray(opts) || opts.length < 1 || opts.length > LIMITS.options) {
      errors.push(`${at}.options: 選択肢は1〜${LIMITS.options}個にしてください。`);
      return;
    }
    if (opts.every((o) => isObj(o) && o.action === "dismiss")) {
      errors.push(`${at}.options: 見送りの選択肢は付けず、操作か open_page を1つ以上入れてください（カードには「後で」「断る」が付きます）。`);
      return;
    }
    const options: Omit<ProposalOption, "id">[] = [];
    opts.forEach((o, j) => {
      const oat = `${at}.options[${j}]`;
      if (!isObj(o)) return void errors.push(`${oat}: オブジェクトではありません。`);
      if (!text(o.label, LIMITS.label)) errors.push(`${oat}.label: 1〜${LIMITS.label}文字にしてください。`);
      const action = o.action;
      if (action === "open_page") {
        if (typeof o.page !== "string" || !pages.has(o.page)) errors.push(`${oat}.page: open_page には画面のID（${[...pages].join(", ")}）が必要です。`);
        options.push({ label: o.label as string, action, page: o.page as string });
      } else if (action === "dismiss") {
        options.push({ label: o.label as string, action });
      } else if (typeof action === "string" && validatorFor(m, action)) {
        const params = o.params ?? {};
        const r = validatorFor(m, action)!.validate(params);
        if (!isObj(params) || !r.valid) {
          const why = r.errors.map((e) => `${e.instanceLocation} ${e.error}`).join("; ");
          errors.push(`${oat}.params: ${action} の引数が合いません。${why}`);
        }
        options.push({ label: o.label as string, action, params: params as Record<string, unknown> });
      } else {
        errors.push(`${oat}.action: 「${String(action)}」は使えません。使えるのは ${[...m.actions.map((a) => a.name), "open_page"].join(", ")} です。`);
      }
    });
    out.push({
      title: p.title as string,
      summary: p.summary as string,
      priority: p.priority as Priority,
      options,
      ...(typeof p.source_id === "string" ? { kind: p.source_id } : {}),
    });
  });
  return errors.length ? { ok: false, errors } : { ok: true, proposals: out };
}

/**
 * Adds cards, skipping duplicates: an item (source_id) that is open, or was closed since the last
 * login; without a source_id, a title that is open. Returns the new cards and the skipped titles.
 * allowClosed: the user asked for it themselves, so an item closed in this login may come back.
 */
export function registerProposals(
  store: ProposalStore,
  list: ProposalInput[],
  now: number,
  opts: { allowClosed?: boolean; guideFor?: (action: string) => string | undefined } = {},
): { cards: ClientProposal[]; skipped: string[] } {
  const cards: ClientProposal[] = [];
  const skipped: string[] = [];
  const login = store.logins ?? 0;
  const shown = (p: ProposalInput) =>
    [...store.proposals.values()].some((c) =>
      p.kind !== undefined
        ? c.kind === p.kind && (c.status === "open" || (!opts.allowClosed && c.status === "done" && (c.closedAtLogin ?? 0) === login))
        : c.status === "open" && c.title === p.title,
    );
  // A declined item is kept away by its record (which goes once its facts change), not by its card.
  // The user's own request brings back a card they put off with 「後で」, at once.
  const snoozedTwin = (p: ProposalInput) =>
    [...store.proposals.values()].find((c) =>
      c.status === "open" && c.snoozedUntil !== undefined && c.snoozedUntil > now && (p.kind !== undefined ? c.kind === p.kind : c.title === p.title),
    );
  const declined = (p: ProposalInput) => !opts.allowClosed && p.kind !== undefined && (store.declined ?? []).some((d) => d.kind === p.kind && !d.changed);
  for (const p of list) {
    const twin = opts.allowClosed ? snoozedTwin(p) : undefined;
    if (twin) {
      delete twin.snoozedUntil;
      cards.push(toClient(twin));
      continue;
    }
    if (shown(p) || declined(p)) {
      skipped.push(p.title);
      continue;
    }
    const id = `p${++store.seq}`;
    // Every card gets 「後で」「断る」 from the widget, so a 見送り option would only repeat it.
    const options: ProposalOption[] = p.options.filter((o) => o.action !== "dismiss").map((o, i) => ({ ...o, id: `${id}o${i + 1}` }));
    // A card whose job has a guide also offers to show where to do it by hand (it changes no data).
    const guide = options.length < LIMITS.options && opts.guideFor
      ? options.filter((o) => !(BUILTIN_ACTIONS as readonly string[]).includes(o.action)).map((o) => opts.guideFor!(o.action)).find((g) => g !== undefined)
      : undefined;
    if (guide !== undefined) options.push({ id: `${id}o${options.length + 1}`, label: GUIDE_OPTION_LABEL, action: "guide", guide });
    const stored: Proposal = {
      id,
      title: p.title,
      summary: p.summary,
      priority: p.priority,
      options,
      status: "open",
      createdAt: now,
      ...(p.kind !== undefined ? { kind: p.kind } : {}),
    };
    store.proposals.set(id, stored);
    cards.push(toClient(stored));
    if (p.kind !== undefined && store.declined?.some((d) => d.kind === p.kind)) store.declined = store.declined.filter((d) => d.kind !== p.kind);
  }
  return { cards, skipped };
}

export function toClient(p: Proposal): ClientProposal {
  return {
    id: p.id,
    title: p.title,
    summary: p.summary,
    priority: p.priority,
    options: p.options.map((o) => {
      const detail = freeText(o.params);
      return { id: o.id, label: o.label, action: o.action, ...(o.page !== undefined ? { page: o.page } : {}), ...(detail ? { detail } : {}) };
    }),
  };
}

/** Text the AI wrote into the params (a message, a note): the user sees it before pressing. Ids stay hidden. */
function freeText(params: Record<string, unknown> | undefined): string | undefined {
  const texts = Object.entries(params ?? {})
    .filter(([k, v]) => typeof v === "string" && v.trim() && !/(^|_)ids?$/i.test(k))
    .map(([, v]) => v as string);
  return texts.length ? texts.join(" / ") : undefined;
}

export function openProposals(store: ProposalStore): Proposal[] {
  return [...store.proposals.values()].filter((p) => p.status === "open");
}

/** Open cards the user can see now: 「後で」 ones wait until their time. */
export function visibleProposals(store: ProposalStore, now: number): Proposal[] {
  return openProposals(store).filter((p) => !(p.snoozedUntil !== undefined && p.snoozedUntil > now));
}

/** When the next 「後で」 card comes back, if any. */
export function nextWake(store: ProposalStore, now: number): number | undefined {
  const times = openProposals(store).map((p) => p.snoozedUntil).filter((t): t is number => t !== undefined && t > now);
  return times.length ? Math.min(...times) : undefined;
}

export function snoozeProposal(p: Proposal, now: number, ms: number): void {
  p.snoozedUntil = now + ms;
}

/** A short key of an item's facts, so the text itself is not kept (FNV-1a, 32 bits). */
export function factsKey(facts: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < facts.length; i++) {
    h ^= facts.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/**
 * 「断る」: closes the card and keeps its item (kind) away until its facts change (facts unknown: whatever they are).
 * kind: the item the card stands for, when found (null: none, nothing is kept back).
 */
export function declineProposal(store: ProposalStore, p: Proposal, facts: string | undefined, now: number, kind: string | null = p.kind ?? null): void {
  p.status = "dismissed";
  p.closedAtLogin = store.logins ?? 0;
  if (kind === null) return;
  store.declined = [...(store.declined ?? []).filter((d) => d.kind !== kind), { kind, ...(facts === undefined ? {} : { facts: factsKey(facts) }), at: now }];
}

/**
 * The app's attention list without what the user set aside: declined items whose facts are the same,
 * and items whose card waits under 「後で」. A declined item whose facts changed is shown, and its record goes.
 */
export function withoutSetAside(store: ProposalStore, list: AttentionList, now: number): AttentionList {
  const waiting = openProposals(store).filter((p) => p.snoozedUntil !== undefined && p.snoozedUntil > now);
  const snoozed = new Set(waiting.map((p) => p.kind));
  // A card the AI made without source_id is matched by its job instead.
  const jobs = new Set(waiting.flatMap((p) => [...cardJobs(p)]));
  const items = list.items.filter((item) => {
    if (item.suggested_actions.some((a) => jobs.has(jobKey(a.action, a.params)))) return false;
    const rec = store.declined?.find((d) => d.kind === item.id);
    if (rec && rec.facts !== undefined) {
      // Shown again while the text differs; hidden again if it goes back to what was declined.
      if (rec.facts !== factsKey(item.facts)) rec.changed = true;
      else delete rec.changed;
    }
    if (rec && !rec.changed) return false;
    return !snoozed.has(item.id);
  });
  return { items, total: Math.max(0, list.total - (list.items.length - items.length)) };
}

/** Same JSON whatever the key order. */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v);
}
/** One job of the app: an action with its params. */
export const jobKey = (action: string, params: unknown) => `${action}|${stable(params ?? {})}`;
const NOT_JOBS = new Set<string>([...BUILTIN_ACTIONS, "guide"]);
/** The app actions a card offers. */
export function cardJobs(p: Proposal): Set<string> {
  return new Set(p.options.filter((o) => !NOT_JOBS.has(o.action)).map((o) => jobKey(o.action, o.params)));
}

/** The attention item a card stands for: by its kind, or (a card without one) by a job they share. */
export function itemForCard(p: Proposal, items: AttentionItem[]): AttentionItem | undefined {
  if (p.kind !== undefined) return items.find((i) => i.id === p.kind);
  const jobs = cardJobs(p);
  return items.find((i) => i.suggested_actions.some((a) => jobs.has(jobKey(a.action, a.params))));
}
