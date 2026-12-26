// Does a run change anything? Decided from what learning saw when it replayed the run with every write stopped,
// never by the AI or an operator. That no write was seen proves nothing: a refused value, a question nobody answered
// or a dialog nobody found look the same. Only a download, or data read with nothing left open, is proof.
import type { Manifest } from "./contract";
import type { Target } from "./guides";
import type { RunDraft } from "./run-draft";
import type { GuideParam, RunEffect, RunStep } from "./runs";
import { isSensitive, maySave } from "./sensitive";

/** What one step of the replay did. */
export type StepSeen = {
  /** Writes to the app that were stopped, and that are surely this step's. */
  writes: number;
  /** Writes that may be: of a shape the page also sends by itself, or to another place than the app. */
  unsure_writes: number;
  /** Data read (from the app or its base_url), other than what the page reads by itself. */
  reads: number;
  download: boolean;
  /** Another page came up. */
  moved: boolean;
  /** A new window or tab opened. */
  popup: boolean;
  /** confirm, alert or prompt. */
  asked: boolean;
  /** The form refused a value. */
  invalid: boolean;
  /** A dialog is open, or something lies over the place that was pressed. */
  covered: boolean;
  /** The heading of the dialog the place is in. */
  heading: string;
};
export type ReplayTrace = {
  steps: StepSeen[];
  /** step: counted from 0. */
  failed?: { step: number; reason: string };
  /** Every place the replay reached. */
  found: Target[];
  /** Conditions whose field takes several lines. */
  long: string[];
};
export type RunOutcome = { effect: RunEffect; reason: string | null; steps: RunStep[]; params: GuideParam[]; download: boolean; warned: boolean };

const isField = (t: Target) => /^(textbox|date|combobox|checkbox)$/.test(t.locator.role ?? "");

export function classify(run: RunDraft, title: string, t: ReplayTrace, m: Manifest): RunOutcome {
  const place = (s: RunStep) => run.targets.find((x) => x.id === s.target);
  const out = {
    steps: run.steps.map(({ loads: _, ...s }, i): RunStep => {
      const { popup, reads } = t.steps[i] ?? {};
      // A window opened by a script may be stopped by the browser: the user presses there.
      return { ...s, ...(popup && { do: "user" }), ...(reads && i < run.steps.length - 1 && { loads: reads }) };
    }),
    params: run.params.map(({ long: _, ...p }): GuideParam => (t.long.includes(p.name) ? { ...p, long: true } : p)),
    download: t.steps.at(-1)?.download ?? false,
    warned: false,
  };
  const none = (reason: string): RunOutcome => ({ ...out, effect: "none", reason });
  if (t.failed) return none(`${t.failed.step + 1} 番目の段: ${t.failed.reason}`);
  if (!t.steps.length || t.steps.length !== run.steps.length) return none("最後まで確かめられませんでした");
  const way = t.steps.slice(0, -1);
  const last = t.steps.at(-1)!;
  if (way.some((s) => s.writes > 0)) return none("途中でデータが変わります");
  if (way.some((s) => s.asked)) return none("途中で確認の小窓が出ます");

  let effect: RunEffect = "change";
  let reason: string | null = null;
  if (!last.writes) {
    const button = place(run.steps.at(-1)!);
    reason = last.asked
      ? "ブラウザの確認の小窓が出ました"
      : t.steps.some((s) => s.invalid)
        ? "試しの値が受け付けられませんでした"
        : t.steps.some((s) => s.unsure_writes > 0)
          ? "データを変えたかもしれない通信がありました"
          : last.download
            ? null
            : last.covered
              ? "押したあとも小窓が残りました"
              : !last.reads && !last.moved
                ? "変わらないと確かめられる動きがありませんでした"
                : maySave(button?.locator.name ?? "")
                  ? "保存や送信かもしれない名前のボタンです"
                  : null;
    effect = reason ? "unknown" : "view";
  }

  const pressed = run.steps.flatMap((s) => {
    const p = place(s);
    return p && (s.do === "click" || s.do === "user") && !isField(p) ? [p.locator.name ?? "", p.label] : [];
  });
  const careful = [title, ...pressed, last.heading].some(isSensitive);
  if (careful && effect !== "view") return none("大切な操作です");
  if (out.steps.every((s) => s.do === "user" || s.do === "open")) return none("ミモが代わりにする段がありません");
  const pages = new Set(run.steps.map((s) => s.page));
  // "view" is what learning saw: an app may still note something down when it is read (an export that marks each
  // payment as exported). Where that would matter, the operator looks once more.
  return { ...out, effect, reason, warned: careful || m.pages.some((p) => pages.has(p.id) && isSensitive(p.name)) };
}

// ---------- telling requests apart ----------

export const isRead = (method: string): boolean => /^(GET|HEAD|OPTIONS)$/i.test(method);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (names: string[]) => `{${[...new Set(names)].sort().join(",")}}`;

/** The names of what is sent, never a value. Text of any other form is only "text". */
function sentNames(body: string | null): string {
  if (body === null) return "-";
  try {
    const v: unknown = JSON.parse(body);
    if (Array.isArray(v)) return `[${list(v.flatMap((x) => (isObj(x) ? Object.keys(x) : [])))}]`;
    return isObj(v) ? list(Object.keys(v)) : "json";
  } catch {
    /* a form, or text */
  }
  const parts = [...body.matchAll(/content-disposition:\s*form-data;[^\r\n]*?\bname="([^"\r\n]*)"/gi)].map((x) => x[1]);
  if (parts.length) return `form${list(parts)}`;
  // One pair with nothing behind its "=" may be base64: a value, not a name.
  const pairs = body.split("&");
  const form = pairs.every((p) => /^[A-Za-z_%][\w.\-[\]%+]*=/.test(p)) && (pairs.length > 1 || !/^[^=]*=+$/.test(body));
  return form ? `form${list(pairs.map((p) => p.slice(0, p.indexOf("="))))}` : "text";
}

/** Method, address without its query, and the names of what is sent: the same for every autosave of one page. */
export function fingerprint(r: { method: string; url: string; body: string | null }): string {
  const at = URL.canParse(r.url) ? new URL(r.url) : null;
  return `${r.method.toUpperCase()} ${at ? at.origin + at.pathname : "?"} ${sentNames(r.body)}`;
}
