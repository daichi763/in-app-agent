# ミモ 代わりに操作（2）学習側 実装計画

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 学習用の会社で、書き込みの通信を止めたままボタンを押して覚え、「代わりに操作」の版と区分（データが変わるか）を、観察した結果から作る。

**Architecture:** いまの学習の段に `explore`（押して小窓を見つける）を足し、`check` で代行の段を最初から再生する。ブラウザを触るのは `LearnPort` だけ。区分は、再生で見えたこと（`ReplayTrace`）を純粋な関数 `classify` に渡して決め、AI には決めさせない。結果は `guide_runs` にだけ書き、案内の状態は変えない。

**Tech Stack:** Cloudflare Browser Run（`@cloudflare/playwright`）・D1・vitest・Playwright（`e2e/learn.cjs`、AI は決まった下書き）。

**Spec:** `docs/superpowers/specs/2026-12-25-mimo-run-design.md`（6章、8.3、10章の学習）。**先に** `2026-12-25-mimo-run-use.md` を終える。

## Global Constraints

- 押すのは、アプリのマニフェストが `allow_run: true` のときだけ。そうでないアプリでは、AI に送る文・道具・学習の段・結果が今と同じ。
- 押す段（`explore` と再生）では、ログインのあと、GET・HEAD・OPTIONS 以外の通信をすべて止める。通すのは `token_path` への通信だけ。WebSocket は画面からの送信を捨て、Service Worker は使わせない。止まることを試して確かめられなければ、1つも押さない。
- 見るだけの段（`scan` と今の `check`）は押さないので、止めずに今のまま動かす（読み取りに POST を使うアプリで、画面が空にならないようにするため）。
- 学習用アカウントの確かめ（通行証）は、ブラウザを開く段のたびに行う。
- 入力欄の値と表の中身は、記録にも AI にも残さない。止めた通信で残すのは、方法・送り先（クエリなし）・項目名だけ。
- 1画面で押すのは12個まで、1段だけ。大切な操作の言葉（`isSensitive`）を含むボタンは `explore` で押さない。追加の画面写真は1アプリ20枚まで。
- 区分は AI にも運営者にも `view` へ変えさせない。
- 学習の費用の上限、版ごとに1回の自動の学び直し、3回までのやり直しは今のまま。
- モデルの id を、コード・コメント・コミットに書かない。ブランチとコミットの決まりは計画1と同じ。

## Review Focus

1. **止める仕掛けが効いていない**（Browser Run の違いなど）→ 1つも押さず、見るだけの学習で終わる。Task 4 `presses nothing when writes cannot be stopped`。
2. **書き込みがあるのに見えない**（`confirm` を閉じた、入力が断られた、確認の小窓がもう1つ出た）→ `view` にならない。Task 2 の `classify` の表。
3. **すべての通信が同じ送り先のアプリ**（自動更新と保存が同じ URL）→ 項目名が違えば `change`、同じなら `unknown`。Task 2。
4. **新しい版で代行の再生だけが落ちる** → 案内は使用中のまま、代行の許可だけが外れる。Task 3 `a failed replay leaves the guide in use`。
5. **小窓の中の場所を使う案内が、学び直しで「場所が見つかりません」になる** → 再生で見つかった場所は「あり」とする。Task 3 `a place inside a dialog counts as found when a replay reached it`。

## ファイルの構成

- `service/src/run-draft.ts`（新規）… 代行の下書きの形・確かめ・AI への文。
- `service/src/run-effect.ts`（新規）… 止めた通信の見分けと、区分を決める `classify`。
- `service/src/run-merge.ts`（新規）… どの版を再生するかと、`guide_runs` への反映。
- `service/src/learn-browser.ts`・`learn-run.ts`・`learn-draft.ts`・`learn-merge.ts` … つなぎ込み。
- `e2e/learn.cjs`・`e2e/learn-draft.json`、資料（`docs/share/*`、README、前の設計書2つ）。

---

### Task 1: 代行の下書き

**Files:**
- Create: `service/src/run-draft.ts`
- Modify: `service/src/learn-draft.ts`（`Draft.runs`、道具、文）, `service/src/scan-page.js`（複数行の欄に `long: true`）
- Test: `service/test/run-draft.test.ts`, `service/test/learn-draft.test.ts`, `e2e/scan.cjs`

**Interfaces:**
- Produces:
  - `type RunDraft = { guide_id: string; steps: RunStep[]; params: GuideParam[]; targets: Target[] }`
  - `Draft` に `runs?: RunDraft[]` と `bad_runs?: { guide_id: string; reason: string }[]`。
  - `validateRuns(raw: unknown, targets: Map<string, Target>, guideIds: Set<string>, m: Manifest): { runs: RunDraft[]; bad_runs: { guide_id: string; reason: string }[] }`
  - `RUN_LIMITS = { steps: 12, params: 6, choices: 20, ask: 60, label: 20 }`
  - `type Opened = { press: { role: Role; name: string; near: string }; items: ScanItem[]; shot: string | null }`、`type Explored = Record<string /* 画面 id */, Opened[]>`。`learnPrompt` の最後の引数 `explored?: Explored`、画像は画面写真の後ろに並べる。
- 決まり:
  - 正しくない代行の下書きは `bad_runs` に入れるだけで、案内の下書きは失敗させない（いまの学習より悪くしない）。
  - 段は1〜12。最後の段は `click` か `user`。`open` 以外は場所があり、`fill`・`select`・`check` には `param` があり、同じ `param` を2つの段で使わない。場所の役割と段が合う（`fill` は `textbox`・`date`、`select` は `combobox`、`check` は `checkbox`、`click` は `button`・`link`）。条件の種類も合う（`date` の欄は `date`・`month`、`combobox` は `choice`、`checkbox` は `bool`）。`click`・`fill`・`select`・`check` の場所には `role` と `name` が要る。
  - `kind: "scope"` の場所の `click` は `user` に直す。`isPrivateLabel`（場所の名前か条件の名前）の段は `user` に直し、条件を外す。
  - `guide_id` は、この下書きの手順か、すでにある手順の id。
  - `allow_run` のないアプリでは、`runs` を読まず、道具と文も今のまま（`SAVE_DRAFT_TOOL` は変えず、`saveDraftTool(m)` が選ぶ）。
- AI への文に足すもの（`allow_run` のときだけ）: 「押すと出る場所」の一覧、代行の段と条件の作り方、「条件にするのは利用者ごとに変わる値だけ」「候補が会社ごとに違うものには choices を付けない」「確認の小窓の［はい］まで一覧にあれば、最後の段に入れる」「区分は書かない（サービスが確かめて決める）」。

- [ ] **Step 1: 失敗するテストを書く**

```ts
it("keeps good runs and sets bad ones aside without failing the guides", …)
it("turns a button in every row and private fields into the user's own steps", …)
it("refuses a run that ends with a field, repeats a condition, or mixes kinds", …) // 理由の文を見る
it("an app that did not agree gets the same prompt and tool as before", () => {
  expect(saveDraftTool(M)).toBe(SAVE_DRAFT_TOOL);
  expect(learnPrompt(M, [], [], undefined, EXPLORED)).toEqual(learnPrompt(M, [], []));
});
it("lists what each press opened, names only", …)
```
- [ ] **Step 2: 失敗を確かめる** — Run: `cd service && npx vitest run test/run-draft.test.ts test/learn-draft.test.ts` / Expected: FAIL
- [ ] **Step 3: 作る**
- [ ] **Step 4: 通ることを確かめる** — Run: `cd service && npm test && npm run typecheck && node ../e2e/scan.cjs` / Expected: PASS
- [ ] **Step 5: コミット** — `学習：代わりに操作する段と条件の下書き`

---

### Task 2: 区分の決め方

**Files:**
- Create: `service/src/run-effect.ts`
- Test: `service/test/run-effect.test.ts`

**Interfaces:**
- Produces:

```ts
export function isRead(method: string): boolean; // GET・HEAD・OPTIONS
export function fingerprint(r: { method: string; url: string; body: string | null }): string; // 方法・origin+path・本文の項目名（JSON の1段目か form の名前を並べ替え）。値は入れない
export type StepSeen = {
  writes: number;       // 止めた書き込み（自動更新と同じものを除く）
  idle_writes: number;  // 押した直後に出た、自動更新と同じ形の書き込み
  reads: number;        // 自動更新にない読み取り（画面と同じ送り元か base_url）
  download: boolean; moved: boolean; popup: boolean;
  asked: boolean;       // confirm・alert・prompt
  invalid: boolean;     // 押した場所の form が不正、または見える [aria-invalid=true]
  covered: boolean;     // 小窓（dialog・role=dialog・alertdialog・aria-modal）が見える、または押した場所が隠れた
  heading: string;      // 押した場所がある小窓の見出し
};
export type ReplayTrace = { steps: StepSeen[]; failed?: { step: number; reason: string }; found: Target[]; long: string[] /* 複数行の欄だった条件 */ };
export function classify(run: RunDraft, title: string, t: ReplayTrace, m: Manifest): { effect: RunEffect; reason: string | null; steps: RunStep[]; params: GuideParam[]; download: boolean; warned: boolean };
```
- 決める順（最初に当てはまったもの）:
  1. `failed` → `none`（理由は「n 番目の段: …」）。
  2. 途中の段で `writes > 0` → `none`「途中でデータが変わります」。途中の段で `asked` → `none`「途中で確認の小窓が出ます」。
  3. `popup` の段は `do: "user"` に直す（以下の判定は続ける）。
  4. 最後の段で `writes > 0` → `change`。
  5. どの段にも `idle_writes`・`asked`・`invalid` がなく、最後の段で `download`、または（`reads > 0` か `moved`）かつ `covered` でない → `view`。
  6. ほかは `unknown`。
  7. `change`・`unknown` で、題名・`click` の段の名前・最後の段の `heading` のどれかが `isSensitive` → `none`「大切な操作です」。
- `warned` は、`none`・`view` 以外で、段の画面の名前（マニフェスト）が `isSensitive` のとき。`long` の条件には `long: true` を付ける。

- [ ] **Step 1: 失敗するテストを書く** — `it.each` の表で、1行に1つ: 書き込みなし＋ダウンロード → `view`／書き込みなし＋読み取り → `view`／最後に書き込み → `change`／途中に書き込み → `none`／`asked` だけ → `unknown`／`invalid`＋読み取り → `unknown`／`covered`＋読み取り → `unknown`／`idle_writes`＋ダウンロード → `unknown`／何も起きない → `unknown`／`popup` → 段が `user`／`change`＋題名「お知らせを削除する」→ `none`／`unknown`＋見出し「支払いの確定」→ `none`／`view`＋名前「請求前チェックの CSV」→ `view`／`change`＋画面の名前「支払い設定」→ `warned`。`fingerprint`: 同じ URL で項目名が違えば別、値だけ違えば同じ、クエリは入らない、値の文字が入らない
- [ ] **Step 2: 失敗を確かめる** — Run: `cd service && npx vitest run test/run-effect.test.ts` / Expected: FAIL
- [ ] **Step 3: 作る**
- [ ] **Step 4: 通ることを確かめる** — Run: 同じ / Expected: PASS
- [ ] **Step 5: コミット** — `学習：データが変わるかを、見えたことから決める`

---

### Task 3: 再生する版の選び方と、保存

**Files:**
- Create: `service/src/run-merge.ts`
- Modify: `service/src/learn-merge.ts`（`CheckResult` の失敗に `missing?: Target[]`、`LearnSummary` に `runs: number; runs_none: number`）, `service/public/admin/admin.js`（結果の文に「代わりに操作 n・案内だけ n」）
- Test: `service/test/run-merge.test.ts`, `service/test/learn-merge.test.ts`

**Interfaces:**
- Produces:
  - `type StoredRun = RunDraft & { effect: RunEffect; allowed: boolean }`
  - `planReplays(stored: StoredRun[], draft: Draft | null, guides: Guide[]): { guide_id: string; tries: { source: "stored" | "draft"; run: RunDraft }[] }[]` … 許可済みは `[stored, draft]`、許可していないものは `[draft, stored]`。`disabled` の手順は入れない。
  - `type RunResult = { guide_id: string; source: "stored" | "draft"; run: RunDraft; outcome: ReturnType<typeof classify>; found: Target[] }`
  - `wantsNext(entry, results: RunResult[]): boolean` … 最初の試しが `none` か、許可済みの `stored` の区分が前と違うときだけ、次を試す。
  - `foundInReplay(results: Map<string, CheckResult>, runs: RunResult[]): Map<string, CheckResult>` … 失敗の `missing` がすべて、再生で見つかった場所（画面と見つけ方が同じ。id は問わない）なら `{ ok: true, boxes: {} }`。
  - `applyRuns(env, appId, version, results: RunResult[], bad: { guide_id: string; reason: string }[], now): Promise<{ runs: number; runs_none: number }>` … `applyLearning` のあとに呼ぶ。
- 保存の決まり: 許可済みの `stored` が同じ区分で通った → `verified_version` だけを新しくし、`allowed` は残す。それ以外 → 選ばれた版（`none` でない最初の試し、なければ最後の試し）で置き換え、`allowed = 0`、理由（許可済みだったなら「新しい版で変わったため、もう一度許可してください。」、`none` ならその理由）。`bad_runs` は、代行の版がまだない手順にだけ `none` と理由で入れる。`guides`・`guide_targets` には書かない。`guides` にない id は捨てる。
- `checkOne` は、最初の失敗で止まらず、見つからなかった場所をすべて `missing` に入れる（理由の文は今までどおり最初のもの）。

- [ ] **Step 1: 失敗するテストを書く**

```ts
it("a guide in use gets a run beside it and stays exactly the same", …)              // guides・guide_targets の行が前と同じ、guide_runs に1行 allowed 0
it("an allowed run that still works keeps its permission on the new version", …)
it("a run whose effect or steps changed loses its permission, with the reason", …)
it("a failed replay leaves the guide in use", …)                                     // guides.status approved、allowed 0
it("a place inside a dialog counts as found when a replay reached it", …)            // approved と draft の両方の結果で
it("a place no replay reached is still missing", …)
it("a guide set aside gets no replay and no row", …)
it("the draft is tried only when the stored run does not do", …)                     // wantsNext
```
- [ ] **Step 2: 失敗を確かめる** — Run: `cd service && npx vitest run test/run-merge.test.ts test/learn-merge.test.ts` / Expected: FAIL
- [ ] **Step 3: 作る**
- [ ] **Step 4: 通ることを確かめる** — Run: `cd service && npm test && npm run typecheck` / Expected: PASS
- [ ] **Step 5: コミット** — `学習：代行の版の選び方と保存`

---

### Task 4: 学習の段とブラウザ

**Files:**
- Modify: `service/src/learn-run.ts`, `service/src/learn-browser.ts`, `service/src/learn-store.ts`（追加の写真の入れ替え）
- Test: `service/test/learn-run.test.ts`, `e2e/learn.cjs`, `e2e/learn-draft.json`

**Interfaces:**
- Consumes: Task 1〜3、計画1の `<mimo-locate>`・`<mimo-act>`（`locateSource` と同じ方法で取り出す `actSource`）。
- Produces:

```ts
interface LearnPort {
  // …今のもの
  /** これより後の書き込みを止め、止まることを試して確かめる。false なら何も押してはいけない。 */
  lock(): Promise<boolean>;
  /** 画面を開き直して1つ押す。新しく出た場所がなければ items は空。押せなければ null。 */
  press(path: string, item: ScanItem): Promise<{ items: ScanItem[]; moved: boolean; jpeg: Uint8Array | null; width: number; height: number } | null>;
  replay(steps: { path: string; do: RunStep["do"]; target: Target | null; param?: string; value?: string | boolean }[]): Promise<ReplayTrace>;
}
LearnState.stage: "scan" | "explore" | "draft" | "check" | "save"
LearnState に: explore?: number; explored?: Explored; locked?: boolean; replays?: …; replay?: number; try?: number; run_results?: RunResult[]
```
- 段の進め方: `explore` は1回に1画面。前の画面で押した同じボタン（役割・名前・手がかり）は、もう押さない。`check` は、いまの確かめが終わったら代行の再生を1回に1つ。`lock()` が false なら `locked: false` を残し、`explore` と再生を飛ばして、代行の版は変えない。`save` は `foundInReplay` → `applyLearning` → `applyRuns`。
- 追加の写真は `learn_shots` に、画面の名前 `<画面 id>~<番号>` で入れる。`explore` を始めるときに、そのアプリの `~` 付きを消す。
- 本物のブラウザ（`playwrightPort`）:
  - `browser.newContext({ viewport, serviceWorkers: "block", acceptDownloads: true })`。`context.route("**/*")` で、`lock` 後の読み取り以外を abort して数える（`token_path` は通す）。`context.routeWebSocket(/.*/)` で、`lock` 後の画面からの送信を捨てて1つの書き込みとして数える。
  - `lock()` の試し: 画面の中から `fetch("/__mimo_write_check", { method: "POST" })` と `navigator.sendBeacon("/__mimo_write_check")` を出し、両方が仕掛けに届いて止まったときだけ true。
  - `dialog` は `dismiss`、`download` は記録して `cancel`、2つ目の `page` は閉じて `popup`。
  - 押す・入れるは、ウィジェットと同じ部品で行う（`el.click()`・`putValue`）。使うときと同じ押し方で確かめるため。`user` の段は、場所が押すものなら最初の1つを押し、欄なら（`isPrivateField` でなければ）試しの値を入れる。
  - 画面ごとに、再生の前に5秒待ち、その間の読み書きの形を「自動更新」とする。押したあとは 1.5 秒と、通信が静まるまで最大2秒待つ。
  - 試しの値: 日付は今日（日本時間）、月は今月、文字は「テスト」、選択は `choices` の2番目か画面の2番目の候補（1つしかなければそれ）、印は `true`。

- [ ] **Step 1: 失敗するテストを書く**

```ts
// learn-run.test.ts（偽の port に lock・press・replay を足す）
it("an app that did not agree is learned as before: nothing is pressed", …)  // lock・press・replay が0回、段の数が同じ
it("explores each page, then drafts with what it found, then replays", …)
it("presses nothing when writes cannot be stopped", …)                       // lock false → press・replay 0回、guide_runs の行は前のまま、学習は done
it("does not press careful buttons, more than twelve a page, or the same menu twice", …)
it("checks the account again before pressing", …)
it("a replay cut off is tried again and the earlier ones are not repeated", …)
```
  `e2e/learn.cjs` に足す（偽の下書きに `learned_export`・`learned_notice`・`learned_delete` を足す）:
  - `L5` 学習の前後で `/api/state` の `notices` と `reports` が同じ。モックの記録に、`/api/login` と `/mimo/token` 以外の POST が1つも届いていない。
  - `L6` 管理画面で、CSV は「データは変わりません」、お知らせは「最後に変わります: ［保存する］」、削除は「案内だけ（大切な操作です）」。小窓の中の場所を使う案内が「確かめられなかった」になっていない。
  - `L7` CSV を［使う］→［代わりに操作も許す］にすると、利用者の画面で計画カードから CSV が落ちる。
  - いまの L1〜L4 の期待（下書きの数）を、足した下書きに合わせて直す。
- [ ] **Step 2: 失敗を確かめる** — Run: `cd service && npx vitest run test/learn-run.test.ts; cd .. && node e2e/learn.cjs` / Expected: 足したものが失敗
- [ ] **Step 3: 作る**
- [ ] **Step 4: 通ることを確かめる** — Run: `npm test && npm run e2e` / Expected: `learn.cjs` は `7/7 通過`、全体 exit 0
- [ ] **Step 5: コミット** — `学習：書き込みを止めて、押して覚える`

---

### Task 5: 資料

**Files:**
- Modify: `README.md`, `docs/share/mobital-request.md`, `docs/share/mimo-overview.md`, `docs/share/mobital-deck-mimo.md`, `docs/superpowers/specs/2026-12-15-mimo-service-design.md`, `docs/superpowers/specs/2026-12-17-mimo-screen-guide-design.md`

- [ ] **Step 1: 直す**
  - README: 代わりに操作の流れ、`allow_run`、管理画面の許可、できなかった要望、本番に出す順（移行 `0006_runs.sql` → 公開 → 学習 → 許可）。
  - `mobital-request.md`: 「ボタンは押しません」を、「`allow_run` を true にしていただいた場合だけ、書き込みの通信をすべて止めた状態でボタンを押して覚えます。読み取り（GET）でデータが変わる作りの画面がないことをご確認ください」に。代行は Mobital の操作の記録ではその人自身の操作として残ること。
  - `mimo-overview.md`・`mobital-deck-mimo.md`: 「押すのはログインだけ」「操作は4つだけ」「AI が勝手に変えることはない」の説明を、承認と最後の確認の説明に合わせる。Mobital ではまだ使えないこと（組み込みと許可の後）を書く。
  - 前の設計書2つ: 改めた決まりの所に「2026-12-25 の設計書で改めた」と1行ずつ足す（元の文は残す）。
- [ ] **Step 2: 確かめる** — Run: `grep -rn "ボタンは押しません\|押すのはログインのボタンだけ" README.md docs/share` / Expected: 何も出ない
- [ ] **Step 3: コミット** — `資料：代わりに操作の説明と、Mobital への依頼の直し`

---

## 仕上げ

- [ ] `npm test && npm run e2e` が exit 0。push 済み。
- [ ] 全体の見直し（新しい目のレビュー1回）と、その直し。
- [ ] 利用者の確認を取ってから行うもの（この計画では行わない）: 本番の移行 `0006_runs.sql` と公開、実際の AI での学習1回と3つの会話（設計書 10章。費用がかかる）。
- [ ] `service/later/drop_budgets.sql` には触らない。
