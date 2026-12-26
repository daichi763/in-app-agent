// The draft of "doing it for the user" (runs): what the AI is asked for, and how its answer is checked.
// A wrong run is set aside and never spoils the guides. Its reason never goes back to the AI: the operator reads it on the
// admin page, so it uses the words of that page. Whether a run changes anything is not asked here: learning sees that for
// itself (run-effect.ts).
import type { Manifest } from "./contract";
import { GUIDE_LIMITS, type Role, type Target } from "./guides";
import type { ScanItem } from "./learn-draft";
import { KIND_WORDS, type GuideParam, type RunStep } from "./runs";
import { isPrivateLabel } from "./sensitive";

export type RunDraft = { guide_id: string; steps: RunStep[]; params: GuideParam[]; targets: Target[] };
export type BadRun = { guide_id: string; reason: string };
/** One press while learning and the places it brought up. shot: the picture (base64), when there was room for one. */
export type Opened = { press: { role: Role; name: string; near: string }; items: ScanItem[]; shot: string | null };
export type Explored = Record<string /* page id */, Opened[]>;

/** targets: for the whole draft of an app that agreed (runs use more places than guides alone). */
export const RUN_LIMITS = { runs: 10, steps: 12, params: 6, choices: 20, ask: 60, label: 20, targets: 80 } as const;

const DOS = ["open", "click", "fill", "select", "check", "user"];
const KINDS = ["text", "date", "month", "choice", "bool"];
/** What each kind of step can work on, and the conditions that fit there. */
const FITS: Record<string, Partial<Record<Role, string[]>>> = {
  click: { button: [], link: [] },
  fill: { textbox: ["text", "date", "month"], date: ["date", "month"] },
  select: { combobox: ["choice"] },
  check: { checkbox: ["bool"] },
};
const ROLE_WORDS: Record<Role, string> = { button: "ボタン", link: "リンク", textbox: "文字を入れる欄", checkbox: "印を付ける欄", combobox: "選ぶ欄", date: "日付の欄" };
const CANNOT: Record<string, string> = { click: "押して進めません", fill: "文字や日付を入れられません", select: "候補から選べません", check: "印を付けられません" };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown, max: number): v is string => typeof v === "string" && !!v.trim() && [...v].length <= max;
/** What a step should have named: it named nothing, or something that is not there. */
const absent = (what: string, v: unknown) => (typeof v === "string" && v.trim() ? `${what}「${v}」がありません。` : `${what}が決まっていません。`);

function checkParams(raw: unknown[]): GuideParam[] | string {
  if (raw.length > RUN_LIMITS.params) return `利用者に聞くことが${raw.length}個あります（${RUN_LIMITS.params}個まで）。`;
  const out: GuideParam[] = [];
  for (const [i, p] of raw.entries()) {
    if (!isObj(p)) return `利用者に聞くことの${i + 1}つ目が読めませんでした。`;
    const { name, label, kind, required, ask, choices } = p;
    const q = str(label, RUN_LIMITS.label) ? `利用者に聞くこと「${label}」` : `利用者に聞くことの${i + 1}つ目`;
    // A name every object already has ("constructor") would read as a value that is always there.
    if (typeof name !== "string" || !/^[a-z][a-z0-9_]{0,29}$/.test(name) || name in {}) return `${q}に、使えない名前が付いています。`;
    if (out.some((x) => x.name === name)) return `${q}が、ほかの聞くことと重なっています。`;
    if (!str(label, RUN_LIMITS.label)) return `${q}の名前が、空か${RUN_LIMITS.label}文字を超えています。`;
    if (typeof kind !== "string" || !KINDS.includes(kind)) return `${q}の種類が決まっていません。`;
    if (typeof required !== "boolean") return `${q}を、必ず聞くかどうかが決まっていません。`;
    if (!str(ask, RUN_LIMITS.ask)) return `${q}の聞き方が、空か${RUN_LIMITS.ask}文字を超えています。`;
    const param: GuideParam = { name, label, kind: kind as GuideParam["kind"], required, ask };
    if (kind === "choice" && choices !== undefined) {
      if (!Array.isArray(choices) || choices.length > RUN_LIMITS.choices || !choices.every((c) => str(c, 60))) return `${q}の候補が正しくありません（${RUN_LIMITS.choices}個まで、それぞれ60文字まで）。`;
      if (choices.length) param.choices = choices as string[];
    }
    out.push(param);
  }
  return out;
}

function checkRun(raw: Record<string, unknown>, targets: Map<string, Target>, m: Manifest): Omit<RunDraft, "guide_id"> | string {
  if (!Array.isArray(raw.steps) || !Array.isArray(raw.params)) return "下書きの形が読めませんでした。";
  const params = checkParams(raw.params);
  if (typeof params === "string") return params;
  if (!raw.steps.length) return "段が1つもありません。";
  if (raw.steps.length > RUN_LIMITS.steps) return `段が${raw.steps.length}個あります（${RUN_LIMITS.steps}個まで）。`;

  const steps: RunStep[] = [];
  const used = new Map<string, Target>();
  const taken = new Set<string>(); // conditions and fields a step already works on
  const dropped = new Set<string>(); // conditions that became the user's own step
  for (const [i, s] of (raw.steps as unknown[]).entries()) {
    const at = `${i + 1} 番目の段: `;
    if (!isObj(s)) return `${at}読めませんでした。`;
    const page = m.pages.find((p) => p.id === s.page);
    if (!page) return `${at}${absent("画面", s.page)}`;
    if (typeof s.do !== "string") return `${at}何をする段かが決まっていません。`;
    if (!DOS.includes(s.do)) return `${at}「${s.do}」という操作はできません。`;
    if (s.do === "open") {
      steps.push({ page: page.id, target: "", say: "", do: "open" });
      continue;
    }
    const t = typeof s.target === "string" ? targets.get(s.target) : undefined;
    if (!t) return `${at}${absent("操作する場所", s.target)}`;
    if (t.page !== page.id) return `${at}場所「${t.label}」は別の画面（${m.pages.find((p) => p.id === t.page)?.name ?? t.page}）にあります。`;
    if (!str(s.say, GUIDE_LIMITS.say)) return `${at}吹き出しの一言が、空か${GUIDE_LIMITS.say}文字を超えています。`;
    used.set(t.id, t);
    const step: RunStep = { page: page.id, target: t.id, say: s.say, do: s.do as RunStep["do"] };
    if (s.do === "user") {
      if (typeof s.param === "string") dropped.add(s.param);
      steps.push(step);
      continue;
    }

    // Mimo works only on a place it can name exactly.
    const { role, name } = t.locator;
    if (!role || !name) return `${at}場所「${t.label}」を、ミモが名前で見分けられません。`;
    const kinds = FITS[s.do][role];
    if (!kinds) return `${at}場所「${t.label}」は${ROLE_WORDS[role]}なので、${CANNOT[s.do]}。`;
    let own = t.kind === "scope"; // which row: the user chooses
    if (s.do !== "click") {
      const p = params.find((x) => x.name === s.param);
      if (!p) return `${at}${absent("利用者に聞くこと", s.param)}`;
      if (!kinds.includes(p.kind)) return `${at}利用者に聞くこと「${p.label}」（${KIND_WORDS[p.kind]}）は、場所「${t.label}」（${ROLE_WORDS[role]}）に入れられません。`;
      for (const [key, word] of [[`param:${p.name}`, `利用者に聞くこと「${p.label}」`], [`target:${t.id}`, `場所「${t.label}」`]]) {
        if (taken.has(key)) return `${at}${word}を2回使っています。`;
        taken.add(key);
      }
      own ||= [t.label, name, p.label].some(isPrivateLabel);
      if (own) dropped.add(p.name);
      else step.param = p.name;
    }
    steps.push(own ? { ...step, do: "user" } : step);
  }
  if (!["click", "user"].includes(String((raw.steps.at(-1) as Record<string, unknown>).do))) return "最後の段が、作業を終えるボタンになっていません。";
  const filled = new Set(steps.map((s) => s.param));
  const left = params.filter((p) => filled.has(p.name) || !dropped.has(p.name));
  const idle = left.find((p) => !filled.has(p.name));
  if (idle) return `利用者に聞くこと「${idle.label}」を使う段がありません。`;
  return { steps, params: left, targets: [...used.values()] };
}

/** The runs that hold together, and the others with the reason. Never fails the draft: its guides are still good. */
export function validateRuns(raw: unknown, targets: Map<string, Target>, guideIds: Set<string>, m: Manifest): { runs: RunDraft[]; bad_runs: BadRun[] } {
  const runs: RunDraft[] = [];
  const bad_runs: BadRun[] = [];
  for (const r of Array.isArray(raw) ? raw : []) {
    if (!isObj(r) || typeof r.guide_id !== "string") continue; // nothing to tie a reason to
    const guide_id = r.guide_id;
    const checked = !guideIds.has(guide_id)
      ? `手順「${guide_id}」がありません。`
      : runs.some((x) => x.guide_id === guide_id)
        ? "同じ手順の「代わりに操作」が2つあります。"
        : runs.length >= RUN_LIMITS.runs
          ? `「代わりに操作」は${RUN_LIMITS.runs}件までです。`
          : checkRun(r, targets, m);
    if (typeof checked === "string") bad_runs.push({ guide_id, reason: `AI の下書きに誤りがありました。${checked}学び直すと直ることがあります。` });
    else runs.push({ guide_id, ...checked });
  }
  return { runs, bad_runs };
}

// ---------- what the AI is told ----------

const S = (description: string, extra: Record<string, unknown> = {}) => ({ type: "string", description, ...extra });
export const RUNS_SCHEMA = {
  type: "array",
  maxItems: RUN_LIMITS.runs,
  items: {
    type: "object",
    required: ["guide_id", "steps", "params"],
    properties: {
      guide_id: S("同じ作業の手順の id（この下書きの guides か、すでにある手順）"),
      steps: {
        type: "array",
        minItems: 1,
        maxItems: RUN_LIMITS.steps,
        items: {
          type: "object",
          required: ["page", "say", "do"],
          properties: {
            page: S("画面 id"),
            do: { type: "string", enum: DOS, description: "その段ですること" },
            target: S("targets の id（同じ画面のもの）。open では入れない"),
            param: S("fill・select・check のとき、入れる条件の name"),
            say: S(`吹き出しの一言（${GUIDE_LIMITS.say}文字まで）。open では空でよい`),
          },
        },
      },
      params: {
        type: "array",
        maxItems: RUN_LIMITS.params,
        items: {
          type: "object",
          required: ["name", "label", "kind", "required", "ask"],
          properties: {
            name: S("英小文字で始まる英小文字・数字・_。例 from"),
            label: S(`利用者に見せる名前（${RUN_LIMITS.label}文字まで）。例 期間のはじめ`),
            kind: { type: "string", enum: KINDS },
            required: { type: "boolean", description: "これがないと作業を終えられないときだけ true" },
            ask: S(`利用者に聞くときの文（${RUN_LIMITS.ask}文字まで）`),
            choices: { type: "array", maxItems: RUN_LIMITS.choices, items: { type: "string" }, description: "choice で、候補がどの会社でも同じときだけ" },
          },
        },
      },
    },
  },
};

/** Added to the drafting prompt of an app that lets Mimo operate its screens. */
export const RUN_SYSTEM = `

# 代わりに操作する段（runs）
利用者が承認すると、ミモは同じ作業を画面の上で代わりに行う。そのために、手順（guides）と同じ作業について、始めから最後のボタンまでを通した段を runs に作る。
- guide_id は同じ作業の手順の id。1つの手順に1つまで。段は${RUN_LIMITS.steps}段まで。
- 使えるのは、画面を開いただけで見えている場所と、「押すと出る場所」にある場所だけ。小窓の中の場所は、その小窓を開く段のあとに置く。手順（guides）にも「押すと出る場所」を使ってよいが、そのときは runs でも同じ場所を通す。
- do は次のどれか。
  - open: 画面を開くだけ。すぐ次の段が同じ画面なら要らない。
  - click: 押す（role が button か link の場所）。
  - fill: 文字か日付を入れる（textbox か date）。select: 候補から選ぶ（combobox）。check: 印を付け外しする（checkbox）。この3つは param に条件の name を入れる。
  - user: 利用者が自分でする（表のどの行かを選ぶ、など）。
- 最後の段は、その作業を終えるボタン（click か user）にする。「押すと出る場所」に、確かめの小窓の［はい］などが出ていれば、それを最後の段にする。
- 条件（params）は${RUN_LIMITS.params}つまで。条件にするのは利用者ごとに変わる値だけ。画面の初めの値のままでよい欄は、段に入れない。
- kind は欄に合わせる。textbox は text（日付や月を入れる欄なら date か month）、date は date（日付）か month（月）、combobox は choice、checkbox は bool。
- choices は、候補がどの会社でも同じときだけ付ける。部署名や案件名のように会社ごとに違うものには付けない。
- ask は、その条件が分からないときに利用者に聞く、短くていねいな文にする。
- データが変わるかどうかは書かない（ミモのサービスが確かめて決める）。`;

type Listed = Pick<ScanItem, "role" | "name" | "near" | "mark" | "count" | "long">;
/** A place as the AI sees it: no box, and which fields take several lines. */
export const listed = ({ role, name, near, mark, count, long }: Listed): Listed => ({ role, name, near, mark, count, ...(long ? { long } : {}) });

/** "What each press brought up", and its pictures, which follow the pages' own. */
export function exploredPart(explored: Explored, pageShots: number): { lines: string[]; shots: string[] } {
  const lines = ["", "## 押すと出る場所（画面を開いて1つ押したあとに、新しく見えた場所）"];
  const shots: string[] = [];
  for (const [page, presses] of Object.entries(explored)) {
    for (const { press, items, shot } of presses) {
      if (shot) shots.push(shot);
      const where = [press.role, press.near].filter(Boolean).join("・");
      lines.push(`### 画面 ${page} で［${press.name}］（${where}）を押したあと${shot ? `（画面写真 ${pageShots + shots.length} 枚目）` : ""}`, JSON.stringify(items.map(listed)));
    }
  }
  if (lines.length === 2) lines.push("（なし）");
  return { lines, shots };
}
