# ミモ 代わりに操作（1）使う側 実装計画

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 利用者の頼みごとに、ミモが足りない条件を聞いて計画カードを出し、承認されたら画面の上で代わりに操作する。できない頼みごとは要望として運営に残す。

**Architecture:** 代行の版は、案内（`guides`）の隣の表 `guide_runs` に、使う場所ごと持つ。AI は `propose_run` で手順の id と条件の値を選ぶだけで、カードの文と実行する段はサービスが作る。部屋（`MimoSession`）が計画を1つだけ持ち、開始（`/v1/choose`）と最後のボタン（`/v1/run/commit`）を認める。押す・入れるのはウィジェットで、学習側（計画2）と同じ部品（`<mimo-locate>`・`<mimo-act>`）を使う。

**Tech Stack:** Cloudflare Workers（TypeScript）・Durable Objects・D1・素の JavaScript のウィジェット。テストは vitest（`service/test/`）、`node:test`（モック）、Playwright（`e2e/*.cjs`）。

**Spec:** `docs/superpowers/specs/2026-12-25-mimo-run-design.md`（4、5、7、8.1、8.2、9、10章）。学習（6章）と資料の直し（8.3）は計画2 `2026-12-25-mimo-run-learning.md`。

**範囲:** Mobital（`daichi763/MBsaas`）には触らない。本番への反映（移行・公開）と実際の AI での確認は、この計画に入れない。

## Global Constraints

- データが変わるのは、利用者がミモのボタンを押し、サービスがその場で認めたときだけ。入口は `POST /v1/choose` と `POST /v1/run/commit` の2つ。AI の道具はカードを出すだけ。
- 計画カードは1人1枚、10分で期限切れ。実行中は30分で無効。1つの計画で最後のボタンを認めるのは1回だけ。記録（`run_log`）を書けなければ認めない。
- 画面の中身は、サービスにも AI にも送らない。ウィジェットが送るのは `run_id`・結果の種類・段の番号だけ。
- 代行で押すのは、場所がちょうど1つ、役割と名前が完全に同じ、押せる状態で、ほかのものに隠れていないときだけ。「名前を含む」と CSS だけの一致は使わない。
- 値は `run_log` にも管理画面にも残さない。部屋の計画の値は、終わった・閉じた・期限が切れたら消す。
- `run_log` は30日、`feature_requests` は180日で消す。`feature_requests` に利用者の id と名前を入れない。
- 文字の条件は200字まで、複数行の欄（`long`）は2,000字まで。要望の「やりたいこと」「目的」は各200字まで。
- 利用者に見せる文（そのまま使う）:
  - ボタン「代わりに操作する」「自分で操作する」「やめる」「続ける」「押す」「自分で押す」「伝える」「伝えない」
  - 「データは変わりません。」「最後にデータが変わります。押す前にもう一度確認します。」「データが変わることがあります。押す前にもう一度確認します。」
  - 「時間がたったため、もう一度頼んでください。」「止めました。続けますか？」「この欄だけお願いします。」
  - 「この先は、画面が手順と違うため代わりに操作できません。」「画面の内容が計画と違うため、押していません。」「確認できなかったため、押していません。」「画面の様子を確かめてから、ご自分で押してください。」
  - 「［X］を押しました。ダウンロードをご確認ください。」（`download`）／「［X］を押しました。画面で結果をご確認ください。」（それ以外）。「できました」「✓」は代行では使わない。
  - 「大切な操作のため、場所のご案内だけします。」「お伝えしました。実現や時期のお約束はできません。」
- モデルの id を、コード・コメント・コミットに書かない。秘密の値を出さない。
- ブランチは `claude/bold-newton-m8onav`。コミットは path を指定し、最後に次の2行を付ける:
  `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`
  `Claude-Session: https://claude.ai/code/session_01SLz7xZYtPhLpJQ8sBaCTyX`

## Review Focus

1. **［押す］を2回押す・2つのタブで押す・返事が届かずにもう一度押す** → 認めるのは1回だけ。Task 4 `two commits at once: only one is allowed`、Task 7 の R7。
2. **途中でページが読み込み直される**（小窓が閉じ、入れた値が消える）→ その画面の最初の段からやり直し、計画の値で終わる。最後のボタンを押した後なら二度と押さない。Task 7 の R6・R7。
3. **確認を待つ間に利用者が欄を書き換える** → 計画と違う値では押さない。Task 7 の R8。
4. **カードを出したあとにアプリの版・許可・区分が変わる** → 始めない・最後のボタンを認めない。Task 4 `a run withdrawn after the card is not started` と `commit is refused when the run changed`。
5. **値に電話番号や `***`（伏せたあとの文字）が混ざる** → その欄は利用者が入れる。画面に `***` を入れない。Task 2 `masked values become user steps`。

## ファイルの構成

- `service/public/mimo.v1.js` … `locateTarget` に完全一致の引数。新しい区間 `<mimo-act>`（押す・入れる部品）。計画カード・要望カード・代行の進行。
- `service/src/scan-page.js`・`guides.ts`・`learn-draft.ts` … 役割 `date`。
- `service/migrations/0006_runs.sql` … `guide_runs`・`run_log`・`feature_requests`。
- `service/src/sensitive.ts`（新規）… 大切な操作の言葉と、利用者が入れる欄の見分け。
- `service/src/runs.ts`（新規）… 代行の型、読み出し、値の確かめ、カードの文、ウィジェットに渡す形。
- `service/src/run-log.ts`（新規）… `run_log` の書き込みと削除。
- `service/src/requests.ts`（新規）… 要望の保存・一覧・対応済み・削除。
- `service/src/prompt.ts`・`agent-live.ts`・`proposals.ts`・`session.ts`・`index.ts`・`admin.ts`・`apps.ts`・`contract.ts` … つなぎ込み。
- `service/public/admin/*` … 手順の「代わりに操作」の欄、「できなかった要望」の欄。
- `apps/shiftnote-mock/*` … 日報の絞り込みと CSV、お知らせの画面。
- `e2e/act.cjs`・`e2e/run.cjs`・`e2e/run-seed.sql`（新規）。

---

### Task 1: 画面の部品（完全一致の見つけ方、押す・入れる）

**Files:**
- Modify: `service/public/mimo.v1.js`, `service/src/scan-page.js`, `service/src/guides.ts`（`Role`）, `service/src/learn-draft.ts`（`ROLES`）, `package.json`（`e2e` に `act.cjs`）
- Test: `e2e/act.cjs`（新規）, `e2e/locate.cjs`, `e2e/scan.cjs`

**Interfaces:**
- Produces:
  - `Role` に `"date"`。選び方は `input[type=date], input[type=month]`（`locateTarget` と `scanPage` の両方）。
  - `locateTarget(target, doc = document, exact = false)`。`exact` のとき: `locator.role` と `locator.name` がなければ `[]`。目印で見つけたものも役割と名前（空白をならして）が同じものだけ残す。名前を含むだけの一致と CSS は使わない。
  - `// <mimo-act>` … `// </mimo-act>` の区間。`locateTarget` だけに頼り、ほかの外の変数を使わない:
    - `pressable(el): boolean` … つながっている、`disabled`・`aria-disabled="true"` でない、中心を `elementsFromPoint` で見て `.agent-layer` を除いた一番上が `el` 自身かその中（`label` に包まれた入力なら、その `label` の中）。
    - `putValue(el, how, value): boolean` … `how` は `fill`・`select`・`check`。入れられなければ何も変えず `false`。
    - `hasValue(el, how, value): boolean` … いまの値が計画と同じか。改行は `\n` にそろえる。
    - `isPrivateField(el): boolean` … `type` が `password`・`email`・`tel`・`file`、または `autocomplete` が `tel`・`email`・`street-address`・`postal-code`・`bday`・`cc-` で始まる。
- `putValue` の決まり: `fill` は、その要素の prototype の `value` の setter で入れ、`input` と `change` を bubbles で出す（React に届かせるため）。`maxLength` を超える値、`readOnly`、`isPrivateField` は `false`。`select` は `<select>` だけで、候補の文字を NFKC と空白除去でならして完全に同じものがちょうど1つのときだけ選ぶ。`check` は、いまと違うときだけ `el.click()`。

- [ ] **Step 1: 失敗するテストを書く**

`e2e/act.cjs`（`scan.cjs` と同じ作り。小さな HTML に区間を入れて試す）の項目:
  - `A1` `exact`: ［保存する］と［保存する（下書き）］が並ぶ画面で、名前「保存」→ `[]`、名前「保存する」→ 1件。目印が付いていて名前が違うボタン → `[]`。CSS だけの場所 → `[]`。
  - `A2` `pressable`: 上に `position:fixed; inset:0` の膜があるボタンは `false`、膜を消すと `true`。`.agent-layer` の膜だけなら `true`。`disabled` は `false`。
  - `A3` `putValue` の `fill`: `input` と `change` が1回ずつ出て、`hasValue` が `true`。`value` の setter を上書きして変化を捨てる要素（React の代わり）でも、prototype の setter 経由で値が入る。
  - `A4` `date` に `2026-11-01`、`month` に `2026-11` が入る。`type=date` に `あ` を入れると `hasValue` が `false`。
  - `A5` `select`: 候補「Ａ店　本館」に「A店本館」→ 選ばれる。同じ文字の候補が2つ → `false`。候補にない → `false`。
  - `A6` `maxlength=5` に6文字、`type=tel`、`readonly` → `false` で値は変わらない。
`locate.cjs` に、役割 `date` で「期間のはじめ」が見つかる項目。`scan.cjs` に、日付の欄が `role: "date"` で一覧に出る項目。

- [ ] **Step 2: 失敗を確かめる** — Run: `node e2e/act.cjs; node e2e/locate.cjs; node e2e/scan.cjs` / Expected: `act.cjs` は区間がなくて失敗、ほかは足した項目だけ ✗
- [ ] **Step 3: Interfaces のとおりに作る**（`ROLES` の `textbox` には `date` を入れない）
- [ ] **Step 4: 通ることを確かめる** — Run: 上の3つと `npm test` / Expected: すべて ✓、`npm test` exit 0
- [ ] **Step 5: コミット** — `画面の部品：完全一致の見つけ方と、押す・入れる部品`

---

### Task 2: 代行の版（表・読み出し・値の確かめ・カードの文）

**Files:**
- Create: `service/migrations/0006_runs.sql`, `service/src/sensitive.ts`, `service/src/runs.ts`
- Modify: `service/src/guides.ts`（`GuideSet`・`loadGuideSet`）, `service/src/contract.ts`（`Manifest.allow_run?: boolean`）, `service/src/apps.ts`（`allow_run` があれば真偽値）, `service/test/fixtures.ts`（`RUNS`）
- Test: `service/test/runs.test.ts`, `service/test/apps.test.ts`

**Interfaces:**
- Produces（`runs.ts`）:

```ts
export type RunEffect = "none" | "view" | "change" | "unknown";
export type RunStep = { page: string; target: string; say: string; do: "open" | "click" | "fill" | "select" | "check" | "user"; param?: string }; // open: target は ""
export type GuideParam = { name: string; label: string; kind: "text" | "date" | "month" | "choice" | "bool"; required: boolean; ask: string; choices?: string[]; long?: true };
export type RunDef = { guide_id: string; steps: RunStep[]; params: GuideParam[]; targets: Target[]; effect: RunEffect; download: boolean; verified_version: string };
export type RunValues = Record<string, string | boolean>;
export type RunPlan = {
  id: string;          // カードの id（r<seq>）
  run_id: string;      // crypto.randomUUID()
  guide_id: string; title: string; version: string; effect: RunEffect;
  values: RunValues; user_fills: string[];
  createdAt: number; startedAt?: number; status: "open" | "running" | "committed";
};
export type ClientPlan = { id: string; title: string; lines: string[]; notes: string[]; effect: string };
export type ClientRunStep = ClientGuide["steps"][number] & { do: RunStep["do"]; value?: string | boolean; shown?: { label: string; value: string }; commit?: true };
export type ClientRun = { run_id: string; id: string; title: string; download: boolean; steps: ClientRunStep[] };
export const RUN_TTL = { card: 600_000, running: 1_800_000 } as const;
export function checkValues(run: RunDef, values: unknown, userFills: unknown): { ok: true; values: RunValues; user_fills: string[] } | { ok: false; error: string };
export function toClientPlan(plan: RunPlan, run: RunDef, m: Manifest): ClientPlan;
export function toClientRun(plan: RunPlan, run: RunDef, m: Manifest): ClientRun;
export function toSelfGuide(plan: RunPlan, run: RunDef, m: Manifest): ClientGuide; // quiet: true
```
- `GuideSet` に `runs?: Map<string, RunDef>`（手順の id → 代行の版）。`ClientGuide` に `quiet?: true`（見つからなかった知らせを送らない。段の番号が案内と違うため）。
- `sensitive.ts`: `isSensitive(text: string): boolean`、`isPrivateLabel(text: string): boolean`（パスワード・電話・メール・住所・郵便・生年月日・誕生日・給与・時給・単価・口座・連絡先）。どちらも NFKC と空白除去をしてから比べる。大切な操作の言葉は設計書 6.4 の一覧をそのまま使う。
- 表:

```sql
CREATE TABLE guide_runs (
  app_id TEXT NOT NULL, guide_id TEXT NOT NULL,
  steps TEXT NOT NULL, params TEXT NOT NULL, targets TEXT NOT NULL, -- JSON。場所は案内と分けて持つ
  effect TEXT NOT NULL CHECK (effect IN ('none','view','change','unknown')),
  download INTEGER NOT NULL DEFAULT 0,
  warned INTEGER NOT NULL DEFAULT 0, -- 画面の名前に大切な操作の言葉がある
  reason TEXT, verified_version TEXT,
  allowed INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
  PRIMARY KEY (app_id, guide_id)
);
CREATE TABLE run_log (
  run_id TEXT PRIMARY KEY, at INTEGER NOT NULL, app_id TEXT NOT NULL, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL,
  guide_id TEXT NOT NULL, title TEXT NOT NULL, effect TEXT NOT NULL,
  committed_at INTEGER, outcome TEXT, step INTEGER, ended_at INTEGER
);
CREATE INDEX run_log_guide_at ON run_log (app_id, guide_id, at);
CREATE TABLE feature_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, app_id TEXT NOT NULL, tenant_id TEXT NOT NULL,
  wish TEXT NOT NULL, purpose TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX feature_requests_app_at ON feature_requests (app_id, at);
```

- `fixtures.ts` の `RUNS`: `export_reports`（日報。`from` `to` = date・必須、`dept` = choice・任意・`choices` なし。段は fill・fill・select・click［CSV を書き出す］。`effect: "view"`, `download: true`）と `create_notice`（お知らせ。`title` = text・必須、`body` = text・必須・`long`。段は click［お知らせを作る］・fill・fill・click［保存する］。`effect: "change"`）。`GUIDES` と `M` は変えず、`GUIDES_WITH_RUNS` と `M_RUN`（`allow_run: true`、`notices` の画面を足す）を別に出す。

- [ ] **Step 1: 失敗するテストを書く**（`runs.test.ts`）

```ts
it("offers a run only when it is allowed, verified on this version, not none, on pages the user sees, and the app agreed", …)
  // allowed=0 / effect none / verified_version 違い / 段の画面が見えない / allow_run なし → set.runs?.has(id) が false。案内 set.guides には残る
  // 読めない JSON の行 → 落ちずに外れる
it("asks for a missing required value", () => {
  expect(checkValues(EXPORT, { from: "2026-11-01" }, undefined)).toEqual({ ok: false, error: "必須の条件「期間のおわり」がありません。利用者に聞くか、user_fills に入れてください。" });
});
it("refuses unknown names, impossible dates, too long text and values outside choices", …)
  // "2026-02-30", "2026/11/01" → error に「YYYY-MM-DD」。month の "2026-13" → error。200字超 → error、long は2,000字まで通る
it("masked values become user steps", () => {
  const r = checkValues(NOTICE, { title: "連絡先", body: "090-1234-5678 まで" }, undefined);
  expect(r).toEqual({ ok: true, values: { title: "連絡先" }, user_fills: ["body"] });
}); // "***" を含む値も同じ
it("writes the card from the steps and the values", () => {
  const p = toClientPlan(plan(EXPORT, { from: "2026-11-01", to: "2026-11-30" }), EXPORT, M_RUN);
  expect(p.lines).toEqual(["日報の画面を開く", "期間のはじめを「2026年11月1日」にする", "期間のおわりを「2026年11月30日」にする", "［CSV を書き出す］を押す"]);
  expect(p.notes).toEqual(["部署: 画面の初めの値のまま"]);
  expect(p.effect).toBe("データは変わりません。");
});
it("the last press of change and unknown is a commit; view has none", …)
  // toClientRun: change・unknown は最後の段だけ commit: true。値のない任意の条件の段は消える。user_fills の段は do: "user"・advance: "next"・value なし
  // 最後の段が user なら commit は付かない
it("the by-hand guide has the same steps and reports no misses", …)
  // toSelfGuide: quiet: true、click/user の段は advance "click"、fill/select/check は "next" で say の後ろに「（2026年11月1日）」
it("finds the words of careful work", …) // isSensitive("お知らせを 削除する") true、"ＣＳＶを書き出す" false、isPrivateLabel("メールアドレス") true
```
  `user` の段の行は「<場所の名前>を、ご自分で操作する」、`check` は「<条件の名前>に印を付ける／外す」。画面が変わる所の前に「<画面の名前>の画面を開く」を入れる。
  `apps.test.ts`: `allow_run: "yes"` のマニフェストは `bad manifest`、`true` と なし は通る。

- [ ] **Step 2: 失敗を確かめる** — Run: `cd service && npx vitest run test/runs.test.ts test/apps.test.ts` / Expected: FAIL（`../src/runs` がない）
- [ ] **Step 3: 作る**（`loadGuideSet` は `m.allow_run` が true のときだけ `guide_runs` を読む）
- [ ] **Step 4: 通ることを確かめる** — Run: `cd service && npm test && npm run typecheck` / Expected: すべて PASS
- [ ] **Step 5: コミット** — `代行の版：表と読み出し、条件の確かめ、計画カードの文`

---

### Task 3: AI の道具とプロンプト

**Files:**
- Modify: `service/src/prompt.ts`, `service/src/agent-live.ts`, `service/src/proposals.ts`（`ProposalStore` に `plan?: RunPlan; wish?: Wish`）, `service/src/contract.ts`（`AgentEvent`）, `service/src/requests.ts`（新規。型と `makeWish` だけ）
- Test: `service/test/prompt.test.ts`, `service/test/agent-live.test.ts`

**Interfaces:**
- Produces:
  - `AgentEvent` に `{ type: "plan"; plan: ClientPlan }` と `{ type: "wish"; wish: ClientWish }`。どちらも「画面に出した」と数える（`emitted`・`shown`）。
  - `requests.ts`: `type Wish = { id: string; wish: string; purpose: string; createdAt: number }`、`type ClientWish = { id: string; wish: string; purpose: string }`、`makeWish(store, input: unknown, now): { ok: true; wish: Wish } | { ok: false; error: string }`（伏せてから保存。各1〜200字。id は `q<seq>`）。
  - `runs.ts`: `makePlan(store, set, m, input: unknown, now): { ok: true; plan: RunPlan; card: ClientPlan } | { ok: false; error: string }`。前の計画（`store.plan`）は置き換える。
  - 道具 `propose_run { guide_id (enum), values: object, user_fills?: string[] }` … 代行できる手順があるときだけ、長い応答だけ。`propose_request { wish, purpose }` … 長い応答ならいつも。
- 道具の結果: `計画カードを表示しました（<題名>）。まだ何も実行していません。ユーザーの選択を待っています。`。伏せる値があったときは `「<条件の名前>」は利用者が画面で入れます。` を足す。要望は `要望のカードを表示しました。ユーザーの選択を待っています。`

プロンプトの文（`baseSystem` の「user_message（作業の依頼）」の最後の文『「操作」にない作業は、自分では実行できないと…』を、次に置き換える）:

```
「操作」にない作業は、下の「操作にない作業を頼まれたとき」の順に考える。
```

「# 注意」の前に足す（全アプリ共通。★は代行できる手順があるとき、☆は案内があるときだけ入れる。番号は詰める）:

```
# 操作にない作業を頼まれたとき
上から順に見て、最初に当てはまったもので応える。
1. ★「代わりに操作できる手順」に合うものがあれば propose_run で計画カードを出す。
2. ☆「画面の案内」に合う手順があれば start_guide で案内する。
3. search_help の記事にやり方があれば2〜3文で伝え、その画面を open_page の選択肢で出す。
4. どれもなければ、できないと正直に伝え、何のためか（何を、どこで使いたいか）を1回だけ聞く。目的に合う近い方法が上の1〜3にあれば、それを示す（例：ほかのサービスに入れたいなら、CSV を書き出すところまで）。ほかのサービスへ直接つなぐことや送ることはできない。相手のサービスで取り込めるかなど、確かめていないことは言わない。
5. それでも足りなければ「ご要望として運営に伝えますか？」と添えて propose_request を出す。実現や時期は約束しない。
```

代行できる手順があるときだけ、「画面の案内」の後ろに足す:

```
# 代わりに操作できる手順（propose_run に使う）
- 計画カードの文はサービスが作る。手順をことばで繰り返さず、「次のとおりに操作します。よろしければボタンを押してください」程度にする。実行した・押したとは言わない。
- 聞くのは、必須の条件のうち話から分からないものだけ。1回に1つ、1つの頼みごとで2回まで。答えが数個に絞れるなら suggest_replies を付ける。それでも足りない必須の条件は user_fills に入れる（利用者が画面で入れる）。
- 任意の条件は聞かない。話に出てきたときだけ values に入れる。
- 「先月」「今週」などは [現在時刻] から日付に直して入れる。日付は YYYY-MM-DD、月は YYYY-MM。
- 電話番号・メール・住所・給与・生年月日は values に入れず、聞かない。
- 1回に1つの手順だけ。2つ頼まれたら、1つ目のカードを出し、終わってから次を出すと伝える。
- <id>: <題名>。条件: <名前>=<label>［必須・日付］、…（なければ「条件なし」。choices があれば「候補: A／B」）
```

案内の一覧では、`isSensitive(題名)` の手順の後ろに「（大切な操作）」を付け、付いたものが1つでもあれば次の行を足す: `- 「大切な操作」の手順は「大切な操作のため、場所のご案内だけします。」と添えて start_guide で案内する。`

- [ ] **Step 1: 失敗するテストを書く**

```ts
// prompt.test.ts
it("without runs the model hears nothing about operating for the user", …) // buildSystem(M, GUIDES) に「代わりに操作」「propose_run」がない。buildTools に propose_run がなく propose_request がある
it("lists runs with their conditions", …) // buildSystem(M_RUN, GUIDES_WITH_RUNS) に "export_reports: 日報を CSV で書き出す。条件: from=期間のはじめ［必須・日付］、to=期間のおわり［必須・日付］、dept=部署［任意・選択］"。場所の名前「CSV を書き出す］」と段の say は入らない
it("marks careful guides", …)
it("the short turn gets neither tool", …)
// agent-live.test.ts（既存の偽の driver を使う）
it("propose_run shows a card, keeps the plan and calls no app", …) // events に plan。store.plan.status === "open"。app.action は0回
it("a second plan replaces the first", …)
it("propose_run says what is missing instead of showing a card", …)
it("propose_request masks contact details before showing them", …) // "03-1234-5678" → "***"
it("propose_run on a guide without a run is refused", …) // isError
```

- [ ] **Step 2: 失敗を確かめる** — Run: `cd service && npx vitest run test/prompt.test.ts test/agent-live.test.ts` / Expected: 足したものが FAIL
- [ ] **Step 3: 作る**（同じマニフェストと手順なら1バイトも変わらないよう、並びは id 順のまま）
- [ ] **Step 4: 通ることを確かめる** — Run: `cd service && npm test && npm run typecheck` / Expected: PASS（置き換えた文を見ていた既存のテストは、新しい文に合わせて直す）
- [ ] **Step 5: コミット** — `AI の道具：計画カードと要望カードを出す`

---

### Task 4: 部屋での承認・最後のボタン・記録・要望

**Files:**
- Create: `service/src/run-log.ts`
- Modify: `service/src/session.ts`, `service/src/index.ts`, `service/src/requests.ts`, `service/src/contract.ts`（`Env.RUN_FAKE?: string`）
- Test: `service/test/run-session.test.ts`（新規）, `service/test/index.test.ts`, `service/test/requests.test.ts`（新規）

**Interfaces:**
- Consumes: Task 2・3 の `RunPlan`・`toClientRun`・`toSelfGuide`・`makePlan`・`makeWish`。
- Produces:
  - `POST /v1/choose` で `proposalId` が計画の id のとき、`optionId` は `run`・`self`・`stop`。答え: `run` → `{ ok: true, kind: "run", run: ClientRun }`、`self` → `{ ok: true, kind: "guide", guide }`、`stop` → `{ ok: true, kind: "closed" }`。`self` と `stop` は計画を消す。期限切れ・使えない → 409 `{ ok: false, message }`（文は「時間がたったため、もう一度頼んでください。」／「この手順は今は使えません。」）。
  - 要望の id のとき `send` → 保存して `{ ok: true, kind: "closed", message: "お伝えしました。実現や時期のお約束はできません。" }`、`no` → `{ ok: true, kind: "closed" }`。期限は計画と同じ10分。
  - `POST /v1/run/commit { run_id }` → 200 `{ ok: true }` か 409 `{ ok: false, message: "確認できなかったため、押していません。" }`。
  - `POST /v1/run/end { run_id, outcome, step }` → 202 `{ ok: true }`。`outcome` は `finished`・`stopped_by_user`・`mismatch`・`handed_over`、`step` は 0〜49 の整数、`run_id` は40文字まで。違えば 400。知らない・終わった `run_id` は何もせず 202。
  - `GET /v1/state` に `plan?: ClientPlan`（開いていて期限内のときだけ）。
  - `run-log.ts`: `logStart(env, passport, plan, now)`、`logCommit(env, runId, now): Promise<boolean>`（`UPDATE … WHERE run_id = ? AND committed_at IS NULL`、変わった行が1なら true）、`logEnd(env, runId, outcome, step, now)`、`purgeRuns(env, now)`。
  - `requests.ts`: `saveRequest(env, passport, wish, now)`、`purgeRequests(env, now)`。`index.ts` の `scheduled` から両方の削除を呼ぶ。
- 順番の決まり:
  - 開始: `inFlight` で二重を防ぐ → 期限 → マニフェストを `fresh` で読み直す → 代行の版があり、版と区分が計画と同じで、`checkValues` がいまも通る → `logStart` → `status = "running"`・`startedAt` → `save()` → 答える。`logStart` が失敗したら、計画は `open` のまま「処理できませんでした。少し待ってからもう一度お試しください。」（502）。
  - 最後のボタン: 待つ処理の前に `status` を `committed` にする（同時に2つ届いても1つだけ）→ `fresh` のマニフェストで代行の版を読み直し、版・区分が同じで `change` か `unknown` → `logCommit` → `save()` → 答える。`logCommit` までに失敗したら `running` に戻す。`save()` の失敗では戻さない。
  - 終わり: `logEnd` → 覚え書き → 計画を消す → `save()`。覚え書きは、`finished`「『<題名>』を代わりに操作し、最後まで押した（結果は確かめていない）」、それ以外「『<題名>』の代わりの操作は途中で止まった」。
- 期限切れの値を消す: `save()` のアラームは、計画があれば「その期限」と「最後の利用から30日」の早い方。`alarm()` は期限の過ぎた計画・要望を消して保存し、30日の消去はこれまでどおり。`Stored` に `plan`・`wish` を足す。
- `RUN_FAKE`（テストと e2e だけ）: JSON `{ "<利用者の文>": { "guide_id", "values", "user_fills" } | { "wish", "purpose" } }`。簡易モードの `user_message` がこの文と同じなら、`makePlan`・`makeWish` を通してカードを出す。

- [ ] **Step 1: 失敗するテストを書く**（`run-session.test.ts`。計画は `RUN_FAKE` で作り、`guide_runs` は D1 に入れる）

```ts
it("starting a run returns its steps, logs it, and cannot be done twice", …)   // 2回目 409。run_log 1行、値の文字がどの列にもない
it("a card older than ten minutes is refused and its values are gone", …)       // createdAt を戻す → 409、store.plan undefined
it("a run withdrawn after the card is not started", …)                          // allowed=0 にする → 409「この手順は今は使えません。」、log なし
it("the by-hand button starts the guide and closes the card", …)
it("commit is allowed once", …)                                                 // 1回目 200、2回目 409、committed_at あり
it("two commits at once: only one is allowed", …)                               // Promise.all → [200, 409]（順不同）
it("commit is refused when the log cannot be written, and may be pressed again", …) // run_log を一時的に改名 → 409、戻す → 200
it("commit is refused when the run changed", …)                                 // effect を none に → 409
it("commit is refused for a view run, an open card, and another user's run", …)
it("the end is logged and noted for the next talk, and the values go", …)       // notes に「最後まで押した」、store.plan undefined
it("the alarm clears an expired plan and keeps the conversation", …)
it("a request is stored without the user", …)                                   // feature_requests に user_id 列がなく、連絡先は ***
it("a request that cannot be stored says so and keeps the card", …)
```
  `index.test.ts`: `/v1/run/end` の形の確かめ（400）、通行証なしは 401。`requests.test.ts`: `purgeRequests` は180日より古いものだけ、`purgeRuns` は30日より古いものだけを消す。

- [ ] **Step 2: 失敗を確かめる** — Run: `cd service && npx vitest run test/run-session.test.ts test/index.test.ts test/requests.test.ts` / Expected: FAIL
- [ ] **Step 3: 作る**
- [ ] **Step 4: 通ることを確かめる** — Run: `cd service && npm test && npm run typecheck` / Expected: PASS
- [ ] **Step 5: コミット** — `代行の承認・最後のボタンの確認・記録と、要望の保存`

---

### Task 5: 管理画面（代行の許可と、できなかった要望）

**Files:**
- Modify: `service/src/guides.ts`（`adminGuideDetail`・`adminGuideList`）, `service/src/runs.ts`（`adminRunUpdate`）, `service/src/requests.ts`（`listRequests`・`setRequestDone`）, `service/src/admin.ts`, `service/public/admin/index.html`, `service/public/admin/admin.js`
- Test: `service/test/admin.test.ts`

**Interfaces:**
- Produces:
  - 手順の詳細に `run: { effect, reason, allowed, warned, verified_version, download, lines: { do, label, param? }[], params: GuideParam[], mismatches: number } | null`。`mismatches` は30日の `run_log.outcome = 'mismatch'` の数。一覧の行に `run: "allowed" | "waiting" | "none" | null`（`waiting` は許可していない `none` 以外）。
  - `PATCH /v1/admin/runs/<app>/<guide_id>` `{ allowed?: boolean, ack?: boolean, params?: { name, ask, required }[] }` → 手順の詳細。`adminRunUpdate(env, app, id, patch, now): "ok" | "not_found" | "not_approved" | "effect_none" | "unverified" | "needs_ack" | "bad_params"`。
  - `GET /v1/admin/requests?app=<app>` → `{ requests: { id, at, tenant_id, wish, purpose, done }[] }`（新しい順、100件まで）。`PATCH /v1/admin/requests/<id>` `{ done: boolean }`。
- 断る文（400）: `not_approved`「先に、この手順を［使う］にしてください。」、`effect_none`「この手順は案内だけに使えます。」、`unverified`「確かめられていない手順は使えません。」、`needs_ack`「お金・権限・削除にかかわる画面かもしれません。かかわらないことを確かめて、印を付けてください。」
- 画面の文: 見出し「代わりに操作」、ボタン「代わりに操作も許す」「許すのをやめる」、印「お金・権限・削除にかかわらないことを確かめました」、見出し「できなかった要望」、ボタン「対応済みにする」。区分は「データは変わりません」「最後に変わります: ［保存する］」「変わることがあります: ［保存する］」「案内だけ（<理由>）」。値の表示は `textContent` だけを使う。

- [ ] **Step 1: 失敗するテストを書く**

```ts
it("a run is allowed only for a guide in use that was checked and is not guidance only", …) // 4つの断りと、通る場合
it("a screen that sounds like careful work needs the check mark", …)                       // warned=1: ack なし 400、あり 200
it("the words asked for a condition can change, its name cannot", …)                       // 知らない name → 400、ask 60字超 → 400
it("editing a run leaves the guide as it is", …)                                           // guides の行が前と同じ
it("lists and closes requests", …)
```

- [ ] **Step 2: 失敗を確かめる** — Run: `cd service && npx vitest run test/admin.test.ts` / Expected: 足したものが FAIL
- [ ] **Step 3: API と画面を作る**
- [ ] **Step 4: 通ることを確かめる** — Run: `cd service && npm test && npm run typecheck` / Expected: PASS
- [ ] **Step 5: コミット** — `管理画面：代わりの操作の許可と、できなかった要望`

---

### Task 6: デモアプリの画面

**Files:**
- Modify: `apps/shiftnote-mock/server.mjs`, `store.mjs`, `mimo-api.mjs`, `knowledge.mjs`, `public/app.js`, `public/index.html`, `public/styles.css`
- Modify（版 `2026-12-17.1` → `2026-12-25.1`）: `service/scripts/seed-dev.sql`, `e2e/learn.cjs`, `e2e/guide-missing.sql`, モックのテスト
- Test: `apps/shiftnote-mock/test/mimo-api.test.mjs`

**Interfaces:**
- Produces:
  - 日報の画面: `label` 付きの `input type=date`「期間のはじめ」「期間のおわり」（初めの値は今日のデモの日付 `2026-12-15`）、`select`「部署」（すべて・フロア・キッチン）、`button`［CSV を書き出す］。押すと `GET /api/reports.csv?from=&to=&dept=` を `a[download]` で落とす。1行目は `期間,<from>,<to>,<dept>`、続けて `従業員,状態`。日付の形が違えば 400。
  - 画面 `notices`（`#notices`「お知らせ」）: 一覧、［お知らせを作る］→ `role="dialog"`・見出し「お知らせを作る」の小窓（`input`「題名」、`textarea`「本文」、`select`「公開範囲」（全員・店長だけ）、［保存する］［閉じる］）。保存は `POST /api/notices { title, body, scope }`、題名か本文が空なら 400 で欄に `aria-invalid="true"`。行ごとの［削除］は `confirm` の後に `POST /api/notices/<id>/delete`。
  - `GET /api/state` の `state.notices`。`POST /api/reset` で元に戻る。
  - マニフェスト: `version: "2026-12-25.1"`、`allow_run: true`、`notices` の画面、ヘルプ記事「日報を CSV で書き出すには」「お知らせを作るには」。

- [ ] **Step 1: 失敗するテストを書く** — CSV の1行目と `content-disposition: attachment`、日付の形違いで 400、お知らせの追加で1件増える、空の題名で 400 かつ増えない、`reset` で戻る、マニフェストの版と `allow_run`
- [ ] **Step 2: 失敗を確かめる** — Run: `npm --prefix apps/shiftnote-mock test` / Expected: 足したものが失敗
- [ ] **Step 3: 作る**（`npm run e2e` が使う `scripts/sri.mjs` はそのまま）
- [ ] **Step 4: 通ることを確かめる** — Run: `npm test && npm run e2e` / Expected: exit 0（版を直した既存の e2e も通る）
- [ ] **Step 5: コミット** — `デモアプリ：日報の CSV とお知らせの画面`

---

### Task 7: ウィジェットのカードと、代わりの操作の進行

**Files:**
- Modify: `service/public/mimo.v1.js`, `package.json`（`e2e` に `run.cjs`）
- Create: `e2e/run.cjs`, `e2e/run-seed.sql`（`export_reports`・`create_notice` の案内と代行の版を許可済みで。`delete_notice` は案内だけ）
- Test: `e2e/run.cjs`（`AGENT_MODE=rules`、`RUN_FAKE` でカードを出す）

**Interfaces:**
- Consumes: Task 1 の部品、Task 4 の API、`plan`・`wish` の出来事。
- Produces: 計画カード・要望カードは、‹ › の列（`queue`）に入れず、会話の下に1枚だけ出す。「後で」「断る」は付けず、件数に数えない。値と文は `textContent` で入れる。カードを出したら、前の計画カードは消す。`/v1/state` に `plan` があれば、パネルを開いたときに出す。

進行の決まり（案内の `guide` に `auto` を足して同じ枠・吹き出し・`sessionStorage` を使う）:

```js
guide.auto = { run_id, download, state, restarts, pressedLast }; // state: "going" | "user" | "confirm" | "paused"
```

1. 段ごと: 手順の画面へ移る（いまの `showStep` と同じ待ち方）→ `locateTarget(target, document, true)` を最大4秒 → 光らせて 0.8 秒待つ → もう一度見つけ直し、`pressable` と画面を確かめる → 押す・入れる。入れたら 0.3 秒後に `hasValue`。
2. 押すたびに、**押す前に**次の段の番号を残す（読み込み直しで二度押さない）。最後のボタンでは `pressedLast: true` を残してから押す。
3. 最後のボタンの前（どの区分でも）: 同じ画面で入れた欄をすべて見つけ直し、`hasValue` を確かめる。違えば「画面の内容が計画と違うため、押していません。」と言って案内へ。
4. `commit` の段: 吹き出しに「この内容で［保存する］を押します。」と、ミモが入れた条件の名前と値（長い文は枠の中でスクロール）、［押す］［自分で押す］［やめる］。［押す］→ 3 を確かめる → `/v1/run/commit` → もう一度 3 → 押す。断られた・返事がない → 「確認できなかったため、押していません。」と「画面の様子を確かめてから、ご自分で押してください。」を出し、その場所を光らせた案内へ。利用者が自分でその場所を押したら、ミモは押さずに終える（`handed_over`）。
5. 止まる: 進行中（`going`）に、`.agent-layer` の外で `isTrusted` な `pointerdown`・`keydown`・`input` があったら `paused`。「止めました。続けますか？」［続ける］［やめる］。`user` と `confirm` の間は、画面が変わったときだけ止まる。
6. 続け方（［続ける］と読み込み直し）: 同じ画面でミモが入れた欄がすべて `hasValue` なら同じ段から。違う・見えない、または同じ画面で前に押した段があって今の場所が4秒見つからないなら、その画面の最初の段から（1回だけ。2回目は案内へ）。
7. `user` の段: 光らせて「この欄だけお願いします。」か段の `say`。欄なら［次へ］、押す場所（`scope` を含む。ここだけ `exact` を使わない）なら押されたら次へ。`putValue` が `false` の欄も、この形にする。
8. 案内へ切り替える: `auto` を外し、`quiet` の案内として同じ段から続ける。画面の違いが理由なら「この先は、画面が手順と違うため代わりに操作できません。」。
9. 終わりは必ず1回だけ `/v1/run/end`（`keepalive: true`）。［やめる］・Esc・途中でパネルを開いたときは `stopped_by_user`、画面の違いは `mismatch`、［自分で押す］や条件違いでの切り替えは `handed_over`、最後まで押したら `finished`。`sessionStorage` の記録は必ず消す。
10. `pressedLast` が残った状態で読み込み直されたら、押さずに終わりの文を出して `finished` を送る。

- [ ] **Step 1: 失敗する通し確認を書く**（`e2e/run.cjs`）
  - `R1` 「先月の日報をCSVで」→ カードに4つの行と「データは変わりません。」、「後で」「断る」がなく、件数が増えない。［代わりに操作する］→ ダウンロードが始まり、1行目が `期間,2026-11-01,2026-11-30,`。終わりの文は「［CSV を書き出す］を押しました。ダウンロードをご確認ください。」で、「できました」「✓」がない。
  - `R2` もう一度頼むとカードは1枚だけ。［やめる］で消える。［自分で操作する］で案内が始まり、ミモは何も入れない。
  - `R3` お知らせ: ［押す］まで `state.notices` の数が変わらず、吹き出しに題名と本文が出る。［押す］で1件だけ増える。
  - `R4` 入れている途中で利用者が画面を押す → 「止めました。続けますか？」。［続ける］で、増えるのは1件だけ。
  - `R5` ［保存する］の文字を「登録する」に変えておく → 押さず（0件）「この先は、画面が手順と違うため代わりに操作できません。」。`run_log.outcome` は `mismatch`。
  - `R6` 本文を入れる前に読み込み直す → 小窓を開き直し、計画どおりの題名と本文で確認に進む。
  - `R7` ［押す］の返事を捨てる（`route` で abort）→ 0件、「確認できなかったため、押していません。」。別に、押した直後に読み込み直しても1件のまま。
  - `R8` 確認の間に題名を書き換えて［押す］→ 0件、「画面の内容が計画と違うため、押していません。」。
  - `R9` 小窓の上に膜を重ねる → 押さない（0件）。
  - `R10` ［自分で押す］→ ミモは押さず、利用者が押して1件。`outcome` は `handed_over`。
  - `R11` 「お知らせを削除したい」→ カードは出ず、案内が［削除］を光らせるだけ。
  - `R12` 要望のカードに伏せたあとの文が出て、［伝える］で管理画面の「できなかった要望」に並ぶ。
  - `R13` 終わったあと、`sessionStorage` に題名・本文・`mimo:guide:` の記録が残っていない。サービスへの通信の本文に、画面の人の名前が1つもない。
- [ ] **Step 2: 失敗を確かめる** — Run: `node e2e/run.cjs` / Expected: R1 から失敗（カードが出ない）
- [ ] **Step 3: 作る**
- [ ] **Step 4: 通ることを確かめる** — Run: `npm test && npm run e2e` / Expected: `13/13 通過`、全体 exit 0
- [ ] **Step 5: コミット** — `ウィジェット：計画カードと、画面の上での代わりの操作`
- [ ] **Step 6: 見た目の確かめ** — 計画カード・操作中・最後の確認の3枚を `deviceScaleFactor: 2` で撮り、文字の切れ・重なりがないことを見る

---

## 仕上げ

- [ ] `npm test && npm run e2e` が exit 0。`git status` が空。push 済み。
- [ ] 計画2へ進む。本番への公開は計画2のあと、利用者の確認を取ってから。
