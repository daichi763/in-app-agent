# 提案カードの「後で」「断る」と、チャットの答えボタン Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 提案カードを1件ずつ「後で」（3時間後に再表示）・「断る」（中身が変わるまで出さない）にでき、ミモがチャットに答えの候補ボタンを出せるようにする。

**Architecture:** 後で・断るの状態は会話の部屋（Durable Object `MimoSession`）のカード置き場 `ProposalStore` に持たせ、規則（簡易モード）と AI の両方が同じ関数でアプリの「対応が必要なこと」を絞り込む。窓口は新しい `POST /v1/defer`。答えボタンは AI の新しい道具 `suggest_replies` が `replies` イベントを流し、ウィジェットが押された文字を利用者の発言として送る。

**Tech Stack:** Cloudflare Workers + Durable Objects、TypeScript、vitest（`@cloudflare/vitest-plugin`）、素の JS ウィジェット（`service/public/mimo.v1.js`）、Playwright の e2e（`e2e/*.cjs`）。

**Spec:** `docs/superpowers/specs/2026-12-17-mimo-card-later-replies-design.md`

## Global Constraints

- データを変える操作は `POST /v1/choose` だけ。`/v1/defer` と答えボタンはアプリのデータを変えない。
- 後で：**3時間**（`SNOOZE_MS = 3 * 3_600_000`）。テスト用に環境変数 `SNOOZE_MS`（ミリ秒の文字列）で上書きできる。
- 断る：同じ件（`kind` = 対応項目の id）は出さない。アプリの説明文 `facts` が変わったらまた出す。保存するのは facts の要約値（FNV-1a 32bit の16進）だけで、本文は残さない。記録は30日（`RETENTION_MS`）で消え、最大200件。
- 押したときAIは呼ばない。文言（そのまま）：
  - 後で：`「${title}」は3時間後にもう一度お知らせします。`
  - 断る（`kind` あり）：`「${title}」はもう出しません。内容が変わったらお知らせします。`
  - 断る（`kind` なし）：`「${title}」はもう出しません。`
  - 戻ったとき（ウィジェット）：`後回しにしていた「${title}」の時間です。`
- proposal_log の action：後では `later`（ボタン名「後で」）、断るは `dismiss`（ボタン名「断る」）。
- 右上の「後で」（`.agent-later`、全部まとめて2分）は変えない。カードの新しいボタンは `.agent-card-aside` の中に置き、クラスで区別する。
- カードから `dismiss` の選択肢は除く。古い `dismiss` も受け付けはする（検証は通し、カードからは落とす）。
- 答えの候補：2〜4個、1個20文字まで、空白だけは不可。AIの長い呼び出し（`short` でない）にだけ渡す。簡易モードでは出さない。表示前に `redact()` を通す。
- 返す文・コメントは日本語。コミットはパス指定、メッセージ末尾に指定の2行を付ける。

## Review Focus

1. 断った件の説明文が変わったのに、同じログインの中（外からの知らせ）で出てこない → 出るべき。Task 2 のテスト「external_event shows a declined item again once its facts change」で押さえる。
2. 後で中のカードがログインし直しで戻る・件数に数えられる → 3時間たつまで出さず、数えない。Task 3 のテスト「later hides the card from state and login until it wakes」。
3. 断ったときにアプリへ届かない（説明文が読めない） → カードは閉じ、記録は facts なし（説明文に関係なくその件を出さない）。Task 3 のテスト「decline still closes when the attention list cannot be read」。
4. 同じカードに「後で」と「断る」を素早く続けて押す → 2回目は 409 で、状態は1回目のまま。Task 3 のテスト「a second defer on the same card is refused」。
5. 答えボタンを押したあと、古いボタンが残って二重に送られる → 送った時点ですべて消える。Task 5 の e2e「答えボタンを押すと発言として送られ、ボタンは消える」。

---

### Task 1: カード置き場の「後で」「断る」

**Files:**
- Modify: `service/src/contract.ts`（`Proposal` に `snoozedUntil?: number`、`Env` に `SNOOZE_MS?: string`）
- Modify: `service/src/proposals.ts`
- Test: `service/test/proposals.test.ts`

**Interfaces:**
- Produces（すべて `proposals.ts` から export）:
  - `SNOOZE_MS: number`（= 10_800_000）、`KEEP_DECLINED = 200`
  - `type Declined = { kind: string; facts?: string; at: number }`、`ProposalStore` に `declined?: Declined[]`
  - `factsKey(facts: string): string` — FNV-1a 32bit、8桁16進
  - `visibleProposals(store: ProposalStore, now: number): Proposal[]` — `status === "open"` かつ `!(snoozedUntil > now)`
  - `nextWake(store: ProposalStore, now: number): number | undefined` — 開いたカードの `snoozedUntil > now` の最小
  - `snoozeProposal(p: Proposal, now: number, ms: number): void`
  - `declineProposal(store: ProposalStore, p: Proposal, facts: string | undefined, now: number): void` — `status = "dismissed"`、`closedAtLogin = store.logins ?? 0`、`p.kind` があれば同じ kind の古い記録を消して `{ kind, facts: facts === undefined ? undefined : factsKey(facts), at: now }` を足す
  - `withoutSetAside(store: ProposalStore, list: AttentionList, now: number): AttentionList` — 下のアルゴリズム
  - `registerProposals` の変更（下）
- `openProposals` は残す（開いているカード全部。重なり判定用）。

`withoutSetAside` のアルゴリズム（store を書き換える）:
```
snoozed = 開いたカードで snoozedUntil > now のものの kind の集合
for item of list.items:
  rec = store.declined の kind === item.id
  if rec && rec.facts !== undefined && rec.facts !== factsKey(item.facts): store.declined から rec を消す（中身が変わった）→ 残す
  else if rec: 隠す
  else if snoozed.has(item.id): 隠す
  else 残す
return { items: 残したもの, total: max(0, list.total - 隠した数) }
```

`registerProposals` の変更:
- 選択肢から `action === "dismiss"` を落としてから id を振る。
- 重なり判定：kind ありのとき「開いている」または「`status === "done"` でこのログインに閉じた」で重なり（`dismissed` はもう数えない。断った件は declined で止める）。`allowClosed` のときは今までどおり開いているものだけ。
- `!opts.allowClosed` で `store.declined` に同じ kind があれば `skipped` に入れる。

- [ ] **Step 1: 失敗するテストを書く**（`describe("later and decline")` に追加）

```ts
const card = (store: ProposalStore, kind = "rep:e1", title = "日報未提出 1名") =>
  registerProposals(store, [{ title, summary: "s", priority: "low", options: [{ label: "x", action: "open_page", page: "reports" }], kind }], 1000).cards[0];
const list = (facts = "鈴木さん"): AttentionList => ({ items: [{ id: "rep:e1", kind: "reports", priority: "low", title: "日報", facts, suggested_actions: [] }], total: 1 });

it("snoozed cards are hidden until they wake, and nextWake names the time", () => {
  const s: ProposalStore = { seq: 0, proposals: new Map() };
  const c = card(s);
  snoozeProposal(s.proposals.get(c.id)!, 1000, SNOOZE_MS);
  expect(visibleProposals(s, 1000)).toEqual([]);
  expect(nextWake(s, 1000)).toBe(1000 + SNOOZE_MS);
  expect(visibleProposals(s, 1000 + SNOOZE_MS).map((p) => p.id)).toEqual([c.id]);
  expect(nextWake(s, 1000 + SNOOZE_MS)).toBeUndefined();
  expect(withoutSetAside(s, list(), 1000).items).toEqual([]);
});
it("a declined item stays hidden while its facts are the same, and comes back once they change", () => {
  const s: ProposalStore = { seq: 0, proposals: new Map() };
  const c = card(s);
  declineProposal(s, s.proposals.get(c.id)!, "鈴木さん", 2000);
  expect(s.proposals.get(c.id)!.status).toBe("dismissed");
  expect(s.declined).toEqual([{ kind: "rep:e1", facts: factsKey("鈴木さん"), at: 2000 }]);
  expect(withoutSetAside(s, list("鈴木さん"), 3000)).toEqual({ items: [], total: 0 });
  expect(registerProposals(s, [{ title: "日報未提出 1名", summary: "s", priority: "low", options: [{ label: "x", action: "open_page", page: "reports" }], kind: "rep:e1" }], 3000).cards).toEqual([]);
  expect(withoutSetAside(s, list("鈴木さん・佐藤さん"), 4000).items.map((i) => i.id)).toEqual(["rep:e1"]);
  expect(s.declined).toEqual([]);
  expect(card(s)).toBeDefined(); // the same login: a dismissed card no longer blocks its item
});
it("a decline without facts hides the item whatever its facts", () => { /* declineProposal(s, p, undefined, 1) → withoutSetAside hides list("x") */ });
it("declining again replaces the item's record", () => { /* two declines of the same kind → one record, the newer facts */ });
it("dismiss options never reach a card", () => {
  const s: ProposalStore = { seq: 0, proposals: new Map() };
  const { cards } = registerProposals(s, [{ title: "t", summary: "s", priority: "low", options: [{ label: "承認する", action: "approve_time_corrections", params: {} }, { label: "見送る", action: "dismiss" }] }], 1);
  expect(cards[0].options.map((o) => o.label)).toEqual(["承認する"]);
  expect(cards[0].options[0].id).toBe(`${cards[0].id}o1`);
});
it("factsKey is 8 hex digits and stable", () => { expect(factsKey("a")).toMatch(/^[0-9a-f]{8}$/); expect(factsKey("a")).toBe(factsKey("a")); expect(factsKey("a")).not.toBe(factsKey("b")); });
```

既存の「閉じた件はこのログインでは出さない」テストのうち、`dismiss` で閉じたものに頼るものは、`done` で閉じる形に直す（意図は同じ）。

- [ ] **Step 2: 落ちることを確かめる**

Run: `cd service && npx vitest run test/proposals.test.ts`
Expected: FAIL（`snoozeProposal` などが export されていない）

- [ ] **Step 3: 上の Interfaces どおりに `proposals.ts` と `contract.ts` を実装する**

- [ ] **Step 4: 通ることを確かめる**

Run: `cd service && npx vitest run test/proposals.test.ts && npm run typecheck`
Expected: PASS、型エラーなし

- [ ] **Step 5: コミット**

```bash
git add service/src/proposals.ts service/src/contract.ts service/test/proposals.test.ts
git commit -m "提案カードに後で・断るの状態を持たせる" -- service/src/proposals.ts service/src/contract.ts service/test/proposals.test.ts
```

---

### Task 2: 簡易モードが後で・断るを守る

**Files:**
- Modify: `service/src/agent-rules.ts`
- Test: `service/test/agent-rules.test.ts`

**Interfaces:**
- Consumes: `withoutSetAside`, `visibleProposals`（Task 1）
- `runRulesTurn` の ctx に `now?: () => number` を足す（既定 `Date.now`）。

変更:
- `freshItems(scope)`：`withoutSetAside(store, await ctx.attention(), now())` の結果から選ぶ。kind の集合は `"open"` なら `openProposals`、`"all"` なら `status !== "dismissed"` のカード。
- login の件数と `action_result` の「残りN件」は `visibleProposals(store, now()).length` で数える。

- [ ] **Step 1: 失敗するテストを書く**

```ts
it("login neither shows nor counts a declined item", async () => { /* store に card → declineProposal(…, item.facts, …) → run(login, [item]) → text に「対応が必要なことはありません」, proposals イベントなし */ });
it("login neither shows nor counts a snoozed card until it wakes", async () => { /* snoozeProposal(p, Date.now(), SNOOZE_MS) → login: 「ありません」; p.snoozedUntil = 0 → login: 「1件あります」 */ });
it("external_event shows a declined item again once its facts change", async () => { /* decline with item.facts → run(external_event, [{ ...item, facts: "別の内容" }]) → proposals イベントに item.title */ });
it("action_result does not count snoozed cards", async () => { /* 2枚のうち1枚を後で → action_result: 「残り1件です。」 */ });
```

- [ ] **Step 2: 落ちることを確かめる**

Run: `cd service && npx vitest run test/agent-rules.test.ts`
Expected: FAIL（断った件が出る／後での件が数えられる）

- [ ] **Step 3: 実装する**

- [ ] **Step 4: 通ることを確かめる**

Run: `cd service && npx vitest run test/agent-rules.test.ts test/proposals.test.ts`
Expected: PASS

- [ ] **Step 5: コミット**

```bash
git commit -m "簡易モードで後回し・お断りの件を出さない" -- service/src/agent-rules.ts service/test/agent-rules.test.ts
```

---

### Task 3: 窓口 `/v1/defer` と部屋の保存

**Files:**
- Modify: `service/src/index.ts`（ルート）、`service/src/session.ts`
- Test: `service/test/session.test.ts`

**Interfaces:**
- Consumes: Task 1 の全関数。
- Produces（ウィジェットが使う）:
  - `POST /v1/defer` body `{ proposalId: string(≤20), how: "later" | "decline" }`。違えば 400 `{ error: "bad_request" }`。
  - 200 `{ ok: true, message: string, proposalTitle: string, remaining: number, wakeAt?: number }`（remaining は `visibleProposals` の数）
  - 404 `{ ok: false, message: "この提案は見つかりませんでした。" }`、409 `{ ok: false, message: "この提案はすでに処理済みです。" }`（開いていない・処理中・すでに後で中）
  - `GET /v1/state` → `{ openProposals: ClientProposal[]（visibleProposals）, wakeAt?: number, budget }`
  - `/v1/choose` の `remaining` も `visibleProposals` で数える。

部屋の変更:
- `Stored` に `declined?: Declined[]`。読み込み・保存で `store.declined` を出し入れする。
- `prune`：`declined` は `at >= cutoff` のものだけ、新しい順に `KEEP_DECLINED` 件まで。
- 後での長さ：`const ms = Number(this.env.SNOOZE_MS); snooze = ms > 0 ? ms : SNOOZE_MS`。
- defer は `serial` を通さず、`choose` と同じく `inFlight` で守る。
  - later：`snoozeProposal`、log（label「後で」、action `later`、結果 ok と文言）、save。
  - decline：`p.kind` があれば `new AppClient(caller.app, caller.token).attention()` で `id === p.kind` の facts を探す（`AppError` なら facts なし）。`declineProposal`、log（label「断る」、action `dismiss`）、save。
- `/v1/choose` の dismiss 選択肢（古いカード）も同じ facts の探し方で `declineProposal` を使う（閉じ方をそろえる）。返す文は今のまま。

- [ ] **Step 1: 失敗するテストを書く**（既存の `login` / `state` / `post` を使う）

```ts
const defer = (token: string, proposalId: string, how: string) => post("/v1/defer", { proposalId, how }, token);

it("later hides the card from state and login until it wakes", async () => {
  const t = passport();
  await login(t);
  const [c] = (await state(t)).openProposals;
  const r = await (await defer(t, c.id, "later")).json<any>();
  expect(r).toMatchObject({ ok: true, message: "「日報未提出 1名」は3時間後にもう一度お知らせします。", remaining: 0 });
  expect(r.wakeAt).toBeGreaterThan(Date.now() + 3 * 3_600_000 - 60_000);
  expect((await state(t)).openProposals).toEqual([]);
  expect((await state(t)).wakeAt).toBe(r.wakeAt);
  const again = await login(t);
  expect(again.find((e) => e.type === "proposals")).toBeUndefined();
  // wake it: runInDurableObject → obj.room.store.proposals.get(c.id).snoozedUntil = Date.now() - 1
  // → state(t).openProposals[0].id === c.id
});
it("decline keeps the item away on the next login, and brings it back when its facts change", async () => { /* defer decline → message 「…もう出しません。内容が変わったらお知らせします。」; login → no proposals; item.facts を変える（attention の返す値を変数に） → login → proposals に item.title */ });
it("decline still closes when the attention list cannot be read", async () => { /* defer 前に /mimo/attention を 500 に → 200 ok、state に出ない、facts が変わっても次の login で出ない */ });
it("a second defer on the same card is refused", async () => { /* later → later: 409; later → decline: 409 */ });
it("defer checks its body and the card", async () => { /* how: "soon" → 400; proposalId 21文字 → 400; 未知の id → 404 */ });
it("defer is logged as later / dismiss", async () => { /* proposal_log の action と option_label: later/「後で」, dismiss/「断る」 */ });
it("declined records older than 30 days are dropped", async () => { /* runInDurableObject で declined に at: Date.now() - RETENTION_MS - 1 を入れ、何か save させる → 消える */ });
```

- [ ] **Step 2: 落ちることを確かめる**

Run: `cd service && npx vitest run test/session.test.ts`
Expected: FAIL（`/v1/defer` が 404 not_found）

- [ ] **Step 3: 実装する**

- [ ] **Step 4: 通ることを確かめる**

Run: `cd service && npx vitest run && npm run typecheck`
Expected: すべて PASS

- [ ] **Step 5: コミット**

```bash
git commit -m "提案カードを後回し・お断りにする窓口を足す" -- service/src/index.ts service/src/session.ts service/test/session.test.ts
```

---

### Task 4: AI 側（後で・断るを守る／答えの候補）

**Files:**
- Create: `service/src/replies.ts`
- Modify: `service/src/contract.ts`（`AgentEvent` に `{ type: "replies"; replies: string[] }`）、`service/src/agent-live.ts`、`service/src/prompt.ts`
- Test: `service/test/agent-live.test.ts`、`service/test/prompt.test.ts`

**Interfaces:**
- Consumes: `withoutSetAside`, `visibleProposals`（Task 1）
- Produces:
  - `replies.ts`：`REPLY_LIMITS = { min: 2, max: 4, chars: 20 } as const`、`validateReplies(input: unknown): { ok: true; replies: string[] } | { ok: false; error: string }`（`input.replies` が 2〜4個の文字列、trim 後 1〜20文字。返す値は trim 済み）
  - `prompt.ts`：`buildTools` の長い呼び出しに `suggest_replies`（`{ replies: { type: "array", minItems: 2, maxItems: 4, items: { type: "string", maxLength: 20 } } }`、required replies、`proposeTool` の前）。短い呼び出しには出さない。

変更:
- `agent-live.ts`
  - `get_attention` と短い呼び出しの `attentionTotal` は `withoutSetAside(session.store, await app.attention(), ctx.now())` を通す。
  - `describeTrigger` の `open` は `visibleProposals(session.store, ctx.now())`。
  - `suggest_replies`：`validateReplies` → だめなら error の tool_result。よければ `say({ type: "replies", replies: replies.map(redact) })`、結果 `答えの候補を表示しました（${…join("、")}）。ユーザーの返事を待っています。`
- `prompt.ts`
  - `proposeTool` の action enum から `dismiss` を外す（`[...m.actions.map((a) => a.name), "open_page"]`）。
  - 行「「詳細を見る」「一覧を見る」のような画面移動は open_page、見送りは dismiss を使う。」を次に置き換える：
    `- 「詳細を見る」「一覧を見る」のような画面移動は open_page を使う。どのカードにもサービスが「後で」「断る」を付けるので、見送りの選択肢は付けない。ユーザーが後回しにした件・断った件は get_attention に出てこない。`
  - 規則に1行足す：
    `- 聞き返すときなど、答えが数個に絞れるときは suggest_replies で答えの候補（2〜4個、各20文字まで）を出してよい。毎回は出さない。候補は押すとユーザーの発言として送られるだけで、データは変わらない。電話番号・住所などの個人の情報は候補に入れない。`

- [ ] **Step 1: 失敗するテストを書く**

```ts
// agent-live.test.ts（scripted / use / text / turn を使う）
it("suggest_replies shows reply buttons", async () => {
  const { events } = await turn({ kind: "user_message", text: "承認したい" }, [
    msg([text("どの申請ですか？"), use("r1", "suggest_replies", { replies: ["Aさんの申請", " 全部見せて "] })], "tool_use"),
    msg([], "end_turn"),
  ]);
  expect(events).toContainEqual({ type: "replies", replies: ["Aさんの申請", "全部見せて"] });
});
it("suggest_replies refuses one reply, five replies, or a reply over 20 characters", async () => { /* 各ケースで tool_result が isError、replies イベントなし */ });
it("reply buttons are masked", async () => { /* replies: ["090-1234-5678 に電話", "やめる"] → 1つ目に 090-1234-5678 が残らない */ });
it("get_attention leaves out declined and snoozed items", async () => { /* session.store に declined {kind: "rep:e1", facts: factsKey(item.facts)} → get_attention の tool_result に rep:e1 が無く total が 0 */ });

// prompt.test.ts
it("long calls get suggest_replies, short calls do not", () => { /* buildTools(M, {short:false}) の名前に suggest_replies、short:true には無い */ });
it("cards cannot carry dismiss any more", () => { /* propose_actions の action enum に dismiss が無い、open_page はある */ });
it("the system prompt tells the model about 後で/断る and reply buttons", () => { /* buildSystem に「後で」「断る」と suggest_replies、「見送りは dismiss」が無い */ });
```

- [ ] **Step 2: 落ちることを確かめる**

Run: `cd service && npx vitest run test/agent-live.test.ts test/prompt.test.ts`
Expected: FAIL（`不明なツール: suggest_replies` など）

- [ ] **Step 3: 実装する**

- [ ] **Step 4: 通ることを確かめる**

Run: `cd service && npx vitest run && npm run typecheck`
Expected: すべて PASS

- [ ] **Step 5: コミット**

```bash
git add service/src/replies.ts
git commit -m "AI に答えの候補を出させ、後回し・お断りの件を見せない" -- service/src/replies.ts service/src/contract.ts service/src/agent-live.ts service/src/prompt.ts service/test/agent-live.test.ts service/test/prompt.test.ts
```

---

### Task 5: ウィジェット（カードのボタン・戻る知らせ・答えボタン）と通しの確認

**Files:**
- Modify: `service/public/mimo.v1.js`、`README.md`（ミモの使い方の節に3行ほど）、ルートの `package.json`（`e2e` に `node e2e/aside.cjs`）
- Create: `e2e/aside.cjs`

**Interfaces:**
- Consumes: Task 3 の `/v1/defer` と `/v1/state.wakeAt`、Task 4 の `replies` イベント。

ウィジェットの変更:
- `renderCard`：`opts` の下に `<div class="agent-card-aside">` と2つのボタン（`data-aside="later"` 「後で」、`data-aside="decline"` 「断る」）。目立たない小さな文字ボタンにする（CSS は既存の `.agent-options` の近くに足す）。
- `setAside(p, how, buttons)`：カードの全ボタンを止めて `POST /v1/defer`。404/409 は `choose` と同じくカードを下げて知らせる。通信失敗はボタンを戻して知らせる。成功は `addMsg(res.message)`、`queue` から外す、`batch.done++`、`renderCard()`、`scheduleWake(res.wakeAt)`。片付いて `queue` が空なら `scheduleClose(3500)`。AI の turn は呼ばない。
- `scheduleWake(at)`：1本のタイマーだけ持ち、より早い時刻なら張り替える。時刻になったら `GET /v1/state` → `enqueue(openProposals, mode === "active")` で新しく入ったカードごとに `後回しにしていた「${title}」の時間です。` を `addMsg`。隅にいるときは `showPeek` と `mascot.once("notify")`、バッジ更新。開いていてカード欄が空なら `renderCard()`。次の `wakeAt` があれば張り直す。`start()` の `/v1/state` でも `scheduleWake(s.wakeAt)`。
- 答えボタン：`replies` イベントで、ログの末尾に `<div class="agent-replies">` と `button.agent-reply` を並べる（`grow` を使う、`saveLog` の対象外）。押すと `sendUser(text)`。`sendUser` は今の送信処理（`addMsg(text, "user")` と `turn({ kind: "user_message", text })`）を関数にしたもので、入力欄の送信もこれを使う。`clearReplies()` を `sendUser` の最初と `turn` の最初で呼ぶ。`busy` のときは押しても何もしない。

`e2e/aside.cjs`（`walkthrough.cjs` の起動と `check` の形をまねる。サービスは `--var SNOOZE_MS:4000` と `AGENT_MODE:rules` で起動）:

- [ ] **Step 1: 失敗する通しの確認を書く**

```
check("1. カードの「断る」で文が出て、次のカードへ進む")
  T1 = 最初のカードの題 → .agent-card-aside [data-aside=decline] を押す
  → ログに 「T1」はもう出しません。内容が変わったらお知らせします。 / 題が T1 でない
check("2. カードの「後で」で文が出て、4秒後に同じカードが戻り、知らせが出る")
  T2 = いまの題 → [data-aside=later] → ログに 「T2」は3時間後にもう一度お知らせします。
  → 8秒以内にログに 後回しにしていた「T2」の時間です。 / キューに T2 が戻る（.agent-card-title か バッジ）
check("3. 新しくログインし直しても、断った T1 は出ない")
  新しい browser context で開く → あいさつの件数の文を待つ → 出たカードの題に T1 が無い
check("4. 答えボタンを押すと発言として送られ、ボタンは消える")
  page.route("**/v1/turn") で user_message のときだけ SSE を返す：
    data: {"type":"mode","mode":"live"} / {"type":"text","text":"どの申請ですか？"} / {"type":"replies","replies":["Aさんの申請","全部見せて"]} / {"type":"done"}
  入力欄に「承認したい」→ 送信 → .agent-reply が2つ
  「全部見せて」を押す → ログの最後の利用者の発言が「全部見せて」、2回目の route の trigger.text が「全部見せて」、押した直後に .agent-reply が0個
```

- [ ] **Step 2: 落ちることを確かめる**

Run: `node e2e/aside.cjs`
Expected: FAIL（`.agent-card-aside` が見つからない）

- [ ] **Step 3: ウィジェットを実装し、README とルートの `package.json` を直す**

- [ ] **Step 4: 通ることを確かめる**

Run: `node e2e/aside.cjs && node e2e/walkthrough.cjs`
Expected: aside 4/4、walkthrough 23/23（右上の「後で」の動きは変わらない）

- [ ] **Step 5: 全体を確かめてコミット**

Run: `npm test && npm run e2e`
Expected: すべて PASS

```bash
git add e2e/aside.cjs
git commit -m "ウィジェットにカードの後で・断ると答えボタンを付ける" -- service/public/mimo.v1.js e2e/aside.cjs package.json README.md
```
