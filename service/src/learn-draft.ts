// The draft a capable AI writes from the learning account's screens: places (targets) and
// step-by-step guides. Everything it returns is checked here before anything is saved.
import type { Usage } from "./budget";
import type { HelpArticle, Manifest } from "./contract";
import type { Driver, ImagePart, ToolResult } from "./drivers";
import { GUIDE_LIMITS, type GuideStep, type Role, type Target } from "./guides";
import type { Tool } from "./prompt";
import { redact } from "./redact";
import { exploredPart, listed, RUN_LIMITS, RUN_SYSTEM, RUNS_SCHEMA, validateRuns, type BadRun, type Explored, type RunDraft } from "./run-draft";

/** long: a field of several lines. */
export type ScanItem = { role: Role; name: string; near: string; mark: string | null; count: number; long?: true; box: { x: number; y: number; w: number; h: number } };
export type ScanPageResult = { title: string; items: ScanItem[] };
export type DraftGuide = { id: string; title: string; phrases: string[]; steps: GuideStep[]; related_action: string | null };
/** runs, bad_runs: only for an app that lets Mimo operate its screens. */
export type Draft = { targets: Target[]; guides: DraftGuide[]; runs?: RunDraft[]; bad_runs?: BadRun[] };
/** known: the guides the app already has, which a run may name too. */
export type LearnPrompt = { system: string; text: string; images: ImagePart[]; known: string[] };
export type Drafted = { draft: Draft; usage: Usage[]; model: string };

export const LEARN_LIMITS = { guides: 10, steps: 8, targets: 40 } as const;
const ID = /^[a-z0-9][a-z0-9_.-]{0,59}$/;
const ROLES = ["button", "link", "textbox", "checkbox", "combobox", "date"];

export type LearnErrorCode = "not_learner" | "login_failed" | "no_browser" | "no_key" | "over_cap" | "draft_invalid" | "app_error";
export class LearnError extends Error {
  constructor(readonly code: LearnErrorCode, message: string) {
    super(message);
  }
}
/** A failure worth trying again later (a browser that did not start); after the last try the run fails with `finalMessage`. */
export class LearnRetry extends Error {
  constructor(readonly finalMessage: string, message: string) {
    super(message);
  }
}
/** What the AI calls had cost when a draft failed, so the run still counts it. */
export type Spent = { usage: Usage[]; model: string };
const withSpent = <E>(e: E, spent: Spent): E => (typeof e === "object" && e !== null ? Object.assign(e, { spent }) : e);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const len = (s: string) => [...s].length;
const str = (v: unknown, min: number, max: number): v is string => typeof v === "string" && len(v.trim()) >= min && len(v) <= max;
const optStr = (v: unknown, max: number) => v === undefined || str(v, 1, max);

/** Checks the shape, the limits and every reference. The error is one sentence that says how to fix it. */
export function validateDraft(raw: unknown, m: Manifest, known: string[] = []): Draft | { error: string } {
  if (!isObj(raw) || !Array.isArray(raw.targets) || !Array.isArray(raw.guides)) return { error: "下書きの形が違います。targets と guides の配列を入れてください。" };
  const pages = new Set(m.pages.map((p) => p.id));
  const actions = new Set(m.actions.map((a) => a.name));
  const maxTargets = m.allow_run === true ? RUN_LIMITS.targets : LEARN_LIMITS.targets;
  if (raw.targets.length > maxTargets) return { error: `場所は${maxTargets}件までにしてください。` };
  if (raw.guides.length > LEARN_LIMITS.guides) return { error: `手順は${LEARN_LIMITS.guides}件までにしてください。` };

  const targets = new Map<string, Target>();
  for (const [i, t] of raw.targets.entries()) {
    const at = `場所 ${i + 1} 件目`;
    if (!isObj(t) || !isObj(t.locator)) return { error: `${at}の形が違います。` };
    if (typeof t.id !== "string" || !ID.test(t.id)) return { error: `${at}の id は英小文字・数字・_.- で60文字までにしてください。` };
    if (targets.has(t.id)) return { error: `場所の id「${t.id}」が重複しています。` };
    if (typeof t.page !== "string" || !pages.has(t.page)) return { error: `場所「${t.id}」の画面「${String(t.page)}」はマニフェストにありません。` };
    if (!str(t.label, 1, 40)) return { error: `場所「${t.id}」の名前（label）は1〜40文字にしてください。` };
    if (typeof t.description !== "string" || len(t.description) > 200) return { error: `場所「${t.id}」の説明は200文字までにしてください。` };
    if (t.kind !== "one" && t.kind !== "scope") return { error: `場所「${t.id}」の kind は one か scope にしてください。` };
    const l = t.locator;
    const way = typeof l.mark === "string" || (typeof l.role === "string" && typeof l.name === "string") || typeof l.css === "string";
    if (!way) return { error: `場所「${t.id}」の見つけ方がありません。mark・role と name・css のどれかを入れてください。` };
    if (l.role !== undefined && !ROLES.includes(l.role as string)) return { error: `場所「${t.id}」の見つけ方の role は ${ROLES.join("・")} のどれかにしてください。` };
    if (!optStr(l.mark, 60) || !optStr(l.name, 60) || !optStr(l.near, 40) || !optStr(l.css, 200)) return { error: `場所「${t.id}」の見つけ方の文字が長すぎます。` };
    const locator: Target["locator"] = {};
    for (const k of ["mark", "role", "name", "near", "css"] as const) if (typeof l[k] === "string") (locator as Record<string, string>)[k] = l[k] as string;
    targets.set(t.id, { id: t.id, page: t.page, label: t.label, description: t.description, kind: t.kind, locator });
  }

  const guides: DraftGuide[] = [];
  const ids = new Set<string>();
  for (const [i, g] of raw.guides.entries()) {
    const at = `手順 ${i + 1} 件目`;
    if (!isObj(g) || !Array.isArray(g.steps) || !Array.isArray(g.phrases)) return { error: `${at}の形が違います。` };
    if (typeof g.id !== "string" || !ID.test(g.id)) return { error: `${at}の id は英小文字・数字・_.- で60文字までにしてください。` };
    if (ids.has(g.id)) return { error: `手順の id「${g.id}」が重複しています。` };
    ids.add(g.id);
    if (!str(g.title, 1, GUIDE_LIMITS.title)) return { error: `手順「${g.id}」の題名は1〜${GUIDE_LIMITS.title}文字にしてください。` };
    if (g.phrases.length > GUIDE_LIMITS.phrases || !g.phrases.every((p) => str(p, 1, GUIDE_LIMITS.phrase))) {
      return { error: `手順「${g.id}」の言い換えは${GUIDE_LIMITS.phrases}個まで、それぞれ1〜${GUIDE_LIMITS.phrase}文字にしてください。` };
    }
    if (!g.steps.length || g.steps.length > LEARN_LIMITS.steps) return { error: `手順「${g.id}」の段は1〜${LEARN_LIMITS.steps}個にしてください。` };
    const steps: GuideStep[] = [];
    for (const [n, s] of g.steps.entries()) {
      const where = `手順「${g.id}」の${n + 1}番目の段`;
      if (!isObj(s)) return { error: `${where}の形が違います。` };
      if (typeof s.page !== "string" || !pages.has(s.page)) return { error: `${where}の画面「${String(s.page)}」はマニフェストにありません。` };
      const t = typeof s.target === "string" ? targets.get(s.target) : undefined;
      if (!t) return { error: `${where}の場所「${String(s.target)}」が targets にありません。` };
      if (t.page !== s.page) return { error: `${where}の場所「${t.id}」は別の画面（${t.page}）にあります。` };
      if (!str(s.say, 1, GUIDE_LIMITS.say)) return { error: `${where}の吹き出しの一言は1〜${GUIDE_LIMITS.say}文字にしてください。` };
      if (s.advance !== "click" && s.advance !== "next") return { error: `${where}の advance は click か next にしてください。` };
      steps.push({ page: s.page, target: t.id, say: s.say, advance: s.advance });
    }
    const ra = g.related_action ?? null;
    if (ra !== null && (typeof ra !== "string" || !actions.has(ra))) return { error: `手順「${g.id}」の related_action「${String(ra)}」はマニフェストの操作にありません。` };
    guides.push({ id: g.id, title: g.title, phrases: g.phrases as string[], steps, related_action: ra });
  }
  const draft: Draft = { targets: [...targets.values()], guides };
  if (m.allow_run !== true) return draft;
  return { ...draft, ...validateRuns(raw.runs, targets, new Set([...known, ...ids]), m) };
}

const S = (description: string, extra: Record<string, unknown> = {}) => ({ type: "string", description, ...extra });
export const SAVE_DRAFT_TOOL: Tool = {
  name: "save_draft",
  description: "学んだ場所と手順の下書きを保存する。最後に1回だけ呼ぶ。",
  input_schema: {
    type: "object",
    required: ["targets", "guides"],
    properties: {
      targets: {
        type: "array",
        maxItems: LEARN_LIMITS.targets,
        items: {
          type: "object",
          required: ["id", "page", "label", "description", "kind", "locator"],
          properties: {
            id: S("英小文字・数字・_.-。例 attendance.approve"),
            page: S("マニフェストの画面 id"),
            label: S("場所の名前（40文字まで）"),
            description: S("場所の説明（200文字まで）"),
            kind: { type: "string", enum: ["one", "scope"], description: "1つだけなら one、表の行ごとにあるなら scope" },
            locator: {
              type: "object",
              properties: {
                mark: S("一覧の mark（あれば最優先）"),
                role: { type: "string", enum: ROLES },
                name: S("一覧の name"),
                near: S("一覧の near（同じ名前が別の場所にもあるときの手がかり）"),
                css: S("CSS セレクター（ほかで見つけられないときだけ）"),
              },
            },
          },
        },
      },
      guides: {
        type: "array",
        maxItems: LEARN_LIMITS.guides,
        items: {
          type: "object",
          required: ["id", "title", "phrases", "steps", "related_action"],
          properties: {
            id: S("英小文字・数字・_.-"),
            title: S(`作業の名前（${GUIDE_LIMITS.title}文字まで）`),
            phrases: { type: "array", maxItems: GUIDE_LIMITS.phrases, items: S(`利用者が言いそうな言い換え（${GUIDE_LIMITS.phrase}文字まで）`) },
            steps: {
              type: "array",
              minItems: 1,
              maxItems: LEARN_LIMITS.steps,
              items: {
                type: "object",
                required: ["page", "target", "say", "advance"],
                properties: {
                  page: S("画面 id"),
                  target: S("targets の id（同じ画面のもの）"),
                  say: S(`吹き出しの一言（${GUIDE_LIMITS.say}文字まで）`),
                  advance: { type: "string", enum: ["click", "next"], description: "押して進むなら click、読むだけなら next" },
                },
              },
            },
            related_action: { type: ["string", "null"], description: "相手も結果も同じになるミモのボタンがあれば、その操作の name。なければ null" },
          },
        },
      },
    },
  },
  eager_input_streaming: true,
};

/** The tool for this app: with runs once the app lets Mimo operate its screens. */
export function saveDraftTool(m: Manifest): Tool {
  if (m.allow_run !== true) return SAVE_DRAFT_TOOL;
  const { targets, guides } = SAVE_DRAFT_TOOL.input_schema.properties as Record<string, object>;
  return {
    ...SAVE_DRAFT_TOOL,
    input_schema: { ...SAVE_DRAFT_TOOL.input_schema, required: ["targets", "guides", "runs"], properties: { targets: { ...targets, maxItems: RUN_LIMITS.targets }, guides, runs: RUNS_SCHEMA } },
  };
}

const SYSTEM = `あなたは業務アプリの使い方を学び、利用者を画面で案内する手順を作る。
渡されるもの: アプリのマニフェスト（説明・画面・用語・操作）、ヘルプ記事、学習用アカウントで見た各画面の「押せる・入力できる場所の一覧」と画面写真。
作るもの:
- よく使う作業から最大${LEARN_LIMITS.guides}件の手順。各手順は${LEARN_LIMITS.steps}段まで。
- 各段の場所は、その画面の一覧にあるものだけを使う。一覧の role・name・near・mark をそのまま見つけ方に使う。
- 一覧の count が2以上の場所（表の行ごとにあるボタンなど）は kind を scope にし、吹き出しで「〜したい行の［…］を押します」のように伝える。
- 押して進む段は advance を click、読むだけの段は next にする。
- 吹き出しの一言は${GUIDE_LIMITS.say}文字まで、題名は${GUIDE_LIMITS.title}文字まで、です・ます調で短く。
- related_action には、ミモのボタン（マニフェストの操作）と相手も結果も同じになる作業のときだけ、その操作の name を入れる。似ているだけの作業は null にする（例: 1人に送る連絡と、全員に出るお知らせ）。
- データを消す・送るなどの操作をさせる手順でも、ボタンを押すのは利用者自身である。
- すでにある手順と同じ作業は、同じ id で出す（中身は今の画面に合わせる）。新しい作業だけ新しい id にする。使わないことにした手順は出さない。
- すでにある場所と同じ場所には、同じ id を使う。
最後に save_draft を1回だけ呼ぶ。文で答えない。`;

/** The guides and places the app already has, so the AI reuses their ids instead of making a second copy. */
export type KnownGuides = { guides: { id: string; title: string; status: string }[]; targets: { id: string; page: string; label: string }[] };

/** The request for the drafting AI. Scan text is masked: names and headings only, never field values. */
export function learnPrompt(
  m: Manifest,
  help: HelpArticle[],
  scans: { page: string; scan: ScanPageResult; jpeg: string }[],
  known: KnownGuides = { guides: [], targets: [] },
  explored: Explored = {},
): LearnPrompt {
  const runs = m.allow_run === true;
  const opened = runs ? exploredPart(explored, scans.length) : { lines: [], shots: [] };
  const using = known.guides.filter((g) => g.status !== "disabled");
  const setAside = known.guides.filter((g) => g.status === "disabled");
  const lines = [
    `# アプリ: ${m.name}`,
    m.description,
    "",
    "## 画面",
    ...m.pages.map((p) => `- ${p.id}: ${p.name}${p.path ? `（${p.path}）` : ""} — ${p.description}`),
    "",
    "## 用語",
    ...m.glossary.map((g) => `- ${g.term}: ${g.meaning}`),
    "",
    "## 操作（ミモのボタンでもできること）",
    ...m.actions.map((a) => `- ${a.name}: ${a.description}`),
    "",
    "## ヘルプ記事",
    ...(help.length ? help.map((h) => `### ${h.title}\n${h.body}`) : ["（なし）"]),
    "",
    "## すでにある手順（同じ作業は同じ id で出す）",
    ...(using.length ? using.map((g) => `- ${g.id}: ${g.title}`) : ["（なし）"]),
    "",
    "## 使わないことにした手順（出さない）",
    ...(setAside.length ? setAside.map((g) => `- ${g.id}: ${g.title}`) : ["（なし）"]),
    "",
    "## すでにある場所（同じ場所は同じ id を使う）",
    ...(known.targets.length ? known.targets.map((t) => `- ${t.id}（${t.page}）: ${t.label}`) : ["（なし）"]),
    "",
    "## 各画面の場所の一覧（画面写真はこの順に添えてある）",
    ...scans.map((s, i) => `### ${i + 1}. 画面 ${s.page}（${s.scan.title}）\n${JSON.stringify(s.scan.items.map((i) => listed(runs ? i : { ...i, long: undefined })))}`),
    ...opened.lines,
  ];
  return {
    system: runs ? SYSTEM + RUN_SYSTEM : SYSTEM,
    text: redact(lines.join("\n")),
    images: [...scans.map((s) => s.jpeg), ...opened.shots].map((data) => ({ mime: "image/jpeg", data })),
    known: known.guides.map((g) => g.id),
  };
}

/** Asks for the draft; a wrong one is sent back once with the reason. */
export async function draftWithAi(driver: Driver, model: string, p: LearnPrompt, m: Manifest): Promise<Drafted> {
  const history: unknown[] = [driver.userImages(p.text, p.images)];
  const usage: Usage[] = [];
  let reason = "";
  let used = model;
  for (let attempt = 0; attempt < 2; attempt++) {
    let step;
    try {
      step = await driver.call(model, p.system, [saveDraftTool(m)], history, () => {});
    } catch (e) {
      throw withSpent(e, { usage, model: used });
    }
    usage.push(step.usage);
    used = step.model;
    const use = step.toolUses.find((u) => u.name === "save_draft");
    const checked = use && !use.badInput ? validateDraft(use.input, m, p.known) : { error: "save_draft を1回呼んで、下書きを保存してください。" };
    if (!("error" in checked)) return { draft: checked, usage, model: step.model };
    reason = checked.error;
    history.push(...step.assistant);
    if (step.toolUses.length) {
      const results: ToolResult[] = step.toolUses.map((u) => ({ id: u.id, content: u === use ? reason : "この道具は使えません。", isError: true }));
      history.push(...driver.toolResults(results));
    } else {
      history.push(driver.userItem(reason));
    }
  }
  throw withSpent(new LearnError("draft_invalid", `AI の下書きが正しくありませんでした（${reason}）`), { usage, model: used });
}

/** LEARN_FAKE_DRAFT: a fixed draft, checked like the AI's. */
export function fakeDraft(json: string, m: Manifest, known: string[] = []): Drafted {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new LearnError("draft_invalid", "決まった下書きが JSON ではありません。");
  }
  const checked = validateDraft(raw, m, known);
  if ("error" in checked) throw new LearnError("draft_invalid", checked.error);
  return { draft: checked, usage: [], model: "fake" };
}
