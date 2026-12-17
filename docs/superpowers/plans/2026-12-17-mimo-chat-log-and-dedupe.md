# ミモ 会話ログのスクロールと提案の重複止め 実装計画

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** パネルが画面の6割ほどで止まり、ログはその中でスクロールして直近100件が残るようにする。同じ「対応が必要なこと」から作った提案が2枚にならないよう、サービス側で止める。

**Architecture:** 重複止めは `service/src/proposals.ts` の `registerProposals` に入れる。AI でも簡易モードでも、カードはここを通る。提案には `source_id` を付ける。`source_id` は get_attention の項目 id で、内部では今の `kind` 欄に入れる。止めた提案はウィジェットに送らない。AI には「すでに出ています」とだけ返す。会話の部屋（`MimoSession`）はログインの回数（`logins`）を数える。閉じたカードは、閉じたときの回数（`closedAtLogin`）を持つ。この2つが同じなら「次のログインまで出さない」。時刻ではなく回数で比べるのは、同じミリ秒にログインと見送りが重なっても判定がぶれないようにするため。ウィジェット（`service/public/mimo.v1.js`・`.css`）では次の4つを変える。パネルの高さの上限、ログの件数の上限、上にさかのぼって読んでいる間の「新しい発言」の印、タブの中での再読み込みにまたがるログの保存。

**Tech Stack:** Cloudflare Workers（TypeScript）・Durable Objects。テストは `vitest` ＋ `@cloudflare/vitest-plugin`（`service/test/`）。通しの確認は Playwright の `e2e/walkthrough.cjs`（AI なしの簡易モード、費用なし）。

**Spec:** `docs/superpowers/specs/2026-12-17-mimo-screen-guide-design.md`（6章・7章・13章）

**範囲:** 設計書を3つの計画に分けた、その1つ目。画面の案内（8章）と学習（9章）は、それぞれ次の計画にする。Mobital（`daichi763/MBsaas`）には触らない。

## Global Constraints

- データを変える操作は `POST /v1/choose`（利用者のボタン）からだけ実行する。AI のツールに操作を入れない。
- 選択肢は1件につき 3 個まで。提案は1回に 5 件まで。ラベル 20 文字・題名 40 文字・要約 300 文字まで（`LIMITS` を変えない）。
- `source_id` は任意。100 文字までの空でない文字列とする（項目 id は `gap:s1:e6` の形）。
- 同じ `source_id` の未処理の提案があれば登録しない。`source_id` がない提案は、題名が同じ未処理の提案があれば登録しない。
- 処理済み・見送った提案と同じ `source_id` の提案は、その部屋の次のログインまで登録しない。
- ログに残すのは直近 100 件。パネルの高さの上限は `min(100vh - 120px, max(380px, 62vh))`。
- 再読み込みや別タブでは、あいさつ（login）を繰り返さない（今の `mimo:greeted:` の決まりのまま）。
- 利用者に見せる文は日本語。今の言い回し（「残り◯件です」「対応事項は以上です」「では後ほど。…」）を変えない。
- 会話の部屋の中身は 30 日で消す（`prune` の決まりのまま）。
- コミットのメッセージの最後に次の2行を付ける:
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`
  `Claude-Session: https://claude.ai/code/session_01SLz7xZYtPhLpJQ8sBaCTyX`

## Review Focus

1. **1回の propose_actions に同じ `source_id` が2件入っている** → 1枚だけ出る。Task 1 のテスト `dedupes within one call` で確かめる。
2. **AI が出した提案がすべて重複で止まった** → ウィジェットには何も送らない（空の `proposals` を送らない）。AI には題名入りの「すでに出ています」が返る。エラーにはしない。Task 1 の agent-live のテストで確かめる。
3. **見送った直後に、同じ項目の出来事がもう一度届く** → 次のログインまで出ない。ログインした後は、また出せる。Task 2 のテストで確かめる。
4. **ログを上にさかのぼって読んでいる最中に、出来事への反応が届く** → 読んでいる位置は動かず、「新しい発言」の印が出る。印を押すと一番下へ行き、印が消える。自分で送った質問は常に一番下へ行く。Task 4 の通しの確認で確かめる。
5. **前の版のまま保存された部屋**（`logins` も `closedAtLogin` もない）→ 読み込みで壊れない。どちらもないときは 0 とみなす。前の版で閉じたカードは、次のログインまで止まり、ログインした後はまた出せる。Task 1 のテスト `old rooms count as login 0` で確かめる。

---

## ファイルの構成

- `service/src/contract.ts` … `Proposal` に `closedAtLogin?: number` を足す。`kind` の説明を「もとになった項目の id（AI からは `source_id`）」に直す。
- `service/src/proposals.ts` … `ProposalStore` に `logins?: number`。`validateProposals` が `source_id` を読む。`registerProposals` が重複を止め、止めたものの題名を返す。
- `service/src/agent-live.ts` … propose_actions の結果を、新しい戻り値に合わせる。
- `service/src/agent-rules.ts` … `show` を新しい戻り値に合わせる。0 枚なら `proposals` を送らない。
- `service/src/session.ts` … ログインのきっかけで `logins` を1つ増やす。`choose` で閉じるときに `closedAtLogin` を記録する。`Stored` に `logins` を足す。
- `service/src/prompt.ts` … propose_actions の形に `source_id` を足す。重複・繰り返し・external_event の指示を直す。
- `service/public/mimo.v1.css`・`service/public/mimo.v1.js` … パネルの高さ、ログの上限、「新しい発言」の印、ログの保存と戻し。
- `e2e/walkthrough.cjs` … 確認を2つ足す（14・15）。

---

### Task 1: 提案の重複止め（`source_id` と題名）

**Files:**
- Modify: `service/src/contract.ts`, `service/src/proposals.ts`, `service/src/agent-live.ts`, `service/src/agent-rules.ts`
- Test: `service/test/proposals.test.ts`, `service/test/agent-live.test.ts`, `service/test/agent-rules.test.ts`

**Interfaces:**
- Produces:
  - `type ProposalStore = { seq: number; proposals: Map<string, Proposal>; logins?: number }`
  - `Proposal.closedAtLogin?: number`
  - `registerProposals(store: ProposalStore, list: ProposalInput[], now: number): { cards: ClientProposal[]; skipped: string[] }`。`skipped` は止めた提案の題名で、渡した順に並ぶ。
  - `validateProposals` は `p.source_id` を読み、`ProposalInput.kind` に入れる（`ProposalInput` の形は変えない）。

- [ ] **Step 1: 失敗するテストを書く**（`service/test/proposals.test.ts`）

  前置き: 今のテスト `lists only open proposals` は `[...okList, ...okList]` を登録している。題名が同じなので、新しい決まりでは2件目が止まる。この登録を `[okList[0], { ...okList[0], title: "日報未提出 2名" }]` に変える（直すのはテストのほうで、正しい決まりに合わせる）。`registers ids and hides params from the client` は `const [c] = …` を `const { cards: [c] } = …` に直す。ほかの `registerProposals` の呼び出しも同じように直す。

  新しいテスト（`store` は毎回 `{ seq: 0, proposals: new Map() }` から作る。`base` は `okList[0]`）:
  ```ts
  it("skips a proposal whose source_id is already open", () => {
    registerProposals(store, [{ ...base, kind: "gap:s1:e6" }], 1);
    const r = registerProposals(store, [{ ...base, title: "別の題名", kind: "gap:s1:e6" }], 2);
    expect(r.cards).toEqual([]);
    expect(r.skipped).toEqual(["別の題名"]);
    expect(store.proposals.size).toBe(1);
  });
  it("dedupes within one call", () => {
    const r = registerProposals(store, [{ ...base, kind: "k1" }, { ...base, title: "二枚目", kind: "k1" }], 1);
    expect(r.cards.map((c) => c.id)).toEqual(["p1"]);
    expect(r.skipped).toEqual(["二枚目"]);
  });
  it("without source_id, skips the same title while it is open", () => {
    registerProposals(store, [base], 1);
    expect(registerProposals(store, [base], 2).cards).toEqual([]);
    store.proposals.get("p1")!.status = "done";
    expect(registerProposals(store, [base], 3).cards).toHaveLength(1); // closed: the same title may come back
  });
  it("blocks a closed source_id until the next login", () => {
    store.logins = 1;
    registerProposals(store, [{ ...base, kind: "k1" }], 11);
    Object.assign(store.proposals.get("p1")!, { status: "dismissed", closedAtLogin: 1 });
    expect(registerProposals(store, [{ ...base, kind: "k1" }], 13).cards).toEqual([]);
    store.logins = 2;
    expect(registerProposals(store, [{ ...base, kind: "k1" }], 21).cards).toHaveLength(1);
  });
  it("old rooms count as login 0", () => {
    registerProposals(store, [{ ...base, kind: "k1" }], 5);
    store.proposals.get("p1")!.status = "done"; // no closedAtLogin, no logins
    expect(registerProposals(store, [{ ...base, kind: "k1" }], 6).cards).toEqual([]);
    store.logins = 1;
    expect(registerProposals(store, [{ ...base, kind: "k1" }], 7).cards).toHaveLength(1);
  });
  it("reads source_id from the AI's input", () => {
    const r = validateProposals({ proposals: [{ ...aiShape, source_id: "gap:s1:e6" }] }, M);
    expect(r.ok && r.proposals[0].kind).toBe("gap:s1:e6");
    const bad = validateProposals({ proposals: [{ ...aiShape, source_id: "x".repeat(101) }] }, M);
    expect(bad.ok).toBe(false);
  });
  ```
  `aiShape` には、ファイルにある正しい AI 入力の形の1件を使う。`M` はファイルで使っているマニフェスト。

- [ ] **Step 2: 失敗を確かめる**

  Run: `cd service && npx vitest run test/proposals.test.ts`
  Expected: FAIL（`cards` が undefined、`source_id` が読まれない など）

- [ ] **Step 3: `proposals.ts` を実装する**

  - `validateProposals` は `p.source_id` を読む。文字列で 1〜100 文字なら `kind` に入れる。それ以外の値ならエラー `${at}.source_id: 1〜100文字の文字列にしてください。` を出す。ない場合は何もしない。今ある `p.kind` の読み取りは消す（AI の形にない欄のため）。
  - `registerProposals` は1件ずつ判定する。判定の材料は、その時点の `store`（同じ呼び出しで先に登録した分も含む）。止める条件:
    - (a) `kind` があり、同じ `kind` の open のカードがある。
    - (b) `kind` があり、同じ `kind` の閉じたカードのうち `(closedAtLogin ?? 0) === (store.logins ?? 0)` のものがある。
    - (c) `kind` がなく、同じ `title` の open のカードがある。

- [ ] **Step 4: 呼び出し側を合わせる。そのためのテストを先に書く**

  `service/test/agent-live.test.ts` に足す。今ある `propose()` を使う:
  ```ts
  it("a duplicate proposal is not sent again; the AI is told it is already shown", async () => {
    const session = /* this file's room factory */;
    await turn({ kind: "login", page: "dashboard" }, [msg([propose()], "tool_use"), msg([text("1件あります。")], "end_turn")], { session });
    const r = await turn({ kind: "user_message", text: "日報は？" }, [msg([propose("t2")], "tool_use"), msg([text("はい。")], "end_turn")], { session });
    expect(r.events.filter((e) => e.type === "proposals")).toEqual([]);
    const res = r.calls[1].messages.at(-1).content[0];
    expect(res).toMatchObject({ type: "tool_result", tool_use_id: "t2" });
    expect(JSON.stringify(res)).toContain("すでに出ています");
    expect(JSON.stringify(res)).toContain("日報未提出 1名");
    expect(res.is_error ?? false).toBe(false);
  });
  ```
  `propose` が id を引数に取らない場合は、`id = "t1"` を既定にした引数を足す。ファイル内の会話の部屋の作り方（`session`）に合わせる。

  `service/test/agent-rules.test.ts` に足す。外の出来事に対して、すべての項目がすでにカードになっている場合のテスト。`proposals` の出来事が送られないことを確かめる（`registerProposals` が0枚を返す場合の守り）。ファイルにある store と attention の作り方を使う。

- [ ] **Step 5: 実装する**

  - `agent-live.ts` の propose_actions:
    - `const { cards, skipped } = registerProposals(...)`。
    - `cards` が1枚以上のときだけ `say({ type: "proposals", proposals: cards })` と `shownTitles.push`。
    - 結果の文:
      - 全部出した: 今の文のまま。
      - 一部止めた: 今の文の後に「（${skipped.join("、")}）はすでに出ているので、重ねて出していません。」
      - 全部止めた: 「（${skipped.join("、")}）はすでに出ています。重ねて出さないでください。」
    - どれも `isError` にしない。
  - `agent-rules.ts` の `show`: `const { cards } = registerProposals(...)`。`cards.length` が 0 なら何も送らない。

- [ ] **Step 6: 通ることを確かめる**

  Run: `npm test`（リポジトリの根から。サービスのテスト → 型の確認 → モックのテストの順に走る）
  Expected: すべて PASS。型の確認でエラー 0。

- [ ] **Step 7: コミット**

  ```bash
  git add service/src/contract.ts service/src/proposals.ts service/src/agent-live.ts service/src/agent-rules.ts service/test/proposals.test.ts service/test/agent-live.test.ts service/test/agent-rules.test.ts
  git commit -m "同じ項目・同じ題名の提案をサービスで止める（source_id）"
  ```

---

### Task 2: ログインの時刻と閉じた時刻を部屋に残す

**Files:**
- Modify: `service/src/session.ts`
- Test: `service/test/session.test.ts`

**Interfaces:**
- Consumes: Task 1 の `ProposalStore.logins`、`Proposal.closedAtLogin`、`registerProposals` の止める条件 (b)。
- Produces: 次の3つ。
  - `MimoSession` は `trigger.kind === "login"` のきっかけで、`runTurn` の前に `this.room.store.logins = (this.room.store.logins ?? 0) + 1` とする。
  - `choose` は閉じるときに `p.closedAtLogin = this.room.store.logins ?? 0` とする。
  - `Stored` に `logins?: number` を足し、保存と読み込みで受け渡す。

- [ ] **Step 1: 失敗するテストを書く**（`service/test/session.test.ts`。ファイルにある部屋の作り方・`/v1/turn`・`/v1/choose` の呼び方を使う。簡易モード）

  見送りのボタンの足し方は、今あるテスト `dismiss and open_page never call the app` と同じにする（`runInDurableObject` で `p1` に `{ id: "p1o3", label: "見送る", action: "dismiss" }` を足す）。`room` は `env.MIMO_SESSION.get(env.MIMO_SESSION.idFromName(roomName("shiftnote", tenant, "u0")))`。
  ```ts
  it("a dismissed item stays away until the next login, and the login count is saved", async () => {
    const tok = await passport();
    await login(tok);
    await runInDurableObject(room as any, async (obj: any) => {
      expect(obj.room.store.logins).toBe(1);
      obj.room.store.proposals.get("p1").options.push({ id: "p1o3", label: "見送る", action: "dismiss" });
    });
    await post("/v1/choose", { proposalId: "p1", optionId: "p1o3" }, tok);
    const ev = await events(await post("/v1/turn", { trigger: { kind: "external_event", text: "日報の締め切り" } }, tok));
    expect(ev.filter((e) => e.type === "proposals")).toEqual([]);
    await runInDurableObject(room as any, async (obj: any, ctx: DurableObjectState) => {
      const s: any = await ctx.storage.get("state");
      expect(s.logins).toBe(1);
      expect(new Map(s.proposals).get("p1")).toMatchObject({ status: "dismissed", closedAtLogin: 1 });
    });
    const again = await login(tok);
    expect(again.find((e) => e.type === "proposals")).toMatchObject({ proposals: [{ title: "日報未提出 1名" }] });
  });
  ```
  external_event の段は、簡易モードの `freshItems("all")` だけでも通る。それでよい。新しい動きを確かめるのは、保存されたログインの回数と、再ログインで出直す段。

- [ ] **Step 2: 失敗を確かめる**

  Run: `cd service && npx vitest run test/session.test.ts`
  Expected: 保存のテストが FAIL（`logins` が undefined）

- [ ] **Step 3: 実装する**（上の Produces のとおり）

  `constructor` の読み込みで `store: { seq, proposals, logins: s.logins }` とする。`save` の `Stored` にも `logins` を入れる。

- [ ] **Step 4: 通ることを確かめる**

  Run: `npm test`
  Expected: すべて PASS

- [ ] **Step 5: コミット**

  ```bash
  git add service/src/session.ts service/test/session.test.ts
  git commit -m "部屋にログインの回数と、提案を閉じたときの回数を残す（次のログインまで同じ提案を出さない）"
  ```

---

### Task 3: 指示文（source_id・繰り返さない・出来事は新しいことだけ）

**Files:**
- Modify: `service/src/prompt.ts`
- Test: `service/test/prompt.test.ts`

**Interfaces:**
- Consumes: Task 1 の `validateProposals` が読む `source_id`。

- [ ] **Step 1: 失敗するテストを書く**

  ```ts
  it("propose_actions takes an optional source_id", () => {
    const t = /* the propose_actions tool from this file's tool builder */;
    const item = t.input_schema.properties.proposals.items;
    expect(item.properties.source_id).toMatchObject({ type: "string", maxLength: 100 });
    expect(item.required).not.toContain("source_id");
  });
  it("tells the AI to fill source_id, not to repeat itself, and to speak only of new things on events", () => {
    const s = /* the system prompt this file builds */;
    expect(s).toContain("source_id");
    expect(s).toContain("同じあいさつや説明を繰り返さない");
    expect(s).toContain("新しく増えたことだけ");
    expect(s).not.toContain("「未処理の提案」に挙がっているものと同じ内容は、重ねて提示しない。");
  });
  ```
  `input_schema` の名前は、このファイルの `tool()` が作る形に合わせる。

- [ ] **Step 2: 失敗を確かめる**

  Run: `cd service && npx vitest run test/prompt.test.ts`
  Expected: FAIL

- [ ] **Step 3: 実装する**

  - propose_actions の各提案に次の欄を足す（`required` には入れない）。
    `source_id: { type: "string", maxLength: 100, description: "get_attention の項目から作るときは、その項目の id をそのまま入れる（例 gap:s1:e6）。質問から生まれた提案では省く" }`
  - 36行目の重複の指示を、次の2行に置き換える。
    - 「get_attention の項目から提案を作るときは、その項目の id を source_id に入れる。すでに出ている提案と同じものは、サービスが重ねて出さない。」
    - 「同じあいさつや説明を繰り返さない。前に話したことは、聞かれない限りもう一度言わない。」
  - 42行目の external_event を次の文にする。
    「external_event: 出来事で新しく増えたことだけを短く伝える。すでに出ている提案や、前に話したことには触れない。伝える価値がなければ、ツールも使わずに SILENT とだけ返す。」

- [ ] **Step 4: 通ることを確かめる**

  Run: `npm test`
  Expected: すべて PASS

- [ ] **Step 5: コミット**

  ```bash
  git add service/src/prompt.ts service/test/prompt.test.ts
  git commit -m "指示文: source_id を入れる・同じ説明を繰り返さない・出来事は新しいことだけ"
  ```

---

### Task 4: パネルの高さ・ログの上限・「新しい発言」の印・ログの保存

**Files:**
- Modify: `service/public/mimo.v1.css`, `service/public/mimo.v1.js`
- Test: `e2e/walkthrough.cjs`

**Interfaces:**
- Produces（ウィジェットの中だけ。次の計画の案内でも使う）:
  - `addMsg(text, cls = "")` は今と同じ形。中で `grow` を通して足し、上限を守る。
  - `grow(mutate: () => void, force = false)`: 足す前に一番下にいたか（残り 40px 未満）を測る。`mutate()` の後、一番下にいたか `force` なら一番下へ送る。そうでなければ `.agent-newer` を出す。
  - `.agent-newer`: ログの下の端に重なる小さなボタン。文言は「新しい発言 ↓」。押すと一番下へ行き、隠れる。ログが一番下まで来たら（scroll の出来事）隠れる。
  - ログの保存:
    - キー `mimo:log:${whoAmI()}`（sessionStorage）。中身は `[cls, text][]` で、直近 100 件。
    - 保存するのは、`addMsg` の後と、1つのきっかけのストリームが終わったとき（`done` を受けたとき、または `turn` の finally）。
    - 戻すのは `start()` の最初で、`.agent-msg` として足す。このとき「新しい発言」の印は出さず、一番下へ送る。
    - 「…%に達しました」の知らせのリンクは保存しない（文だけ戻る）。

- [ ] **Step 1: 失敗する通しの確認を書く**（`e2e/walkthrough.cjs`。check 6 の後に 14、check 13 の後に 15 を足す）

  ```js
  await check("14. 同じ欠勤連絡がもう一度届いても、カードは増えない", async () => {
    const progress = () => page.locator(".agent-progress").innerText();
    const before = await progress();
    const n = turns.length;
    await page.locator('[data-sim="absence"]').click();
    while (turns.length <= n) await sleep(100);
    await page.waitForFunction(() => !document.querySelector(".agent-input button")?.disabled);
    await sleep(1500);
    expect((await progress()) === before, `進み具合が ${before} → ${await progress()}`);
  });

  await check("15. ログが長くなってもパネルは画面の6割ほどで止まり、上を読んでいる間は「新しい発言」の印が出る", async () => {
    await page.locator(".agent-char").click();
    await page.locator(".agent-panel.open").waitFor();
    for (let i = 0; i < 55; i++) {
      await page.waitForFunction(() => !document.querySelector(".agent-input button")?.disabled);
      await page.locator(".agent-input input").fill(`確認 ${i}`);
      await page.locator(".agent-input button").click();
    }
    await page.waitForFunction(() => !document.querySelector(".agent-input button")?.disabled);
    const box = await page.locator(".agent-panel").boundingBox();
    expect(box.height <= 800 * 0.62 + 2, `パネルの高さ ${box.height}`);
    expect((await page.locator(".agent-msg").count()) <= 100, `ログ ${await page.locator(".agent-msg").count()} 件`);
    const inView = await page.locator(".agent-input input").boundingBox();
    expect(inView && inView.y + inView.height <= 800, "入力欄が画面の外");
    await page.locator(".agent-log").evaluate((el) => (el.scrollTop = 0));
    await page.locator('[data-sim="overtime"]').click();
    await page.locator(".agent-newer").waitFor({ state: "visible", timeout: 15000 });
    expect((await page.locator(".agent-log").evaluate((el) => el.scrollTop)) < 5, "読んでいる位置が動いた");
    await page.locator(".agent-newer").click();
    await page.locator(".agent-newer").waitFor({ state: "hidden" });
    expect(await page.locator(".agent-log").evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight < 40), "一番下へ行かない");
    await page.reload();
    await page.locator(".agent-char").click();
    await page.locator(".agent-panel.open").waitFor();
    expect((await log()).includes("確認 54"), "再読み込みでログが戻らない");
  });
  ```
  `turns` は `/v1/turn` のリクエストを記録する配列で、ファイルの上にある。check 15 の viewport の高さは 800。パネルの上限は `max(380px, 62vh)` で 496px。

- [ ] **Step 2: 失敗を確かめる**

  Run: `npm run e2e`
  Expected: 15 が FAIL（パネルの高さが 496 を超える、または `.agent-newer` がない）。14 は今の簡易モードでも通ることがある（それでよい。Task 1 の守りを通しで確かめるもの）。

- [ ] **Step 3: 実装する**

  CSS:
  - `.agent-panel { max-height: min(calc(100vh - 120px), max(380px, 62vh)); }`
  - `.agent-log { flex: 1 1 auto; min-height: 60px; overscroll-behavior: contain; }`
  - `.agent-card-slot`, `.agent-input { flex: none; }`
  - `.agent-newer` は次の形。見た目は今のボタンに合わせる。
    - 小さな丸いボタンで、ログの下の端の中央に重ねる。
    - `hidden` 属性で隠す。
    - 動きを減らす設定（`prefers-reduced-motion`）では動きを付けない。

  JS:
  - `buildDom` で、`.agent-log` の直後に `<button class="agent-newer" type="button" hidden>新しい発言 ↓</button>` を置き、`ui.newer` に持つ。
  - `ui.log.scrollTop = ui.log.scrollHeight` の3か所（`addMsg`、`showTyping`、文字の流し込み）を `grow` に置き換える。利用者が送った質問（`addMsg(text, "user")`）は `force`。
  - `addMsg` の後で `.agent-msg` が 100 件を超えたら、古いものから外す。
  - `resume` の「何かお手伝いしましょうか？ …」は、ログの最後の `.agent-msg` が同じ文なら足さない。
  - ログの保存と戻しは、Interfaces のとおりにする。

- [ ] **Step 4: 通ることを確かめる**

  Run: `npm run e2e`
  Expected: `15 件すべて通りました`

  Run: `npm test`
  Expected: すべて PASS

- [ ] **Step 5: コミット**

  ```bash
  git add service/public/mimo.v1.css service/public/mimo.v1.js e2e/walkthrough.cjs
  git commit -m "パネルの高さに上限・ログは直近100件をスクロールで残す・新しい発言の印"
  ```

---

## 仕上げ

- [ ] `README.md` の「仕組み」に1行足す。「同じ項目の提案はサービスが重ねて出さない（`source_id`）。ログは直近100件をパネルの中でスクロールして残す」。
- [ ] `npm test` と `npm run e2e` が通ることを確かめて、ブランチ `claude/bold-newton-m8onav` に push する。
