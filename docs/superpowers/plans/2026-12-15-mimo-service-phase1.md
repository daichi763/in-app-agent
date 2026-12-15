# ミモ共通サービス 第1段階 実装計画

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** ミモのサービス（Cloudflare Worker）を作り、シフトノートのモックをその窓口（`/mimo/*`）でつなぎ直して、プロトタイプと同じ動きをサービス経由で再現する。費用の記録・月の上限・記録の伏せ字と 30 日での削除まで入れる。

**Architecture:** `service/` に Worker を置く。利用者ごとの会話の部屋は Durable Object `MimoSession`、会社ごとの出来事の配信は Durable Object `TenantHub`、費用と記録は D1。アプリとは設計書 6 章の窓口だけでつながり、通行証（HS256 の JWT）で利用者を表す。`apps/shiftnote-mock/` はプロトタイプのモック業務データを窓口の形で出す Node サーバー。画面部品 `mimo.js` はプロトタイプの `public/agent/` を移したもの。

**Tech Stack:** Cloudflare Workers（TypeScript）・Durable Objects・D1・Workers の静的アセット、`@anthropic-ai/sdk`、`@cfworker/json-schema`（Workers で動く JSON Schema の検証）、テストは `vitest` ＋ `@cloudflare/vitest-plugin`（`cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } })`、`applyD1Migrations`・`runInDurableObject` は `cloudflare:test` から）。モックは Node.js（ESM、`node:test`）。通しの確認は Playwright（このコンテナでは `require('playwright')` がそのまま使える）。

**Spec:** `docs/superpowers/specs/2026-12-15-mimo-service-design.md`

**範囲:** 設計書 14 章の 1 だけ。Mobital をつなぐ（14章の 2）と場面のテスト（14章の 3）は、この計画が終わってから別の計画にする。キャラクターのグラフィック（3D）は後で渡されるので、今は今のキャラクターのまま移す。

## Global Constraints

- 選択肢は1件につき 3 個まで。提案は1回に 5 件まで。ラベルは 20 文字まで、タイトルは 40 文字まで、要約は 300 文字まで（プロトタイプの `server/proposals.mjs` と同じ値）。
- データを変える操作は `POST /v1/choose`（利用者のボタン）からだけ実行する。AI のツールに操作を入れない。
- 実行内容は会話の部屋に保存した提案から引く。ブラウザから送られるのは `proposalId` と `optionId` だけ。
- アプリへの呼び出しには、利用者の通行証をそのまま付ける。会話の部屋の名前は通行証の `(app_id, tenant_id, user_id)` だけから作る（本文の値を使わない）。
- モデル: きっかけごとに設定。既定は `{"login":"claude-sonnet-5-5","user_message":"claude-sonnet-5-5","external_event":"claude-haiku-5-5","action_result":"claude-haiku-5-5"}`（変数 `MODEL_ROUTES`）。Sonnet 5.5・Opus 5.5 には `betas: ["server-side-fallback-2026-07-01"]` と `fallbacks: "default"` を付け、Haiku 5.5 には付けない。`output_config: { effort: "medium" }`。`max_tokens: 16000`。ストリーミングで呼び、クライアントのツールには `eager_input_streaming: true`。
- 1つのきっかけでの AI の呼び出しは最大 8 回。
- 料金（100万トークンあたりのドル）: Sonnet 5.5 入力 2・キャッシュ書き込み 2.5・キャッシュ読み取り 0.10・出力 10。Haiku 5.5 は入力の合計（入力＋書き込み＋読み取り）が 100,000 以下なら 入力 0.10・書き込み 0.125・読み取り 0.01・出力 0.50、超えたら 入力 0.50・書き込み 0.625・読み取り 0.05・出力 2.50。Opus 5.5 入力 4・書き込み 5・読み取り 0.20・出力 20。為替は変数 `FX_JPY_PER_USD`（既定 150）。
- 月の上限の既定は 1社 500 円（変数 `DEFAULT_BUDGET_YEN`）。知らせは 80% と 100% で、同じ月に同じ段階は1回。
- AI に送らないもの: 健康にかかわる理由、相談の本文、連絡先、給与・単価、住所、生年月日。アプリの窓口は自由記述の欄をそのまま返さない。
- 会話の部屋の中身と `proposal_log` は 30 日で消す。`usage_ledger` は消さない。
- 画面の移動（page_view）では AI を呼ばない。
- 利用者に見せる文は日本語。プロトタイプの言い回し（「残り◯件です」「対応事項は以上です」「では後ほど。残り◯件は、右下の私を押せばいつでも再開できます。」）を変えない。

## Review Focus

1. **通行証が会話の途中で切れる**（10 分放置してからボタンを押す）→ 画面部品が通行証を取り直して1回だけやり直し、利用者にはエラーを見せない。Task 12 の通しの確認で、通行証の期限を 5 秒にして確かめる。
2. **アプリの窓口が落ちている・エラーを返す** → 会話中なら AI にツールのエラーとして返して会話は続く。ボタンなら「処理できませんでした」の文を出し、提案は未処理のまま残る（もう一度押せる）。Task 9 にテストを入れる。
3. **会話の途中で上限を超える**（1つのきっかけで AI を何度も呼んでいる間に超える）→ 次の呼び出しの前に止め、そのきっかけは終える。すでに出したカードは残る。Task 8 にテストを入れる。
4. **伏せ字が業務の数字まで消す** → 「12/16 09:00〜15:00 3名」「残業 38.5 時間」はそのまま残る。Task 3 にテストを入れる。
5. **アプリのマニフェストの版が変わり、未処理の提案の操作が消えた** → ボタンを押すと「この操作は今は使えません」と出し、アプリは呼ばない。Task 9 にテストを入れる。

---

## ファイルの構成

```
service/                         ミモのサービス（Worker）
  package.json  wrangler.jsonc  tsconfig.json  vitest.config.ts  .dev.vars.example
  migrations/0001_init.sql       apps・tenant_budgets・usage_ledger・proposal_log・budget_alerts
  src/index.ts                   ルーター・CORS・定期処理。MimoSession と TenantHub を export
  src/contract.ts                窓口と画面の型（この計画のすべての型の元）
  src/auth.ts                    通行証の確認、署名付き要求の確認
  src/redact.ts                  伏せ字
  src/budget.ts                  料金の計算、記録、上限の確認、知らせ
  src/apps.ts                    アプリの登録の読み出し、AppClient（窓口の呼び出し）、マニフェストのキャッシュ
  src/proposals.ts               提案の検証・登録・画面向けの形
  src/prompt.ts                  指示文とツールをマニフェストから作る
  src/agent-rules.ts             AI なしの動き
  src/agent-live.ts              AI とのやりとり（モデルの使い分け・短い呼び出し・SILENT）
  src/model.ts                   ModelClient（Anthropic SDK の薄い包み。テストで差し替える）
  src/session.ts                 Durable Object MimoSession
  src/hub.ts                     Durable Object TenantHub
  public/mimo.v1.js  public/mimo.v1.css   画面部品（public/agent/ から移す）
  test/*.test.ts
apps/shiftnote-mock/             シフトノートのモック（Node）
  package.json  server.mjs  store.mjs  mimo-api.mjs  passport.mjs  knowledge.mjs
  public/index.html  public/app.js  public/styles.css
  test/*.test.mjs
e2e/walkthrough.cjs              通しの確認（Playwright）
```

プロトタイプの `server/`・`public/` は Task 12 で消す（中身は上へ移る）。

---

### Task 1: サービスの土台・型・D1

**Files:**
- Create: `service/package.json`, `service/wrangler.jsonc`, `service/tsconfig.json`, `service/vitest.config.ts`, `service/.dev.vars.example`, `service/migrations/0001_init.sql`, `service/src/contract.ts`, `service/src/index.ts`, `service/test/apply-migrations.ts`, `service/test/index.test.ts`
- Modify: `.gitignore`（`service/.dev.vars`・`service/.wrangler/` を足す）

**Interfaces:**
- Produces（`src/contract.ts`。以降のタスクはこの名前と形を使う）:

```ts
export type Priority = "high" | "normal" | "low";
export type Passport = { app_id: string; tenant_id: string; user_id: string; name: string; role: string; exp: number };
export type Page = { id: string; name: string; description: string; path?: string };
export type ReadDef = { name: string; description: string; params: JsonSchema; max_rows: number };
export type ActionDef = { name: string; description: string; params: JsonSchema; button_label_hint?: string; confirm?: string };
export type Manifest = {
  app_id: string; name: string; version: string; description: string;
  pages: Page[]; glossary: { term: string; meaning: string }[];
  reads: ReadDef[]; actions: ActionDef[];
  admin_roles: string[];            // 費用の知らせとオプションの案内を出すロール
  budget_upgrade_url?: string;
};
export type SuggestedAction = { action: string; label: string; params?: Record<string, unknown> };
export type AttentionItem = { id: string; kind: string; priority: Priority; title: string; facts: string; suggested_actions: SuggestedAction[]; page?: string };
export type AttentionList = { items: AttentionItem[]; total: number };
export type ReadResult = { rows: unknown[]; total: number; cursor?: string };
export type ActionResult = { ok: boolean; message: string };
export type HelpArticle = { title: string; body: string; url?: string };
export type Trigger =
  | { kind: "login"; page: string }
  | { kind: "user_message"; text: string }
  | { kind: "action_result"; proposalTitle: string; optionLabel: string; result: string }
  | { kind: "external_event"; text: string };
export type ProposalOption = { id: string; label: string; action: string; params?: Record<string, unknown>; page?: string };
export type Proposal = { id: string; title: string; summary: string; priority: Priority; options: ProposalOption[]; status: "open" | "done" | "dismissed"; createdAt: number };
export type ClientProposal = { id: string; title: string; summary: string; priority: Priority; options: { id: string; label: string; action: string; page?: string }[] };
export type AgentEvent =
  | { type: "mode"; mode: "live" | "rules" }
  | { type: "text"; text: string } | { type: "status"; text: string }
  | { type: "proposals"; proposals: ClientProposal[] }
  | { type: "notice"; text: string } | { type: "error"; text: string }
  | { type: "budget"; level: 80 | 100; upgradeUrl?: string }
  | { type: "silent" } | { type: "done" };
export type Emit = (e: AgentEvent) => void;
export type JsonSchema = Record<string, unknown>;
export interface Env {
  DB: D1Database; MIMO_SESSION: DurableObjectNamespace; TENANT_HUB: DurableObjectNamespace;
  ASSETS: Fetcher; ANTHROPIC_API_KEY?: string; AGENT_MODE?: "live" | "rules";
  MODEL_ROUTES: string; FX_JPY_PER_USD: string; DEFAULT_BUDGET_YEN: string;
  [secret: `APP_SECRET_${string}`]: string | undefined;
}
```

- Produces（`migrations/0001_init.sql`）:
  - `apps(app_id TEXT PRIMARY KEY, base_url TEXT NOT NULL, origin TEXT NOT NULL, secret_name TEXT NOT NULL)`
  - `tenant_budgets(app_id, tenant_id, budget_yen INTEGER NOT NULL, PRIMARY KEY(app_id, tenant_id))`
  - `usage_ledger(id INTEGER PRIMARY KEY, at INTEGER, app_id, tenant_id, user_id, trigger, model, input_tokens, cache_write_tokens, cache_read_tokens, output_tokens, cost_yen REAL)` と `(app_id, tenant_id, at)` の索引
  - `proposal_log(id INTEGER PRIMARY KEY, at INTEGER, app_id, tenant_id, user_id, proposal_id, title, summary, option_label, action, result_ok INTEGER, result_message)` と `at` の索引
  - `budget_alerts(app_id, tenant_id, month TEXT, level INTEGER, at INTEGER, PRIMARY KEY(app_id, tenant_id, month, level))`
- Produces（`wrangler.jsonc`）: `main: "src/index.ts"`、`compatibility_flags: ["nodejs_compat"]`、DO の束ね `MIMO_SESSION`→`MimoSession`・`TENANT_HUB`→`TenantHub`（`migrations` に `new_sqlite_classes`）、D1 `DB`、`assets: { directory: "public", binding: "ASSETS" }`、`triggers.crons: ["17 3 * * *"]`、vars の `MODEL_ROUTES`・`FX_JPY_PER_USD="150"`・`DEFAULT_BUDGET_YEN="500"`。
- Produces（`index.ts`）: `export default { fetch, scheduled }`。この時点では `GET /v1/health` → `200 {"ok":true}` と、それ以外は 404 `{"error":"not_found"}`。

- [ ] **Step 1: テストを書く** `test/index.test.ts`

```ts
import { SELF, env } from "cloudflare:test";
it("health", async () => {
  const r = await SELF.fetch("https://mimo.test/v1/health");
  expect(r.status).toBe(200); expect(await r.json()).toEqual({ ok: true });
});
it("migrations applied", async () => {
  const t = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
  expect(t.results.map((x: any) => x.name)).toEqual(expect.arrayContaining(["apps", "tenant_budgets", "usage_ledger", "proposal_log", "budget_alerts"]));
});
```

- [ ] **Step 2: 失敗を確かめる** — Run: `cd service && npm install && npx vitest run` / Expected: FAIL（`src/index.ts` が無い）
- [ ] **Step 3: 上の Interfaces どおりに作る。** `vitest.config.ts` は `cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" }, miniflare: { bindings: { TEST_MIGRATIONS: await readD1Migrations("migrations") } } })` と `setupFiles: ["./test/apply-migrations.ts"]`。`.dev.vars.example` に `APP_SECRET_SHIFTNOTE=dev-shiftnote-secret` と `# ANTHROPIC_API_KEY=` を書く。
- [ ] **Step 4: 通ることを確かめる** — Run: `npx vitest run` / Expected: PASS（2件）
- [ ] **Step 5: Commit** — `git add service .gitignore && git commit -m "service: scaffold Worker, contract types and D1 schema"`

---

### Task 2: 通行証と署名付き要求の確認

**Files:**
- Create: `service/src/auth.ts`, `service/test/auth.test.ts`

**Interfaces:**
- Consumes: `Passport`, `Env`（Task 1）
- Produces:
  - `signPassport(p: Passport, secret: string): Promise<string>`（テストとモックの確認用。HS256 の JWT）
  - `verifyPassport(token: string, secretFor: (appId: string) => string | undefined, now?: number): Promise<Passport>` — 失敗は `AuthError`（`code: "passport_invalid" | "passport_expired"`）を投げる。
  - `signBody(body: string, secret: string, ts: number): Promise<string>` と `verifySignedRequest(req: Request, secret: string, now?: number): Promise<string>`（本文を返す）。ヘッダーは `X-Mimo-Timestamp`（秒）と `X-Mimo-Signature`（`hex(HMAC-SHA256(secret, ts + "." + body))`）。時刻のずれは 300 秒まで。
  - `class AuthError extends Error { code: string; status: 401 }`
  - `appSecret(env: Env, secretName: string): string | undefined`

- [ ] **Step 1: テストを書く**

```ts
const P = { app_id: "shiftnote", tenant_id: "t1", user_id: "u0", name: "森", role: "manager", exp: 2_000_000_000 };
const sf = (id: string) => (id === "shiftnote" ? "s3cret" : undefined);
it("accepts a valid passport", async () => { expect(await verifyPassport(await signPassport(P, "s3cret"), sf, 1_900_000_000)).toEqual(P); });
it("rejects an expired passport", async () => { await expect(verifyPassport(await signPassport({ ...P, exp: 100 }, "s3cret"), sf, 200)).rejects.toMatchObject({ code: "passport_expired" }); });
it("rejects a wrong signature", async () => { await expect(verifyPassport(await signPassport(P, "other"), sf)).rejects.toMatchObject({ code: "passport_invalid" }); });
it("rejects an unknown app", async () => { await expect(verifyPassport(await signPassport({ ...P, app_id: "x" }, "s3cret"), sf)).rejects.toMatchObject({ code: "passport_invalid" }); });
it("rejects alg none", async () => { /* header {"alg":"none"} の token */ await expect(verifyPassport(noneToken(P), sf)).rejects.toMatchObject({ code: "passport_invalid" }); });
it("verifies a signed request and rejects tampering and stale timestamps", async () => {
  const body = '{"a":1}'; const ts = 1_900_000_000;
  const req = (b: string, t: number, sig: string) => new Request("https://x", { method: "POST", body: b, headers: { "X-Mimo-Timestamp": String(t), "X-Mimo-Signature": sig } });
  const sig = await signBody(body, "s3cret", ts);
  expect(await verifySignedRequest(req(body, ts, sig), "s3cret", ts)).toBe(body);
  await expect(verifySignedRequest(req('{"a":2}', ts, sig), "s3cret", ts)).rejects.toThrow();
  await expect(verifySignedRequest(req(body, ts, sig), "s3cret", ts + 301)).rejects.toThrow();
});
```

- [ ] **Step 2: 失敗を確かめる** — Run: `npx vitest run test/auth.test.ts` / Expected: FAIL
- [ ] **Step 3: 実装する。** WebCrypto（`crypto.subtle` の HMAC）で書く。署名の比較は長さをそろえた定数時間の比較にする。`alg` は `HS256` 以外を断る。`appSecret` は `env[secretName]` を返す。
- [ ] **Step 4: 通ることを確かめる** — Expected: PASS（6件）
- [ ] **Step 5: Commit** — `git commit -m "service: passport and signed-request verification"`

---

### Task 3: 伏せ字

**Files:**
- Create: `service/src/redact.ts`, `service/test/redact.test.ts`

**Interfaces:**
- Produces: `redact(text: string): string` — 電話番号（`0` で始まる 10〜11 桁、ハイフンあり・なし、`+81`）、メールアドレス、郵便番号（`〒` 付き・`123-4567`）と、それに続く住所（都道府県名で始まり、句読点・改行までの部分）を `***` にする。

- [ ] **Step 1: テストを書く**

```ts
it.each([
  ["電話は090-1234-5678です", "電話は***です"],
  ["連絡先 0312345678", "連絡先 ***"],
  ["+81 90 1234 5678 まで", "*** まで"],
  ["mail: a.b@example.co.jp", "mail: ***"],
  ["〒150-0001 東京都渋谷区神宮前1-2-3、よろしく", "*** ***、よろしく"],
])("masks %s", (input, out) => expect(redact(input)).toBe(out));
it.each([
  "12/16 09:00〜15:00 3名",
  "残業 38.5 時間（上限45時間）",
  "打刻修正 2件、15分",
  "2026-12-15 の日報",
])("keeps business numbers: %s", (s) => expect(redact(s)).toBe(s));
```

- [ ] **Step 2: 失敗を確かめる** — Expected: FAIL
- [ ] **Step 3: 正規表現で実装する。** 日付（`YYYY-MM-DD`・`M/D`）と時刻（`HH:MM`）に当たらない形にする。
- [ ] **Step 4: 通ることを確かめる** — Expected: PASS（9件）
- [ ] **Step 5: Commit** — `git commit -m "service: redact contact details and addresses"`

---

### Task 4: 費用の計算・記録・月の上限

**Files:**
- Create: `service/src/budget.ts`, `service/test/budget.test.ts`
- Modify: `service/src/index.ts`（`PUT /v1/tenants/:tenant_id/budget`）

**Interfaces:**
- Consumes: `Env`, `verifySignedRequest`, `appSecret`（Task 2）
- Produces:
  - `type Usage = { input_tokens: number; cache_creation_input_tokens?: number | null; cache_read_input_tokens?: number | null; output_tokens: number }`
  - `costYen(model: string, u: Usage, fx: number): number`（Global Constraints の料金表。知らないモデルは Opus 5.5 の料金で計算する）
  - `monthKey(at: number): string`（`"2026-12"`。日本時間）
  - `recordUsage(env: Env, row: { at: number; app_id: string; tenant_id: string; user_id: string; trigger: string; model: string; usage: Usage }): Promise<number>`（記録した円を返す）
  - `budgetStatus(env: Env, app_id: string, tenant_id: string, at: number): Promise<{ used: number; cap: number; allowed: boolean; newAlert: 80 | 100 | null }>` — `allowed` は `used < cap`。80%・100% を初めて超えたときだけ `budget_alerts` に入れて `newAlert` を返す。
  - `PUT /v1/tenants/:tenant_id/budget`: ヘッダー `X-Mimo-App` のアプリの鍵で `verifySignedRequest`。本文 `{"budget_yen": number}`（0 以上の整数）。`200 {"ok":true}`。

- [ ] **Step 1: テストを書く**

```ts
it("prices Sonnet 5.5", () => {
  expect(costYen("claude-sonnet-5-5", { input_tokens: 1000, cache_creation_input_tokens: 2000, cache_read_input_tokens: 10000, output_tokens: 500 }, 150)).toBeCloseTo(1.95, 5);
});
it("prices Haiku 5.5 on both tiers", () => {
  expect(costYen("claude-haiku-5-5", { input_tokens: 50_000, output_tokens: 1000 }, 150)).toBeCloseTo((50_000 * 0.10 + 1000 * 0.50) / 1e6 * 150, 6);
  expect(costYen("claude-haiku-5-5", { input_tokens: 100_001, output_tokens: 1000 }, 150)).toBeCloseTo((100_001 * 0.50 + 1000 * 2.50) / 1e6 * 150, 6);
});
it("blocks at the cap and alerts once per level", async () => {
  // DEFAULT_BUDGET_YEN=500。399円 → allowed・alert なし、+1円で 400 → newAlert 80、同じ月にもう一度 → null、500 → allowed false・newAlert 100
});
it("uses the tenant budget when set and starts over next month", async () => { /* tenant_budgets に 1000 → 600 円使っても allowed。翌月の at では used 0 */ });
it("budget PUT requires the app signature", async () => { /* 署名なし 401、正しい署名で 200 と tenant_budgets の行 */ });
```

- [ ] **Step 2: 失敗を確かめる** — Expected: FAIL
- [ ] **Step 3: 実装する。** 月の合計は `SUM(cost_yen) FROM usage_ledger WHERE app_id=? AND tenant_id=? AND at>=月初 AND at<翌月初`。知らせは `INSERT OR IGNORE INTO budget_alerts` の `changes` で初回かを判断する。
- [ ] **Step 4: 通ることを確かめる** — Expected: PASS
- [ ] **Step 5: Commit** — `git commit -m "service: usage cost ledger and monthly budget"`

---

### Task 5: アプリの登録と窓口の呼び出し

**Files:**
- Create: `service/src/apps.ts`, `service/test/apps.test.ts`
- Modify: `service/src/index.ts`（登録したアプリの `origin` だけに CORS を返す。`OPTIONS` の事前確認、許可ヘッダー `Authorization, Content-Type`）

**Interfaces:**
- Consumes: `Manifest`, `AttentionList`, `ReadResult`, `ActionResult`, `HelpArticle`, `Env`
- Produces:
  - `type AppRecord = { app_id: string; base_url: string; origin: string; secret_name: string }`
  - `getApp(env: Env, appId: string): Promise<AppRecord | null>`
  - `class AppClient { constructor(app: AppRecord, passport: string, fetcher?: typeof fetch) }` と、そのメソッド `manifest(): Promise<Manifest>`・`attention(): Promise<AttentionList>`・`read(name: string, params: unknown): Promise<ReadResult>`・`action(name: string, params: unknown, idempotencyKey: string): Promise<ActionResult>`・`helpSearch(q: string): Promise<HelpArticle[]>`。窓口は設計書 6 章のパス。すべて `Authorization: Bearer <passport>`、タイムアウト 10 秒。2xx 以外と時間切れは `AppError { status: number; message: string }` を投げる。
  - `validateManifest(m: unknown): Manifest`（必須の欄と、`reads`・`actions` の名前が `^[a-z][a-z0-9_]{0,63}$` であることを確かめる。違えば `AppError`）
  - マニフェストのキャッシュ: `cachedManifest(env, client, appId): Promise<Manifest>` は isolate 内のメモリに `app_id` ごとに 5 分持つ。

- [ ] **Step 1: テストを書く**（`fetcher` に偽の fetch を渡す）

```ts
it("sends the passport and parses attention", async () => { /* 偽 fetch が受けた URL が base_url + "/mimo/attention"、ヘッダー Authorization: Bearer tok を確かめる */ });
it("sends idempotency key on actions", async () => { /* 本文 {"params":{...},"idempotency_key":"p1:p1o1"} */ });
it("throws AppError on 500 and on timeout", async () => { /* 500 → AppError status 500; 応答しない fetch → AppError（10秒。vi.useFakeTimers） */ });
it("rejects a manifest with a bad action name", () => { expect(() => validateManifest({ ...M, actions: [{ ...M.actions[0], name: "Drop Table" }] })).toThrow(); });
it("answers CORS preflight only for registered origins", async () => { /* apps に origin http://localhost:5173 → Access-Control-Allow-Origin 一致。ほかの origin → ヘッダーなし */ });
```

- [ ] **Step 2: 失敗を確かめる** — Expected: FAIL
- [ ] **Step 3: 実装する。**
- [ ] **Step 4: 通ることを確かめる** — Expected: PASS
- [ ] **Step 5: Commit** — `git commit -m "service: app registry, app endpoint client and CORS"`

---

### Task 6: 提案の検証と、指示文・ツールの組み立て

**Files:**
- Create: `service/src/proposals.ts`, `service/src/prompt.ts`, `service/test/proposals.test.ts`, `service/test/prompt.test.ts`

**Interfaces:**
- Consumes: `Manifest`, `Proposal`, `ClientProposal`, `Trigger`, `AttentionList`
- Produces:
  - `validateProposals(input: unknown, m: Manifest): { ok: true; proposals: Omit<Proposal, "id" | "status" | "createdAt" | "options"> & { options: Omit<ProposalOption, "id">[] }[] } | { ok: false; errors: string[] }` — 件数・文字数（Global Constraints）、`action` がマニフェストの `actions` の名前か `open_page`・`dismiss` であること、`params` が その操作の `params`（JSON Schema、`@cfworker/json-schema` の `Validator`）に合うこと、`open_page` の `page` がマニフェストの `pages` にあることを確かめる。
  - `type ProposalStore = { seq: number; proposals: Map<string, Proposal> }`（提案の `kind` に要対応の項目の `id` を入れられるよう、`Proposal` に任意の `kind?: string` を足す）
  - `registerProposals(store: ProposalStore, list, now: number): ClientProposal[]`（ID は `p{seq}`、選択肢は `p{seq}o{n}`）
  - `toClient(p: Proposal): ClientProposal`（`params` を出さない）
  - `openProposals(store: ProposalStore): Proposal[]`
  - `buildSystem(m: Manifest): string` — プロトタイプの `SYSTEM`（`server/agent-live.mjs`）の共通部分に、アプリ名・説明・画面の一覧・用語集・操作の一覧（名前と説明）を差し込む。ヘルプ記事は入れない（`search_help` で取る）。「AI に送らないもの」をデータに見つけても話題にしない旨を足す。
  - `buildTools(m: Manifest, opts: { short: boolean }): Tool[]` — `short: false` のとき: マニフェストの `reads` を1つずつツールに（名前・説明・`input_schema` はそのまま）、`get_attention`（引数なし）、`search_help`（`{ q: string }`）、`propose_actions`（`action` の enum はマニフェストの操作名＋`open_page`＋`dismiss`、`params` は object、`page` の enum はマニフェストの画面 ID）。`short: true` のとき: `get_attention` と `propose_actions` だけ。どのツールにも `eager_input_streaming: true`。
  - `describeTrigger(t: Trigger, ctx: { userName: string; open: Proposal[]; attentionTotal?: number; notes: string[]; now: Date }): string` — プロトタイプの `describeTrigger` から、`snapshot` の丸ごとを外したもの。`notes` があれば先頭に `[その間のできごと]` として並べる。

- [ ] **Step 1: テストを書く**

```ts
it("rejects 4 options, unknown action, bad params and unknown page", () => {
  const r = validateProposals({ proposals: [{ title: "t", summary: "s", priority: "high", options: [o, o, o, o] }] }, M); expect(r.ok).toBe(false);
  expect(validateProposals(one({ action: "delete_all" }), M).ok).toBe(false);
  expect(validateProposals(one({ action: "send_report_reminders", params: { employee_ids: "e1" } }), M).ok).toBe(false);
  expect(validateProposals(one({ action: "open_page", page: "nowhere" }), M).ok).toBe(false);
});
it("registers ids and hides params from the client", () => {
  const store = { seq: 0, proposals: new Map() };
  const [c] = registerProposals(store, okList, 1); expect(c.id).toBe("p1"); expect(c.options[0].id).toBe("p1o1");
  expect(JSON.stringify(c)).not.toContain("employee_ids");
});
it("builds one tool per read plus the fixed tools, deterministically", () => {
  const t = buildTools(M, { short: false });
  expect(t.map((x) => x.name)).toEqual([...M.reads.map((r) => r.name), "get_attention", "search_help", "propose_actions"]);
  expect(JSON.stringify(buildTools(M, { short: false }))).toBe(JSON.stringify(t));
  expect(buildTools(M, { short: true }).map((x) => x.name)).toEqual(["get_attention", "propose_actions"]);
});
it("puts app name and pages in the system prompt", () => { const s = buildSystem(M); expect(s).toContain(M.name); expect(s).toContain("シフト"); });
```

- [ ] **Step 2: 失敗を確かめる** — Expected: FAIL
- [ ] **Step 3: 実装する。**
- [ ] **Step 4: 通ることを確かめる** — Expected: PASS
- [ ] **Step 5: Commit** — `git commit -m "service: manifest-driven proposals, system prompt and tools"`

---

### Task 7: AI なしの動き

**Files:**
- Create: `service/src/agent-rules.ts`, `service/test/agent-rules.test.ts`

**Interfaces:**
- Consumes: `Trigger`, `AttentionList`, `Emit`, `registerProposals`, `openProposals`
- Produces: `runRulesTurn(ctx: { trigger: Trigger; userName: string; attention: () => Promise<AttentionList>; store: ProposalStore; emit: Emit; reason: "no_ai" | "budget" | "error"; helpUrl?: string }): Promise<void>` — プロトタイプの `server/agent-demo.mjs` を要対応の一覧で動くようにしたもの。
  - login: 未処理の提案と同じ `id` の項目は出さない（項目の `id` を提案の `kind` として保存）。項目の `suggested_actions` を選択肢にし（3 個まで）、残りの枠に `page` があれば「画面を開く」（`open_page`）を足す。文は「おはようございます、{name}さん。いま対応が必要なことが{n}件あります。急ぎのものから順にお見せします。」／ 0 件なら「おはようございます、{name}さん。いま対応が必要なことはありません。」
  - action_result: 残り 0 件なら「反映しました。対応事項は以上です。お疲れさまでした。」、ほかは「反映しました。残り{n}件です。」
  - external_event: 新しい項目があれば「{text}。確認をお願いします。」とカード。なければ `silent`。
  - `reason` が `budget` のときは、最初に `{type:"notice", text:"今月のAI利用枠を使い切りました（来月1日に戻ります）。"}` を出す。
  - user_message: `reason` が `budget` なら「今月のAI利用枠を使い切ったため、質問にはお答えできません。」＋ヘルプの案内。そのほかは「いまはAIに接続していないため、自由な質問にはお答えできません。」
  - 最初に `{type:"mode", mode:"rules"}` を出す。

- [ ] **Step 1: テストを書く** — 上の4つのきっかけごとに、出たイベントの列（`text` をつなげた文・`proposals` の件数と選択肢の数が 3 以下・`silent`）を確かめる。login を2回呼んでも同じ項目のカードが2回出ないこと。
- [ ] **Step 2: 失敗を確かめる** — Expected: FAIL
- [ ] **Step 3: 実装する。**
- [ ] **Step 4: 通ることを確かめる** — Expected: PASS
- [ ] **Step 5: Commit** — `git commit -m "service: rules-only turns built on the attention list"`

---

### Task 8: AI とのやりとり

**Files:**
- Create: `service/src/model.ts`, `service/src/agent-live.ts`, `service/test/agent-live.test.ts`

**Interfaces:**
- Consumes: `buildSystem`, `buildTools`, `describeTrigger`, `validateProposals`, `registerProposals`, `costYen`/`recordUsage`/`budgetStatus`, `AppClient`, `redact`
- Produces:
  - `interface ModelClient { create(params: Record<string, unknown>, onText: (delta: string) => void): Promise<Message> }`（`Message` は `@anthropic-ai/sdk` の `Anthropic.Beta.BetaMessage`）
  - `anthropicModelClient(apiKey: string): ModelClient` — `client.beta.messages.stream(params)` の `text` を `onText` に流し、`finalMessage()` を返す。
  - `modelFor(trigger: Trigger["kind"], routes: string): string`
  - `requestParams(model: string, system: string, tools: Tool[], messages: unknown[]): Record<string, unknown>` — Global Constraints のとおり（Haiku には `betas`・`fallbacks` を付けない。`system` は `cache_control: {type:"ephemeral"}` 付きの1ブロック、トップレベルにも `cache_control`）。
  - `runLiveTurn(ctx: { trigger: Trigger; passport: Passport; manifest: Manifest; app: AppClient; model: ModelClient; env: Env; session: { messages: unknown[]; notes: string[]; store: ProposalStore }; emit: Emit; now: () => number }): Promise<void>`

動き（プロトタイプの `liveLoop` からの変更点だけ）:
- `login` で `session.messages = []`・`session.notes = []` にしてから始める（履歴をログインごとに区切る）。
- `login` 以外でも、きっかけの前に `JSON.stringify(session.messages).length` が 100,000 文字を超えていたら、同じように履歴を区切る（設計書 10 章の「1回の入力は 5万トークン以内」の目安。古い部分だけを消すと思考のブロックが使えなくなるので、丸ごと区切る。未処理の提案は `describeTrigger` に出るので失われない）。
- `user_message` の文は `redact` してから履歴に入れる。アシスタントの返答（`message.content`）は書き換えない（思考のブロックを壊さないため）。
- モデルが Haiku 5.5 のきっかけ（既定では `external_event`・`action_result`）は短い呼び出し: 履歴を使わず `[{role:"user", content: describeTrigger(...)}]` だけで、ツールは `buildTools(m, {short:true})`。話した文と出した提案のタイトルを1行にまとめて `session.notes` に足す。`session.messages` には触れない。
- 毎回の呼び出しの前に `budgetStatus` を見る。`allowed` でなければ、まだ何も出していないきっかけなら `runRulesTurn(reason:"budget")`、出したあとならそこで終える。`newAlert` があり、通行証のロールがマニフェストの `admin_roles` に入っていれば `{type:"budget", level, upgradeUrl: manifest.budget_upgrade_url}` を出す。
- 呼び出しのたびに `recordUsage`（`message.model` で計算）。
- ツール: `reads` の名前 → `app.read`、`get_attention` → `app.attention`、`search_help` → `app.helpSearch`、`propose_actions` → `validateProposals`→`registerProposals`。`AppError` は `is_error: true` のツールの結果として返し、会話は続ける。
- `SILENT` の扱い・拒否（`stop_reason: "refusal"`）・ツールの入力が途中で切れたときの扱いは、プロトタイプと同じ。API のエラーは投げる（呼び出し側が AI なしに切り替える）。

- [ ] **Step 1: テストを書く**（台本どおりに応答を返す偽の `ModelClient` と、偽の `AppClient` を使う）

```ts
it("login: tool call, proposals, text, usage recorded", async () => { /* 台本: tool_use(propose_actions) → end_turn のテキスト。emit に proposals と text。usage_ledger に2行。model は claude-sonnet-5-5 */ });
it("external_event on Haiku is short and leaves the history alone", async () => {
  /* 事前に session.messages に3件。呼ばれた params.model が claude-haiku-5-5、params.messages.length が 1、params に fallbacks が無い、session.messages は3件のまま、session.notes が1件 */
});
it("SILENT emits silent and no text", async () => { /* 台本: "SILENT" → emit に silent のみ */ });
it("stops calling the model when the budget runs out mid-turn", async () => { /* 1回目の呼び出しの記録で上限に達する → 2回目の create は呼ばれない。カードは出たまま */ });
it("falls back to rules when the budget is exhausted before the turn", async () => { /* create が呼ばれず、mode rules が出る */ });
it("emits a budget alert only to admin roles", async () => { /* 80% を越えた呼び出しの後、role が admin_roles にあれば budget イベント、なければ出さない */ });
it("returns app errors to the model as tool errors", async () => { /* app.read が AppError → 次の create の messages に is_error: true の tool_result */ });
it("redacts user text before it enters the history", async () => { /* user_message "090-1234-5678 に電話して" → session.messages の最後の user に *** */ });
it("login resets the history", async () => { /* 事前に messages 5件 → login 後の1回目の params.messages.length が 1 */ });
it("starts a fresh history when it grows past 100,000 characters", async () => { /* 事前に大きな messages → user_message の1回目の params.messages.length が 1 */ });
```

- [ ] **Step 2: 失敗を確かめる** — Expected: FAIL
- [ ] **Step 3: 実装する。**
- [ ] **Step 4: 通ることを確かめる** — Expected: PASS
- [ ] **Step 5: Commit** — `git commit -m "service: live agent loop with model routing, budget and redaction"`

---

### Task 9: 会話の部屋（MimoSession）と会話・ボタンの受け口

**Files:**
- Create: `service/src/session.ts`, `service/test/session.test.ts`
- Modify: `service/src/index.ts`

**Interfaces:**
- Consumes: Task 2〜8 のすべて
- Produces:
  - `class MimoSession extends DurableObject<Env>`。部屋の名前は `` `${app_id}:${tenant_id}:${user_id}` ``（`env.MIMO_SESSION.idFromName`）。ストレージのキー `state` に `{ messages, notes, seq, proposals: [id, Proposal][], lastActive }`。
  - 受け口（Worker が通行証を確かめてから部屋へ渡す。通行証は `Authorization: Bearer`）:
    - `POST /v1/turn` 本文 `{ trigger: Trigger }` → `text/event-stream`、`data: <AgentEvent JSON>\n\n` の列、最後に `done`。同じ部屋のきっかけは順番に処理する。モードは `AGENT_MODE`（未設定なら `ANTHROPIC_API_KEY` があれば live、なければ rules）。live で API のエラーが出たら `{type:"notice", text:"AIに接続できなかったため、簡易モードで応答しています。"}` を出して `runRulesTurn(reason:"error")`。
    - `POST /v1/choose` 本文 `{ proposalId, optionId }` → JSON。プロトタイプの `handleAction`（`server/index.mjs`）と同じ応答の形 `{ ok, message, kind: "executed" | "navigate", page?, proposalTitle, optionLabel, remaining }`。見つからなければ 404、処理済みなら 409。操作名が今のマニフェストに無ければ `{ ok:false, message:"この操作は今は使えません。" }` でアプリを呼ばない（提案は未処理のまま）。`AppError` のときは `{ ok:false, message:"処理できませんでした。少し待ってからもう一度お試しください。" }` で提案は未処理のまま。成功・`ok:false` の結果（対象が処理済みなど）のときは提案を閉じる。`idempotency_key` は `` `${proposalId}:${optionId}` ``。`proposal_log` に1行（タイトル・要約・結果の文は `redact` を通す）。
    - `GET /v1/state` → `{ openProposals: ClientProposal[], budget: { used, cap } }`
  - 30 日での削除: 部屋は毎回 `lastActive` を更新し、`setAlarm(lastActive + 30日)`。`alarm()` で `deleteAll()`。`scheduled()` で `DELETE FROM proposal_log WHERE at < now - 30日`。

- [ ] **Step 1: テストを書く**（`SELF.fetch` とテスト用の通行証。アプリの窓口は `fetchMock` か、`AppClient` の fetcher を差し替えられる作りにして偽にする）

```ts
it("401 without passport, and a passport cannot reach another user's room", async () => { /* 本文に別の user_id を書いても、部屋は通行証の user から決まる */ });
it("executes an action exactly once", async () => { /* choose 2回 → 1回目 200 executed、2回目 409。アプリの action は1回だけ呼ばれ、idempotency_key は p1:p1o1 */ });
it("keeps the proposal open when the app fails", async () => { /* app 500 → ok:false の文、もう一度 choose できる */ });
it("refuses an action that disappeared from the manifest", async () => { /* マニフェストの版を変えて操作を消す → ok:false「この操作は今は使えません。」、アプリは呼ばれない */ });
it("dismiss and open_page never call the app", async () => {});
it("logs redacted proposals", async () => { /* proposal_log の summary に 090-1234-5678 が残らない */ });
it("serializes turns of the same room", async () => { /* 2つの turn を同時に送る → 2つ目の最初のイベントは1つ目の done の後 */ });
it("alarm wipes the room and cron purges old logs", async () => { /* runInDurableObject で alarm() → state が消える。31日前の proposal_log が scheduled で消える */ });
```

- [ ] **Step 2: 失敗を確かめる** — Expected: FAIL
- [ ] **Step 3: 実装する。**
- [ ] **Step 4: 通ることを確かめる** — Run: `npx vitest run` / Expected: 全件 PASS
- [ ] **Step 5: Commit** — `git commit -m "service: MimoSession durable object, turn/choose/state endpoints and retention"`

---

### Task 10: 出来事の配信（TenantHub）

**Files:**
- Create: `service/src/hub.ts`, `service/test/hub.test.ts`
- Modify: `service/src/index.ts`

**Interfaces:**
- Produces:
  - `class TenantHub extends DurableObject<Env>`。名前は `` `${app_id}:${tenant_id}` ``。
  - `GET /v1/stream`（通行証）→ `text/event-stream`。最初に `: connected\n\n`。部屋は接続を `user_id` ごとに持ち、切れたら外す。
  - `POST /v1/events`（ヘッダー `X-Mimo-App` のアプリの鍵で `verifySignedRequest`）本文は設計書 6.6 の形。`text` を `redact` してから、`user_ids` があればその人の接続に、なければ全員に `data: {"type":"external_event","text":...}\n\n` を流す。`202 {"delivered": n}`。
  - 画面側は、受け取った出来事で `POST /v1/turn`（`external_event`）を呼ぶ（Task 11）。

- [ ] **Step 1: テストを書く** — 署名なし・間違いは 401。2人の接続のうち `user_ids:["u1"]` なら u1 にだけ届く。省けば両方に届く。別の会社（tenant）の接続には届かない。`text` の電話番号が伏せられている。
- [ ] **Step 2: 失敗を確かめる** — Expected: FAIL
- [ ] **Step 3: 実装する。** 接続は `TransformStream` の writer で持つ（SSE は休止できないので、利用者が多い段階では WebSocket の休止に移す。今回はしない）。
- [ ] **Step 4: 通ることを確かめる** — Expected: PASS
- [ ] **Step 5: Commit** — `git commit -m "service: tenant event hub with signed app events"`

---

### Task 11: 画面部品 mimo.js と、シフトノートのモックの窓口

**Files:**
- Create: `service/public/mimo.v1.js`, `service/public/mimo.v1.css`（`public/agent/agent.js`・`agent.css` から移す）
- Create: `apps/shiftnote-mock/package.json`, `server.mjs`, `mimo-api.mjs`, `passport.mjs`, `test/mimo-api.test.mjs`
- Move: `server/store.mjs`・`server/knowledge.mjs` → `apps/shiftnote-mock/`、`public/index.html`・`app.js`・`styles.css` → `apps/shiftnote-mock/public/`

**Interfaces:**
- `mimo.v1.js`（`<script src=".../mimo.v1.js" data-app="shiftnote" data-token-url="/mimo/token" data-service="http://localhost:8787" async>`）:
  - 起動時に `POST data-token-url`（Cookie 付き、同じオリジン）で `{ token, exp }` を受け、以後のサービスへの呼び出しに `Authorization: Bearer` で付ける。`exp` の 60 秒前と、サービスが `401 passport_expired` を返したときに取り直し、その要求を1回だけやり直す。
  - `/v1/turn`・`/v1/choose`・`/v1/state`・`/v1/stream` を使う。ストリームは `fetch` で読む（ヘッダーを付けるため。`EventSource` は使わない）。切れたら 3 秒後につなぎ直す。
  - `mimo:navigate-request`（`detail: { page }`）と `mimo:state-changed` を `window` に出す。page_view は送らない。
  - `budget` イベントで、パネルに「今月のAI利用枠の{level}%に達しました」と、`upgradeUrl` があれば「利用枠を増やす」のリンクを出す。
  - 結果の表示は `ok` のときだけ「✓」を付ける（失敗に ✓ が付いていた不具合の修正）。
  - `data-accent` があれば、その色をアクセントの色（`--agent-accent`）にする。
  - そのほかの動き（隅と右上の行き来、「後で」、再開、急ぎの順の並べ替え、連打の防止、カーソルが乗っている間は閉じない）は `public/agent/agent.js` のまま。
- シフトノートのモック（ポート 5173）:
  - `POST /mimo/token`: デモなので Cookie は見ず、`{ app_id:"shiftnote", tenant_id:"demo", user_id:"u0", name:"森", role:"manager", exp: 今+PASSPORT_TTL_SECONDS（既定 600） }` を `APP_SECRET`（既定 `dev-shiftnote-secret`）で署名して返す。
  - `GET /mimo/manifest`: 画面 5 つ（プロトタイプの `PAGES`）、読み取り 6 つ（`get_time_corrections`・`get_shifts`・`get_daily_reports`・`get_overtime`・`get_paid_leave`・`get_employees`、`max_rows` 20）、操作 5 つ（`approve_time_corrections`・`reject_time_corrections` は `{record_ids: string[]}`、`contact_shift_candidates` は `{shift_id: string, employee_ids: string[]}`、`send_report_reminders` は `{employee_ids: string[]}`、`send_notice` は `{employee_ids: string[], message: string(maxLength 200)}`）、`admin_roles: ["manager"]`。
  - `GET /mimo/attention`: `server/agent-demo.mjs` の `buildProposals` の判断を項目にしたもの。欠員の `facts` は「{名前}さんから欠勤連絡」とし、欠勤の理由は入れない。
  - `POST /mimo/read/:name`: `store.readers` を呼び、`max_rows` で切る。打刻修正の `reason`（自由記述）は返さない。
  - `POST /mimo/actions/:name`: `store.executeAction` を呼ぶ。同じ `idempotency_key` は前の結果を返す。
  - `GET /mimo/help/search?q=`: `knowledge.mjs` の記事を見出しと本文の語の一致で数え、上位 3 件。
  - `/mimo/*` はすべて通行証を `passport.mjs` の `verifyPassport` で確かめ、だめなら 401。
  - 出来事（`store.onExternalEvent`）は、サービスの `POST /v1/events` に署名付きで送る。
  - 画面（`public/app.js`）は `createAgent` の import をやめ、`index.html` に `mimo.v1.js` の1行を入れる（`integrity` と `crossorigin="anonymous"` 付き。値は `npm run dev` の前に `mimo.v1.js` から計算して入れる小さなスクリプト `apps/shiftnote-mock/scripts/sri.mjs` で書き換える）。`mimo:navigate-request` で画面を移し、`mimo:state-changed` で `/api/state` を読み直す。左下のデモ操作はそのまま。

- [ ] **Step 1: モックの窓口のテストを書く**（`node:test`）

```js
test("rejects calls without a passport", async () => { /* /mimo/attention → 401 */ });
test("attention has no health reason and at most 3 suggested actions per item", async () => { /* JSON に "体調不良" が無い */ });
test("reads are capped and drop free text", async () => { /* get_time_corrections の行に reason が無い */ });
test("actions are idempotent", async () => { /* 同じ key で2回 → 2回目は同じ message、承認待ちは1回分だけ減る */ });
test("help search returns at most 3 articles", async () => {});
```

- [ ] **Step 2: 失敗を確かめる** — Run: `cd apps/shiftnote-mock && node --test` / Expected: FAIL
- [ ] **Step 3: モックの窓口を実装し、画面ファイルを移す。** `passport.mjs` は `node:crypto` の HMAC で、サービスの Task 2 と同じ形の JWT を作り、確かめる。
- [ ] **Step 4: 通ることを確かめる** — Expected: PASS
- [ ] **Step 5: `mimo.v1.js`・`.css` を移して書き換える**（確認は Task 12 の通しの確認で行う）
- [ ] **Step 6: Commit** — `git commit -m "mimo.js client and shift-note mock behind the /mimo contract"`

---

### Task 12: 通しの確認・開発の手順・古いプロトタイプの片付け

**Files:**
- Create: `e2e/walkthrough.cjs`, `service/scripts/seed-dev.sql`（`apps` に shiftnote を登録: `base_url` と `origin` は `http://localhost:5173`、`secret_name` は `APP_SECRET_SHIFTNOTE`）
- Modify: `README.md`（起動の手順・構成図・「自分のサービスに組み込むには」を窓口の約束に書き換える）、ルートの `package.json`（`npm run dev` でサービスとモックを両方起動、`npm test` で両方のテスト、`npm run e2e`）
- Delete: `server/`、`public/`（Task 11 で移したもの）

**Interfaces:**
- Consumes: すべて。通しの確認は AI なし（`AGENT_MODE=rules`）で動かす。費用がかからず、API キーも要らない。

- [ ] **Step 1: 通しの確認を書く** `e2e/walkthrough.cjs` — 前に手で確かめた流れを、そのまま検査にする:
  1. ログインで「対応が必要なことが4件」の文と、最初のカード「12/16 早番に欠員 1名」。どのカードも選択肢は 3 個以下。
  2. 「シフト画面を開く」で画面が移り、承認待ちの数字は変わらない。
  3. 「候補者に連絡する」で「✓ …勤務依頼を送りました」と「反映しました。残り3件です。」。
  4. 「後で」を 6 回押しても「では後ほど。」は1回、パネルは閉じ、隅の数字は 3。キャラクターを押すと同じカードから再開。
  5. 全部処理すると「対応事項は以上です」。カーソルをパネルから外すと 2.5 秒以内に隅へ戻る。
  6. 「欠勤連絡が入る」を「後で」の最中に起こすと、再開時に「12/16 遅番に欠員 1名」が先頭。
  7. 通行証の期限を 5 秒（モックを `PASSPORT_TTL_SECONDS=5` で起動）にして 7 秒待ってからボタンを押しても、結果の文が出る（エラーが出ない）。
  8. 画面を移動しても `/v1/turn` は呼ばれない（要求を数える）。
- [ ] **Step 2: 失敗を確かめる** — Run: `npm run e2e` / Expected: 足りない部分で FAIL
- [ ] **Step 3: 足りない部分を直し、`seed-dev.sql`・ルートの `package.json`・README を書く。** `npm run dev` は `service` で `wrangler d1 migrations apply DB --local && wrangler d1 execute DB --local --file scripts/seed-dev.sql && wrangler dev`（8787）とモック（5173）を並べて起動する。
- [ ] **Step 4: 通ることを確かめる** — Run: `npm test && npm run e2e` / Expected: すべて PASS
- [ ] **Step 5: 古いプロトタイプを消し、もう一度確かめる** — `git rm -r server public` のあと `npm test && npm run e2e` / Expected: PASS
- [ ] **Step 6: AI ありで1回だけ手で確かめる（API キーがあるときだけ）** — `service/.dev.vars` に `ANTHROPIC_API_KEY` を入れ、`AGENT_MODE=live npm run dev`。ログイン・ボタン・出来事・質問を1回ずつ行い、サービスのログの費用の記録と、`usage_ledger` の行を確かめる。キーが無ければ、このステップは行わず、行っていないと報告する。
- [ ] **Step 7: Commit** — `git commit -m "e2e walkthrough, dev scripts, README; remove the old prototype server"`
