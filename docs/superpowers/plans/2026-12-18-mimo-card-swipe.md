# 提案カードを左右に切り替えて見る — 実装計画

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** ミモの提案カードを、片付ける前に ‹ › ボタン・トラックパッドの横スワイプ・マウスのドラッグ・← → キーで1枚ずつ切り替えて見られるようにする。

**Architecture:** ウィジェット（`service/public/mimo.v1.js`）だけを変える。表示するカードを `queue[0]` 固定から「見ているカードの id（`viewing`）」に変え、片付け・到着・読み込み直しのたびにこの id を決まりどおり動かす。サービス・API・AI は変えない。

**Tech Stack:** 素の JavaScript（ビルドなし）、CSS、Playwright の e2e（`e2e/*.cjs`、`AGENT_MODE=rules` で AI なし）。

**Spec:** `docs/superpowers/specs/2026-12-18-mimo-card-swipe-design.md`

## Global Constraints

- 変えるのは `service/public/mimo.v1.js`・`service/public/mimo.v1.css`・`e2e/`・`package.json` の e2e 行・`README.md`・`apps/shiftnote-mock/public/index.html`（SRI ハッシュ）だけ。サービスの TypeScript・D1・AI への指示は変えない。
- 画面に出るカードは1枚。数字は「残り n 件のうち i 枚目」＝ `${i + 1} / ${n}`、n ≤ 1 なら空。
- 並びは急ぎ順（今の `RANK`）。端で止まり、巡回しない。
- 片付けたら右隣、なければ左隣。新しいカードが届いても、見ているカードは変わらない。読み込み直したら最初のカード。
- 動かせないとき：そのカードの処理中（選ぶ・後で・断るの通信中）と、`mode !== "active"`（案内中・隅にいる）。
- 点は 2〜10 件のときだけ。10 件を超えたら数字だけ。
- 動きを減らす設定（prefers-reduced-motion: reduce）では、すべる動きを出さない。
- 決めた数値：`WHEEL_STEP = 40`（横スクロール量の合計がこれを超えたら1枚）、`WHEEL_QUIET = 250`（ms、ホイールが静かになるまで次を受けない）、`DRAG_STEP = 50`（px、つかんで動かした距離）、`MAX_DOTS = 10`。
- 文言：‹ ボタン `aria-label="前の提案"`、› ボタン `aria-label="次の提案"`。
- コミットは path 指定、メッセージ末尾に2行の帰属（Co-Authored-By / Claude-Session）。ブランチ `claude/bold-newton-m8onav`。

## Review Focus

1. 選択肢を押して通信している間に › を押す → カードは動かず、結果は押したカードに付く（Task 1 の確認 7）。
2. トラックパッドで勢いよく払う（ホイールが十数回続けて来る）→ 1枚だけ進む。縦のスクロールではカードは動かない（Task 2 の確認 9）。
3. 選択肢ボタンの上から押し始めて横に動かして離す → カードも動かず、選択肢も押されない（Task 2 の確認 10）。
4. 2枚目を見ている間に、より急ぐカードが届く → 見ているカードはそのまま、数字だけ「3 / 5」のように変わる（Task 1 の確認 6）。
5. 文字入力欄で ← → → カーソルが動くだけで、カードは動かない（Task 2 の確認 11）。

---

### Task 1: 見ているカードを id で持ち、‹ › ボタン・数字・点で切り替える

**Files:**
- Modify: `service/public/mimo.v1.js`
- Modify: `service/public/mimo.v1.css`
- Create: `e2e/swipe.cjs`
- Modify: `package.json`（`e2e` に `node e2e/swipe.cjs` を `aside.cjs` の後へ足す）

**Interfaces:**
- Produces（Task 2 が使う）:
  - `move(step: -1 | 1): boolean` — 動けたら true。動けないとき（端・処理中・`mode !== "active"`）は何もせず false。
  - `ui.cardSlot`（既存）、`ui.prev`・`ui.next`（新しい ‹ › ボタン）、`ui.dots`（新しい点の入れ物）。
- 内部で使う名前：
  - `let viewing = null;` 見ているカードの id。`let cardBusy = false;` カードの通信中。
  - `current(): Proposal | undefined` — `viewing` のカード。見つからなければ `queue[0]` にして `viewing` もそれにそろえる。
  - `drop(id: string): void` — `queue` から外す。外したのが `viewing` なら、同じ位置（＝右隣）、なければ一つ左を `viewing` にする。
  - `enqueue(cards, keepViewing: boolean): number` — 全体を急ぎ順に並べ直し、新しく入った数を返す。`keepViewing` が false なら `viewing = null`（最初のカード）。
  - `renderNav(): void` — 数字・‹ ›（n ≤ 1 で隠す、端と動かせないときは disabled）・点を、カードを描き直さずに更新する。
  - `renderCard({ from }?: { from?: "left" | "right" })` — `current()` を描く。`from` があればすべる class（`from-left` / `from-right`）を付け、ミモは指さない。`from` がないときだけ、今の `pointedAt` の決まりで指さす。最後に `renderNav()`。

- [ ] **Step 1: 確認を書く（`e2e/swipe.cjs`）**

`e2e/aside.cjs` の起動部分（`boot`・`check`・`expect`・`stopAll`）をそのまま写す（`SNOOZE_MS` の `--var` は不要）。ログイン後「いま対応が必要なことが4件あります」を待ってから、次を確かめる。`title()` は `.agent-card-title` の文字、`prog()` は `.agent-progress` の文字、`dots()` は `.agent-dot` の数と `.agent-dot.on` の位置。

1. 最初は `prog() === "1 / 4"`、`.agent-prev` は disabled、`.agent-next` は押せる、点は4つで1つ目が on。
2. `.agent-next` で別のタイトルになり `"2 / 4"`・点の2つ目が on。`.agent-prev` で1枚目のタイトルに戻る。
3. 2枚目を見て「断る」→ もとの3枚目のタイトルが出て `"2 / 3"`。
4. 最後のカードまで › で進み「断る」→ 一つ左のカードが出て `"2 / 2"`。
5. さらに「断る」で残り1枚 → `prog() === ""`、`.agent-prev`・`.agent-next` は見えない、点もない。
6. 新しいページ（新しい context）で 4 件の状態から › で2枚目を見て、モックの `[data-sim="absence"]` を押す → 応答が終わるまで待ち（`.agent-input button` が押せるようになる）、タイトルは変わらず、`prog()` の分母が 5。
7. `page.route("**/v1/defer", …)` で返事を 1.5 秒遅らせ、「後で」を押した直後に `.agent-next` を押す → `.agent-next` は disabled、タイトルは変わらない。返事のあと、押したカードの「…3時間後にもう一度お知らせします。」が出る。
8. 2枚目を見たまま再読み込み → 1枚目（急ぎ順の先頭）のタイトルが出る。
9. `emulateMedia({ reducedMotion: "reduce" })` で › → `.agent-card` の computed `animation-name` が `none`。

最後に `pageErrors` が空であることも確かめ、失敗があれば exit 1。

- [ ] **Step 2: 失敗を確かめる**

Run: `node e2e/swipe.cjs`
Expected: 1 から失敗（`.agent-next` がない・数字が「1 / 4」でない）。exit 1。

- [ ] **Step 3: `mimo.v1.js` を変える**

- `buildDom` の見出しで `.agent-progress` を ‹ › で挟む：`<button class="agent-prev" type="button" aria-label="前の提案">‹</button>`、`.agent-progress`、`<button class="agent-next" type="button" aria-label="次の提案">›</button>`。`.agent-card-slot` の直後に `<div class="agent-dots" aria-hidden="true"></div>`。`ui.prev`・`ui.next`・`ui.dots` を足す。
- `batch` を消す。`renderProgress()` は `renderNav()` に置き換え、呼んでいた所（`wake` ほか）も置き換える。
- `queue = queue.filter((q) => q.id !== p.id)` の4か所（`choose` の 404/409・成功、`setAside` の 404/409・成功）を `drop(p.id)` に。
- `choose`・`setAside` は通信を始めるときに `cardBusy = true; renderNav();`、終わったすべての出口で `cardBusy = false; renderNav();`。
- `enqueue` の呼び出し：`wake` は `enqueue(back, mode === "active")`、`turn` の proposals は `enqueue(e.proposals, wasShowing)`、`start` は `enqueue(…, false)`（今と同じ真偽値）。
- `ui.prev`・`ui.next` の click で `move(-1)`・`move(1)`。
- `queue` が変わって描き直さない所（`wake` で描かないとき、`updateBadge` の後など）でも `renderNav()` を呼ぶ。

- [ ] **Step 4: `mimo.v1.css` を変える**

- `.agent-prev`・`.agent-next`：数字の両側の小さな文字ボタン（枠なし、`#6b7385`、disabled は薄く）。`[hidden]` で消える。`.agent-progress` の `margin-left: auto` は ‹ に移す。
- `.agent-dots`：中央寄せの小さな点（6px、`#d5d9e0`、`.on` は `var(--agent-accent)`）。空なら高さ 0。
- `.agent-card.from-right` / `.from-left`：横から 0.22 秒ですべり込む keyframes（`agentSlideFromRight` / `agentSlideFromLeft`、translateX ±24px と opacity）。
- 既存の `@media (prefers-reduced-motion: reduce)` に `.agent-card { animation: none; }` が当たることを確かめ、なければ足す。

- [ ] **Step 5: 通ることを確かめる**

Run: `node e2e/swipe.cjs`
Expected: 1〜9 すべて ✓、exit 0。

- [ ] **Step 6: 今の e2e が壊れていないことを確かめる**

Run: `node e2e/aside.cjs && node e2e/walkthrough.cjs`
Expected: すべて ✓。（`aside` の 2・10 と `walkthrough` の 14 は数字の分母を見るが、分母は「残りの件数」になっても同じ増え方をする。崩れたら、新しい意味に合わせて確かめ方を直し、ledger に Ruling を残す。）

- [ ] **Step 7: コミット**

```bash
git add -- service/public/mimo.v1.js service/public/mimo.v1.css e2e/swipe.cjs package.json
git commit -m "提案カードを ‹ › で切り替えて見られるようにする" -- service/public/mimo.v1.js service/public/mimo.v1.css e2e/swipe.cjs package.json
```

---

### Task 2: トラックパッドの横スワイプ・ドラッグ・← → キー

**Files:**
- Modify: `service/public/mimo.v1.js`
- Modify: `service/public/mimo.v1.css`
- Modify: `e2e/swipe.cjs`

**Interfaces:**
- Consumes: Task 1 の `move(step)`、`ui.cardSlot`、`ui.panel`、`ui.input`。
- Produces: なし。

- [ ] **Step 1: 確認を足す（`e2e/swipe.cjs`、新しいページで 4 件の状態から）**

10. トラックパッド：カードの上にマウスを置き、`page.mouse.wheel(60, 0)` を 20 ms おきに 12 回 → `"2 / 4"`（1枚だけ）。400 ms 待ってもう一度同じ → `"3 / 4"`。`page.mouse.wheel(0, 300)` を 5 回 → `"3 / 4"` のまま。
11. ドラッグ：`.agent-card-summary` の中央から左へ 120px、`mouse.down` → 10 段の `mouse.move` → `mouse.up` → 次のカード。右へ 120px → 戻る。左へ 30px だけ → 動かない。
12. 選択肢ボタンの上で `mouse.down`、左へ 120px 動かして `mouse.up` → タイトルは変わらず、ログに「✓」の結果も「画面を開きました」も増えない。
13. キー：`.agent-next` にフォーカスして `ArrowRight` → 次へ、`ArrowLeft` → 戻る。`.agent-input input` にフォーカスして `ArrowRight` → タイトルは変わらない。

- [ ] **Step 2: 失敗を確かめる**

Run: `node e2e/swipe.cjs`
Expected: 1〜9 は ✓、10〜13 は ✗（10 は「1 / 4」のまま）。exit 1。

- [ ] **Step 3: `mimo.v1.js` に入力を足す**

- **ホイール**：`ui.cardSlot` に `wheel`（`{ passive: false }`）。`|deltaX| <= |deltaY|` なら何もしない（縦スクロールは邪魔しない）。横なら `preventDefault()`、量を足し、この払いでまだ動いていなくて合計の絶対値が `WHEEL_STEP` 以上なら `move(Math.sign(合計))` して「動いた」にする。最後のホイールから `WHEEL_QUIET` ms 来なかったら、合計と「動いた」を戻す。
- **ドラッグ**：`.agent-card` の `pointerdown`（主ボタンだけ、`e.target.closest("button")` なら始めない）で始点を覚え `setPointerCapture`。`pointermove` で `card.style.transform = translateX(dx)` と class `dragging`。`pointerup` / `pointercancel` で transform を戻し、`|dx| >= DRAG_STEP` なら `move(dx < 0 ? 1 : -1)`。動けなかったときは元に戻すだけ。
- **キー**：今の `keydown` に、`mode === "active"` かつフォーカスが `ui.panel` の中で、`ui.input` でないときの `ArrowLeft` / `ArrowRight` → `move(-1)` / `move(1)`、動けたら `preventDefault()`。

- [ ] **Step 4: `mimo.v1.css`**

- `.agent-card { touch-action: pan-y; }`、`.agent-card.dragging { transition: none; user-select: none; cursor: grabbing; }`、ドラッグを離したら transform が 0.15 秒で戻る transition。

- [ ] **Step 5: 通ることを確かめる**

Run: `node e2e/swipe.cjs`
Expected: 1〜13 すべて ✓、exit 0。

- [ ] **Step 6: コミット**

```bash
git commit -m "提案カードをトラックパッド・ドラッグ・矢印キーでも切り替える" -- service/public/mimo.v1.js service/public/mimo.v1.css e2e/swipe.cjs
```

---

### Task 3: 仕上げ（SRI・README・全体の確認）

**Files:**
- Modify: `apps/shiftnote-mock/public/index.html`（`node scripts/sri.mjs` で作り直したもの）
- Modify: `README.md`

- [ ] **Step 1: SRI を作り直す**

Run: `cd apps/shiftnote-mock && node scripts/sri.mjs && cd ../.. && git diff --stat -- apps/shiftnote-mock/public/index.html`
Expected: `index.html` の integrity だけが変わる。

- [ ] **Step 2: README**

- 機能の箇条書き（「後で」「断る」の近く）に1行：「カードは ‹ › ・トラックパッドの横スワイプ・ドラッグ・← → で切り替えて、片付ける前に全部見られます。」
- 35 行目の e2e の説明に「カードの切り替え」を足す。

- [ ] **Step 3: 全体を確かめる**

Run: `npm test > /tmp/claude-0/s/266617406977/scratchpad/swipe-test.log 2>&1; echo $?; tail -5 /tmp/claude-0/s/266617406977/scratchpad/swipe-test.log`
Expected: exit 0（サービスのテスト・型チェック・モックのテストすべて通る）。

Run: `npm run e2e > /tmp/claude-0/s/266617406977/scratchpad/swipe-e2e.log 2>&1; echo $?; grep -c "✗" /tmp/claude-0/s/266617406977/scratchpad/swipe-e2e.log`
Expected: exit 0、✗ は 0。

- [ ] **Step 4: コミットとプッシュ**

```bash
git commit -m "カード切り替えの説明と SRI を更新" -- apps/shiftnote-mock/public/index.html README.md
git push -u origin claude/bold-newton-m8onav
```
