# ミモ 画面の案内（利用時） 実装計画

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** ミモが、保存された手順にそって、画面の押す場所を光らせながら一歩ずつ付き添えるようにする。手順は管理画面で確かめてから使う。

**Architecture:**
- **保存:** 場所（target）と手順（guide）は、サービスの D1 にアプリごとに保存する。
- **利用者に出す手順:** 4つの条件をすべて満たすものだけ。
  - 使用中（`approved`）。
  - 確かめた版（`verified_version`）が、利用者のいまのマニフェストの `version` と同じ。
  - 使う画面が、すべてその利用者のマニフェストにある。
  - 使う場所が、すべてそろっている。
  - この集まりを `GuideSet` と呼ぶ。
- **AI:** `start_guide`・`find_place`・`point_at` の3つの道具で案内を始める。AI なしの動きでは、質問の文と手順の題名・言い換えを照らし合わせて始める。
- **カード:** 関係する操作の手順があるカードには、サービスが「自分で操作する」を足す。押しても、データは変わらない。
- **ウィジェット:** 手順を受け取ると、パネルを閉じて案内を進める。手順ごとに AI は呼ばない。次の4つを自分で行う。
  - 画面の移動。
  - 場所の見つけ方（目印 → 役割と名前 → 近くの手がかり → CSS）。
  - 光らせる枠と吹き出し。
  - 見つからなかったときの知らせ。
- **学習:** 学習（設計書 9 章）は次の計画で作る。この計画では、デモアプリ用の手順を手で書いた開発用データとして入れる。

**Tech Stack:** Cloudflare Workers（TypeScript）・Durable Objects・D1。テストは `vitest` ＋ `@cloudflare/vitest-plugin`（`service/test/`）。デモアプリは Node.js（`node:test`）。通しの確認は Playwright（`e2e/`、AI なしの簡易モード、費用なし）。

**Spec:** `docs/superpowers/specs/2026-12-17-mimo-screen-guide-design.md`（8章・10章のうち案内の部分・11章・12章・13章）

**範囲:**
- 設計書を3つに分けた計画の2つ目。
- 次の計画（学習）に回すもの:
  - 学習そのもの（9章）。
  - 管理画面の「学習」の欄と、画面写真の切り抜き（10章）。
  - デモアプリのログイン画面と学習用アカウント（11章）。
- Mobital（`daichi763/MBsaas`）には触らない。

## Global Constraints

- データを変える操作は `POST /v1/choose`（利用者のボタン）からだけ実行する。案内の道具（`start_guide`・`find_place`・`point_at`）と組み込みの `guide` の選択肢は、データを変えない。
- 利用者に出す手順は、4つの条件をすべて満たすものだけ（`GuideSet`）。
  - `status === "approved"`。
  - `verified_version === manifest.version`。
  - 手順の `pages` が、すべて manifest の `pages[].id` にある。
  - 各手順の `target` が保存されていて、その `page` が手順の `page` と同じ。
- 指せる場所は `GuideSet` の手順に含まれる場所だけ。
- 指示文に載せるのは、使える手順の id・題名・言い換えだけ。場所や吹き出しの文は載せない。
- 案内の各手順では AI を呼ばない。
- 見つからなかった知らせで送るのは、手順の id と何番目か（0 から数える）だけ。画面の内容は送らない。
- 自動で `broken` にする条件: 24 時間以内に 3 回以上、2 社以上（`tenant_id` が異なる）から見つからなかった知らせが来たとき。数えるのは、最後に状態を変えた時刻（`status_at`）より後の知らせだけ。
- 吹き出しの一言は 60 文字まで（目安は 40 字）。題名は 40 文字まで。言い換えは 10 個まで、それぞれ 40 文字まで。
- ウィジェットは、手順の文を `textContent` で出す（HTML として扱わない）。
- 見つからなかった知らせの記録は 30 日で消す（`tenant_id`・`user_id` を含むため）。
- 利用者に見せる文（そのまま使う）:
  - 「この画面では場所を示せませんでした」
  - 「画面が移りました。案内を続けますか？」
  - ボタン「次へ」「やめる」「続ける」「閉じる」
  - 最後の一言「できました」
  - カードの選択肢「自分で操作する」
  - 案内が使えないとき「この案内は今は使えません。」
- コミットのメッセージの最後に次の2行を付ける:
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`
  `Claude-Session: https://claude.ai/code/session_01SLz7xZYtPhLpJQ8sBaCTyX`

## Review Focus

1. **アプリが更新されて版が変わった後に、前から出ているカードの「自分で操作する」を押す** → 「この案内は今は使えません。」と出る。案内は始まらず、カードは残る。Task 4 のテスト `guide option after a version change` で確かめる。
2. **案内の途中で、利用者が自分で別の画面へ移る** → 案内は一時停止し、「画面が移りました。案内を続けますか？」と［続ける］［やめる］が出る。［続ける］で元の画面へ戻って続く。Task 8 の通しの確認 18 で確かめる。
3. **光らせている間に、利用者が画面をスクロールする・窓の大きさを変える** → 枠が場所についていく（ずれは 2px 以内）。Task 8 の通しの確認 17 で確かめる。
4. **ある画面が見えない役割の利用者**（マニフェストにその画面がない）→ その画面を使う手順は、指示文にもカードにも出ず、照らし合わせにも使われない。Task 2 のテスト `drops guides whose pages the user cannot see` で確かめる。
5. **1社だけで見つからなさが続く**（その会社の設定で隠れている）→ `broken` にならない。2社目から来て初めてなる。管理画面で「使う」に戻した後は、前の知らせを数えない。Task 5 のテストで確かめる。

---

## ファイルの構成

- `apps/shiftnote-mock/` … 画面の中の操作ボタンと従業員の検索欄（`public/app.js`）。`POST /api/action`（`server.mjs`）。マニフェストの各画面の `path` と版 `2026-12-17.1`（`mimo-api.mjs`）。
- `service/migrations/0003_guides.sql` … `guide_targets`・`guides`・`guide_misses` の表。`apps` に `manifest_version`・`manifest_seen_at` の列。
- `service/src/guides.ts`（新規）… 手順の型、読み込み、`GuideSet` の組み立て、ウィジェット向けの形、照らし合わせ、場所の検索、見つからなかった知らせ、管理用の読み書き。
- `service/scripts/seed-dev.sql` … デモアプリ用の場所と手順（手で書いたもの）。
- `service/src/contract.ts` … `AgentEvent` に `guide`。`ProposalOption` に `guide?: string`。
- `service/src/prompt.ts`・`agent-live.ts`・`agent-rules.ts`・`proposals.ts`・`session.ts`・`index.ts`・`apps.ts`・`admin.ts` … つなぎ込み。
- `service/public/admin/*` … 「画面の案内」の欄。
- `service/public/mimo.v1.js`・`mimo.v1.css` … 場所の見つけ方（`locateTarget`）と案内の進め方。
- `e2e/locate.cjs`（新規）… 場所の見つけ方の確認。`e2e/walkthrough.cjs` … 案内の通しの確認。`e2e/guide-missing.sql`（新規）… 見つからない場所の手順（通しの確認だけで使う）。

---

### Task 1: デモアプリに、画面の中の操作と画面の `path` を足す

**Files:**
- Modify: `apps/shiftnote-mock/public/app.js`, `apps/shiftnote-mock/server.mjs`, `apps/shiftnote-mock/mimo-api.mjs`, `apps/shiftnote-mock/public/styles.css`
- Test: `apps/shiftnote-mock/test/mimo-api.test.mjs`

**Interfaces:**
- Produces（Task 2 の開発用データと Task 8 の通しの確認が使う画面の形）:
  - マニフェストの `version: "2026-12-17.1"`。
  - 各画面の `path`: `#dashboard`・`#attendance`・`#shifts`・`#reports`・`#employees`。
  - 勤怠: 申請の表（直前の `<p class="page-note">打刻修正の申請</p>`）。承認待ちの行の「操作」列に、`<button>承認</button>` と `<button>却下</button>`。
  - シフト: 欠員のある行の「操作」列に、`<button>候補者に連絡</button>`（その枠の `candidates` 全員に連絡）。
  - 日報: 未提出の行の「操作」列に、`<button>リマインド</button>`。
  - 従業員: 表の上に `<input type="search" aria-label="従業員を検索">`。名前で行を絞る（画面の中だけ）。
  - `POST /api/action`。本文は `{ action, ...params }` で、`store.executeAction` をそのまま呼ぶ。返事は `{ ok, message }`。画面は `/api/state` を読み直す。

- [ ] **Step 1: 失敗するテストを書く**（`test/mimo-api.test.mjs`）

  今あるテスト `manifest lists 5 pages, 6 reads and 5 actions` に足す:
  ```js
  assert.equal(m.version, "2026-12-17.1");
  assert.deepEqual(m.pages.map((p) => p.path), ["#dashboard", "#attendance", "#shifts", "#reports", "#employees"]);
  ```
  新しいテスト:
  ```js
  test("the screen's own buttons change data through /api/action", async () => {
    const r = await post("/api/action", { action: "approve_time_corrections", record_ids: ["tc1"] }); // the file's helper for an unauthenticated POST
    assert.equal(r.status, 200);
    assert.equal((await r.json()).ok, true);
    const s = await (await get("/api/state")).json();
    assert.equal(s.state.timeCorrections.find((t) => t.id === "tc1").status, "approved");
  });
  ```
  ファイルにある起動・リセットの手順に合わせる。`post`・`get` に当たるものがなければ、`fetch` で書く。

- [ ] **Step 2: 失敗を確かめる**

  Run: `npm --prefix apps/shiftnote-mock test`
  Expected: FAIL（版と `path`、`/api/action` が 404）

- [ ] **Step 3: 実装する**（Interfaces のとおり）

  - ボタンには `data-act` と引数を持たせる（例 `data-act="approve_time_corrections" data-ids="tc1"`）。押す処理は `view` に1つだけ付ける。
  - 押した後は `refresh()` する。

- [ ] **Step 4: 通ることを確かめる**

  Run: `npm test`
  Expected: すべて PASS

- [ ] **Step 5: コミット**

  ```bash
  git add apps/shiftnote-mock
  git commit -m "デモアプリ: 画面の中の操作ボタン・従業員の検索欄・画面の path を足す"
  ```

---

### Task 2: 手順の保存と、利用者に出せる手順の集まり（`GuideSet`）

**Files:**
- Create: `service/migrations/0003_guides.sql`, `service/src/guides.ts`, `service/test/guides.test.ts`
- Modify: `service/src/apps.ts`, `service/scripts/seed-dev.sql`, `service/test/apps.test.ts`

**Interfaces:**
- Produces（`service/src/guides.ts`）:
  ```ts
  export type GuideStatus = "draft" | "approved" | "broken" | "disabled";
  export type Role = "button" | "link" | "textbox" | "checkbox" | "combobox";
  export type Locator = { mark?: string; role?: Role; name?: string; near?: string; css?: string };
  export type Target = { id: string; page: string; label: string; description: string; kind: "one" | "scope"; locator: Locator };
  export type GuideStep = { page: string; target: string; say: string; advance: "click" | "next" };
  export type Guide = {
    id: string; title: string; phrases: string[]; steps: GuideStep[]; pages: string[]; related_action?: string;
    status: GuideStatus; learned_version?: string; learned_at?: number; verified_version?: string; status_at: number; updated_at: number;
  };
  export type GuideSet = { guides: Guide[]; targets: Map<string, Target> };
  export type ClientGuide = {
    id: string; title: string; point?: true;
    steps: { page: { id: string; name: string; path?: string }; target: { id: string; label: string; kind: "one" | "scope"; locator: Locator }; say: string; advance: "click" | "next" }[];
  };
  export const EMPTY_GUIDES: GuideSet;
  export async function loadGuideSet(env: Env, appId: string, m: Manifest): Promise<GuideSet>;
  export function toClientGuide(g: Guide, set: GuideSet, m: Manifest): ClientGuide;
  export function guideForAction(set: GuideSet, action: string): Guide | undefined;
  export async function recordManifestVersion(env: Env, appId: string, version: string, now: number): Promise<void>;
  ```
  - `kind: "scope"` は、同じ名前の場所が一覧の行ごとにある場合に使う。そのすべてを範囲として指し、どれを押しても次へ進む。
  - `kind: "one"` は、ちょうど1つに絞れたときだけ指す。
- 表（`0003_guides.sql`）:
  ```sql
  CREATE TABLE guide_targets (app_id TEXT NOT NULL, id TEXT NOT NULL, page TEXT NOT NULL, label TEXT NOT NULL, description TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('one','scope')), locator TEXT NOT NULL, PRIMARY KEY (app_id, id));
  CREATE TABLE guides (app_id TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL, phrases TEXT NOT NULL, steps TEXT NOT NULL, pages TEXT NOT NULL,
    related_action TEXT, status TEXT NOT NULL CHECK (status IN ('draft','approved','broken','disabled')),
    learned_version TEXT, learned_at INTEGER, verified_version TEXT, status_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (app_id, id));
  CREATE TABLE guide_misses (id INTEGER PRIMARY KEY, app_id TEXT NOT NULL, guide_id TEXT NOT NULL, step INTEGER NOT NULL,
    tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, at INTEGER NOT NULL);
  CREATE INDEX guide_misses_guide_at ON guide_misses (app_id, guide_id, at);
  ALTER TABLE apps ADD COLUMN manifest_version TEXT;
  ALTER TABLE apps ADD COLUMN manifest_seen_at INTEGER;
  ```
  `locator`・`phrases`・`steps`・`pages` は JSON の文字列で持つ。

- [ ] **Step 1: 失敗するテストを書く**（`service/test/guides.test.ts`）

  前置き: 次の3つを、テスト用の関数として用意する。
  - `put(guide)`・`putTarget(target)`: D1 に直接入れる。
  - `m(version, pages)`: `M`（`./fixtures`）の `version` と `pages` だけを差し替える。

  ```ts
  it("offers only approved guides verified on this manifest version, with every target present", async () => {
    // approved + verified "v1" (shown), draft, broken, disabled, approved but verified "v0", approved but a step's target missing
    const set = await loadGuideSet(env, "shiftnote", m("v1", allPages));
    expect(set.guides.map((g) => g.id)).toEqual(["ok"]);
  });
  it("drops guides whose pages the user cannot see", async () => {
    const set = await loadGuideSet(env, "shiftnote", m("v1", allPages.filter((p) => p.id !== "attendance")));
    expect(set.guides.map((g) => g.id)).not.toContain("ok"); // "ok" uses attendance
  });
  it("drops a guide whose step names a target on another page", async () => { /* step.page "attendance", target.page "shifts" → not offered */ });
  it("builds the widget's shape with page names and paths from the manifest", () => {
    const c = toClientGuide(g, set, manifest);
    expect(c.steps[0]).toEqual({ page: { id: "attendance", name: "勤怠", path: "#attendance" }, target: { id: "attendance.approve", label: "承認ボタン", kind: "scope", locator: { role: "button", name: "承認", near: "打刻修正" } }, say: "承認したい行の［承認］を押します", advance: "click" });
    expect(c).not.toHaveProperty("status");
  });
  it("finds the guide for an action", () => { expect(guideForAction(set, "approve_time_corrections")?.id).toBe("ok"); expect(guideForAction(set, "dismiss")).toBeUndefined(); });
  it("ignores broken JSON in a row instead of failing the turn", async () => { /* a guides row with steps "{" → not offered, no throw */ });
  ```
  `apps.test.ts` に足すテスト:
  ```ts
  it("remembers the app's manifest version when it is read", async () => {
    // cachedManifest with a fresh read of version "v7" → SELECT manifest_version FROM apps WHERE app_id = 'shiftnote' is "v7"
  });
  ```

- [ ] **Step 2: 失敗を確かめる**

  Run: `cd service && npx vitest run test/guides.test.ts test/apps.test.ts`
  Expected: FAIL（`../src/guides` がない）

- [ ] **Step 3: 実装する**

  - **表:** `0003_guides.sql` を Interfaces のとおりに作る。テストの表は、今のテストと同じ仕組み（`apply-migrations.ts`）で入る。
  - **`loadGuideSet`:**
    - その app の `guides` と `guide_targets` を読み、4つの条件で絞る（Global Constraints）。並びは `id` 順。
    - JSON が読めない行は、出さずに `console.error` だけ書く。
  - **`recordManifestVersion`:**
    - `UPDATE apps SET manifest_version = ?, manifest_seen_at = ? WHERE app_id = ? AND (manifest_version IS NOT ? )` とする。
    - `cachedManifest` が、アプリから新しく読んだときに呼ぶ。今は使っていない引数 `_env` を `env` にする。
    - 失敗しても、マニフェストはそのまま返す。
  - **`seed-dev.sql` に足す:** デモアプリの場所と手順。`ON CONFLICT DO NOTHING` で入れ、管理画面での変更を上書きしない。版はすべて `verified_version = '2026-12-17.1'`、`status = 'approved'`。

    | 手順 id | 題名 | 言い換え | related_action | 手順（page / target / say / advance） |
    |---|---|---|---|---|
    | `approve_corrections` | 打刻修正を承認する | 打刻の申請を通したい／打刻修正の承認のしかた | approve_time_corrections | attendance / `attendance.approve` / 承認したい行の［承認］を押します / click → attendance / `attendance.list` / 状態が「承認済み」になれば完了です / next |
    | `contact_candidates` | 欠員を候補者に連絡する | シフトの穴を埋めたい／欠員の連絡のしかた | contact_shift_candidates | shifts / `shifts.contact` / 欠員のある枠の［候補者に連絡］を押します / click |
    | `send_reminder` | 日報のリマインドを送る | 日報を催促したい／未提出の人に知らせたい | send_report_reminders | reports / `reports.remind` / 未提出の人の行の［リマインド］を押します / click |
    | `search_employee` | 従業員を探す | 従業員を検索したい／スタッフを見つけたい | （なし） | employees / `employees.search` / ここに名前を入れると絞り込めます / next |

    | 場所 id | page | label | kind | locator |
    |---|---|---|---|---|
    | `attendance.approve` | attendance | 承認ボタン | scope | `{"role":"button","name":"承認","near":"打刻修正"}` |
    | `attendance.list` | attendance | 申請の一覧 | one | `{"css":"#view table","near":"打刻修正"}` |
    | `shifts.contact` | shifts | 候補者に連絡ボタン | scope | `{"role":"button","name":"候補者に連絡"}` |
    | `reports.remind` | reports | リマインドボタン | scope | `{"role":"button","name":"リマインド"}` |
    | `employees.search` | employees | 従業員の検索欄 | one | `{"role":"textbox","name":"従業員を検索"}` |

- [ ] **Step 4: 通ることを確かめる**

  Run: `npm test`
  Expected: すべて PASS

- [ ] **Step 5: コミット**

  ```bash
  git add service/migrations/0003_guides.sql service/src/guides.ts service/src/apps.ts service/scripts/seed-dev.sql service/test/guides.test.ts service/test/apps.test.ts
  git commit -m "手順と場所を D1 に持ち、版・画面・状態の合うものだけを出す"
  ```

---

### Task 3: AI の道具（`start_guide`・`find_place`・`point_at`）と指示文

**Files:**
- Modify: `service/src/contract.ts`, `service/src/prompt.ts`, `service/src/agent-live.ts`, `service/src/session.ts`, `service/src/guides.ts`
- Test: `service/test/prompt.test.ts`, `service/test/agent-live.test.ts`, `service/test/guides.test.ts`

**Interfaces:**
- Consumes: Task 2 の `GuideSet`・`loadGuideSet`・`toClientGuide`・`EMPTY_GUIDES`。
- Produces:
  - `AgentEvent` に `| { type: "guide"; guide: ClientGuide }` を足す（`ClientGuide` は `guides.ts` から型として読む）。
  - `buildSystem(m: Manifest, guides?: GuideSet): string`。手順があるときだけ、節を足す。
    - 見出しは `# 画面の案内（start_guide に使う）`。
    - 各行は `- <id>: <題名>（言い換え: a、b）` の形。
    - 振る舞いの指示を加える（Step 3）。
  - `buildTools(m: Manifest, opts: { short: boolean; guides?: GuideSet }): Tool[]`。
    - 道具を足すのは、`short` でなく、手順が1つ以上あるときだけ。足す順は `start_guide`・`find_place`・`point_at`（`propose_actions` の前）。
    - `start_guide`: `{ guide_id: enum(使える手順の id) }`。
    - `find_place`: `{ query: string }`。
    - `point_at`: `{ target_id: enum(使える手順の場所の id), say?: string(maxLength 60) }`。
  - `findPlaces(query: string, set: GuideSet, m: Manifest): { target_id: string; label: string; page: string; description: string }[]`（`guides.ts`）。
    - `query` を空白・読点で語に分ける。
    - 場所の `label`・`description`・画面の名前に含まれる語の数で並べる。0 のものは出さない。最大 5 件。
  - `runLiveTurn` の ctx に `guides?: GuideSet` を足す（既定は `EMPTY_GUIDES`）。
  - `runLiveWithFallback` は、マニフェストの後に `guides(manifest)` を読み、`runLiveTurn` に渡す。読めなければ `EMPTY_GUIDES` にする。
  - `MimoSession.runTurn` は `guides: (m) => loadGuideSet(this.env, passport.app_id, m)` を渡す。

- [ ] **Step 1: 失敗するテストを書く**

  `prompt.test.ts`:
  ```ts
  it("lists offered guides by id, title and phrases only, and adds the guide tools only with guides on long calls", () => {
    const s = buildSystem(M, set);
    expect(s).toContain("# 画面の案内（start_guide に使う）");
    expect(s).toContain("- approve_corrections: 打刻修正を承認する（言い換え: 打刻の申請を通したい、打刻修正の承認のしかた）");
    expect(s).not.toContain("承認したい行の"); // no step text
    expect(buildSystem(M)).toBe(buildSystem(M, EMPTY_GUIDES)); // unchanged without guides (prompt cache)
    const names = (o: any) => buildTools(M, o).map((t) => t.name);
    expect(names({ short: false, guides: set })).toEqual([...M.reads.map((r) => r.name), "get_attention", "search_help", "start_guide", "find_place", "point_at", "propose_actions"]);
    expect(names({ short: true, guides: set })).toEqual(["get_attention", "propose_actions"]);
    expect(names({ short: false })).not.toContain("start_guide");
  });
  ```
  `agent-live.test.ts`（`turn` に `guides` を渡せるようにする）:
  ```ts
  it("start_guide sends the guide to the widget and tells the AI to stop explaining", async () => {
    const r = await turn({ kind: "user_message", text: "打刻修正はどこで承認しますか" },
      [msg([text("一緒にやりましょう。"), use("g1", "start_guide", { guide_id: "approve_corrections" })], "tool_use"), msg([], "end_turn")], { guides: set });
    expect(r.events.find((e) => e.type === "guide")).toMatchObject({ guide: { id: "approve_corrections", steps: [{ say: "承認したい行の［承認］を押します" }] } });
    expect(JSON.stringify(r.calls[1].messages.at(-1))).toContain("案内を始めました");
  });
  it("refuses an unknown guide or a target outside the offered guides", async () => { /* start_guide "nope" → tool_result is_error; point_at "x.y" → is_error; no guide event */ });
  it("point_at sends a one-step guide marked point; find_place returns matching places", async () => {
    // find_place { query: "承認" } → result JSON contains target_id "attendance.approve"
    // point_at { target_id: "employees.search", say: "ここで探せます" } → event guide { point: true, steps: [{ say: "ここで探せます", advance: "next" }] }
  });
  ```
  `guides.test.ts`: `findPlaces("従業員 検索", set, manifest)[0].target_id === "employees.search"`、`findPlaces("天気", ...)` は `[]`。

- [ ] **Step 2: 失敗を確かめる**

  Run: `cd service && npx vitest run test/prompt.test.ts test/agent-live.test.ts test/guides.test.ts`
  Expected: FAIL

- [ ] **Step 3: 実装する**

  - **指示文:** 手順があるときの節に、次の4行を入れる（設計書 8.2 から）。
    - 「画面のどこを操作すればよいか迷いそうな質問で、合う手順があれば、短い一言（「一緒にやりましょう」程度）と start_guide で応える。案内を始めたら、手順をことばで繰り返さない。」
    - 「文で答えれば足りる質問（用語の意味、数字の確認、1つの操作で済むもの）には案内を出さない。」
    - 「合う手順がなければ文で答える。関係する場所があれば find_place で探し、見つかれば point_at で一か所だけ指してよい。」
    - 「「やり方を知りたい」は案内、「やってほしい」は propose_actions のボタン。」
  - **道具の結果:**
    - `start_guide`: guide イベントを送り、「案内を始めました（<題名>）。手順は画面の上で進むので、続けて説明しないでください。」と返す。
    - `point_at`: `ClientGuide` を1手順で作って送る。形は `{ id: "", title: <label>, point: true, steps: [{ page, target, say: say ?? label, advance: "next" }] }`。「<label>を指しました。」と返す。
    - `find_place`: `findPlaces` の結果を JSON で返す。0 件なら「見つかりませんでした。」と返す。
    - 範囲の外の id は `isError` で返す。
  - **`say` イベント:** guide の送り出しは `say(...)` を通す（`emitted` を立て、`text` と同じ扱いにする）。

- [ ] **Step 4: 通ることを確かめる**

  Run: `npm test`
  Expected: すべて PASS

- [ ] **Step 5: コミット**

  ```bash
  git add service/src/contract.ts service/src/prompt.ts service/src/agent-live.ts service/src/session.ts service/src/guides.ts service/test/prompt.test.ts service/test/agent-live.test.ts service/test/guides.test.ts
  git commit -m "AI の道具 start_guide・find_place・point_at と、指示文の手順の一覧"
  ```

---

### Task 4: カードの「自分で操作する」と、AI なしの動きでの案内

**Files:**
- Modify: `service/src/contract.ts`, `service/src/proposals.ts`, `service/src/agent-live.ts`, `service/src/agent-rules.ts`, `service/src/session.ts`, `service/src/guides.ts`
- Test: `service/test/proposals.test.ts`, `service/test/agent-rules.test.ts`, `service/test/session.test.ts`, `service/test/guides.test.ts`

**Interfaces:**
- Consumes: Task 2 の `guideForAction`・`toClientGuide`。Task 3 の guide イベント。
- Produces:
  - `ProposalOption.guide?: string`（手順の id）。
  - `registerProposals` の `opts` に `guideFor?: (action: string) => string | undefined` を足す。
    - 選択肢が 3 つ未満で、操作の選択肢のどれかに手順があれば、選択肢の最後に `{ label: "自分で操作する", action: "guide", guide: <id> }` を足す。
    - 手順を探す選択肢は、`open_page`・`dismiss` 以外。
  - `toClient` は `guide` の id を出さない。`action: "guide"` はそのまま出す。
  - `matchGuide(text: string, set: GuideSet): Guide | undefined`（`guides.ts`）。照らし合わせ方は Step 3。
  - `runRulesTurn` の ctx に `guides?: () => Promise<GuideSet>` を足す。
    - `user_message` で手順が合えば、「一緒にやりましょう。「<題名>」をご案内します。」と言い、guide イベントを送る。これは `reason` が `no_ai`・`budget`・`error` のどれでも同じ。
    - 合わなければ、今の文のまま。
    - `toProposal` から作るカードにも `guideFor` を渡す。
  - `/v1/choose` で `action === "guide"` の選択肢を押したときの返事: `{ ok: true, kind: "guide", guide: ClientGuide, open: true, ... }`。
    - カードは閉じない。アプリは呼ばない。記録（`proposal_log`）もしない。
    - 手順がいまの `GuideSet` にない場合（版が変わった、止められた、など）は、`{ ok: false, kind: "guide", message: "この案内は今は使えません。", open: true }` を返す。

- [ ] **Step 1: 失敗するテストを書く**

  `proposals.test.ts`:
  ```ts
  it("adds 「自分で操作する」 when a guide covers one of the actions and there is room", () => {
    const guideFor = (a: string) => (a === "send_report_reminders" ? "send_reminder" : undefined);
    const { cards: [c] } = registerProposals(store, okList, 1, { guideFor }); // 2 options
    expect(c.options.at(-1)).toEqual({ id: "p1o3", label: "自分で操作する", action: "guide" });
    expect(store.proposals.get("p1")!.options.at(-1)!.guide).toBe("send_reminder");
    const full = registerProposals(store, [{ ...okList[0], title: "三択", options: [...okList[0].options, { label: "見送る", action: "dismiss" }] }], 2, { guideFor });
    expect(full.cards[0].options).toHaveLength(3); // no room
  });
  ```
  `guides.test.ts`（照らし合わせ）:
  ```ts
  it("matches a question to a guide by its title or phrases", () => {
    expect(matchGuide("打刻修正はどうやって承認しますか？", set)?.id).toBe("approve_corrections");
    expect(matchGuide("日報のリマインドを送りたい", set)?.id).toBe("send_reminder");
    expect(matchGuide("スタッフを見つけたい", set)?.id).toBe("search_employee");
    expect(matchGuide("今日の天気は？", set)).toBeUndefined();
    expect(matchGuide("承認", set)).toBeUndefined(); // too little to go on
  });
  ```
  `agent-rules.test.ts`:
  - 質問が合えば、文「一緒にやりましょう。「打刻修正を承認する」をご案内します。」と guide イベントが出る。
  - 上限に達したとき（`reason: "budget"`）も同じ。
  - 合わなければ、今の文のまま。
  - ログインのカード（`rep` の項目）に「自分で操作する」が付く。

  `session.test.ts`:
  ```ts
  it("the guide option starts the guide without calling the app and keeps the card", async () => { /* seed guide + target for the test's manifest version; login; choose p1o<n> → kind "guide", guide.id, open true; actionCalls empty */ });
  it("guide option after a version change says it cannot be used now", async () => { /* same, then manifest.version changes (the test's `manifest` variable) and the manifest cache is dropped (forgetManifest) → ok false, message "この案内は今は使えません。", open true */ });
  ```

- [ ] **Step 2: 失敗を確かめる**

  Run: `cd service && npx vitest run test/proposals.test.ts test/guides.test.ts test/agent-rules.test.ts test/session.test.ts`
  Expected: FAIL

- [ ] **Step 3: 実装する**

  `matchGuide` の照らし合わせ方（題名と言い換えのどれか1つが合えばよい）:
  1. 文から、漢字・カタカナ・英数字の続き（ひらがなと記号で区切る）を取り出す。続きごとに、2文字ずつの組み（1文字だけの続きはその1文字）を作る。
  2. 題名・言い換えの組みのうち、質問の組みに含まれる割合を求める。
  3. 割合が 0.8 以上で、組みが 2 つ以上あるものを「合う」とする。
  4. 合うものの中で、割合が最も高い手順を返す。同じ割合なら `id` 順で先のもの。

  この照らし合わせは、AI なしで動くとき（月の上限に達した・キーがない）だけに使う。ひらがなだけの質問や、言い回しが大きく違う質問には合わないことがある。AI につながっているときは AI が意味を読んで選ぶので、影響しない（利用者の確認、2026-12-17）。

  - **カード:** `agent-live.ts` と `agent-rules.ts` は、`registerProposals` に `guideFor: (a) => guideForAction(set, a)?.id` を渡す。
  - **`/v1/choose`:** `MimoSession.choose` は、`guide` の選択肢のとき `cachedManifest` → `loadGuideSet` で、いまの `GuideSet` を作る。

- [ ] **Step 4: 通ることを確かめる**

  Run: `npm test`
  Expected: すべて PASS

- [ ] **Step 5: コミット**

  ```bash
  git add service/src service/test
  git commit -m "カードに「自分で操作する」を足し、AI なしでも題名・言い換えで案内を始める"
  ```

---

### Task 5: 見つからなかった知らせと、自動の「要確認」

**Files:**
- Modify: `service/src/guides.ts`, `service/src/index.ts`
- Test: `service/test/guides.test.ts`, `service/test/index.test.ts`

**Interfaces:**
- Consumes: Task 2 の表。
- Produces:
  - `POST /v1/guide-miss`（通行証が必要）。
    - 本文は `{ guide_id: string(1〜100), step: integer(0〜49) }`。返事は `202 { ok: true }`。
    - 形が違えば 400。その app に手順がなければ 404。`step` が手順の数以上なら 400。
  - `recordMiss(env: Env, p: Passport, guideId: string, step: number, now: number): Promise<"ok" | "unknown" | "bad_step">`（`guides.ts`）。
    - 記録した後、`status = 'approved'` の手順だけを確かめる。
    - 24 時間以内かつ `at > status_at` の知らせが 3 件以上で、`tenant_id` が 2 種類以上なら、`status = 'broken'`・`status_at = now` にする。
  - 毎日の掃除（`scheduled`）で、30 日より古い `guide_misses` を消す。

- [ ] **Step 1: 失敗するテストを書く**（`guides.test.ts`）

  ```ts
  it("one tenant alone never breaks a guide", async () => { /* 5 misses from tenant t1 → status stays approved */ });
  it("3 misses in a day from 2 tenants break it; misses before a re-approval do not count", async () => {
    /* t1, t1, t2 → broken; set status approved with status_at = now (as the admin does) → one more miss from t3 → still approved */
  });
  it("misses older than a day do not count", async () => { /* 2 at now-25h + 1 now from 2 tenants → approved */ });
  ```
  `index.test.ts`:
  - 通行証なしは 401。
  - 形の違う本文は 400。
  - 知らない手順は 404。
  - 正しい知らせは 202 で、D1 に1行入る。その行の列は `app_id, guide_id, step, tenant_id, user_id, at` だけ。
  - 掃除のテスト: 今ある cron のテストに、31 日前の知らせが消えることを足す。

- [ ] **Step 2: 失敗を確かめる**

  Run: `cd service && npx vitest run test/guides.test.ts test/index.test.ts`
  Expected: FAIL

- [ ] **Step 3: 実装する**（Interfaces のとおり。ルートは `/v1/state` と同じく、`authenticate` を通す）

- [ ] **Step 4: 通ることを確かめる**

  Run: `npm test`
  Expected: すべて PASS

- [ ] **Step 5: コミット**

  ```bash
  git add service/src/guides.ts service/src/index.ts service/test/guides.test.ts service/test/index.test.ts
  git commit -m "見つからなかった知らせを数え、2社以上で続いた手順を自動で要確認にする"
  ```

---

### Task 6: 管理画面の「画面の案内」

**Files:**
- Modify: `service/src/admin.ts`, `service/src/guides.ts`, `service/public/admin/index.html`, `service/public/admin/admin.js`, `service/public/admin/admin.css`
- Create: `e2e/guide-missing.sql`
- Test: `service/test/admin.test.ts`, `e2e/walkthrough.cjs`

**Interfaces:**
- Consumes: Task 2 の表と型。Task 5 の `guide_misses`。
- Produces（すべて `ADMIN_TOKEN` が必要。今の `/v1/admin/ai` と同じ認可）:
  - **`GET /v1/admin/guides?app=<app_id>`**
    - 返事の形: `{ apps: { app_id, manifest_version }[], app: string, current_version: string | null, stale: number, guides: GuideRow[] }`。
    - `GuideRow`: `{ id, title, status, steps: number, learned_version, learned_at, verified_version, misses: number }`。
    - `misses` は 30 日分。`stale` は、`approved` のうち `verified_version !== current_version` のものの数。
    - `app` を省くと、`apps` の最初のものを使う。
  - **`GET /v1/admin/guides/<app>/<id>`**
    - 返事の形: `{ ...GuideRow, phrases, related_action, steps: { page, page_name?, target: { id, label, description, kind }, say, advance, misses }[] }`。
    - `page_name` は、その app の最新のマニフェストを持っていないので省いてよい（`page` の id を出す）。
  - **`PATCH /v1/admin/guides/<app>/<id>`**
    - 本文: `{ status?: "approved" | "disabled"; title?: string; phrases?: string[]; says?: string[] }`。
    - 上限は Global Constraints のとおり。`says` の数は、手順の数と同じにする。
    - 状態を変えたら `status_at = now`。どの変更でも `updated_at = now`。
    - 返事は詳細と同じ形。不正なら 400 `{ error }`。なければ 404。
  - 管理画面の欄は、`<section id="guides">` の中に置く。
    - アプリを選ぶ `<select id="guide-app">`。
    - 一覧 `<tbody id="guide-list">`。題名・状態・手順の数・確かめた版・見つからなかった回数を出す。
    - 版が変わって止まっている手順の数 `<p id="guide-stale">`。
    - 詳細 `<div id="guide-detail">`。題名と言い換えの入力、手順ごとの吹き出しの入力、［使う］［使わない］［保存］。
    - 状態の表示: 下書き／使用中／要確認／使わない。版が合わない使用中のものは「使用中（版が変わったため停止中）」。

- [ ] **Step 1: 失敗するテストを書く**

  `admin.test.ts`:
  - トークンなしは 401。
  - 一覧の形と `stale` の数。
  - 詳細に手順と場所の名前が出る。
  - PATCH で `say` と題名が変わり、`status_at` が進む。
  - 長すぎる `say`・数の合わない `says`・`status: "broken"` は 400。
  - 他の app の手順は 404。

  `e2e/guide-missing.sql` を作る（e2e の起動 `boot` で `seed-dev.sql` の後に流す。Task 8 も使う）:
  - 場所 `employees.missing`: employees / ありもしない場所 / one / `{"role":"button","name":"存在しないボタン"}`。
  - 手順 `missing_place`: 題名「見つからない場所の案内」、言い換え「架空の機能を試したい」、手順は employees / `employees.missing` / 「ここを押します」 / click、`approved`、版 `2026-12-17.1`。

  `e2e/walkthrough.cjs` の一番最後（`pageErrors` の確かめの直前）に足す:
  ```js
  await check("19. 管理画面で手順の一覧を見て、一言を直して使わないにでき、開き直しても残る", async () => {
    // open /admin/, log in with e2e-admin-token, #guide-list shows 「打刻修正を承認する」 with 使用中,
    // open 「見つからない場所の案内」 (from e2e/guide-missing.sql), change its first say to 「ここを押します（直しました）」, press 保存, press 使わない,
    // reload, log in again: the row shows 使わない and the detail shows the new say
  });
  ```

- [ ] **Step 2: 失敗を確かめる**

  Run: `cd service && npx vitest run test/admin.test.ts`
  Expected: FAIL

  Run: `npm run e2e`
  Expected: 19 が FAIL

- [ ] **Step 3: 実装する**（Interfaces のとおり。読み書きの関数は `guides.ts` に置き、`admin.ts` はルートと検証だけにする）

- [ ] **Step 4: 通ることを確かめる**

  Run: `npm test`
  Expected: すべて PASS

  Run: `npm run e2e`
  Expected: すべて通る

- [ ] **Step 5: コミット**

  ```bash
  git add service/src/admin.ts service/src/guides.ts service/public/admin service/test/admin.test.ts e2e
  git commit -m "管理画面: 画面の案内の一覧・詳細・一言の修正・使う／使わない"
  ```

---

### Task 7: ウィジェットの場所の見つけ方（`locateTarget`）

**Files:**
- Modify: `service/public/mimo.v1.js`, `package.json`（リポジトリの根）
- Create: `e2e/locate.cjs`

**Interfaces:**
- Produces（`mimo.v1.js` の中。`// <mimo-locate>` と `// </mimo-locate>` の行で囲む。囲んだ部分だけを取り出して動くようにし、外の変数を使わない）:
  - `function locateTarget(target, doc = document): Element[]`。`target` は `ClientGuide` の `target`（`{ id, kind, locator }`）。
  - 返すもの: `kind: "one"` なら、ちょうど1つに絞れたときの `[el]`、それ以外は `[]`。`kind: "scope"` なら、当てはまるすべて（1つ以上）、なければ `[]`。
- 見つけ方（この順に試す。最初に1つ以上見つかった段で決める）:
  1. **目印:** `[data-mimo-target="<target.id>"]`。`locator.mark` があれば、その値で探す。
  2. **役割と名前:** `locator.role` と `locator.name` が両方あるとき。
     - 役割: `button`（`button`、`input[type=button|submit]`、`[role=button]`）、`link`（`a[href]`、`[role=link]`）、`textbox`（`input` の text・search・email・tel・number・password、`textarea`、`[role=textbox]`、`[role=searchbox]`）、`checkbox`、`combobox`（`select`、`[role=combobox]`）。
     - 名前（前後と中の空白を詰めて比べる）: `aria-label` → `aria-labelledby` の文 → 入力欄では `<label for>` か包む `<label>` の文、なければ `placeholder` → それ以外は `textContent`。
     - まず名前がちょうど同じものを探す。0 件なら、名前を含むものを探す。
     - `locator.near` があれば、さらに絞る。残すのは、手がかりの文を含むものが近くにある候補。
       - (a) 候補が表のセルにあり、その列の見出し（`th`）が手がかりを含む。
       - (b) 候補から 6 段まで上の要素について、その要素自身と、前にある兄弟の中に、手がかりを含む見出し（`h1`〜`h4`、`caption`、`legend`、`.page-note`、`th`）がある。
  3. **CSS:** `locator.css`。`near` があれば、2 と同じ (b) で絞る。
- 見えるもの: 大きさが 0 でなく、`display:none`・`visibility:hidden` でないもの。ミモ自身の部品（`.agent-layer` の中）は除く。

- [ ] **Step 1: 失敗する確かめを書く**（`e2e/locate.cjs`）

  作り:
  1. `mimo.v1.js` から2つの印の間を取り出す。
  2. `chromium` の `page.setContent(fixture)` の後に `page.addScriptTag({ content })` で入れる。
  3. `page.evaluate` で `locateTarget` を呼ぶ。
  4. 確かめの書き方は `walkthrough.cjs` と同じ `check` と `expect` にする。

  確かめること（それぞれ小さな HTML を用意する）:
  - 目印が最優先: 「承認」ボタン2つのうち、`data-mimo-target="t1"` の方が返る。
  - 名前がちょうど同じものを先に選ぶ: 「承認」と「承認済み一覧」があるとき、「承認」だけが返る。
  - 手がかりで表を絞る:
    - 「打刻修正の申請」の表と「有給の申請」の表に、それぞれ「承認」ボタンが2つある。
    - `near: "打刻修正"` の範囲（`scope`）は、前の表の2つだけを返す。
    - `kind: "one"` なら `[]` を返す（決めつけない）。
  - 入力欄を名前で見つける: `aria-label` でも、`<label for>` でも見つかる。
  - CSS で見つける: 役割と名前がない場所を CSS で見つける。
  - 見えないものは数えない:
    - `display:none` のボタンは数えない。
    - `.agent-layer` の中のボタンは数えない。
  - 当てはまるものがない範囲（`scope`）は `[]` を返す。

  `package.json` の `e2e` を `node e2e/locate.cjs && node e2e/walkthrough.cjs` にする。

- [ ] **Step 2: 失敗を確かめる**

  Run: `node e2e/locate.cjs`
  Expected: FAIL（印が見つからない、または `locateTarget` がない）

- [ ] **Step 3: 実装する**（Interfaces のとおり）

- [ ] **Step 4: 通ることを確かめる**

  Run: `npm run e2e`
  Expected: 場所の確かめも通しの確認も、すべて通る

- [ ] **Step 5: コミット**

  ```bash
  git add service/public/mimo.v1.js e2e/locate.cjs package.json apps/shiftnote-mock/public/index.html
  git commit -m "ウィジェット: 目印・役割と名前・手がかり・CSS の順で場所を見つける"
  ```
  `index.html` は、e2e がウィジェットの integrity を書き換えたもの。

---

### Task 8: ウィジェットで案内を進める

**Files:**
- Modify: `service/public/mimo.v1.js`, `service/public/mimo.v1.css`
- Test: `e2e/walkthrough.cjs`

**Interfaces:**
- Consumes:
  - Task 3 の guide イベント（`ClientGuide`。`point: true` なら一か所を指すだけ）。
  - Task 4 の `/v1/choose` の `kind: "guide"`。
  - Task 5 の `POST /v1/guide-miss`。
  - Task 7 の `locateTarget`。
- Produces（ウィジェットの中）:
  - `runGuide(guide)`。この間は `mode = "guide"`。
  - 部品:
    - `.agent-spot`: 光らせる枠。周りを暗くする。`pointer-events: none`。
    - `.agent-guide`: 吹き出し。文 `.agent-guide-say`、ボタン `.agent-guide-next`（次へ・閉じる）、`.agent-guide-stop`（やめる）、`.agent-guide-resume`（続ける）。
- 動き（設計書 8.3）:
  1. 始めるときは、パネルを閉じる。案内の一言はログにも `addMsg(say, "guide")` で残す。
     - ストリームで届いた guide は、そのきっかけが終わってから始める。
     - カードの「自分で操作する」は、押してすぐ始める。
  2. 手順の画面にいるかどうかを確かめる。
     - `page.path` があれば `location` の hash・path と比べる。サービスの `pathCovers` と同じ決まりで、`#` で始まる path は hash と比べる。
     - `path` がなければ、表示中の画面の名前（`data-mimo-page`）と `page.name` を比べる。
     - 画面が違えば、`mimo:navigate-request`（`{ page: page.id }`）を出し、最大 5 秒待つ。
  3. `locateTarget` を 200ms ごとに試し、最大 4 秒待つ。
     - 見つかったら、見える位置へスクロールし（`block: "center"`）、`.agent-spot` を当てる。範囲（`scope`）なら、すべての外枠を囲む。
     - キャラクターをその横へ `place()` で動かし、`point` を流して、吹き出しに `say` を出す。
  4. `advance: "click"` の手順は、光らせた要素（範囲ならそのどれか）が押されたら 300ms 後に次へ進む。押した判定は `document` の capture で取る。押す操作はそのままアプリに届く。
     `advance: "next"` の手順は、［次へ］で進む。
  5. 最後の手順が終わったら、吹き出しに「できました」を 1.5 秒出してから `goHome()` で隅へ戻る。
     - `point: true` の案内は、［次へ］の代わりに［閉じる］を出し、押したら戻る。
  6. ［やめる］はいつも出す。押したら枠を消して隅へ戻る。案内中にキャラクターを押した場合も、案内をやめてパネルを開く。
  7. 案内の間は 500ms ごとに、手順の画面にいるかを確かめる。
     - ウィジェットが自分で画面移動を頼んだのでないのに画面が違えば、一時停止する。
     - 一時停止中は、枠を消して「画面が移りました。案内を続けますか？」と［続ける］［やめる］を出す。
     - ［続ける］で 2 からやり直す。
  8. 4 秒で見つからなければ、吹き出しに `say` と「この画面では場所を示せませんでした」を出す。
     - 案内には［次へ］［やめる］を出す。
     - `POST /v1/guide-miss` に `{ guide_id, step }` を1回だけ送る。`point` のときは送らない。
  9. 窓の大きさを変えたとき・スクロールのとき（`requestAnimationFrame` でまとめる）は、枠とキャラクターの位置を合わせ直す。
     動きを減らす設定では、`place(..., false)` で動きなしにする。

- [ ] **Step 1: 失敗する通しの確認を書く**

  `walkthrough.cjs` に足す確かめ（check 6 の後に 16、check 15 と check 19 の間に 17・18・20）。`missing_place` は Task 6 の `e2e/guide-missing.sql` にある:
  ```js
  await check("16. 欠員のカードの「自分で操作する」で、シフト画面の［候補者に連絡］が光り、やめると隅へ戻ってカードは残る", async () => {
    // the 遅番 card has a 「自分で操作する」 button; press it → .agent-panel.open disappears, location.hash === "#shifts",
    // .agent-spot visible and its rect overlaps the 候補者に連絡 button's rect, .agent-guide-say has 「候補者に連絡」;
    // press .agent-guide-stop → .agent-spot hidden; click .agent-char → the same 遅番 card is shown
  });
  await check("17. 質問から案内が始まり、光った［承認］を押すと次へ、［次へ］で「できました」と隅へ戻る。スクロールしても枠がついてくる", async () => {
    // fill 「打刻修正はどうやって承認しますか？」, send → guide starts after the reply; hash "#attendance";
    // window.scrollBy(0, 40) → spot rect matches the union of the 承認 buttons within 2px;
    // click the first 承認 button in the table → say becomes 「状態が「承認済み」になれば完了です」; that row shows 承認済み;
    // press .agent-guide-next → 「できました」, then the character is back home and .agent-spot hidden; log contains 「承認したい行の［承認］を押します」
  });
  await check("18. 案内の途中で別の画面へ移ると一時停止し、［続ける］で戻る", async () => {
    // ask 「日報のリマインドを送りたい」 → guide on #reports; click the sidebar link to 従業員 → 「画面が移りました。案内を続けますか？」;
    // press .agent-guide-resume → hash "#reports", spot visible; press やめる
  });
  await check("20. 場所が見つからないと文だけを出し、手順の id と番号だけを知らせる", async () => {
    // ask 「架空の機能を試したい」 → within 8 s .agent-guide-say contains 「この画面では場所を示せませんでした」;
    // exactly one request to /v1/guide-miss with body {"guide_id":"missing_place","step":0}; press やめる
  });
  ```
  - `page.on("request")` で `/v1/guide-miss` の本文を集める。
  - check 19（Task 6）は最後のまま。19 で `missing_place` を使わないにするため、20 より後に置く。

- [ ] **Step 2: 失敗を確かめる**

  Run: `npm run e2e`
  Expected: 16 が FAIL（「自分で操作する」を押しても案内が始まらない）

- [ ] **Step 3: 実装する**（Interfaces のとおり）

  CSS:
  - `.agent-spot`: `position: fixed; border-radius: 8px; box-shadow: 0 0 0 4px var(--agent-accent), 0 0 0 9999px rgba(15, 20, 35, .28); pointer-events: none;`。動きを減らす設定では、光の動きを付けない。
  - `.agent-guide`: 今の吹き出し（`.agent-peek`）に合わせた見た目にする。ボタンを押せるよう `pointer-events: auto` にする。

- [ ] **Step 4: 通ることを確かめる**

  Run: `npm run e2e`
  Expected: すべて通る

  Run: `npm test`
  Expected: すべて PASS

- [ ] **Step 5: コミット**

  ```bash
  git add service/public/mimo.v1.js service/public/mimo.v1.css e2e apps/shiftnote-mock/public/index.html
  git commit -m "ウィジェット: 手順にそって画面を移り、場所を光らせて付き添う"
  ```

---

## 仕上げ

- [ ] `README.md` に、次の2つを書いた節「### 画面の案内」を足す。
  - しくみ（手順は D1、使用中で版が合うものだけ、AI の3つの道具、AI なしでも題名・言い換えで始まる、見つからなかった知らせ）。
  - アプリ側の手間（設計書 12 章: 各画面の `path`、任意の `data-mimo-target`）。
- [ ] 本番の D1 に新しい表を入れるときのコマンドを、README の管理画面の節に1行足す。`npx wrangler d1 migrations apply DB --remote` は今の文のまま使える。本番への適用は、利用者の確認を取ってから行う。
- [ ] `npm test` と `npm run e2e` が通ることを確かめて、ブランチ `claude/bold-newton-m8onav` に push する。
