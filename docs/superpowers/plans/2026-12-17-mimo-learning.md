# ミモ 使い方の学習 実装計画

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** ミモのサービスが、学習用アカウントでアプリを開いて画面を見て、案内の「場所」と「手順」を高性能な AI に下書きさせ、実際の画面で確かめてから保存する。管理画面から動かせ、アプリの版が変わったら自動で学び直す。

**Architecture:**
- **学習の進め方:** 1つの学習（run）を、段に分けて進める。段は「画面を1つ見る」「下書きを作る」「確かめる」「保存する」。進み具合は D1 の `learn_runs.state` に残すので、途中で止まっても次の段から続けられる。
  - 段を進めるのは、アプリごとに1つの Durable Object `Learner`（アラームで次の段へ）。同じアプリの学習は同時に1つだけになる。
- **ブラウザ:** Cloudflare のブラウザ機能（Browser Run）を `@cloudflare/playwright` で動かす。ブラウザを触る部分は `LearnPort` という小さな窓口にまとめる。テストでは偽の窓口を使い、本物は通しの確認（e2e、手元の Chrome）で確かめる。
- **守り:** 段ごとに、ブラウザでログインした直後にアプリの `/mimo/token` から通行証をもらい、署名と `tenant_id`・`user_id` が登録した学習用アカウントと同じかを確かめる。違えば、何も読まず、AI に何も送らずに学習を止める。
- **場所の確かめ:** 利用時のウィジェットと同じ `locateTarget`（`mimo.v1.js` の `<mimo-locate>` の部分）を、学習用ブラウザの中で動かす。見つけ方は1か所だけに保つ。
- **AI:** 下書きは道具 `save_draft` の引数として受け取り、形と参照を確かめる。画面写真は既存の `Driver` に画像を渡す口を足して送る。

**Tech Stack:** Cloudflare Workers（TypeScript）・Durable Objects・D1・Browser Run（`@cloudflare/playwright`）。テストは `vitest` ＋ `@cloudflare/vitest-plugin`（`service/test/`）。デモアプリは Node.js（`node:test`）。通しの確認は Playwright（`e2e/`、AI は決まった下書きを返す偽物、費用なし）。

**Spec:** `docs/superpowers/specs/2026-12-17-mimo-screen-guide-design.md`（9章、10章のうち学習の部分、11章のログインと学習用アカウント、13章の学習）

**範囲:**
- 設計書を3つに分けた計画の3つ目（最後）。
- Mobital（`daichi763/MBsaas`）には触らない。Mobital での学習の始め方は README に書くところまで。
- 本番の D1 への反映、本番への公開、実際の AI での費用の測定は、利用者の確認を取ってから行う（仕上げの節）。

## Global Constraints

- 学習で AI に送るのは、学習用アカウントで見た画面の「押せる場所の一覧」と「画面写真」、それにマニフェスト（説明・画面・用語・操作）とヘルプ記事だけ。
  - 一覧に入れるのは、場所の種類・名前（表示の文字やラベル）・近くの見出しや列名・目印・位置だけ。入力欄の中身や表のセルの文字は入れない。
- 学習用アカウントの確かめ: ブラウザでログインしたら、何かを読む前に通行証をもらい、署名を確かめ、`app_id`・`tenant_id`・`user_id` が登録と同じでなければ、その場で学習を止める（状態 `failed`、文「学習用アカウントではありません。学習を止めました。」）。この確かめは、ブラウザを開く段のたびに行う。
- 学習用ブラウザが押すのは、ログインの送信ボタンだけ。ほかのボタンは押さない（画面の移動はアドレスを開いて行う）。
- ログイン画面の URL は、アプリの登録（`apps.base_url`）と同じオリジンでなければ登録できない（ログイン情報を別のサイトへ送らないため）。
- ログイン情報は、サービスの秘密の値 `LEARN_LOGIN_<APP>`（`<APP>` は app_id を大文字にし、英数字以外を `_` にしたもの）に JSON `{"id":"…","password":"…"}` で入れる。管理画面からは入れられず、「設定済み／未設定」だけを出す。読めるのは `LEARN_LOGIN_` で始まる名前だけ。
- 学習で作った手順は `draft`（下書き）として保存し、人が管理画面で「使う」を押すまで利用者に出さない。例外は、すでに `approved`（使用中）の手順が新しい版で再生して通ったときだけ（人の確認なしで使い続ける）。
- 人が `disabled`（使わない）にした手順は、学び直しで復活させず、内容も書き換えない。
- 確かめられなかった手順（`verified_version` が空）は、管理画面で「使う」にできない（文「確かめられていない手順は使えません。」）。
- 自動の学び直しは、同じアプリの同じ版について1回だけ。学習用アカウントが登録されていないアプリでは動かない。
- 学習の費用はアプリごとに `learn_runs.cost_yen` に記録し、会社ごとの上限（`usage_ledger`）には入れない。アプリごとの月の上限は既定 3,000 円。上限に達したら、自動の学び直しは始めない・途中で止める（文「今月の学習の上限に達しました。」）。ボタンからの学習は上限を超えても動く。
- 学習に使う AI の既定: 選んでいる提供元の一番高性能なモデル（Claude なら `claude-opus-5-5`、OpenAI なら `gpt-6.2-sol`）。管理画面で、学習用に別のモデルを選べる（小さいモデル（`short: true`）は選べない）。
- 下書きの決まり: 手順は1回の学習で 10 件まで。各手順の段は 8 つまで。場所は 40 件まで。id は `^[a-z0-9][a-z0-9_.-]{0,59}$`。題名は 40 文字まで、言い換えは 10 個まで・それぞれ 40 文字まで、吹き出しの一言は 60 文字まで（Plan 2 の `GUIDE_LIMITS` と同じ）。
- 画面写真は学習用アカウントのものだけ。JPEG（品質 60、横 1280px、縦は最大 2400px）で、アプリと画面ごとに最新の1枚だけを D1 に置く。
- 利用者に見せる文（そのまま使う）:
  - 「学習用アカウントではありません。学習を止めました。」
  - 「今月の学習の上限に達しました。」
  - 「学習用アカウントが登録されていません。」
  - 「ログインできませんでした。」
  - 「ブラウザ機能を使えませんでした。」
  - 「AI のキーが設定されていません。」
  - 「学習はすでに動いています。」
  - 「確かめられていない手順は使えません。」
  - 管理画面のボタン「学習する」
- コミットのメッセージの最後に次の2行を付ける:
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`
  `Claude-Session: https://claude.ai/code/session_01SLz7xZYtPhLpJQ8sBaCTyX`

## Review Focus

1. **ログインした先が学習用アカウントではない**（ログイン情報の取り違え、アプリ側の不具合で別の会社に入った）→ 画面を1つも読まず、AI を1回も呼ばずに、`failed` と「学習用アカウントではありません。学習を止めました。」。2段目以降で入れ替わった場合も同じ。Task 5 のテスト `stops at once when the account is not the learning account` と `checks the account again in a later stage` で確かめる。
2. **学習の途中で Worker が止まる・ブラウザが落ちる**（アラームの途中の例外）→ 同じ段を最大3回までやり直し、それまでに終わった段は繰り返さない（画面写真を撮り直さない、AI を呼び直さない）。3回だめなら `failed`。Task 5 のテスト `resumes from the stage it stopped at` で確かめる。
3. **使用中の手順が、新しい版の画面で通らない** → `broken` にして利用者に出さない。同じ id の下書きが新しい版で通るなら、その内容を `draft` として置く（使うかは人が決める）。古い見つけ方では通らないが、下書きの同じ id の場所で通るなら、場所の見つけ方だけを新しくして `approved` のまま使い続ける。Task 4 のテストで確かめる。
4. **アプリの版が変わった直後の利用**（学び直しが終わるまでの数分）→ 学び直しは1回だけ予約され、その間に届いた「見つからなかった」は `broken` の数に入れない（古い版で確かめた手順が出ていた可能性があるため。Plan 2 のレビューの残り）。Task 2 のテストで確かめる。
5. **AI の下書きが壊れている**（JSON の形が違う、存在しない画面や場所を指す、題名が長すぎる、`related_action` がない操作）→ 1回だけ、まちがいを伝えて出し直させる。それでもだめなら、その学習は `failed`。部分的に正しい下書きを、確かめずに保存することはしない。Task 3 のテストで確かめる。

---

## ファイルの構成

- `apps/shiftnote-mock/` … ログイン画面（`public/login.html`）と `POST /api/login`。学習用アカウントでログインすると、`/mimo/token` がその会社・利用者の通行証を出す。`/mimo/*` は学習用の会社も受け付ける。
- `service/migrations/0004_learning.sql` … `learn_accounts`・`learn_runs`・`learn_shots`。`guides.note`・`guide_targets.box` の列。
- `service/src/learn-store.ts`（新規）… 学習用アカウント・学習の記録・画面写真の読み書き、ログイン情報の読み出し、学習の予約。
- `service/src/scan-page.js`（新規）… ブラウザの中で動かす、押せる場所の一覧を作る関数（素の JavaScript。サービスと e2e の両方から使う）。
- `service/src/learn-draft.ts`（新規）… AI に渡す文と画像の組み立て、`save_draft` の道具、下書きの確かめ（`validateDraft`）、偽の下書き。
- `service/src/learn-merge.ts`（新規）… どの手順を確かめるかの一覧と、確かめた結果を手順の表へ反映する決まり。
- `service/src/learn-run.ts`（新規）… 学習の段を1つ進める `learnStep`。
- `service/src/learn-browser.ts`（新規）… `LearnPort` の本物（Browser Run と `@cloudflare/playwright`）。
- `service/src/learner.ts`（新規）… Durable Object `Learner`。
- `service/src/drivers.ts` … 画像付きの発言を作る口。
- `service/src/guides.ts`・`apps.ts`・`admin.ts`・`index.ts`・`contract.ts` … つなぎ込み。
- `service/public/admin/*` … 「学習」の欄、手順の画面写真と枠。
- `e2e/scan.cjs`（新規）… 一覧づくりの確認。`e2e/learn.cjs`（新規）… 学習の通しの確認。`e2e/learn-draft.json`（新規）… 偽の AI が返す下書き。

---

### Task 1: デモアプリにログイン画面と学習用アカウントを足す

**Files:**
- Create: `apps/shiftnote-mock/public/login.html`
- Modify: `apps/shiftnote-mock/server.mjs`, `apps/shiftnote-mock/mimo-api.mjs`
- Test: `apps/shiftnote-mock/test/mimo-api.test.mjs`

**Interfaces:**
- Produces:
  - `mimo-api.mjs`: `export const LEARN = { tenant_id: "learn", user_id: "learner", name: "学習用", login_id: "learner@example.com", password: "learn-pass" }`。ID とパスワードは、環境変数 `LEARN_ID`・`LEARN_PASSWORD` があればそれを使う。
  - `authenticate` は `tenant_id` が `TENANT_ID` か `LEARN.tenant_id` のものを通す。
  - `POST /api/login`（JSON `{ id, password }`）→ 合えば `Set-Cookie: sn_user=learner; HttpOnly; SameSite=Lax; Path=/` と 200 `{ ok: true }`。違えば 401 `{ ok: false, message: "ID かパスワードが違います。" }`。
  - `POST /mimo/token`: Cookie `sn_user=learner` があれば、学習用アカウント（`tenant_id: "learn"`, `user_id: "learner"`, `name: "学習用"`, `role: "manager"`）の通行証。なければ今までどおり（`demo` の 森）。
  - `GET /login` → `public/login.html`: `<form>` に `<input name="id" type="email" autocomplete="username">`・`<input name="password" type="password">`・`<button type="submit">ログイン</button>`。送ると `POST /api/login`、成功したら `/` へ移る。失敗したら文を出す。ミモの画面部品は読み込まない。
- 学習用アカウントは、今のデモと同じデータを見る（デモのデータはすべて架空で、個人情報を含まない）。

- [ ] **Step 1: 失敗するテストを書く**（`mimo-api.test.mjs`）

  ```js
  test("the learning account logs in and gets its own passport", async () => {
    const bad = await fetch(base + "/api/login", { method: "POST", body: JSON.stringify({ id: "learner@example.com", password: "x" }) });
    assert.equal(bad.status, 401);
    const ok = await fetch(base + "/api/login", { method: "POST", body: JSON.stringify({ id: "learner@example.com", password: "learn-pass" }) });
    assert.equal(ok.status, 200);
    const cookie = ok.headers.get("set-cookie");
    assert.match(cookie, /sn_user=learner/);
    assert.match(cookie, /HttpOnly/);
    const t = await (await fetch(base + "/mimo/token", { method: "POST", headers: { cookie: "sn_user=learner" } })).json();
    const p = JSON.parse(Buffer.from(t.token.split(".")[1], "base64url"));
    assert.deepEqual([p.tenant_id, p.user_id], ["learn", "learner"]);
    const plain = await (await fetch(base + "/mimo/token", { method: "POST" })).json();
    assert.equal(JSON.parse(Buffer.from(plain.token.split(".")[1], "base64url")).tenant_id, "demo");
  });
  test("the learning account can read the manifest; other tenants still cannot", async () => {
    assert.equal((await call("/mimo/manifest", { auth: token({ tenant_id: "learn", user_id: "learner" }) })).status, 200);
    assert.equal((await call("/mimo/manifest", { auth: token({ tenant_id: "other" }) })).status, 403);
  });
  test("the login page has the id and password fields and a submit button, and no Mimo widget", async () => {
    const html = await (await fetch(base + "/login")).text();
    assert.match(html, /name="id"/);
    assert.match(html, /type="password"/);
    assert.match(html, /type="submit"/);
    assert.doesNotMatch(html, /mimo\.v1\.js/);
  });
  ```

- [ ] **Step 2: 失敗を確かめる**

  Run: `cd apps/shiftnote-mock && node --test`
  Expected: 新しい3つが FAIL

- [ ] **Step 3: 実装する**（Interfaces のとおり）

- [ ] **Step 4: 通ることを確かめる**

  Run: `cd apps/shiftnote-mock && node --test`
  Expected: すべて PASS

- [ ] **Step 5: コミット**

  ```bash
  git add apps/shiftnote-mock
  git commit -m "デモアプリ: ログイン画面と学習用アカウント"
  ```

---

### Task 2: 学習の表と記録、版が変わったときの予約

**Files:**
- Create: `service/migrations/0004_learning.sql`, `service/src/learn-store.ts`
- Modify: `service/src/guides.ts`, `service/src/apps.ts`, `service/src/contract.ts`
- Test: `service/test/learn-store.test.ts`, `service/test/guides.test.ts`

**Interfaces:**
- Produces（`0004_learning.sql`）:
  ```sql
  CREATE TABLE learn_accounts (
    app_id TEXT PRIMARY KEY, login_url TEXT NOT NULL, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL,
    token_path TEXT NOT NULL DEFAULT '/mimo/token',
    login_fields TEXT,            -- JSON {"user"?, "password"?, "submit"?}: CSS selectors, each ≤ 200 chars
    model TEXT,                   -- null: the default for the chosen provider
    cap_yen INTEGER NOT NULL DEFAULT 3000,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE learn_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, app_id TEXT NOT NULL,
    trigger TEXT NOT NULL,        -- 'manual' | 'version'
    version TEXT,                 -- the manifest version this run learns (set when read)
    status TEXT NOT NULL,         -- 'queued' | 'running' | 'done' | 'failed'
    state TEXT,                   -- JSON LearnState
    attempts INTEGER NOT NULL DEFAULT 0,
    error TEXT, summary TEXT, cost_yen REAL NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER
  );
  CREATE INDEX learn_runs_app ON learn_runs (app_id, created_at);
  CREATE TABLE learn_shots (
    app_id TEXT NOT NULL, page TEXT NOT NULL, version TEXT, at INTEGER NOT NULL,
    image BLOB NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL,
    PRIMARY KEY (app_id, page)
  );
  ALTER TABLE guides ADD COLUMN note TEXT;          -- why a draft could not be verified, or what replaced what
  ALTER TABLE guide_targets ADD COLUMN box TEXT;    -- JSON {x,y,w,h} on its page's latest shot
  ```
- Produces（`learn-store.ts`）:
  - 型 `LearnAccount = { app_id; login_url; tenant_id; user_id; token_path; login_fields: { user?: string; password?: string; submit?: string } | null; model: string | null; cap_yen: number }`。
  - 型 `LearnRun = { id: number; app_id: string; trigger: "manual" | "version"; version: string | null; status: "queued" | "running" | "done" | "failed"; attempts: number; error: string | null; summary: string | null; cost_yen: number; created_at: number; started_at: number | null; finished_at: number | null }`。
  - `getLearnAccount(env, appId): Promise<LearnAccount | null>`、`saveLearnAccount(env, a: LearnAccount, now): Promise<void>`（あれば上書き）。
  - `learnSecretName(appId): string`（`"shiftnote"` → `"LEARN_LOGIN_SHIFTNOTE"`、`"my-app"` → `"LEARN_LOGIN_MY_APP"`）。
  - `learnCredentials(env, appId): { id: string; password: string } | null`（JSON が壊れている・どちらかが空なら null）。
  - `monthLearnCost(env, appId, now): Promise<number>`（その月（日本時間、`monthRange`）に作られた学習の `cost_yen` の合計）。
  - `queueRun(env, appId, trigger, version: string | null, now): Promise<{ id: number } | { error: "no_account" | "busy" | "same_version" | "over_cap" }>`。
    - 学習用アカウントがなければ `no_account`。`queued` か `running` の学習があれば `busy`。
    - `version` のときだけ: 同じアプリ・同じ版の `version` の学習がすでにあれば `same_version`、今月の費用が上限以上なら `over_cap`。
    - 入れるときは `status = 'queued'`。同時に2つ入らないよう、1つの文（`INSERT … SELECT … WHERE NOT EXISTS (…)`）で入れる。
  - `listRuns(env, appId, limit = 10): Promise<LearnRun[]>`（新しい順）。
  - `saveShot(env, appId, page, version, jpeg: Uint8Array, width, height, now)`、`getShot(env, appId, page): Promise<{ image: ArrayBuffer; width; height; version } | null>`。
- Modifies:
  - `recordManifestVersion(env, appId, version, now): Promise<boolean>` … 版が変わったら true。
  - `cachedManifest` は true のとき `onVersionChange(env, appId, version)` を呼ぶ（失敗はログだけ）。`onVersionChange` は `learn-store.ts` に置き、`queueRun(…, "version", …)` の結果が `{ id }` なら `env.LEARNER.get(env.LEARNER.idFromName(appId)).fetch("https://learner/kick", { method: "POST" })` で起こす。`LEARNER` は Task 6 で作る。それまでは `env.LEARNER` がなければ起こさない。
  - `contract.ts` の `Env` に `LEARNER?: DurableObjectNamespace; BROWSER?: Fetcher; LEARN_FAKE_DRAFT?: string;` を足す（Task 6 で `?` を外さない。テストに無いことがあるため）。
  - `recordMiss` の `broken` にする条件に `AND guides.verified_version = (SELECT manifest_version FROM apps WHERE app_id = ?2)` を足す（Review Focus 4）。

- [ ] **Step 1: 失敗するテストを書く**

  `learn-store.test.ts`:
  ```ts
  test("learnSecretName makes a secret name from the app id", () => {
    expect(learnSecretName("shiftnote")).toBe("LEARN_LOGIN_SHIFTNOTE");
    expect(learnSecretName("my-app")).toBe("LEARN_LOGIN_MY_APP");
  });
  test("learnCredentials reads only a well-formed LEARN_LOGIN_ secret", () => {
    expect(learnCredentials({ ...env, LEARN_LOGIN_SHIFTNOTE: '{"id":"a@b","password":"p"}' } as Env, "shiftnote")).toEqual({ id: "a@b", password: "p" });
    expect(learnCredentials({ ...env, LEARN_LOGIN_SHIFTNOTE: "{bad" } as Env, "shiftnote")).toBeNull();
    expect(learnCredentials({ ...env, LEARN_LOGIN_SHIFTNOTE: '{"id":"","password":"p"}' } as Env, "shiftnote")).toBeNull();
  });
  test("queueRun needs an account, runs one at a time, and queues a version once", async () => {
    expect(await queueRun(env, "shiftnote", "manual", null, NOW)).toEqual({ error: "no_account" });
    await saveLearnAccount(env, ACCOUNT, NOW);
    const first = await queueRun(env, "shiftnote", "version", "v2", NOW);
    expect(first).toHaveProperty("id");
    expect(await queueRun(env, "shiftnote", "manual", null, NOW)).toEqual({ error: "busy" });
    await finish(first); // test helper: status = 'done'
    expect(await queueRun(env, "shiftnote", "version", "v2", NOW)).toEqual({ error: "same_version" });
    expect(await queueRun(env, "shiftnote", "version", "v3", NOW)).toHaveProperty("id");
  });
  test("an automatic run is not queued over the month's cap, a manual one is", async () => {
    await saveLearnAccount(env, { ...ACCOUNT, cap_yen: 100 }, NOW);
    await insertDoneRun({ cost_yen: 120, created_at: NOW }); // test helper
    expect(await queueRun(env, "shiftnote", "version", "v9", NOW)).toEqual({ error: "over_cap" });
    expect(await queueRun(env, "shiftnote", "manual", null, NOW)).toHaveProperty("id");
  });
  test("a changed manifest version queues one relearn", async () => {
    await saveLearnAccount(env, ACCOUNT, NOW);
    expect(await recordManifestVersion(env, "shiftnote", "v5", NOW)).toBe(true);
    expect(await recordManifestVersion(env, "shiftnote", "v5", NOW)).toBe(false);
    await onVersionChange(env, "shiftnote", "v5");
    await onVersionChange(env, "shiftnote", "v5");
    const runs = await listRuns(env, "shiftnote");
    expect(runs.filter((r) => r.trigger === "version" && r.version === "v5")).toHaveLength(1);
  });
  test("saveShot keeps only the latest shot of a page", async () => { /* save twice, getShot returns the second's version and bytes */ });
  ```
  `guides.test.ts`（describe "misses" に足す）:
  ```ts
  test("misses against a guide verified on an older app version do not break it", async () => {
    // guide ok: approved, verified_version "2026-12-17.1"; apps.manifest_version "2026-12-18.1"
    // 3 misses from 2 tenants within 24 h → status stays "approved"
  });
  ```

- [ ] **Step 2: 失敗を確かめる**

  Run: `cd service && npx vitest run test/learn-store.test.ts test/guides.test.ts`
  Expected: FAIL（`learn-store` がない、版の条件がない）

- [ ] **Step 3: 実装する**（Interfaces のとおり）

- [ ] **Step 4: 通ることを確かめる**

  Run: `npm test`
  Expected: すべて PASS

- [ ] **Step 5: コミット**

  ```bash
  git add service/migrations/0004_learning.sql service/src service/test
  git commit -m "学習の表と記録。版が変わったら学び直しを1回だけ予約する"
  ```

---

### Task 3: 押せる場所の一覧と、AI の下書き

**Files:**
- Create: `service/src/scan-page.js`, `service/src/learn-draft.ts`, `e2e/scan.cjs`
- Modify: `service/src/drivers.ts`, `service/tsconfig.json`（`"allowJs": true`）, `package.json`（`e2e` の先頭に `node e2e/scan.cjs &&`）
- Test: `service/test/learn-draft.test.ts`, `service/test/drivers.test.ts`, `e2e/scan.cjs`

**Interfaces:**
- Produces（`scan-page.js`、外の変数を使わない1つの関数。`page.evaluate(scanPage)` でそのまま送れる）:
  - `export function scanPage(): { title: string; items: ScanItem[] }`
  - `ScanItem = { role: "button" | "link" | "textbox" | "checkbox" | "combobox"; name: string; near: string; mark: string | null; count: number; box: { x: number; y: number; w: number; h: number } }`
  - 役割の決め方と名前の取り方は、`locateTarget` の `ROLES`・`nameOf` と同じにする（コピーしてよい。e2e で両方が同じ答えになることを確かめる）。
  - `near`: 表のセルにあればその列の見出し、なければ前にある一番近い見出し（`h1–h4, caption, legend, .page-note`）の文字。40 文字まで。
  - `mark`: `data-mimo-target` の値。
  - 同じ `role`・`name`・`near` のものは1つにまとめ、`count` に数を、`box` に最初のものの位置を入れる（ページの左上から、スクロールを足した値）。
  - 見えないもの、ミモの部品（`.agent-layer` の中）は入れない。最大 150 件。`name` は 60 文字まで。
  - 入力欄の値（`value`）と、表のセルの文字は読まない。
- Produces（`drivers.ts`）: `Driver.userImages(text: string, images: { mime: "image/jpeg"; data: string /* base64 */ }[]): unknown`
  - Anthropic: `{ role: "user", content: [...images.map((i) => ({ type: "image", source: { type: "base64", media_type: i.mime, data: i.data } })), { type: "text", text }] }`
  - OpenAI: `{ role: "user", content: [...images.map((i) => ({ type: "input_image", image_url: `data:${i.mime};base64,${i.data}` })), { type: "input_text", text }] }`
- Produces（`learn-draft.ts`）:
  - `type DraftGuide = { id: string; title: string; phrases: string[]; steps: GuideStep[]; related_action: string | null }`、`type Draft = { targets: Target[]; guides: DraftGuide[] }`（`Target`・`GuideStep` は `guides.ts` のもの）。
  - `LEARN_LIMITS = { guides: 10, steps: 8, targets: 40 }`。
  - `validateDraft(raw: unknown, m: Manifest): Draft | { error: string }`。確かめること（`error` は直し方がわかる日本語1文。AI に返す）:
    - 形（JSON Schema。`@cfworker/json-schema` で）。id の形、数と長さの上限（Global Constraints）。
    - 場所の `page` と手順の各段の `page` がマニフェストの `pages[].id` にある。各段の `target` が `targets` にあり、その `page` が段の `page` と同じ。
    - `locator` に `mark`・`role`+`name`・`css` のどれかがある。`role` は `ROLES` の5つのどれか。
    - `related_action` は null か、マニフェストの `actions[].name` にあるもの。
    - id の重複がない。
  - `SAVE_DRAFT_TOOL: Tool`（name `save_draft`、引数は Draft と同じ形）。
  - `learnPrompt(m: Manifest, help: HelpArticle[], scans: { page: string; scan: ScanPageResult; jpeg: string }[]): { system: string; text: string; images: { mime: "image/jpeg"; data: string }[] }`
    - `system`: 「あなたはアプリの使い方を学び、利用者を画面で案内する手順を作る」。よく使う作業から最大 10 件。各段の場所はその画面の一覧にあるものだけを使う。同じ名前の場所が複数（`count > 1`）なら `kind: "scope"` にし、`say` で「〜したい行の［…］を押します」と伝える。読むだけの段は `advance: "next"`。ミモのボタンでもできる作業には `related_action` を付ける。最後に `save_draft` を1回呼ぶ。
    - `text`: マニフェストの説明・画面（id・名前・path）・用語・操作（name・説明）、ヘルプ記事の題名と本文、画面ごとの一覧（JSON）。画像は画面の順に添える。
    - 一覧の文字は `redact` を通す。
  - `draftWithAi(driver: Driver, model: string, p: ReturnType<typeof learnPrompt>, m: Manifest): Promise<{ draft: Draft; usage: Usage[]; model: string }>`
    - 1回目の答えに `save_draft` がない・`validateDraft` が通らないときは、その理由を道具の結果として返して1回だけ出し直させる。それでもだめなら `LearnError("draft_invalid", 理由)` を投げる。
  - `fakeDraft(json: string, m: Manifest): { draft: Draft; usage: Usage[]; model: string }`（`LEARN_FAKE_DRAFT` 用。`validateDraft` を通す。`usage` は空、`model` は `"fake"`）。
  - `class LearnError extends Error { constructor(readonly code: "not_learner" | "login_failed" | "no_browser" | "no_key" | "over_cap" | "draft_invalid" | "app_error", message: string) }`。`learn-run.ts` が使う。

- [ ] **Step 1: 失敗するテストを書く**

  `learn-draft.test.ts`（`M` は `fixtures.ts` のマニフェスト、`DRAFT` はそれに合う正しい下書き）:
  ```ts
  test("a well-formed draft passes", () => expect(validateDraft(DRAFT, M)).toEqual(DRAFT));
  test.each([
    ["unknown page", { ...DRAFT, targets: [{ ...DRAFT.targets[0], page: "nope" }] }, /画面/],
    ["step target on another page", stepOnOtherPage(DRAFT), /場所/],
    ["missing target", missingTarget(DRAFT), /場所/],
    ["title too long", withTitle(DRAFT, "あ".repeat(41)), /題名/],
    ["say too long", withSay(DRAFT, "あ".repeat(61)), /一言/],
    ["unknown related_action", withAction(DRAFT, "delete_all"), /操作/],
    ["locator without a way to find it", withLocator(DRAFT, {}), /見つけ方/],
    ["11 guides", elevenGuides(DRAFT), /10/],
    ["duplicate ids", duplicateGuide(DRAFT), /重複/],
  ])("rejects a draft with %s", (_, raw, msg) => expect((validateDraft(raw, M) as { error: string }).error).toMatch(msg));
  test("draftWithAi asks once more with the reason, then gives up", async () => {
    // fake Driver: 1st call returns save_draft with an unknown page, 2nd returns DRAFT → resolves with DRAFT;
    // its 2nd call's history holds a tool result whose content matches /画面/.
    // another fake returning bad drafts twice → rejects with LearnError code "draft_invalid"; exactly 2 calls.
  });
  test("learnPrompt sends the scans and shots but no field values", () => {
    const p = learnPrompt(M, [], [{ page: "attendance", scan: { title: "勤怠", items: [ITEM] }, jpeg: "AAAA" }]);
    expect(p.images).toEqual([{ mime: "image/jpeg", data: "AAAA" }]);
    expect(p.text).toContain(ITEM.name);
    expect(p.text).not.toContain("090-1234-5678"); // an ITEM near text holding a phone number is masked
  });
  ```
  `drivers.test.ts`: `userImages` の形を、Anthropic と OpenAI それぞれで1つずつ確かめる。

  `e2e/scan.cjs`（`e2e/locate.cjs` と同じ作り。ブラウザで小さなページを開き、`scan-page.js` を読み込んで動かす）:
  - 表の行ごとの［承認］3つ → `{ role: "button", name: "承認", near: "操作", count: 3 }` が1件。
  - `<label>名前<input></label>` → `{ role: "textbox", name: "名前" }`。入力欄の値 `"山田"` が結果のどこにも出ない。
  - 表のセルの文字（`"山田 太郎"`）が結果のどこにも出ない。
  - `data-mimo-target="x"` の要素 → `mark: "x"`。
  - 見えないボタンと `.agent-layer` の中のボタンは出ない。
  - 結果の各項目を `locateTarget({ kind: "scope", locator: { role, name } })` に渡すと、`count` 個が見つかる（一覧と見つけ方が同じ決まり）。

- [ ] **Step 2: 失敗を確かめる**

  Run: `cd service && npx vitest run test/learn-draft.test.ts test/drivers.test.ts` と `node e2e/scan.cjs`
  Expected: どちらも FAIL

- [ ] **Step 3: 実装する**（Interfaces のとおり）

- [ ] **Step 4: 通ることを確かめる**

  Run: `npm test` と `node e2e/scan.cjs`
  Expected: すべて PASS

- [ ] **Step 5: コミット**

  ```bash
  git add service/src service/test service/tsconfig.json e2e/scan.cjs package.json
  git commit -m "学習: 押せる場所の一覧と、AI に手順の下書きを作らせて確かめる"
  ```

---

### Task 4: 確かめた結果を手順の表へ反映する

**Files:**
- Create: `service/src/learn-merge.ts`
- Test: `service/test/learn-merge.test.ts`

**Interfaces:**
- Consumes: Task 3 の `Draft`、Plan 2 の `Guide`・`Target`・`rowToGuide`・`rowToTarget`。
- Produces:
  - `type CheckItem = { guide_id: string; source: "approved" | "draft" | "approved_with_draft_places"; steps: { page: string; path: string | undefined; target: Target }[] }`
  - `planChecks(existing: { guides: Guide[]; targets: Map<string, Target> }, draft: Draft | null, m: Manifest): CheckItem[]`
    - 使用中（`approved`）の手順: 今の場所で1つ（`approved`）。下書きに同じ id の場所があれば、下書きの場所に替えたものも1つ（`approved_with_draft_places`）。
    - 下書きの手順: 同じ id の手順が `approved` か `disabled` なら確かめない（使用中のものは上で確かめる。使わないものは触らない）。それ以外は1つ（`draft`）。
    - `path` はマニフェストの画面の `path`。
  - `type CheckResult = { ok: true; boxes: Record<string /* target id */, { x: number; y: number; w: number; h: number }> } | { ok: false; reason: string }`
    - 確かめの決まり: 各段の場所を `locateTarget` で探し、`kind: "one"` は 1 つ、`scope` は 1 つ以上なら通る。`reason` は「N 番目の段: 場所が見つかりません」か「N 番目の段: 場所が1つに絞れません」（N は 1 から）。
  - `applyLearning(env, appId: string, version: string, draft: Draft | null, results: Map<string /* `${guide_id}:${source}` */, CheckResult>, now: number): Promise<LearnSummary>`
  - `type LearnSummary = { kept: number; updated_places: number; broken: number; drafts: number; unverified: number }`
  - 反映の決まり（設計書 9.4、Review Focus 3）:
    | 前の状態 | 確かめた結果 | 後の状態 |
    |---|---|---|
    | `approved` | 今の場所で通った | `approved` のまま。`verified_version = version`。`kept++` |
    | `approved` | 今の場所はだめ、下書きの場所で通った | `approved` のまま。場所を下書きの見つけ方に替える。`verified_version = version`。`updated_places++` |
    | `approved` | どちらもだめ。下書きに同じ id の手順があり、それが通った | `draft`、内容は下書き、`verified_version = version`、`note = "前の手順は新しい版で通らなかったため、直した下書きです。"`。`broken++` |
    | `approved` | どれもだめ | `broken`、内容はそのまま、`note = 理由`。`broken++` |
    | `disabled` | （確かめない） | 何も変えない |
    | なし・`draft`・`broken` | 下書きが通った | `draft`、内容は下書き、`verified_version = version`、`note = null`。`drafts++` |
    | なし・`draft`・`broken` | 下書きがだめ | `draft`、内容は下書き、`verified_version = null`、`note = 理由`。`unverified++` |
  - 状態を変えたときは `status_at = now`。下書きの内容を入れたときは `learned_version = version`・`learned_at = now`。
  - 場所（`guide_targets`）は、下書きのものを `INSERT … ON CONFLICT DO UPDATE` で入れる。ただし、使用中の手順がまだ使う場所で、その手順が今の場所で通ったものは上書きしない。`box` は確かめたときの位置を入れる。
  - 全体を `env.DB.batch` 1回で書く。

- [ ] **Step 1: 失敗するテストを書く**（`learn-merge.test.ts`。表の各行に1つずつ）

  ```ts
  test("an approved guide that still works stays approved on the new version", …);            // kept: 1, verified_version "v2"
  test("an approved guide takes the draft's places when only those work", …);                 // updated_places: 1, locator replaced, still approved
  test("a broken approved guide is replaced by its passing draft, which waits for review", …);  // status draft, note matches /直した下書き/
  test("an approved guide that fails everywhere is set aside with the reason", …);            // status broken, note "1 番目の段: 場所が見つかりません"
  test("a disabled guide is never touched, even if the draft has the same id", …);           // row unchanged byte for byte
  test("new drafts are saved as drafts, verified or with the reason", …);                     // drafts: 1, unverified: 1
  test("planChecks skips disabled and approved ids among the drafts", …);
  ```

- [ ] **Step 2: 失敗を確かめる**

  Run: `cd service && npx vitest run test/learn-merge.test.ts`
  Expected: FAIL（`learn-merge` がない）

- [ ] **Step 3: 実装する**（Interfaces のとおり）

- [ ] **Step 4: 通ることを確かめる**

  Run: `npm test`
  Expected: すべて PASS

- [ ] **Step 5: コミット**

  ```bash
  git add service/src/learn-merge.ts service/test/learn-merge.test.ts
  git commit -m "学習: 確かめた結果で、使い続ける・要確認・下書きを決める"
  ```

---

### Task 5: 学習の段を1つずつ進める

**Files:**
- Create: `service/src/learn-run.ts`
- Test: `service/test/learn-run.test.ts`

**Interfaces:**
- Consumes: Task 2 の `learn-store`、Task 3 の `scanPage` の結果の型・`learnPrompt`・`draftWithAi`・`fakeDraft`・`LearnError`、Task 4 の `planChecks`・`applyLearning`、既存の `verifyPassport`・`appSecret`・`AppClient`・`loadAiSettings`・`costYen`。
- Produces:
  - `interface LearnPort { open(): Promise<void>; passport(): Promise<string>; scan(path: string): Promise<{ scan: ScanPageResult; jpeg: Uint8Array; width: number; height: number }>; check(path: string | undefined, targets: Target[]): Promise<({ n: number; box: Box | null })[]>; close(): Promise<void> }`
    - `open` はブラウザを開いてログインする（失敗は `LearnError("login_failed", "ログインできませんでした。")`。ブラウザ機能がないときは `LearnError("no_browser", "ブラウザ機能を使えませんでした。")`）。
  - `type LearnDeps = { port: (account: LearnAccount, creds: { id: string; password: string }) => LearnPort; draft: (prompt, m: Manifest, model: string) => Promise<{ draft: Draft; usage: Usage[]; model: string }>; app: (passport: string) => AppClient; now: () => number }`
  - `type LearnState = { stage: "scan" | "draft" | "check" | "save"; manifest?: Manifest; page?: number; scans?: Record<string, ScanPageResult>; draft?: Draft | null; checks?: CheckItem[]; check?: number; results?: Record<string, CheckResult> }`
  - `learnStep(env, deps: LearnDeps, appId: string): Promise<"more" | "idle">`
    - 一番古い `queued` か `running` の学習を取る。なければ `"idle"`。`queued` なら `running`・`started_at` にする。
    - 段（1回の呼び出しで1段だけ）:
      1. `scan`（画面ごとに1回）: ポートを開く → 通行証をもらい、**アカウントを確かめる**（下記）→ 最初の段ならアプリからマニフェストを取り、`version` を記録 → 画面 `page` を開いて一覧と写真を取り、写真は `saveShot`、一覧は `state.scans` へ → 閉じる。全画面が済んだら `draft` へ。
      2. `draft`: `trigger = "version"` で今月の費用が上限以上なら `LearnError("over_cap", …)`。AI のキーがなければ `LearnError("no_key", …)`（`LEARN_FAKE_DRAFT` があるときは不要）。ヘルプ記事を画面の名前ごとに `helpSearch` で集め（重複を除き最大 10 件）、`learnPrompt` → `deps.draft`。費用を `costYen` で足す。`check` へ。
      3. `check`: `planChecks` の一覧を、1回で 5 件ずつ確かめる。ポートを開き、**アカウントを確かめる**。各手順の段ごとに `port.check(path, [target])`。済んだら `save` へ。
      4. `save`: `applyLearning` → `status = "done"`、`summary` に `LearnSummary` の JSON、`finished_at`。
    - **アカウントを確かめる**: `verifyPassport(passport, appSecret)` が通り、`app_id`・`tenant_id`・`user_id` が登録と同じ。違えば `LearnError("not_learner", "学習用アカウントではありません。学習を止めました。")`。
    - 失敗:
      - `not_learner`・`over_cap`・`no_key`・`no_browser`・`draft_invalid`・`login_failed` は、やり直さずにすぐ `failed`。`error` に文を入れる。
      - それ以外の例外は `attempts++` して `"more"` を返す（同じ段からやり直す）。`attempts` が 3 になったら `failed`、`error` は「学習の途中で止まりました。」。段が進んだら `attempts = 0`。
      - どの失敗でもポートは閉じる。
    - 各段の終わりに `state` を書き、まだ段があれば `"more"`。
  - `defaultLearnModel(provider: Provider): string`（`anthropic` → `claude-opus-5-5`、`openai` → `gpt-6.2-sol`）。

- [ ] **Step 1: 失敗するテストを書く**（`learn-run.test.ts`。偽のポートは、開いた回数・読んだ画面・押した回数を数える。偽の `draft` は呼ばれた回数を数える）

  ```ts
  test("learns every page, drafts once, checks, and saves", async () => {
    // run until "idle"; port.scan called once per manifest page; draft called once;
    // learn_runs row: status "done", version = manifest.version, summary JSON has drafts ≥ 1; learn_shots has one row per page
  });
  test("stops at once when the account is not the learning account", async () => {
    // port.passport returns a passport for tenant "demo" → after one step: status "failed",
    // error "学習用アカウントではありません。学習を止めました。", port.scan never called, draft never called
  });
  test("checks the account again in a later stage", async () => {
    // passport is right for the first scan, wrong from the second open → failed; draft never called
  });
  test("resumes from the stage it stopped at", async () => {
    // port.scan throws once on page 2 → attempts 1, then the next step scans page 2 (page 1 not scanned again), ends "done";
    // draft throws a plain Error three times → failed "学習の途中で止まりました。"
  });
  test("an automatic run stops over the month's cap; a manual run does not", …);
  test("without an AI key the run fails with 「AI のキーが設定されていません。」 and the browser is closed", …);
  test("only one run at a time: a second queued run waits until the first is done", …);
  ```

- [ ] **Step 2: 失敗を確かめる**

  Run: `cd service && npx vitest run test/learn-run.test.ts`
  Expected: FAIL（`learn-run` がない）

- [ ] **Step 3: 実装する**（Interfaces のとおり）

- [ ] **Step 4: 通ることを確かめる**

  Run: `npm test`
  Expected: すべて PASS

- [ ] **Step 5: コミット**

  ```bash
  git add service/src/learn-run.ts service/test/learn-run.test.ts
  git commit -m "学習: 段ごとに進め、段のたびに学習用アカウントを確かめる"
  ```

---

### Task 6: ブラウザと Durable Object でつなぐ

**Files:**
- Create: `service/src/learn-browser.ts`, `service/src/learner.ts`
- Modify: `service/wrangler.jsonc`, `service/package.json`, `service/src/index.ts`
- Test: `service/test/learner.test.ts`

**Interfaces:**
- Consumes: Task 5 の `LearnPort`・`learnStep`・`LearnDeps`。
- Produces:
  - `wrangler.jsonc`: `"browser": { "binding": "BROWSER" }`。Durable Object `{ "name": "LEARNER", "class_name": "Learner" }` と、移行 `{ "tag": "v2", "new_sqlite_classes": ["Learner"] }`。
  - `package.json`（service）: 依存に `@cloudflare/playwright`。
  - `learn-browser.ts`:
    - `locateSource(env): Promise<string>` … `env.ASSETS.fetch("https://assets/mimo.v1.js")` の本文から `// <mimo-locate>` と `// </mimo-locate>` の間を取り出す。1回読んだら覚えておく。
    - `playwrightPort(env, app: AppRecord, account: LearnAccount, creds): LearnPort`
      - `@cloudflare/playwright` は `open` の中で `await import(…)` する（テストで読み込まれないように）。`env.BROWSER` がなければ `no_browser`。
      - 窓の大きさは 1280×800。
      - ログイン: `account.login_url` を開き、`login_fields` の CSS があればそれを、なければ `input[type=email], input[autocomplete=username], input[name*=id i], input[name*=user i], input[name*=login i], input[type=text]` の見えている最初のものと `input[type=password]` を使って入れ、`login_fields.submit` か `button[type=submit], input[type=submit]` を押す。ページの移動を最大 15 秒待つ。移動の後も `input[type=password]` が見えていれば `login_failed`。
      - `passport()`: そのページの中で `fetch(account.token_path, { method: "POST", credentials: "same-origin" })` し、`token` を返す。
      - `scan(path)`: `new URL(path, app.base_url)` を開き、ネットワークが落ち着くのを待ち（最大 10 秒）、`scanPage` を動かし、`page.screenshot({ type: "jpeg", quality: 60, clip: { x: 0, y: 0, width: 1280, height: Math.min(ページの高さ, 2400) } })`。
      - `check(path, targets)`: 画面を開いて `locateTarget` を、`locateSource` の中身で各場所に使い、数と外枠（ページの左上からの位置）を返す。
  - `learner.ts`: `export class Learner extends DurableObject`
    - `fetch("/kick")` → アラームがなければ `setAlarm(Date.now())`。202。
    - `alarm()` → `learnStep(env, realDeps, appId)` を1回。`"more"` なら `setAlarm(Date.now() + 1000)`。`appId` は最初の `/kick` で `ctx.storage.put("app", …)` しておく（kick の本文 `{ app_id }`）。
    - `realDeps`: `port` は `playwrightPort`。`draft` は `env.LEARN_FAKE_DRAFT` があれば `fakeDraft`、なければ `loadAiSettings` の提供元のドライバー（Anthropic は `anthropicDriver(anthropicModelClient(key))`、OpenAI は `openaiDriver(openaiClient(key))`）で `draftWithAi`。
  - `index.ts`: `export { Learner } from "./learner";`。`onVersionChange` と管理画面からの起こし方は `env.LEARNER.idFromName(appId)` に `fetch("https://learner/kick", { method: "POST", body: JSON.stringify({ app_id }) })`。
- 決まり: 段1つは 1 回のアラームの中で終わる大きさにする（画面1つ、確かめ5件、AI 1回）。

- [ ] **Step 1: 失敗するテストを書く**（`learner.test.ts`）

  ```ts
  test("kick sets an alarm once and remembers the app", async () => {
    // runInDurableObject(env.LEARNER.get(idFromName("shiftnote")), …): POST /kick twice → storage "app" = "shiftnote",
    // getAlarm() is a number; the second kick does not move it
  });
  test("locateSource returns the widget's locate function", async () => {
    const src = await locateSource(env);
    expect(src).toMatch(/^\s*function locateTarget\(/);
    expect(src).not.toContain("<mimo-locate>");
  });
  ```

- [ ] **Step 2: 失敗を確かめる**

  Run: `cd service && npx vitest run test/learner.test.ts`
  Expected: FAIL

- [ ] **Step 3: 実装する**（Interfaces のとおり）

  - `@cloudflare/playwright` を入れる: `cd service && npm i @cloudflare/playwright`。
  - `browser` の結び付けを足したことで `vitest` が動かなくなったら、その理由を記録し（Ruling）、テスト用の設定（`vitest.config` の `wrangler` の上書き）で結び付けを外す。

- [ ] **Step 4: 通ることを確かめる**

  Run: `npm test`
  Expected: すべて PASS

- [ ] **Step 5: コミット**

  ```bash
  git add service/src service/test service/wrangler.jsonc service/package.json service/package-lock.json package-lock.json
  git commit -m "学習: ブラウザ機能で画面を開き、Durable Object のアラームで段を進める"
  ```

---

### Task 7: 管理画面の「学習」の欄と、手順の画面写真

**Files:**
- Modify: `service/src/admin.ts`, `service/src/guides.ts`, `service/public/admin/index.html`, `service/public/admin/admin.js`, `service/public/admin/admin.css`
- Test: `service/test/admin.test.ts`

**Interfaces:**
- Consumes: Task 2 の `learn-store`、Task 6 の `Learner` の起こし方。
- Produces（窓口。どれも管理用トークンが要る）:
  - `GET /v1/admin/learn?app=<id>` → `{ account: LearnAccount | null; credentials_set: boolean; secret_name: string; models: { id; label }[] /* short でないもの */; default_model: string; month_cost_yen: number; runs: LearnRun[] /* 10 件 */ }`
  - `PUT /v1/admin/learn/<app>/account`（本文は `LearnAccount` から `app_id` を除いたもの）。確かめること（違えば 400 と日本語の `error`）:
    - `login_url` は `http:` か `https:` で、`apps.base_url` と同じオリジン（「ログイン画面は、アプリと同じアドレスにしてください。」）。
    - `tenant_id`・`user_id` は 1〜100 文字。`token_path` は `/` で始まる 200 文字まで（省けば `/mimo/token`）。
    - `login_fields` は null か、`user`・`password`・`submit` の文字（それぞれ 200 文字まで）。
    - `model` は null か、`MODELS` の `short: false` のもの。`cap_yen` は 0〜1,000,000 の整数。
    - アプリが登録されていなければ 404。
  - `POST /v1/admin/learn/<app>/start` → `queueRun(…, "manual", null, now)`。`{ id }` なら `Learner` を起こして 202 `{ id }`。`no_account` は 400「学習用アカウントが登録されていません。」、`busy` は 409「学習はすでに動いています。」。ログイン情報が未設定なら 400「ログイン情報（<secret_name>）が設定されていません。」。
  - `GET /v1/admin/learn/<app>/shots/<page>` → `image/jpeg`（なければ 404）。
  - 手順の一覧（`adminGuideList`）の各行に `learned_version`・`learned_at`・`note` を足す。詳細（`adminGuideDetail`）の各段の `target` に `box`（null 可）を足し、`shot: { page, width, height } | null` を段ごとに足す。
  - `PATCH` で `status: "approved"` にするとき、`verified_version` が空なら 400「確かめられていない手順は使えません。」。
- 管理画面（`#settings` の中、`#guides` の前に `<section id="learn">`）:
  - 学習用アカウントの欄（`#learn-login-url`・`#learn-tenant`・`#learn-user`・`#learn-model`（既定は「おすすめ（<既定のモデル名>）」）・`#learn-cap`、ログイン画面の見つけ方の3つは「詳しい設定」の中）と［保存］`#learn-save`。
  - ログイン情報: 「設定済み」か「未設定（`wrangler secret put <secret_name>` で設定します）」を `#learn-creds` に出す。
  - ［学習する］`#learn-start`。動いている間は押せず、`#learn-status` に「学習中（<段>）」を出し、3 秒ごとに読み直す。
  - 過去の学習の表 `#learn-runs`（日時・版・きっかけ（手動／版の変化）・結果（完了／失敗と文）・費用）と、今月の費用と上限 `#learn-month`。
  - 手順の一覧に「学習した版」の列を足す。手順の詳細では、段ごとに、その画面の写真（`fetch` でトークン付きで読み、`URL.createObjectURL`）を縮めて出し、`box` の位置に枠（`.guide-box`）を重ねる。`note` があれば手順の上に出す。

- [ ] **Step 1: 失敗するテストを書く**（`admin.test.ts`）

  ```ts
  test("the learning account is saved, with the login page on the app's own address only", …);   // other origin → 400 /同じアドレス/
  test("start queues a run, refuses a second one, and needs an account and credentials", …);      // 400 / 202 / 409
  test("a shot is served as a JPEG to the admin only", …);                                        // no token → 401
  test("an unverified draft cannot be approved", …);                                              // 400 「確かめられていない手順は使えません。」
  test("the guide list shows the learned version and the note", …);
  ```

- [ ] **Step 2: 失敗を確かめる**

  Run: `cd service && npx vitest run test/admin.test.ts`
  Expected: 新しいテストが FAIL

- [ ] **Step 3: 実装する**（Interfaces のとおり）

- [ ] **Step 4: 通ることを確かめる**

  Run: `npm test`
  Expected: すべて PASS

- [ ] **Step 5: コミット**

  ```bash
  git add service/src service/public/admin service/test
  git commit -m "管理画面: 学習用アカウント・学習する・過去の学習、手順の画面写真に枠"
  ```

---

### Task 8: 学習の通しの確認

**Files:**
- Create: `e2e/learn.cjs`, `e2e/learn-draft.json`
- Modify: `package.json`（`e2e` の最後に `&& node e2e/learn.cjs`）
- Test: `e2e/learn.cjs`

**Interfaces:**
- Consumes: Task 1〜7 のすべて。
- `learn.cjs` の起動は `walkthrough.cjs` の `boot()` と同じ（別の一時フォルダ）。違いは次のとおり:
  - サービスに `--var LEARN_LOGIN_SHIFTNOTE:{"id":"learner@example.com","password":"learn-pass"}` と `--var LEARN_FAKE_DRAFT:<learn-draft.json の中身>` を渡す。`AGENT_MODE:rules` は同じ。
  - Browser Run は、手元の開発では手元の Chrome を使う。Wrangler が Chrome を取ってこられないときは、その理由を記録し（Ruling）、Playwright の Chromium（`/opt/pw-browsers/chromium`）を使えるようにする方法を探す。
- `learn-draft.json`: デモアプリ用の下書き。
  - `learned_remind`（題名「（学習）日報のリマインドを送る」、言い換え「学習した催促のしかた」、場所は `reports` の［リマインド］`scope`、`related_action: "send_report_reminders"`）… 通る。
  - `learned_ghost`（題名「（学習）ない場所」、場所は `employees` の `{ role: "button", name: "ないボタン" }`）… 通らない。

- [ ] **Step 1: 失敗する通しの確認を書く**

  ```js
  await check("L1. 管理画面で学習用アカウントを登録し、［学習する］で学習が終わる", async () => {
    // admin: fill #learn-login-url "http://localhost:5173/login", #learn-tenant "learn", #learn-user "learner", save → 「保存しました」;
    // #learn-creds shows 「設定済み」; click #learn-start → within 120 s #learn-runs first row shows 完了
  });
  await check("L2. 通った下書きは下書き、通らなかった下書きは理由付きで並び、写真に枠が出る", async () => {
    // guide list: 「（学習）日報のリマインドを送る」 row shows 下書き and 学習した版 2026-12-17.1;
    // 「（学習）ない場所」 row shows 下書き and opening it shows 「1 番目の段: 場所が見つかりません」;
    // opening the first one shows an <img> with naturalWidth 1280 and a .guide-box whose size is > 0
  });
  await check("L3. 確かめられていない下書きは「使う」にできず、通った下書きは「使う」で利用者に出る", async () => {
    // 「（学習）ない場所」 → #guide-use → message 「確かめられていない手順は使えません。」;
    // 「（学習）日報のリマインドを送る」 → #guide-use → 「保存しました」;
    // app page: ask 「学習した催促のしかた」 → #reports, .agent-spot visible
  });
  await check("L4. ログインした先が学習用アカウントでなければ、何も読まずに止まる", async () => {
    // admin: change #learn-user to "someone", save, #learn-start → first run row shows 失敗 and 「学習用アカウントではありません。学習を止めました。」;
    // the shots of that run were not taken: GET /v1/admin/learn/shiftnote/shots/reports still has the L1 time (compare Last-Modified or an X-Shot-At header)
  });
  ```
  - `GET …/shots/<page>` は `X-Shot-At`（撮った時刻のミリ秒）を返すよう、Task 7 の窓口に足してよい（Ruling に書く）。

- [ ] **Step 2: 失敗を確かめる**

  Run: `node e2e/learn.cjs`
  Expected: 何かが足りなければ FAIL（すべての部品がそろっていれば、ここで初めて通しで動く）

- [ ] **Step 3: 直す**（通らないところを、各 Task の決まりのまま直す）

- [ ] **Step 4: 通ることを確かめる**

  Run: `npm run e2e` と `npm test`
  Expected: すべて通る

- [ ] **Step 5: コミット**

  ```bash
  git add e2e package.json apps/shiftnote-mock/public/index.html
  git commit -m "通しの確認: 学習用アカウントで学び、下書きを確かめて使う"
  ```

---

## 仕上げ

- [ ] `README.md` に、次を書いた節「### 使い方の学習」を足す。
  - しくみ（学習用アカウントでログインして確かめる、画面を見る、下書き、再生して確かめる、使い続ける・要確認・下書き、版が変わったら1回だけ自動で学び直す、同時に1つ）。
  - アプリ側の手間（設計書 12 章: 本番に個人情報のない学習用アカウントを1つ作る、ログイン画面の URL、`wrangler secret put LEARN_LOGIN_<APP>` に `{"id":"…","password":"…"}`）。
  - Mobital で始めるときの手順（コードには触らずに済むこと、学習用の会社を本番に作ること）。
  - 費用の見込みと上限。実際に測った値は、測ってから書く（下）。
- [ ] 本番の D1 に新しい表を入れるコマンド（`npx wrangler d1 migrations apply DB --remote`）と、本番への公開（`npx wrangler deploy`。Browser Run の結び付けと `Learner` の移行が入る）を README に書く。本番への反映は、利用者の確認を取ってから行う。
- [ ] `npm test` と `npm run e2e` が通ることを確かめて、ブランチ `claude/bold-newton-m8onav` に push する。
- [ ] 利用者の確認を取ってから、手元（Mac）の `wrangler dev` と本物の AI のキーで、デモアプリを1回学習させ、かかった費用を README に書く。
