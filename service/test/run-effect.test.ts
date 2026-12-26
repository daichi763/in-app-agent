import { describe, expect, it } from "vitest";
import type { Manifest } from "../src/contract";
import type { Target } from "../src/guides";
import type { RunDef } from "../src/runs";
import type { RunDraft } from "../src/run-draft";
import { classify, fingerprint, isRead, type ReplayTrace, type StepSeen } from "../src/run-effect";
import { EXPORT, M_RUN, NOTICE } from "./fixtures";

const QUIET: StepSeen = { writes: 0, unsure_writes: 0, reads: 0, download: false, moved: false, popup: false, asked: false, invalid: false, covered: false, heading: "" };
type Seen = { last?: Partial<StepSeen>; mid?: Partial<StepSeen> };
const draft = (r: RunDef, over: Partial<RunDraft> = {}): RunDraft => ({ guide_id: r.guide_id, steps: r.steps, params: r.params.map(({ long: _, ...p }) => p), targets: r.targets, ...over });
/** mid: what the first step showed. */
const trace = (run: RunDraft, { last = {}, mid = {} }: Seen, more: Partial<ReplayTrace> = {}): ReplayTrace => ({
  steps: run.steps.map((_, i) => ({ ...QUIET, ...(i === run.steps.length - 1 ? last : i === 0 ? mid : {}) })),
  found: [],
  long: [],
  ...more,
});
/** The run with its last button called something else. */
const lastButton = (r: RunDef, name: string): RunDraft => draft(r, { targets: r.targets.map((t) => (t.id === r.steps.at(-1)!.target ? { ...t, label: "最後のボタン", locator: { ...t.locator, name } } : t)) });
const look = (run: RunDraft, seen: Seen, title = "作業", m: Manifest = M_RUN) => classify(run, title, trace(run, seen), m);
const CSV = draft(EXPORT);
const SAVE = draft(NOTICE);
const SEARCH = lastButton(EXPORT, "絞り込む");

describe("what learning saw decides", () => {
  it.each<[string, RunDraft, Seen, string]>([
    ["a download and no write", CSV, { last: { download: true } }, "view"],
    ["a read and no write", SEARCH, { last: { reads: 1 } }, "view"],
    ["another page and no write", SEARCH, { last: { moved: true } }, "view"],
    ["a dialog left open, but a download", CSV, { last: { download: true, covered: true } }, "view"],
    ["a dialog on the way", CSV, { mid: { covered: true, reads: 2 }, last: { download: true } }, "view"],
    ["a write at the last press", SAVE, { last: { writes: 1 } }, "change"],
    ["a write and a download at the last press", CSV, { last: { writes: 1, download: true } }, "change"],
    ["a write on the way", SAVE, { mid: { writes: 1 }, last: { writes: 1 } }, "none"],
    ["a browser question on the way", SAVE, { mid: { asked: true }, last: { writes: 1 } }, "none"],
    ["a browser question at the end", SAVE, { last: { asked: true } }, "unknown"],
    ["a browser question and a read", SEARCH, { last: { asked: true, reads: 1 } }, "unknown"],
    ["a refused value and a read", SEARCH, { last: { invalid: true, reads: 1 } }, "unknown"],
    ["a refused value on the way", CSV, { mid: { invalid: true }, last: { download: true } }, "unknown"],
    ["a dialog left open and a read", SEARCH, { last: { covered: true, reads: 1 } }, "unknown"],
    ["a dialog left open after moving", SEARCH, { last: { covered: true, moved: true } }, "unknown"],
    ["a write that may be the page's own, or went elsewhere", CSV, { last: { unsure_writes: 1, download: true } }, "unknown"],
    ["such a write on the way", CSV, { mid: { unsure_writes: 1 }, last: { download: true } }, "unknown"],
    ["nothing at all", SEARCH, {}, "unknown"],
    ["a read on the way and nothing at the end", SEARCH, { mid: { reads: 3, moved: true, download: true } }, "unknown"],
  ])("%s", (_, run, seen, effect) => {
    expect(look(run, seen).effect).toBe(effect);
  });

  it.each(["保存する", "新規登録", "上書き更新", "申請を送信", "はい", "ＯＫ", "Ok"])("a read is no proof when the last button is called 「%s」, a download is", (name) => {
    expect(look(lastButton(EXPORT, name), { last: { reads: 1 } }).effect).toBe("unknown");
    expect(look(lastButton(EXPORT, name), { last: { moved: true } }).effect).toBe("unknown");
    expect(look(lastButton(EXPORT, name), { last: { download: true } }).effect).toBe("view");
  });

  it("says why it is guidance only, or why it could not be sure", () => {
    expect(look(SAVE, { mid: { writes: 1 } }).reason).toBe("途中でデータが変わります");
    expect(look(SAVE, { mid: { asked: true } }).reason).toBe("途中で確認の小窓が出ます");
    expect(look(SAVE, { last: { writes: 1 } }).reason).toBeNull();
    expect(look(CSV, { last: { download: true } }).reason).toBeNull();
    const why = [{ asked: true }, { invalid: true }, { unsure_writes: 1 }, { covered: true, reads: 1 }, {}].map((last) => look(SEARCH, { last }).reason);
    expect(new Set([...why, look(SAVE, { last: { reads: 1 } }).reason]).size).toBe(6);
    expect(why.every((w) => w && w.length <= 40)).toBe(true);
  });

  it("a replay that stopped, or did not reach the end, is guidance only", () => {
    const run = SAVE;
    expect(classify(run, "作業", trace(run, { last: { writes: 1 } }, { failed: { step: 1, reason: "場所が見つかりません" } }), M_RUN)).toMatchObject({ effect: "none", reason: "2 番目の段: 場所が見つかりません" });
    const cut = trace(run, { last: { download: true } });
    expect(classify(run, "作業", { ...cut, steps: cut.steps.slice(1) }, M_RUN).effect).toBe("none");
  });
});

describe("careful work stays guidance only", () => {
  const row: Target = { id: "notices.row", page: "notices", label: "行のボタン", description: "", kind: "scope", locator: { role: "button", name: "削除" } };
  const secret: Target = { id: "notices.secret", page: "notices", label: "パスワードの欄", description: "", kind: "one", locator: { role: "textbox", name: "パスワード" } };
  const withFirst = (t: Target): RunDraft => draft(NOTICE, { steps: [{ page: "notices", target: t.id, say: "お願いします", do: "user" }, ...NOTICE.steps], targets: [t, ...NOTICE.targets] });
  const careful = { effect: "none", reason: "大切な操作です", warned: false };

  it("by the title, the buttons and the last dialog's heading", () => {
    expect(look(SAVE, { last: { writes: 1 } }, "お知らせを削除する")).toMatchObject(careful);
    expect(look(lastButton(NOTICE, "送金する"), { last: { writes: 1 } })).toMatchObject(careful);
    expect(look(SAVE, { last: { asked: true, heading: "支払いの確定" } })).toMatchObject(careful);
    expect(look(withFirst(row), { last: { writes: 1 } })).toMatchObject(careful);
  });

  it("a heading on the way and a field the user fills in are no reason", () => {
    expect(look(SAVE, { mid: { heading: "支払いの確定" }, last: { writes: 1 } }).effect).toBe("change");
    expect(look(withFirst(secret), { last: { writes: 1 } }).effect).toBe("change");
  });

  // Reading may leave a mark too: an export of payments that makes each of them "already exported".
  it("work that seems to change nothing stays possible, and asks the operator for one more look", () => {
    const done = { last: { download: true } };
    const once = { effect: "view", reason: null, warned: true };
    expect(look(lastButton(EXPORT, "請求前チェックの CSV"), done)).toMatchObject(once);
    expect(look(CSV, done, "振込データを書き出す")).toMatchObject(once);
    expect(look(CSV, { last: { download: true, heading: "支払いの一覧" } })).toMatchObject(once);
    expect(look(SEARCH, { last: { reads: 1 } }, "請求を探す")).toMatchObject(once);
    expect(look(CSV, done)).toMatchObject({ effect: "view", warned: false });
  });

  it("a page that sounds like it asks the operator for one more look", () => {
    const m: Manifest = { ...M_RUN, pages: M_RUN.pages.map((p) => ({ ...p, name: p.id === "notices" || p.id === "reports" ? "支払い設定" : p.name })) };
    expect(look(SAVE, { last: { writes: 1 } }, "作業", m)).toMatchObject({ effect: "change", warned: true });
    expect(look(SAVE, { last: { asked: true } }, "作業", m)).toMatchObject({ effect: "unknown", warned: true });
    expect(look(CSV, { last: { download: true } }, "作業", m)).toMatchObject({ effect: "view", warned: true });
    expect(look(SAVE, { mid: { writes: 1 } }, "作業", m)).toMatchObject({ effect: "none", warned: false });
    expect(look(SAVE, { last: { writes: 1 } })).toMatchObject({ warned: false });
  });
});

describe("what is kept of the run", () => {
  it("a press that opens a new window becomes the user's", () => {
    const r = look(CSV, { last: { popup: true, download: true } });
    expect(r).toMatchObject({ effect: "view", download: true });
    expect(r.steps.map((s) => s.do)).toEqual(["fill", "fill", "select", "user"]);
    expect(CSV.steps.at(-1)!.do).toBe("click"); // the draft itself is left as it was
    expect(look(SAVE, { mid: { popup: true }, last: { writes: 1 } }).steps.map((s) => s.do)).toEqual(["user", "fill", "fill", "click"]);
  });

  it("a run with nothing left for Mimo to do is guidance only, and careful work is called so first", () => {
    const only = (name: string): RunDraft => ({ ...lastButton(EXPORT, name), steps: [{ page: "dashboard", target: "", say: "", do: "open" }, { ...EXPORT.steps.at(-1)!, do: "user" }], params: [] });
    expect(look(only("承認"), { last: { writes: 1 } })).toMatchObject({ effect: "none", reason: "ミモが代わりにする段がありません" });
    expect(look(only("書き出す"), { last: { download: true } })).toMatchObject({ effect: "none", reason: "ミモが代わりにする段がありません" });
    expect(look(only("削除"), { last: { writes: 1 } })).toMatchObject({ effect: "none", reason: "大切な操作です" });
  });

  it("the steps and conditions stay, and a field of several lines is marked", () => {
    const r = classify(SAVE, "作業", trace(SAVE, { last: { writes: 1 } }, { long: ["body"] }), M_RUN);
    expect(r).toEqual({ effect: "change", reason: null, steps: NOTICE.steps, params: NOTICE.params, download: false, warned: false });
    expect(SAVE.params[1]).not.toHaveProperty("long");
    // Seen anew each time: a field that is one line now is not marked any more.
    expect(classify({ ...SAVE, params: r.params }, "作業", trace(SAVE, { last: { writes: 1 } }), M_RUN).params).toEqual(SAVE.params);
  });
});

describe("what the widget must wait for", () => {
  it("a step on the way says how often it read data, seen anew each time", () => {
    const r = look(CSV, { mid: { reads: 3 }, last: { reads: 2, download: true } });
    expect(r.steps.map((s) => s.loads)).toEqual([3, undefined, undefined, undefined]);
    expect(CSV.steps[0]).not.toHaveProperty("loads");
    expect(look({ ...CSV, steps: r.steps }, { last: { download: true } }).steps).toEqual(CSV.steps);
  });
});

describe("telling requests apart", () => {
  it("only GET, HEAD and OPTIONS read", () => {
    expect(["GET", "get", "HEAD", "OPTIONS"].every(isRead)).toBe(true);
    expect(["POST", "PUT", "PATCH", "DELETE", "", "QUERY"].some(isRead)).toBe(false);
  });

  const fp = (body: string | null, url = "https://app.test/api/save?user=3", method = "POST") => fingerprint({ method, url, body });
  it("by the method, the address without its query, and the names of what is sent", () => {
    expect(fp('{"title":"A","body":"B"}')).toBe(fp('{"body":"ひみつ","title":"別"}', "https://app.test/api/save?user=9#x", "post"));
    expect(fp('{"title":"A"}')).not.toBe(fp('{"title":"A","body":"B"}'));
    expect(fp('{"title":"A"}')).not.toBe(fp('{"title":"A"}', "https://app.test/api/other"));
    expect(fp('{"title":"A"}')).not.toBe(fp('{"title":"A"}', "https://api.test/api/save"));
    expect(fp('{"title":"A"}')).not.toBe(fp('{"title":"A"}', undefined, "PUT"));
    expect(fp("title=A&body=B")).toBe(fp("body=%E3%81%82&title=x"));
    expect(fp("title=A&body=B")).not.toBe(fp("title=A"));
    const form = (name: string, v: string) => `--x\r\nContent-Disposition: form-data; name="${name}"; filename="ひみつ.csv"\r\n\r\n${v}\r\n--x--`;
    expect(fp(form("file", "1"))).toBe(fp(form("file", "2")));
    expect(fp(form("file", "1"))).not.toBe(fp(form("image", "1")));
    expect(fp('[{"id":1},{"op":"x"}]')).toBe(fp('[{"op":"y","id":2}]'));
    expect(fp(null)).not.toBe(fp("{}"));
  });

  it("never holds a value", () => {
    for (const b of ['{"title":"ひみつ"}', "title=ひみつ&x=1", "ひみつ", '"ひみつ"', "ひみつ=", "44GyM5BtGk=", "aGVsbG8=", "aGVsbG8==", '["ひみつ"]', '[{"a":"ひみつ"}]', "12345", "ひみつ&ひみつ"]) {
      const f = fp(b, "https://app.test/api/save?q=ひみつ&token=abc");
      expect(f).not.toMatch(/ひみつ|%E3%81|44GyM5BtGk|aGVsbG8|12345|token|abc/);
    }
  });

  it("an address that cannot be read is a request of its own", () => {
    expect(() => fp("{}", "not a url")).not.toThrow();
  });
});
