# ミモのクレジットと全アカウント管理 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 会社（サービス × 会社）ごとのクレジット台帳（月の込み分・購入残高・月の上限）で AI の利用を止め、各サービスには署名付き API を、運営者には全アカウントの管理画面を用意する。

**Architecture:** 新しいモジュール `service/src/credits.ts` が台帳の唯一の窓口。消費は今の `usage_ledger` に `credits` 列を足して積み、購入・返金・付与・調整は `credit_entries` に1件1行で積み、月は `account_months` の行（開く→締める）で持つ。残高は読むたびに記録から計算する。今の `budgetStatus`・`tenant_budgets`・`budget_alerts`・`PUT /v1/tenants/:id/budget` は置き換えてなくす。

**Tech Stack:** Cloudflare Workers・D1・Durable Objects、TypeScript、vitest + `@cloudflare/vitest-plugin`、管理画面はビルドなしの素の JS、e2e は Playwright（`e2e/*.cjs`）。

**Spec:** `docs/superpowers/specs/2026-12-18-mimo-credits-design.md`

## Global Constraints

- 1クレジット = 1円（税別）相当。消費 = `costYen × 倍率`。倍率はサービスごとの設定で、その時点の値を `usage_ledger.credits` に書く。
- サービスの設定がないときの値：込み分 **1000**、上限 **5000**、天井 **20000**、倍率 **2**（`FALLBACK_SETTINGS`）。
- 月は日本時間（今の `monthKey`・`monthRange` を使う）。
- 使えるのは `used < cap` かつ（`used < allowance` または `purchased > 0`）のとき。止まった状態は `stopped_cap` を `stopped_no_credits` より先に判定する。
- `usage_ledger`・`credit_entries`・`account_months` は消さない。`credit_entries` は書き換えない。
- サービスからの呼び出しは今の署名（`verifyAppRequest`：`X-Mimo-App`・`X-Mimo-Timestamp`・`X-Mimo-Signature`）。自分の `app_id` の会社だけ扱う。
- 運営者の API は今の `handleAdmin`（`ADMIN_TOKEN`）の下。エラーは日本語の `error` 文（管理画面がそのまま出す）。サービス向け API のエラーはコード（`error: "ref_conflict"` など）。
- 運営者が書く `note` は保存前に `redact()` を通す。`name` は100文字まで、`note` は200文字まで、`ref_id` は1〜200文字。
- クレジット数（購入・返金・付与）は 1〜10,000,000 の整数。調整は −10,000,000〜10,000,000 の 0 以外の整数。込み分・上限・天井は 0〜10,000,000 の整数。倍率は 0 より大きく 10 以下。
- API が返すクレジットの数は小数第1位に丸める（`round1`）。内部は REAL のまま。
- AI（会話のツール）からはクレジットに触れない。新しいツールを足さない。
- コミットはパスを指定して行い、メッセージの末尾に次の2行を付ける：
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` と `Claude-Session: https://claude.ai/code/session_01SLz7xZYtPhLpJQ8sBaCTyX`
- テスト：`cd service && npx vitest run <file>`（1ファイル）、全体は リポジトリ直下で `npm test`。e2e は `npm run e2e`（AI を呼ばない）。

## Review Focus

1. **同じ支払いが二度届く**（順番に・同時に）→ クレジットは1回分だけ増え、2回目は前の結果を返す。→ Task 2 のテスト `purchase with the same ref_id twice adds once, also when sent together`。
2. **月をまたいで、しばらく使われなかった会社**（12月に使い、1月に込み分が変わり、2月に初めて読まれる）→ 12月は12月の込み分で締まる。→ Task 1 のテスト `a month closed late keeps the allowance it had`。
3. **別のサービスが同じ会社 ID を使う** → 自分のサービスの会社しか読めず変えられない。→ Task 4 のテスト `one app cannot see another app's account with the same tenant_id`。
4. **超過で購入残高がマイナス** → 次の購入はまずマイナスを埋め、その残りだけが使える。→ Task 2 のテスト `a purchase first fills a negative balance`。
5. **使用量より小さい上限に変える／天井を超える上限** → すぐ `stopped_cap`／400 で天井を返す。→ Task 2 のテスト `cap below used stops at once; cap over the ceiling is refused with the ceiling`。

---

## File Structure

- Create `service/migrations/0005_credits.sql` — 新しい表、`usage_ledger.credits`、今の予算の移しかえ。
- Create `service/migrations/0006_drop_budgets.sql`（Task 4）— 古い `tenant_budgets`・`budget_alerts` を消す。
- Create `service/src/credits.ts` — 台帳のすべて（設定・状態・締め・記録・一覧・知らせ）。
- Modify `service/src/budget.ts` — `recordUsage` が `credits` も書く。`budgetStatus`・`parseBudgetBody`・`setBudget` を消す。
- Modify `service/src/agent-live.ts`・`agent-rules.ts`・`session.ts`・`contract.ts` — 判断と知らせを台帳に切りかえ。
- Modify `service/public/mimo.v1.js` — 知らせの文。
- Create `service/src/accounts-api.ts` — サービス向け `/v1/accounts*`。Modify `service/src/index.ts`。
- Create `service/src/accounts-admin.ts` — 運営者向け `/v1/admin/accounts*` ほか。Modify `service/src/admin.ts`。
- Modify `service/public/admin/index.html`・`admin.js`・`admin.css` — 「アカウント」の節。
- Create `e2e/accounts.cjs`。Modify `package.json`（e2e）。
- Tests: Create `service/test/credits.test.ts`・`service/test/accounts-api.test.ts`。Modify `budget.test.ts`・`agent-live.test.ts`・`agent-rules.test.ts`・`session.test.ts`・`index.test.ts`・`admin.test.ts`。
- Docs: `README.md`・`docs/share/mobital-request.md`（第2部）・`docs/share/mimo-overview.md`（費用の節）。

---

### Task 1: 表と、今月の状態を出す台帳の芯

**Files:**
- Create: `service/migrations/0005_credits.sql`, `service/src/credits.ts`
- Modify: `service/src/budget.ts`
- Test: `service/test/credits.test.ts`, `service/test/budget.test.ts`

**Interfaces:**
- Produces（`credits.ts`）:
  - `type CreditSettings = { allowance: number; cap: number; cap_max: number; multiplier: number }`
  - `const FALLBACK_SETTINGS: CreditSettings = { allowance: 1000, cap: 5000, cap_max: 20000, multiplier: 2 }`
  - `serviceSettings(env: Env, app_id: string): Promise<CreditSettings>`
  - `type AccountState = "ok" | "on_purchase" | "stopped_no_credits" | "stopped_cap"`
  - `type AccountStatus = { app_id: string; tenant_id: string; name: string | null; month: string; allowance: number; used: number; from_allowance: number; from_purchase: number; purchased: number; cap: number; cap_max: number; state: AccountState }`
  - `accountStatus(env: Env, app_id: string, tenant_id: string, at: number): Promise<AccountStatus>`（行がなければ作る。数は丸めない）
  - `closePastMonths(env: Env, at: number, app_id?: string, tenant_id?: string): Promise<void>`
  - `isStopped(s: AccountStatus): boolean`
  - `round1(n: number): number`
- Produces（`budget.ts`）: `recordUsage(env, row)` は今の引数のまま、`usage_ledger.credits` に `yen × serviceSettings().multiplier` も書く。戻り値は今まで通り円。

**表（0005_credits.sql）** — 列名はこの通りに。
- `ALTER TABLE usage_ledger ADD COLUMN credits REAL NOT NULL DEFAULT 0;` → `UPDATE usage_ledger SET credits = cost_yen * 2;`
- `credit_settings (app_id TEXT PRIMARY KEY, allowance INTEGER NOT NULL, cap INTEGER NOT NULL, cap_max INTEGER NOT NULL, multiplier REAL NOT NULL, updated_at INTEGER NOT NULL)`
- `accounts (app_id, tenant_id, name TEXT, allowance INTEGER, cap INTEGER, cap_max INTEGER, created_month TEXT NOT NULL, PRIMARY KEY (app_id, tenant_id))` — `allowance`・`cap`・`cap_max` は NULL ならサービスの値。
- `account_months (app_id, tenant_id, month TEXT, start_at INTEGER NOT NULL, end_at INTEGER NOT NULL, allowance INTEGER NOT NULL, used REAL, from_purchase REAL, closed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (app_id, tenant_id, month))`
- `credit_entries (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, app_id, tenant_id, kind TEXT NOT NULL, credits INTEGER NOT NULL, ref_id TEXT NOT NULL, refund_of TEXT, note TEXT, actor TEXT NOT NULL, UNIQUE (app_id, tenant_id, ref_id))` と `(app_id, tenant_id, refund_of)` の索引。
- `credit_alerts (app_id, tenant_id, month, kind TEXT, at INTEGER NOT NULL, PRIMARY KEY (app_id, tenant_id, month, kind))`
- 移しかえ：`INSERT INTO accounts (app_id, tenant_id, allowance, created_month) SELECT app_id, tenant_id, budget_yen * 2, strftime('%Y-%m', 'now', '+9 hours') FROM tenant_budgets;`（古い表はまだ消さない。今の `budgetStatus` が Task 3 まで使うため。消すのは Task 4 の `0006`）

**状態の計算（accountStatus）**
1. `accounts` に `INSERT OR IGNORE`（`created_month = monthKey(at)`）。
2. `closePastMonths(env, at, app_id, tenant_id)`：`closed = 0 AND end_at <= at` の行を、`used = その範囲の usage_ledger.credits の合計`、`from_purchase = max(0, used − allowance)`、`closed = 1` にする（行ごとの範囲は `start_at`・`end_at`。1つの UPDATE 文の副問い合わせで、全行まとめて）。
3. 今月の行を `INSERT OR IGNORE`（`start_at, end_at = monthRange(at)`、`allowance` = 会社の値 ?? サービスの値）。
4. `used` = 今月の `usage_ledger.credits` の合計。`allowance` = 今月の行の値。`from_allowance = min(used, allowance)`、`from_purchase = max(0, used − allowance)`、`purchased = Σcredit_entries.credits − Σ(締めた行の from_purchase) − from_purchase`。
5. `cap` = 会社 ?? サービス、`cap_max` = 会社 ?? サービス。`state`：`used >= cap` → `stopped_cap`、そうでなく `used >= allowance && purchased <= 0` → `stopped_no_credits`、そうでなく `used >= allowance` → `on_purchase`、ほかは `ok`。

- [ ] **Step 1: 失敗するテストを書く**（`credits.test.ts`。`DEC = Date.UTC(2026, 11, 15, 3)`、使用は `usage_ledger` へ `credits` を直接 INSERT する helper `use(tenant, credits, at)`、購入は `credit_entries` へ直接 INSERT する helper `entry(tenant, credits, ref)`）

```ts
it("a new account gets the fallback settings", async () => {
  expect(await accountStatus(env, "shiftnote", "t1", DEC)).toMatchObject({ month: "2026-12", allowance: 1000, used: 0, purchased: 0, cap: 5000, cap_max: 20000, state: "ok" });
});
it("uses the allowance, then purchased credits, then stops", async () => {
  await use("t2", 999, DEC);
  expect((await accountStatus(env, "shiftnote", "t2", DEC)).state).toBe("ok");
  await use("t2", 1, DEC);
  expect((await accountStatus(env, "shiftnote", "t2", DEC)).state).toBe("stopped_no_credits");
  await entry("t2", 300, "p1");
  expect(await accountStatus(env, "shiftnote", "t2", DEC)).toMatchObject({ state: "on_purchase", purchased: 300 });
  await use("t2", 300, DEC);
  expect(await accountStatus(env, "shiftnote", "t2", DEC)).toMatchObject({ from_purchase: 300, purchased: 0, state: "stopped_no_credits" });
});
it("the cap stops even with credits left", async () => {
  await env.DB.prepare("INSERT INTO accounts (app_id, tenant_id, cap, created_month) VALUES ('shiftnote', 't3', 1200, '2026-12')").run();
  await entry("t3", 5000, "p1");
  await use("t3", 1200, DEC);
  expect(await accountStatus(env, "shiftnote", "t3", DEC)).toMatchObject({ state: "stopped_cap", purchased: 4800 });
});
it("the allowance starts over next month and purchased credits carry over", async () => {
  await entry("t4", 500, "p1");
  await use("t4", 1200, DEC);
  await accountStatus(env, "shiftnote", "t4", DEC);
  expect(await accountStatus(env, "shiftnote", "t4", Date.UTC(2027, 0, 10))).toMatchObject({ month: "2027-01", used: 0, purchased: 300, state: "ok" });
});
it("a month closed late keeps the allowance it had", async () => {
  await use("t5", 1500, DEC);
  await entry("t5", 1000, "p1");
  await accountStatus(env, "shiftnote", "t5", DEC); // opens December with 1000
  await env.DB.prepare("INSERT INTO credit_settings VALUES ('shiftnote', 3000, 5000, 20000, 2, 0)").run();
  expect(await accountStatus(env, "shiftnote", "t5", Date.UTC(2027, 1, 3))).toMatchObject({ allowance: 3000, purchased: 500 }); // Dec used 500 of purchased
});
it("months before the account was created are not counted", async () => {
  await use("t6", 5000, Date.UTC(2026, 10, 10)); // November
  expect(await accountStatus(env, "shiftnote", "t6", DEC)).toMatchObject({ used: 0, purchased: 0, state: "ok" });
});
```

`budget.test.ts`：`records usage and returns its cost` に `expect(row.credits).toBeCloseTo(3.9, 5)` を足す（ほかの予算のテストは Task 3・4 で消す）。

- [ ] **Step 2: 実行して失敗を確かめる** — Run: `cd service && npx vitest run test/credits.test.ts test/budget.test.ts` / Expected: FAIL（`credits` モジュールがない・列がない）
- [ ] **Step 3: 表と `credits.ts` の上の関数を作り、`recordUsage` に `credits` を足す**（古い `budgetStatus` などはまだ残す）
- [ ] **Step 4: 全体を通す** — Run: リポジトリ直下で `npm test` / Expected: PASS
- [ ] **Step 5: Commit** — `git add -- service/migrations/0005_credits.sql service/src/credits.ts service/src/budget.ts service/test/credits.test.ts service/test/budget.test.ts && git commit -m "クレジットの台帳の表と、今月の状態の計算" -- <同じパス>`

---

### Task 2: 記録・設定の変更・履歴・一覧・知らせ

**Files:**
- Modify: `service/src/credits.ts`
- Test: `service/test/credits.test.ts`

**Interfaces:**
- Consumes: Task 1 のすべて。
- Produces（`credits.ts`）:
  - `type EntryKind = "purchase" | "refund" | "grant" | "adjust"`
  - `type EntryInput = { kind: EntryKind; credits: number; ref_id: string; refund_of?: string; note?: string; actor: "service" | "operator" }` — `credits` は常に正（調整だけ符号つき）。返金は負で保存。
  - `type CreditEntry = { id: number; at: number; kind: EntryKind; credits: number; ref_id: string; refund_of: string | null; note: string | null; actor: string }`
  - `addEntry(env, app_id, tenant_id, input: EntryInput, at): Promise<{ entry: CreditEntry; replayed: boolean; status: AccountStatus } | { error: "ref_conflict" | "unknown_purchase" | "over_refund" }>`
  - `type AccountPatch = { name?: string | null; allowance?: number | null; cap?: number | null; cap_max?: number | null }`
  - `updateAccount(env, app_id, tenant_id, patch: AccountPatch, at): Promise<AccountStatus | { error: "over_cap_max"; cap_max: number }>` — `cap_max` を変えてよいのは運営者だけ（呼ぶ側で落とす）。`allowance` を変えたら今月の開いた行の `allowance` も書き換える。
  - `saveServiceSettings(env, app_id, s: CreditSettings, at): Promise<void>` — 保存し、`accounts.allowance IS NULL` の会社の今月の開いた行の `allowance` を1文で書き換える。
  - `accountHistory(env, app_id, tenant_id, at): Promise<{ months: { month: string; allowance: number; used: number; from_purchase: number; closed: boolean }[]; entries: CreditEntry[] }>` — 月は新しい順に12、記録は新しい順に100。
  - `listAccounts(env, app_id: string | null, at): Promise<AccountStatus[]>` — 先に `closePastMonths(env, at, app_id)`、そのあと GROUP BY の問い合わせ数本で全社分を作る（会社ごとに `accountStatus` を回さない）。今月の行がない会社も `accounts` にあれば出す（`used` 0）。
  - `type CreditAlert = "allowance_80" | "allowance_100" | "no_credits" | "cap_80" | "cap_100"`
  - `claimCreditAlert(env, s: AccountStatus, at): Promise<CreditAlert | null>` — 条件を満たすものを `credit_alerts` に `INSERT OR IGNORE` し、新しく入ったうち一番重いもの（`cap_100` > `no_credits` > `cap_80` > `allowance_100` > `allowance_80`）を返す。条件：`allowance_80` は `used >= allowance × 0.8`、`allowance_100` は `used >= allowance && purchased > 0`、`no_credits` は `state === "stopped_no_credits"`、`cap_80` は `used >= cap × 0.8`、`cap_100` は `state === "stopped_cap"`。`allowance` が 0 のときは `allowance_*` を出さない。

**返金の決まり**：`refund_of` の `purchase` が同じ会社にない → `unknown_purchase`。`credits` > 元の購入 − それまでの返金、または `credits` > `purchased` → `over_refund`。
**同じ ref_id**：同じ会社に同じ `ref_id` があり、`kind`・`credits`・`refund_of` が同じ → `replayed: true` で前の記録を返す。違えば `ref_conflict`。同時に2つ来ても1件だけ入る（`UNIQUE` 制約で `INSERT` が負けたら、読み直して上の判定をする）。

- [ ] **Step 1: 失敗するテストを書く**

```ts
it("purchase with the same ref_id twice adds once, also when sent together", async () => {
  const p = { kind: "purchase", credits: 500, ref_id: "pay_1", actor: "service" } as const;
  const [a, b] = await Promise.all([addEntry(env, "shiftnote", "e1", p, DEC), addEntry(env, "shiftnote", "e1", p, DEC)]);
  expect([a, b].filter((r) => "replayed" in r && r.replayed)).toHaveLength(1);
  const again = await addEntry(env, "shiftnote", "e1", p, DEC);
  expect(again).toMatchObject({ replayed: true, status: { purchased: 500 } });
  expect(await addEntry(env, "shiftnote", "e1", { ...p, credits: 600 }, DEC)).toEqual({ error: "ref_conflict" });
});
it("refunds only what is unused and only up to the purchase", async () => {
  await addEntry(env, "shiftnote", "e2", { kind: "purchase", credits: 500, ref_id: "pay_1", actor: "service" }, DEC);
  await addEntry(env, "shiftnote", "e2", { kind: "grant", credits: 1000, ref_id: "g1", note: "おわび", actor: "operator" }, DEC);
  expect(await addEntry(env, "shiftnote", "e2", { kind: "refund", credits: 100, ref_id: "r0", refund_of: "nope", actor: "service" }, DEC)).toEqual({ error: "unknown_purchase" });
  expect(await addEntry(env, "shiftnote", "e2", { kind: "refund", credits: 300, ref_id: "r1", refund_of: "pay_1", actor: "service" }, DEC)).toMatchObject({ status: { purchased: 1200 } });
  expect(await addEntry(env, "shiftnote", "e2", { kind: "refund", credits: 201, ref_id: "r2", refund_of: "pay_1", actor: "service" }, DEC)).toEqual({ error: "over_refund" });
});
it("a purchase first fills a negative balance", async () => {
  await use("e3", 1050, DEC); // allowance 1000, 50 over with nothing bought
  expect((await accountStatus(env, "shiftnote", "e3", DEC)).purchased).toBe(-50);
  expect((await addEntry(env, "shiftnote", "e3", { kind: "purchase", credits: 100, ref_id: "p", actor: "service" }, DEC) as any).status).toMatchObject({ purchased: 50, state: "on_purchase" });
});
it("cap below used stops at once; cap over the ceiling is refused with the ceiling", async () => {
  await use("e4", 300, DEC);
  expect(await updateAccount(env, "shiftnote", "e4", { cap: 200 }, DEC)).toMatchObject({ cap: 200, state: "stopped_cap" });
  expect(await updateAccount(env, "shiftnote", "e4", { cap: 20001 }, DEC)).toEqual({ error: "over_cap_max", cap_max: 20000 });
  expect(await updateAccount(env, "shiftnote", "e4", { cap: null }, DEC)).toMatchObject({ cap: 5000, state: "ok" });
});
it("changing the allowance changes this month only", async () => {
  await use("e5", 800, DEC);
  await accountStatus(env, "shiftnote", "e5", DEC);
  await updateAccount(env, "shiftnote", "e5", { allowance: 500 }, Date.UTC(2027, 0, 5));
  expect((await accountHistory(env, "shiftnote", "e5", Date.UTC(2027, 0, 5))).months).toEqual([
    expect.objectContaining({ month: "2027-01", allowance: 500, closed: false }),
    expect.objectContaining({ month: "2026-12", allowance: 1000, used: 800, from_purchase: 0, closed: true }),
  ]);
});
it("service settings move this month's allowance for accounts without their own", async () => {
  await accountStatus(env, "shiftnote", "e6", DEC);
  await updateAccount(env, "shiftnote", "e7", { allowance: 50 }, DEC);
  await saveServiceSettings(env, "shiftnote", { allowance: 2000, cap: 6000, cap_max: 30000, multiplier: 2.5 }, DEC);
  expect((await accountStatus(env, "shiftnote", "e6", DEC)).allowance).toBe(2000);
  expect((await accountStatus(env, "shiftnote", "e7", DEC)).allowance).toBe(50);
});
it("lists every account of an app with the same numbers as accountStatus", async () => {
  // e1..e4 from above plus one on another app
  const list = await listAccounts(env, "shiftnote", DEC);
  for (const s of list) expect(s).toEqual(await accountStatus(env, "shiftnote", s.tenant_id, DEC));
  expect(list.every((s) => s.app_id === "shiftnote")).toBe(true);
});
it("claims each alert once a month, the heaviest first", async () => {
  await use("e8", 850, DEC);
  expect(await claimCreditAlert(env, await accountStatus(env, "shiftnote", "e8", DEC), DEC)).toBe("allowance_80");
  expect(await claimCreditAlert(env, await accountStatus(env, "shiftnote", "e8", DEC), DEC)).toBeNull();
  await use("e8", 200, DEC);
  expect(await claimCreditAlert(env, await accountStatus(env, "shiftnote", "e8", DEC), DEC)).toBe("no_credits");
});
```

（テストはファイルの中で独立させる：会社 ID を分け、`lists every account…` は自分で数社を作ってから比べる。上の「e1..e4 from above」は、そのテストの中で作り直す意味。）

- [ ] **Step 2: 実行して失敗を確かめる** — Run: `cd service && npx vitest run test/credits.test.ts` / Expected: FAIL（`addEntry` などがない）
- [ ] **Step 3: 上の関数を `credits.ts` に作る**
- [ ] **Step 4: 実行して通る** — Run: 同上 / Expected: PASS
- [ ] **Step 5: Commit** — `git add -- service/src/credits.ts service/test/credits.test.ts && git commit -m "クレジットの記録・設定の変更・履歴・一覧・知らせ" -- <同じパス>`

---

### Task 3: 会話で使う（止める・知らせる・簡易モードの文）

**Files:**
- Modify: `service/src/agent-live.ts`, `service/src/agent-rules.ts`, `service/src/session.ts`, `service/src/contract.ts`（`DEFAULT_BUDGET_YEN` も消す）, `service/src/budget.ts`（`budgetStatus` を消す）, `service/wrangler.jsonc`（`DEFAULT_BUDGET_YEN` を消す）, `service/public/mimo.v1.js`, `apps/shiftnote-mock/public/index.html`（SRI を `node apps/shiftnote-mock/scripts/sri.mjs` で作り直す）
- Test: `service/test/agent-live.test.ts`, `service/test/agent-rules.test.ts`, `service/test/session.test.ts`, `service/test/budget.test.ts`（`blocks at the cap…`・`uses the tenant budget…` を消す）

**Interfaces:**
- Consumes: `accountStatus`, `isStopped`, `claimCreditAlert`, `CreditAlert`, `AccountState`。
- Produces:
  - `contract.ts`：`AgentEvent` の `{ type: "budget"; level: 80 | 100; upgradeUrl?: string }` を `{ type: "budget"; kind: CreditAlert; upgradeUrl?: string }` に。`upgradeUrl` は `kind` が `allowance_80`・`allowance_100`・`no_credits` のときだけ付ける。
  - `agent-rules.ts`：`RulesReason = "no_ai" | "no_credits" | "cap" | "error"`。
  - `session.ts` の `/v1/state`：`budget` を `credits: { used, cap, state }` に（`round1`）。

**文（この通りに）**
- 簡易モードの知らせ（agent-rules の `notice`、agent-live の途中で止まったときの `notice` も同じ）：
  - `no_credits`：「AIのクレジットがなくなりました（込み分は来月1日に戻ります）。」
  - `cap`：「今月のAIの上限に達しました（来月1日に戻ります）。」
- 質問への答え（`user_message`）：
  - `no_credits`：「AIのクレジットがなくなったため、質問にはお答えできません。」＋今の `help` の文
  - `cap`：「今月のAIの上限に達したため、質問にはお答えできません。」＋今の `help` の文
- ウィジェットの知らせ（`budgetNotice(kind, upgradeUrl)`、リンクの文は「クレジットを追加」）：
  - `allowance_80`：「今月の込み分の80%を使いました。」
  - `allowance_100`：「今月の込み分を使い切りました。ここからは追加のクレジットを使います。」
  - `no_credits`：「AIのクレジットがなくなりました。追加すると、またAIでお答えします。」
  - `cap_80`：「今月の上限の80%を使いました。」
  - `cap_100`：「今月の上限に達しました。上限は会社の管理者が変えられます。」

- [ ] **Step 1: テストを直して失敗させる** — `agent-live.test.ts` の `tenant_budgets` を使う5つを、`accounts` に `cap` や `allowance` を入れる形に書きかえる：
  - `stops calling the model when the budget runs out mid-turn`：`allowance: 1`（購入なし）→ 1回で止まり、`notice` が「AIのクレジットがなくなりました（込み分は来月1日に戻ります）。」
  - `falls back to rules when the budget is exhausted before the turn`：`allowance: 0` → `mode: rules`。
  - 新しく `falls back to rules with the cap notice when the cap is reached`：`cap: 0` と購入 1000 → `notice` が「今月のAIの上限に達しました（来月1日に戻ります）。」
  - `emits a budget alert only to admin roles`：`allowance: 10` と、呼ぶ前の消費 8.5 クレジットを入れておく → admin のときだけ `e.type === "budget" && e.kind === "allowance_80" && e.upgradeUrl === M.budget_upgrade_url`。
  - `the budget fallback points to the app's help center…`：`allowance: 0`、文は「AIのクレジットがなくなったため、質問にはお答えできません。」で始まる。
  - `agent-rules.test.ts`：`"budget"` を `"no_credits"` と `"cap"` に分け、上の文を確かめる。
  - `session.test.ts` `state reports open proposals and the month's credits`：`expect(s.credits).toEqual({ used: 0, cap: 5000, state: "ok" })`。
- [ ] **Step 2: 実行して失敗を確かめる** — Run: `cd service && npx vitest run test/agent-live.test.ts test/agent-rules.test.ts test/session.test.ts` / Expected: FAIL
- [ ] **Step 3: 作る** — agent-live の `budgetAllows` を「`accountStatus` → admin なら `claimCreditAlert` → 新しい知らせを `emit` → 止まっていれば `reason`（`stopped_cap` → `"cap"`、`stopped_no_credits` → `"no_credits"`）を覚えて false」に。agent-rules・session・contract・mimo.v1.js を上の通りに。SRI を作り直す。
- [ ] **Step 4: 全体を通す** — Run: リポジトリ直下で `npm test` / Expected: PASS（型チェックも通る）
- [ ] **Step 5: Commit** — `git add -- service/src/agent-live.ts service/src/agent-rules.ts service/src/session.ts service/src/contract.ts service/src/budget.ts service/wrangler.jsonc service/public/mimo.v1.js apps/shiftnote-mock/public/index.html service/test/agent-live.test.ts service/test/agent-rules.test.ts service/test/session.test.ts service/test/budget.test.ts && git commit -m "会話の判断と知らせをクレジットの台帳に切りかえる" -- <同じパス>`

---

### Task 4: サービス向けの API

**Files:**
- Create: `service/src/accounts-api.ts`, `service/migrations/0006_drop_budgets.sql`（`DROP TABLE tenant_budgets; DROP TABLE budget_alerts;`）
- Modify: `service/src/index.ts`（`/v1/tenants/:id/budget` を消し、`handleAccounts` を呼ぶ）, `service/src/budget.ts`（`parseBudgetBody`・`setBudget` を消す）, `service/vitest.config.ts`（`APP_SECRET_OTHER`）
- Test: `service/test/accounts-api.test.ts`, `service/test/budget.test.ts`（`budget PUT…` を消す）, `service/test/index.test.ts`（表の一覧を `["apps", "usage_ledger", "proposal_log", "credit_settings", "accounts", "account_months", "credit_entries", "credit_alerts"]` を含み、`tenant_budgets`・`budget_alerts` を含まない形に）

**Interfaces:**
- Consumes: Task 1・2 の関数。`index.ts` の `verifyAppRequest`（`accounts-api.ts` から使えるよう export する）。
- Produces: `handleAccounts(req: Request, env: Env, now: number): Promise<Response | null>` — `/v1/accounts` で始まらなければ null。

| メソッドとパス | 本文 | 返すもの |
|---|---|---|
| `GET /v1/accounts` | — | `{ accounts: AccountView[], next: string \| null }`（`?cursor=` は会社 ID。会社 ID の順に100件ずつ） |
| `GET /v1/accounts/:tenant_id` | — | `AccountView` |
| `GET /v1/accounts/:tenant_id/history` | — | `accountHistory` の結果（数は `round1`） |
| `POST /v1/accounts/:tenant_id/credits` | `{ kind: "purchase" \| "refund", credits, ref_id, refund_of?, note? }` | 201 `{ entry, account }`／同じものの再送は 200 `{ entry, account, replayed: true }`／409 `{ error: "ref_conflict" \| "over_refund" }`／404 `{ error: "unknown_purchase" }` |
| `PATCH /v1/accounts/:tenant_id` | `{ name?, allowance?, cap? }`（`cap_max` は 400） | `AccountView`／400 `{ error: "over_cap_max", cap_max }` |

- `AccountView` = `AccountStatus` から `app_id` を除き、数を `round1` したもの。
- 署名がない・違う → 401 `{ error: "signature_invalid" }`。本文の形が違う → 400 `{ error: "bad_request" }`。
- 返金は `refund_of` が必須。`kind` が `grant`・`adjust` なら 400（運営者だけ）。

- [ ] **Step 1: 失敗するテストを書く**（署名は今の `budget.test.ts` の `signRequest` の使い方をまねた helper `signed(method, path, body?, app = "shiftnote")`。2つ目のアプリ `other`（`APP_SECRET_OTHER` は vitest の bindings に足す）も登録）
  - `needs the app signature`（署名なし → 401）
  - `reads a new account with the fallback numbers`（`GET /v1/accounts/acme` → `{ allowance: 1000, cap: 5000, cap_max: 20000, state: "ok", purchased: 0 }`）
  - `purchase is idempotent by ref_id`（201 → 200 `replayed: true` → 中身違いで 409 `ref_conflict`）
  - `refund needs refund_of and stays within the purchase`
  - `PATCH sets name, allowance and cap; cap over the ceiling is 400 with the ceiling; cap_max is refused`
  - `one app cannot see another app's account with the same tenant_id`（`other` で `acme` を読む → `purchased: 0`、`shiftnote` の購入が見えない。`other` の一覧に `shiftnote` の会社が出ない）
  - `lists accounts in pages of 100`（101社を作り、1ページ目 100件・`next` あり、2ページ目 1件・`next: null`）
  - `the old budget endpoint is gone`（`PUT /v1/tenants/x/budget` → 404）
- [ ] **Step 2: 実行して失敗を確かめる** — Run: `cd service && npx vitest run test/accounts-api.test.ts` / Expected: FAIL
- [ ] **Step 3: `accounts-api.ts` を作り、`index.ts` につなぐ**
- [ ] **Step 4: 全体を通す** — Run: リポジトリ直下で `npm test` / Expected: PASS
- [ ] **Step 5: Commit** — `git add -- service/src/accounts-api.ts service/migrations/0006_drop_budgets.sql service/src/index.ts service/src/budget.ts service/vitest.config.ts service/test/accounts-api.test.ts service/test/budget.test.ts service/test/index.test.ts && git commit -m "サービス向けのクレジットの API" -- <同じパス>`

---

### Task 5: 運営者の API と管理画面の「アカウント」

**Files:**
- Create: `service/src/accounts-admin.ts`, `e2e/accounts.cjs`
- Modify: `service/src/admin.ts`, `service/public/admin/index.html`, `service/public/admin/admin.js`, `service/public/admin/admin.css`, `package.json`
- Test: `service/test/admin.test.ts`, `e2e/accounts.cjs`

**Interfaces:**
- Consumes: Task 1・2 の関数、`monthLearnCost(env, appId, now)`（`learn-store.ts`）、`redact`。
- Produces: `accountsAdmin(req: Request, url: URL, env: Env, now: number): Promise<Response | null>` — `handleAdmin` のトークン確認のあとで呼ぶ。

| メソッドとパス | 中身 |
|---|---|
| `GET /v1/admin/accounts?app=&sort=attention\|usage\|tenant` | `{ apps: string[], accounts: (AccountStatus & { last_used_at: number \| null })[]（round1） }`。`last_used_at` は `usage_ledger` の `MAX(at)`（GROUP BY で1本）。`app` なしは全サービス。`attention`（初期）は `stopped_cap`・`stopped_no_credits`・`on_purchase`・`ok` の順、同じ状態の中は `used / cap` の大きい順 |
| `GET /v1/admin/accounts/:app/:tenant` | `{ account, history, usage: { by_trigger: {trigger, calls, credits}[], by_user: {user_id, calls, credits}[] } }`（今月） |
| `POST /v1/admin/accounts/:app/:tenant/credits` | `{ kind: "grant" \| "adjust", credits, ref_id, note }`。`note` は必須（空なら 400「理由を書いてください。」）。`redact` して保存。`actor: "operator"` |
| `PATCH /v1/admin/accounts/:app/:tenant` | `{ name?, allowance?, cap?, cap_max? }`。天井超えは 400「上限は天井（N）以下にしてください。」 |
| `GET /v1/admin/credit-settings/:app` / `PUT` 同じ | `CreditSettings`（なければ `FALLBACK_SETTINGS` と `saved: false`）。`cap > cap_max` は 400「上限の初期値は天井以下にしてください。」 |
| `GET /v1/admin/credit-months?month=YYYY-MM` | サービスごとに `{ app_id, cost_yen, credits_used, credits_purchased, credits_refunded, credits_granted, learn_cost_yen }`（`month` なしは今月） |

**画面**：今の節の並びの最後に `<section id="accounts">` 見出し「アカウント」。
- 上：サービスの選択（`#accounts-app`、「すべて」あり）、並べ方（`#accounts-sort`）、月のまとめの表（`#credit-months`）、サービスの設定のフォーム（`#credit-settings`：込み分・上限・天井・倍率、保存ボタン。「すべて」のときは隠す）。
- 一覧の表（`#accounts-list`）：サービス・会社（`name` か ID）・今月の使用・込み分・購入残高・上限・最後に使った日・状態（日本語：利用中／購入分を利用中／クレジット切れ／上限に到達）。行を押すと詳細。
- 詳細（`#account-detail`）：数字、12か月の表、記録の表、今月の場面ごと・利用者ごとの表、付与・調整のフォーム（種類・数・理由。`ref_id` はフォームを開いたときに `crypto.randomUUID()`）、込み分・上限・天井のフォーム（空欄はサービスの値に戻す＝`null`）。

- [ ] **Step 1: 失敗するテストを書く**（`admin.test.ts` に。今のトークンの付け方をまねる）
  - `lists accounts across apps, those stopped first`
  - `shows one account with its history and this month's usage by trigger and user`
  - `grant needs a reason and is redacted`（`note: ""` → 400「理由を書いてください。」、`note: "連絡先 090-1234-5678"` は保存後に電話番号が伏せられている）
  - `adjust can be negative; the same ref_id is not added twice`
  - `operator can raise cap_max for one account`（`cap_max: 50000` のあと `cap: 40000` が通る）
  - `saves service settings and refuses a default cap over the ceiling`
  - `month summary separates real cost, credits and learning cost`
  - `needs the admin token`（トークンなし → 401）
- [ ] **Step 2: 実行して失敗を確かめる** — Run: `cd service && npx vitest run test/admin.test.ts` / Expected: FAIL
- [ ] **Step 3: `accounts-admin.ts` を作り `handleAdmin` から呼ぶ。画面を作る**
- [ ] **Step 4: vitest を通す** — Run: リポジトリ直下で `npm test` / Expected: PASS
- [ ] **Step 5: e2e を書く**（`e2e/accounts.cjs`。起動は `e2e/learn.cjs` の `boot()` と同じ形でサービスだけ起動、ポートは 8788、`--persist-to` は新しい一時フォルダ）
  - 署名付き API で `shiftnote` の会社 `e2e-co` に `PATCH { name: "テスト商事" }` と購入 300 を送る。
  - 管理画面にトークンで入り、「アカウント」に `テスト商事` の行があり、購入残高が 300。
  - 行を押して詳細を開き、付与 200・理由「おわび」を送ると、購入残高が 500、記録の表の先頭が「付与」「おわび」。
  - 上限に 30000（天井 20000 を超える）を入れて保存するとエラー文が出る。
  - Run: `node e2e/accounts.cjs` / Expected: すべて ✓、終了コード 0
- [ ] **Step 6: `package.json` の e2e の `swipe.cjs` のあとに `node e2e/accounts.cjs` を足し、`npm run e2e` を通す** — Expected: 終了コード 0
- [ ] **Step 7: Commit** — `git add -- service/src/accounts-admin.ts service/src/admin.ts service/public/admin/index.html service/public/admin/admin.js service/public/admin/admin.css service/test/admin.test.ts e2e/accounts.cjs package.json && git commit -m "運営者向けのアカウントの管理" -- <同じパス>`

---

### Task 6: 説明を書きかえる

**Files:**
- Modify: `README.md`, `docs/share/mobital-request.md`, `docs/share/mimo-overview.md`

- [ ] **Step 1: README** — 「費用と上限」にあたる節を、クレジット（単位・込み分・購入・上限・天井・倍率・サービスの設定がないときの値）、サービス向け API の表（Task 4）、管理画面の「アカウント」に書きかえる。`PUT /v1/tenants/:id/budget` と `DEFAULT_BUDGET_YEN` の記述を消す。e2e の説明に `accounts.cjs` を足す。
- [ ] **Step 2: 依頼書の第2部** — 見出しを「第2部：アカウント管理・課金」にし、「案」の言葉を外す。決定（請求は Mobital に統合・込み分＋追加購入・会社管理者が上限を天井まで変えられる・料金は実費の2倍・込み分はサービスごと）と、B1〜B4 を Task 4 の API の名前と本文の形で書く（B2 は `POST /v1/accounts/:tenant_id/credits` に Stripe の支払い番号を `ref_id` に、返金は返金番号を `ref_id`・元の支払い番号を `refund_of` に）。`A3` の `budget_upgrade_url` の説明の「第2部で確定します」を「クレジットの購入と上限の画面（例：`/admin#account/billing`）」に。冒頭の状態の行も直す。最後の「確認したいこと」に「Mobital の込み分の値（プランごと）」を足す。
- [ ] **Step 3: 社内資料** — `mimo-overview.md` の費用の節を、円の上限からクレジットの説明に書きかえる。
- [ ] **Step 4: 確かめる** — Run: `grep -rn "tenant_budgets\|DEFAULT_BUDGET_YEN\|/budget\b" README.md docs/share service/src` / Expected: 何も出ない
- [ ] **Step 5: Commit** — `git add -- README.md docs/share/mobital-request.md docs/share/mimo-overview.md && git commit -m "クレジットの説明に書きかえる（README・依頼書の第2部・社内資料）" -- <同じパス>`

---

## 本番に出すとき（計画の外。利用者に確かめてから）

- 本番の `tenant_budgets` の行数を確かめる（`npx wrangler d1 execute mimo-production --remote --command "SELECT COUNT(*) FROM tenant_budgets" --profile main`）。
- `npx wrangler d1 migrations apply mimo-production --remote --profile main` のあと `npx wrangler deploy --profile main`。
- 管理画面で shiftnote・mobital のサービス設定を入れる（Mobital の込み分は運営が決める）。
