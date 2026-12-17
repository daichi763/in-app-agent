// Proposal cards. The model (or the rules) writes them; they are checked against
// the app's manifest and kept in the session. The browser only ever sees ids
// and labels; the action's params stay here.
import { Validator } from "@cfworker/json-schema";
import type { ClientProposal, Manifest, Priority, Proposal, ProposalOption } from "./contract";

export const LIMITS = { proposals: 5, options: 3, label: 20, title: 40, summary: 300 } as const;
export const BUILTIN_ACTIONS = ["open_page", "dismiss"] as const;
export const SOURCE_ID_MAX = 100;
export const GUIDE_OPTION_LABEL = "自分で操作する";

export type ProposalInput = {
  title: string;
  summary: string;
  priority: Priority;
  options: Omit<ProposalOption, "id">[];
  kind?: string;
};
/** logins: how many times the user logged in to this room (closed cards block their item until the next one). */
export type ProposalStore = { seq: number; proposals: Map<string, Proposal>; logins?: number };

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
        errors.push(`${oat}.action: 「${String(action)}」は使えません。使えるのは ${[...m.actions.map((a) => a.name), ...BUILTIN_ACTIONS].join(", ")} です。`);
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
        ? c.kind === p.kind && (c.status === "open" || (!opts.allowClosed && (c.closedAtLogin ?? 0) === login))
        : c.status === "open" && c.title === p.title,
    );
  for (const p of list) {
    if (shown(p)) {
      skipped.push(p.title);
      continue;
    }
    const id = `p${++store.seq}`;
    const options: ProposalOption[] = p.options.map((o, i) => ({ ...o, id: `${id}o${i + 1}` }));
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
