# ミモ フェーズ2: Mobital をつなぐ 実装計画

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Mobital（`/home/user/mbsaas`）の管理画面にミモを入れる。設計書 6 章の窓口（`/mimo/*`）・通行証・出来事の通知を Mobital に作り、ミモのサービス（このリポジトリ）に登録して、画面で動くことを確かめる。

**Architecture:** `/mimo/*` は Mobital の既存の `/api/admin/*` を **同じ Worker の中で呼び直して** 作る。外から作れない印（`WeakMap<Request, user>`）を付けた内部の要求だけが、Cookie なしでその利用者として `/api/admin/*` の全部のミドルウェア（`admin.access`・カスタムロールのタブ・課金の停止・監査）を通る。窓口はそこで返った JSON から、送ってよい欄だけを写して返す。通行証は `/api/admin/mimo/token`（Cookie・CSRF・IP 制限・二段階認証・本部の閲覧の止めがそのまま効く）で出す。

**Tech Stack:** Mobital: Cloudflare Workers + Hono + D1、テストは `scripts/test-*.mjs`（`npm test -- <名前>` が build してから `wrangler dev --local` で流す）。ミモのサービス: 既存（フェーズ1）。

**Spec:** `docs/superpowers/specs/2026-12-15-mimo-service-design.md`（6・7・9 章と 14 章の 2）。Mobital 側の調査メモはこの計画の「Mobital の事実」にまとめた。

## Global Constraints

- データを変える操作は `POST /mimo/actions/{name}` だけ。AI のツールには入れない（ミモのサービス側はフェーズ1のまま）。
- AI に送らない: 健康の理由・相談の本文・連絡先（電話・メール）・給与や単価・住所・生年月日。相談のカテゴリ名（「体調不良」など）も送らない。Mobital の窓口は自由記述の欄をそのまま返さない。
- 労務の項目（契約終了・有給・書類の期限。`hr.manage` の内容）は要対応の一覧に入れない。
- 権限の表（`src/lib/permissions.ts`）に新しい名前を足さない。
- 通行証: HS256 の JWT。中身は `app_id`・`tenant_id`・`user_id`・`name`・`role`・`exp`。期限は 600 秒。`app_id` は `"mobital"`。`tenant_id` は `String(company_id)`、`user_id` は `String(user_id)`。
- アプリ → サービスの署名: `hex(HMAC_SHA256(secret, ts + "." + METHOD + "." + path + "." + body))` を `X-Mimo-App`・`X-Mimo-Timestamp`・`X-Mimo-Signature` で送る（フェーズ1の `service/src/auth.ts` と同じ）。
- 同じ `idempotency_key` の2回目は実行せずに前の結果を返す。操作の記録（監査ログ）に「ミモ経由・利用者・提案ID」を残す。
- 本部の閲覧中はミモを出さない。ミモを使うかは会社のオプション `mimo` で切り替える。
- 開発者向けの `docs/*.md` はミモの根拠（ヘルプ）に使わない。
- 秘密の鍵はコミットしない。コミットのメッセージ・コードのコメントにモデルの ID を書かない。
- Mobital のコメント・画面の文言は日本語で、まわりのコードと同じ書き方にする。
- 作業ブランチは両方のリポジトリで `claude/bold-newton-m8onav`。

## 利用者に確かめたこと（2026-12-15 の回答）

- **Mobital のコードにはまだ触らない。** Task 1〜5 は、利用者が始めてよいと言うまで着手しない。サービス側（このリポジトリ）の準備だけを先に進める。
- ボタンの操作: 4つ（`todo_done`・`todo_snooze`・`remind_daily_reports`・`approve_corrections`）のままにする（下の候補は利用者が見送った）。
- 日報の手動リマインド（Task 3）: 作る方針はそのまま。ただし着手は上のとおり保留。
- 労務の項目・相談の種類・フォローのメモは AI に送らない。**それを尋ねる質問には「その内容にはお答えできません」と答える。** → サービスのマニフェストに `restricted_topics`（アプリごとの送らない情報）を足し、プロンプトに断り方を書いた（済み）。Mobital のマニフェストでは `restricted_topics: ['契約終了日', '有給休暇の付与', '書類の期限', '相談の種類', 'フォローのメモ']` を返す。
- **いま開いている画面をミモが知る（A）: 作った。** 画面部品が話しかけるたびに、画面の名前と場所（`?` 以降は送らない）を添え、サービスがマニフェストの `pages`（`path`・`id`・`name`）と照らして「[表示中の画面] シフト（shifts）」として AI に伝える。開いているもの（どのスタッフか等）を伝える B は見送り。
- ヘルプ: 画面の案内と用語集から作る。**記事にないことも、嘘をつかなければ補足してよい。** → プロンプトを「記事とデータを主な根拠にし、確かに言えることは補足してよい。存在しない機能・手順・数字は作らない」に変えた（済み）。

### ボタンの候補（2026-12-15 に見送り。後で足すときの控え）

いまある Mobital の API で作れて、ダッシュボードの「やること」とつながるもの:

| 候補 | 使う API | つながる「やること」 | 注意 |
|---|---|---|---|
| 希望（仮）のシフトを確定する | `POST /api/admin/shifts/confirm-requested` | `requested` | 重複・NG などの警告が出たら確定せず、シフト画面を案内する（`force` は使わない）。本人に通知が飛ぶ |
| シフト希望に返事する（採用・見送り） | `POST /api/admin/shift-requests/:id/respond` | （一覧なし） | 見送りの理由は書かない（空で送る） |
| 前日確認を「確認済み」にする | `POST /api/admin/shifts/:id/day-before-confirm` | `day_before` | 電話などで確かめた後に押すもの。1シフトずつ |
| 出勤可能日の提出を頼む | `POST /api/admin/availability/remind` | （なし。締切前に出す） | 10分に1回まで（Mobital 側の既存の制限） |
| お知らせの未読者へ再通知する | `POST /api/admin/notices/:id/remind` | （なし） | 10分に1回まで |

入れないほうがよいもの: 休暇申請の承認（理由に健康のことが入りうる・労務）、プロフィール変更の承認（住所・連絡先）、前払いの承認（給与）、相談を対応済みにする（本文を見ずに判断できない）、仮登録の本登録・採用の合否（確かめる項目が多い）。

## Mobital の事実（調べた結果。タスクはこれを前提にする）

- セッションの確かめは `src/api.ts:926` の `api.use('/*', …)`（`loadSessionUser`、`src/lib/auth.ts:133`）。管理の入口は `api.ts:1059-1065`（`auditMiddleware` → `hqViewAdminGuard` → `requirePerm('admin.access')` → `customRoleApiGuard` → `subscriptionGuard`）。
- CSRF（`src/lib/csrf.ts`）は `Origin` も `Referer` もなく、セッションの Cookie も無い要求を通す。内部の要求はこれに当たる。
- カスタムロールの人は、`src/admin-menu.ts` の `API_TAB_OWNERS`・`API_COMMON` にあるパスだけ通る（`test-w41-custom-role` がすべての `/api/admin` のルートの登録を確かめる）。
- 会社のオプション: `src/lib/company-options.ts` の `OPTION_DEFS`・`companyHasOption`・`requireOption`（本部の閲覧は 403、使っていない会社は 404）。表は `company_options`。
- ToDo: `GET /api/admin/dashboard` の `todos`（`api.ts:3454-3615`。型 `{ key, mark, level, text, staff_id?, href?, actions: ('done'|'snooze')[] }`）。片付けは `POST /api/admin/dashboard/todos {key, action, mark, days?}`（会社全体・上書き）。
- 打刻修正のまとめての承認: `POST /api/admin/corrections/bulk-approve {ids, comment}`（20件まで。承認済みは `results[].result === 'already'`）。
- 日報の未提出: `GET /api/admin/daily-reports/missing?from&to`（`staff_phone` を含むので写さない）。手で送るリマインドの API は無い（Task 3 で作る）。日報のリマインドの通知の kind は `REMINDER_KIND.daily_report`（`src/notifications.ts:1058`）。
- 相談: `GET /api/admin/consultations?status=…`（`?id=` は既読にする副作用があるので使わない）。`notifyConsultation`（`notifications.ts:804`）が受付の通知の入口。打刻修正の申請の通知は `notifyCorrection(c, id, 'submitted' | 'resubmitted')`（`notifications.ts:328`）。
- 管理画面は `src/index.tsx:893` の1枚の HTML。CSP は `index.tsx` の `csp()`（`connect-src 'self'` など）。`/static/*` は必ず `st('x.js')` で読む（`test-w41-static-version`）。
- ヘルプの元: `public/static/tour.js` の `SCREEN_TOURS`（画面ごとの案内の文）と `docs/glossary.md`（用語）。
- テスト: `scripts/test-*.mjs`。先頭のコメントの `// run-tests: --var 名前:値` で起動の変数を渡す（値は `[A-Za-z0-9_.:/+=@-]`）。ログインは `scripts/test-w4-dashboard-todo.mjs:19` の形（`sample` / `admin` / `pass1234`。HQ は `''` / `hq`）。DB を直接書くときは同じファイルの `sql()`（`PERSIST`）。
- マイグレーションの最新は `migrations/0160_company_options.sql`。新しい表は `src/services/retention.ts` の `OFFBOARDING_TABLES` と個人情報の一覧（`test-w63-retention-coverage` が見る資料の `retention-inventory`）にも載せる。
- `npm run docs` が `docs/api.md` などを作り直す（`npm run docs:check` が CI で見る）。`test-w26-perms` は `RECORD=1` でルートの一覧の基準を取り直す。

## Review Focus

1. **内部の要求の印が外から作れないこと**: Cookie も通行証も無い外からの `/api/admin/*` は、今までどおり 401。印は `Request` の実体に付けるので、ヘッダーをまねても通らない。
2. **相談・フォローの自由記述の混入**: ToDo の文には相談のカテゴリ（「体調不良」）とフォローの次の対応（管理者の自由記述）が入る。要対応の一覧でこれを外す。
3. **カスタムロールでタブが無い人**: マニフェストにその読み取り・操作が出ず、呼んでも内部の要求が 403 になる（ミモ経由で見えない）。
4. **同じボタンの2回押し（同時を含む）**: 1回だけ実行し、2回目は前の結果。実行の途中で失敗したら印を消して、押し直せる。
5. **通行証の利用者が退職・ロール変更・会社のオプションを外された**: 期限内の通行証でも、窓口は毎回 DB の今の状態で断る。

---

### Task 1: 会社のオプション `mimo` と通行証の発行（Mobital）

**Files:**
- Create: `src/lib/mimo-passport.ts`
- Modify: `src/lib/company-options.ts`（`OPTION_DEFS.mimo`）、`src/api.ts`（`Bindings` に `MIMO_SECRET?`・`MIMO_SERVICE_URL?`、`POST /admin/mimo/token`）、`src/index.tsx`（`Bindings`）、`src/admin-menu.ts`（`API_COMMON` に `'/mimo'`）、`wrangler.jsonc`（`vars.MIMO_SERVICE_URL`: ローカルは `"http://localhost:8787"`、production は空文字）、`docs/operations.md`（秘密の鍵の一覧に `MIMO_SECRET`）、`scripts/w26-perms-baseline.json`（`RECORD=1`）
- Test: `scripts/test-w71-mimo.mjs`（新規。以降のタスクもこのファイルに足す）、`package.json` の `test:ci` に `w71-mimo` を足す

**Interfaces:**
- Produces:
  - `MIMO_APP_ID = 'mobital'`, `PASSPORT_TTL_SECONDS = 600`
  - `type MimoPassport = { app_id: string; tenant_id: string; user_id: string; name: string; role: string; exp: number }`
  - `signPassport(p: MimoPassport, secret: string): Promise<string>`
  - `verifyPassport(token: string, secret: string, now?: number): Promise<MimoPassport>`。失敗は `MimoPassportError`（`.code` が `'passport_invalid' | 'passport_expired'`）を投げる。
  - `signRequest(method: string, path: string, body: string, secret: string, ts: number): Promise<string>`（16進）
  - `passportRole(u): string`。カスタムロールの人は `` `custom:${u.custom_role_id}` ``、それ以外は `u.role`（ミモのサービスはマニフェストをロールごとにキャッシュするので、タブの違う人を分ける）。
  - `POST /api/admin/mimo/token` は `{ token, exp }` を返す。

- [ ] **Step 1: 失敗するテストを書く**

`scripts/test-w71-mimo.mjs` を作る。先頭は `// run-tests: --var MIMO_SECRET:test-mimo-secret --var MIMO_SERVICE_URL:http://127.0.0.1:18931`。`login`・`client`・`sql` は `test-w4-dashboard-todo.mjs` と同じ形で置く。通行証を確かめる `verify(token)` は `node:crypto` の HMAC で書く（`apps/shiftnote-mock/passport.mjs` と同じ手順）。確かめること:

```js
ok('オプションを使っていない会社は 404', (await admin.post('/api/admin/mimo/token')).status === 404)
sql(`INSERT INTO company_options (company_id, option_key, enabled, updated_at) VALUES (1, 'mimo', 1, '2026-12-15 09:00:00')
     ON CONFLICT (company_id, option_key) DO UPDATE SET enabled = 1`)
const t = await admin.post('/api/admin/mimo/token')
const p = verify(t.data.token)
ok('通行証の中身', t.status === 200 && p.app_id === 'mobital' && p.tenant_id === '1' && p.user_id === String(adminUserId)
  && p.role === 'company_admin' && p.name === adminName && Math.abs(p.exp - (now() + 600)) <= 5 && t.data.exp === p.exp)
ok('スタッフは 403', (await staff.post('/api/admin/mimo/token')).status === 403)
ok('本部の閲覧中は 403', (await hqView.post('/api/admin/mimo/token')).status === 403)
ok('別のサイトからは 403（CSRF）', (await rawPost('/api/admin/mimo/token', { Cookie: adminCookie, Origin: 'https://evil.example' })).status === 403)
```

（`adminUserId`・`adminName` は `GET /api/auth/me` から取る。本部の閲覧の作り方は `scripts/test-w*-hq*` の既存のテストに合わせる。作れないときはその1行を `skip` にして理由を書く。）

- [ ] **Step 2: 失敗を確かめる**

Run: `npm test -- w71-mimo`
Expected: `FAIL  通行証の中身`（404 のまま）

- [ ] **Step 3: 実装する**

`mimo-passport.ts` は WebCrypto（`crypto.subtle` の HMAC SHA-256）で書く。`verifyPassport` はヘッダーの `alg === 'HS256'`、署名の一定時間の比較、`exp` が数で `now` より後であることを確かめる。`OPTION_DEFS.mimo = { label: 'ミモ（AIアシスタント）', note: '管理画面のAIアシスタント。ミモのサービス（MIMO_SERVICE_URL）と鍵（MIMO_SECRET）が要る', ready: env => !!(env?.MIMO_SECRET && env?.MIMO_SERVICE_URL) }`。トークンのルートは `api.post('/admin/mimo/token', requireOption('mimo'), …)`。

- [ ] **Step 4: 通ることと、守りのテストを確かめる**

Run: `RECORD=1 npm test -- w26-perms && npm test -- w71-mimo w41-custom-role w26-perms && npm run typecheck`
Expected: すべて PASS。typecheck のエラーなし。

- [ ] **Step 5: コミット**（Mobital）

```bash
git add -A && git commit -m "ミモ: 会社のオプションと通行証の発行（/api/admin/mimo/token）"
```

---

### Task 2: 通行証で入る `/mimo/*` の入口とマニフェスト（Mobital）

**Files:**
- Create: `src/lib/mimo-internal.ts`、`src/mimo.ts`
- Modify: `src/lib/auth.ts`（`loadUserById`）、`src/api.ts`（セッションのミドルウェアの先頭）、`src/index.tsx`（`app.route('/mimo', …)`）
- Test: `scripts/test-w71-mimo.mjs`

**Interfaces:**
- Consumes: Task 1 の `verifyPassport`・`passportRole`・`MIMO_APP_ID`。
- Produces:
  - `loadUserById(db: D1Database, userId: number): Promise<SessionCheck>`。`loadSessionUser` と同じ列・同じ判定（退職・ログインできないロール・停止中の会社・連携の終了）。`sessions` の結合だけが無い。SELECT の列と結合は2つで1つの定義を使う。
  - `markMimoRequest(req: Request, user: any): Request` と `mimoRequestUser(req: Request): any | undefined`（モジュールの中の `WeakMap`）。
  - `mimoApp(dispatch: (req: Request, env: any, ctx: ExecutionContext) => Promise<Response>): Hono`
  - `mimo.ts` の中の `callAdmin(c, method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; data: any }>`。`` `${new URL(c.req.url).origin}/api/admin${path}` `` の `Request` を作り、`markMimoRequest` してから `dispatch` に渡す。
  - `buildManifest(u): Manifest`（形はフェーズ1の `service/src/contract.ts` の `Manifest`）。

- [ ] **Step 1: 失敗するテストを書く**

```js
const pp = (over = {}) => sign({ app_id: 'mobital', tenant_id: '1', user_id: String(adminUserId), name: adminName, role: 'company_admin', exp: now() + 600, ...over })
const mimo = (path, token, init = {}) => fetch(`${BASE}/mimo${path}`, { ...init, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } })
ok('通行証なしは 401', (await fetch(`${BASE}/mimo/manifest`)).status === 401)
ok('改ざんは 401 passport_invalid', (await (await mimo('/manifest', pp() + 'x')).json()).error === 'passport_invalid')
ok('期限切れは 401 passport_expired', (await (await mimo('/manifest', pp({ exp: now() - 1 }))).json()).error === 'passport_expired')
ok('別の会社の通行証は 403', (await mimo('/manifest', pp({ tenant_id: '2' }))).status === 403)
ok('ロールが今の DB と違えば 403', (await mimo('/manifest', pp({ role: 'field_manager' }))).status === 403)
const m = await (await mimo('/manifest', pp())).json()
ok('マニフェスト', m.app_id === 'mobital' && m.admin_roles.join() === 'company_admin'
  && m.actions.map(a => a.name).sort().join() === 'approve_corrections,remind_daily_reports,todo_done,todo_snooze'
  && m.reads.map(r => r.name).sort().join() === 'get_today_summary,list_missing_daily_reports,list_open_consultations,list_pending_corrections,list_staffing_shortage'
  && m.reads.every(r => r.max_rows === 20) && m.pages.some(p => p.id === 'dashboard'))
ok('外から Cookie なしの /api/admin は今までどおり 401', (await fetch(`${BASE}/api/admin/dashboard`)).status === 401)
// カスタムロール（打刻修正のタブなし）の人
ok('タブの無い読み取り・操作は出ない', !cm.reads.some(r => r.name === 'list_pending_corrections') && !cm.actions.some(a => a.name === 'approve_corrections'))
sql(`UPDATE company_options SET enabled = 0 WHERE company_id = 1 AND option_key = 'mimo'`)
ok('オプションを外すと 403', (await mimo('/manifest', pp())).status === 403)
sql(`UPDATE company_options SET enabled = 1 WHERE company_id = 1 AND option_key = 'mimo'`)
```

（カスタムロールの人は `test-w41-custom-role.mjs` のやり方で作り、その人の `passportRole` で通行証を作る。）

- [ ] **Step 2: 失敗を確かめる**

Run: `npm test -- w71-mimo`
Expected: `FAIL  通行証なしは 401`（`/mimo/manifest` が無い）

- [ ] **Step 3: 実装する**

- セッションのミドルウェアの先頭: `const pre = mimoRequestUser(c.req.raw); if (pre) { c.set('user', pre); return next() }`（Cookie・セッションの延長・IP・二段階認証の確かめは飛ばす。それらは通行証を出すときに済んでいる）。
- `mimoApp` の入口: `Authorization: Bearer` → `verifyPassport(token, env.MIMO_SECRET)` → `app_id === MIMO_APP_ID` → `loadUserById(Number(p.user_id))` が ok → `String(u.company_id) === p.tenant_id`・`can(u, 'admin.access')`・`u.role !== 'system_admin'`・`companyHasOption(u, 'mimo')`・`passportRole(u) === p.role`。通行証の誤りは 401 `{ error: code }`、それ以外は 403 `{ error: 'forbidden' }`。本文は 64KB まで（超えたら 413）。
- `index.tsx`: `app.route('/mimo', mimoApp((r, env, ctx) => app.fetch(r, env, ctx)))` を `app.route('/api', api)` の後に置く。
- マニフェスト（`version: '2026-12-15.1'`、`name: 'Mobital'`、`budget_upgrade_url: '/admin#account/billing'`、`admin_roles: ['company_admin']`、`restricted_topics: ['契約終了日', '有給休暇の付与', '書類の期限', '相談の種類', 'フォローのメモ']`）:
  - `pages`: `dashboard`・`shifts`・`reports`・`corrections`・`consult`・`staff`・`follow`・`notifications` のうち、`ADMIN_MENU` でその人に見えるもの（`menuItemVisible`）。名前は `ADMIN_MENU` の `label`、説明は1行で書く。`path` に `'#' + id`（`#shifts` など）を入れる。ミモは話しかけられるたびに今の場所（`#employees/12` なども）をこれと照らし、どの画面かを AI に伝える。
  - `glossary`: `docs/glossary.md` の 4・6 章（案件・シフト、勤怠・日報・報告）から 8 語ほどを写す。
  - `reads`（すべて `max_rows: 20`）。各読み取りは `callAdmin` で呼ぶ管理の API のパスを持つ。`customRoleApiAllowed(u, 'GET', そのパス)` が false なら載せない。
    - `get_today_summary`: `/dashboard`
    - `list_pending_corrections`: `/corrections`
    - `list_missing_daily_reports`: `/daily-reports/missing`。引数は `from`・`to`（`YYYY-MM-DD`）。
    - `list_open_consultations`: `/consultations`
    - `list_staffing_shortage`: `/dashboard`
  - `actions` と使う API:
    - `todo_done`: `/dashboard/todos`
    - `todo_snooze`: `/dashboard/todos`
    - `remind_daily_reports`: `/daily-reports/remind`
    - `approve_corrections`: `/corrections/bulk-approve`
    - 載せるかどうかは `customRoleApiAllowed(u, 'POST', パス)` で決める。
    - 引数の JSON Schema は Task 4 の確かめ方と同じ形で書く。
    - `confirm` は `todo_*` に「会社の管理者全員の ToDo に反映されます」と書く。

- [ ] **Step 4: 通ることを確かめる**

Run: `npm test -- w71-mimo w1-tenant-guard w3-security && npm run typecheck`
Expected: すべて PASS

- [ ] **Step 5: コミット**

```bash
git add -A && git commit -m "ミモ: 通行証で入る /mimo/* の入口とマニフェスト"
```

---

### Task 3: 日報の未提出者へのリマインドの API（Mobital）

**Files:**
- Modify: `src/api.ts`（`POST /admin/daily-reports/remind`。`/daily-reports/missing` の近く）、`scripts/w26-perms-baseline.json`（`RECORD=1`）
- Test: `scripts/test-w71-mimo.mjs`

**Interfaces:**
- Produces: `POST /api/admin/daily-reports/remind`
  - 本文: `{ staff_ids: number[] }`（1〜50件）
  - 応答: `{ ok: true, sent: number, recent: number, none: number }`
    - `sent`: 送った人数
    - `recent`: 60分以内に送ってあるので送らなかった人数
    - `none`: 直近7日（昨日まで）に未提出が無い、またはログインできないので送らなかった人数

- [ ] **Step 1: 失敗するテストを書く**

```js
// 未提出のシフトがあるスタッフ st001（seed の昨日のシフトから日報を消すか、確定のシフトを足す）
const r1 = await admin.post('/api/admin/daily-reports/remind', { staff_ids: [st001StaffId] })
ok('送った', r1.status === 200 && r1.data.sent === 1)
const n = sql(`SELECT kind, title, link FROM user_notifications WHERE user_id = ${st001UserId} ORDER BY notification_id DESC LIMIT 1`)[0]
ok('スタッフに日報のリマインドが届く', n.kind === 'daily_report_reminder' && n.title.includes('日報') && n.link.startsWith('#report/'))
const r2 = await admin.post('/api/admin/daily-reports/remind', { staff_ids: [st001StaffId] })
ok('60分以内の2回目は送らない', r2.data.sent === 0 && r2.data.recent === 1)
ok('別の会社のスタッフには送らない', (await admin.post('/api/admin/daily-reports/remind', { staff_ids: [otherCompanyStaffId] })).data.sent === 0)
ok('51件は 400', (await admin.post('/api/admin/daily-reports/remind', { staff_ids: Array.from({ length: 51 }, (_, i) => i + 1) })).status === 400)
```

- [ ] **Step 2: 失敗を確かめる**

Run: `npm test -- w71-mimo`
Expected: `FAIL  送った`（404）

- [ ] **Step 3: 実装する**

- 自社の、ログインできる（`us.role = 'staff'`）スタッフだけに送る。
- 未提出の判定は `/daily-reports/missing` と同じ条件にする（日報が必要な確定・代打のシフトで日報が無い。期間は昨日までの7日）。
- 通知はアプリ内だけ（メールは送らない）。
  - kind: `REMINDER_KIND.daily_report`
  - 題: `日報がまだ提出されていません（${件数}件）`
  - link: `#report/${いちばん新しい shift_id}`
- 「60分以内に同じ kind の通知を送っていない」は、`INSERT … SELECT … WHERE NOT EXISTS (…)` の1文で入れる。同時に押されても1回になる。
- 権限は `/daily-reports` の下なので、`API_TAB_OWNERS` の `reports` がそのまま効く（`test-w41-custom-role` で確かめる）。

- [ ] **Step 4: 通ることを確かめる**

Run: `RECORD=1 npm test -- w26-perms && npm test -- w71-mimo w41-custom-role w26-perms w61-reminder-cap && npm run typecheck`
Expected: すべて PASS

- [ ] **Step 5: コミット**

```bash
git add -A && git commit -m "日報の未提出者へのリマインドを管理者が送れるようにする（/admin/daily-reports/remind）"
```

---

### Task 4: 要対応の一覧・読み取り・操作・ヘルプ（Mobital）

**Files:**
- Create: `src/lib/mimo-help.ts`、`migrations/0161_mimo_action_results.sql`
- Modify:
  - `src/mimo.ts`
  - `src/lib/audit-log.ts`（`AUDIT_CATEGORY_LABELS.mimo = 'ミモ（AIアシスタント）'`）
  - `src/services/retention.ts`（`OFFBOARDING_TABLES` に `mimo_action_results`）
  - 個人情報の一覧の資料（`retention-inventory`）
- Test: `scripts/test-w71-mimo.mjs`

**Interfaces:**
- Consumes: Task 2 の `callAdmin`・`buildManifest`、Task 3 の `POST /admin/daily-reports/remind`。
- Produces（設計書 6.2〜6.5 の形）:
  - `GET /mimo/attention` → `{ items: AttentionItem[], total: number }`
  - `POST /mimo/read/:name` 本文 `{ params, cursor? }` → `{ rows, total, cursor? }`
  - `POST /mimo/actions/:name` 本文 `{ params, idempotency_key }` → `{ ok, message }`
  - `GET /mimo/help/search?q=` → `{ title, body }[]`（3件まで）
  - `searchHelp(q: string): { title: string; body: string }[]`、`MIMO_HELP: { title: string; body: string }[]`
  - 表 `mimo_action_results(company_id INTEGER NOT NULL, idem_key TEXT NOT NULL, action TEXT NOT NULL, user_id INTEGER, result_json TEXT, created_at TEXT NOT NULL, PRIMARY KEY (company_id, idem_key))`

- [ ] **Step 1: 失敗するテストを書く**

```js
// 準備: st001 の日報の未提出・「体調不良」の相談（本文「熱があります 090-1111-2222」）・理由「電車の遅延」の打刻修正の申請・フォロー（次の対応「家庭の事情を聞く」）
const at = await (await mimo('/attention', pp())).json()
const s = JSON.stringify(at)
ok('要対応の一覧', at.total >= at.items.length && at.items.length <= 20 && at.items.every(i => i.id && i.kind && i.title && i.facts && ['high', 'normal'].includes(i.priority)))
ok('相談のカテゴリ・本文・フォローの自由記述を出さない', !s.includes('体調') && !s.includes('熱があります') && !s.includes('家庭の事情'))
ok('労務の項目を出さない', !at.items.some(i => ['contract_end', 'paid_leave', 'docs_expiring'].includes(i.kind)))
const dr = at.items.find(i => i.kind === 'daily_report')
ok('日報の未提出にはリマインドと対応済み', dr.suggested_actions[0].action === 'remind_daily_reports' && dr.suggested_actions.some(a => a.action === 'todo_done') && dr.page === 'reports')
const pc = await (await mimo('/read/list_pending_corrections', pp(), { method: 'POST', body: JSON.stringify({ params: {} }) })).json()
ok('打刻修正の一覧に理由を出さない', pc.rows.length >= 1 && !JSON.stringify(pc).includes('電車の遅延'))
const md = await (await mimo('/read/list_missing_daily_reports', pp(), { method: 'POST', body: JSON.stringify({ params: {} }) })).json()
ok('未提出の一覧に電話番号を出さない', md.rows.length >= 1 && md.rows.every(r => !('staff_phone' in r)))
const oc = await (await mimo('/read/list_open_consultations', pp(), { method: 'POST', body: JSON.stringify({ params: {} }) })).json()
ok('相談の一覧はカテゴリ・本文なし', oc.rows.length >= 1 && !JSON.stringify(oc).includes('体調') && !JSON.stringify(oc).includes('熱'))
ok('知らない読み取りは 404', (await mimo('/read/nope', pp(), { method: 'POST', body: '{}' })).status === 404)
ok('引数の誤りは 400', (await mimo('/read/list_missing_daily_reports', pp(), { method: 'POST', body: JSON.stringify({ params: { from: 'x' } }) })).status === 400)
// 操作
const act = (name, params, key) => mimo(`/actions/${name}`, pp(), { method: 'POST', body: JSON.stringify({ params, idempotency_key: key }) }).then(r => r.json())
const a1 = await act('todo_snooze', { key: dr.id, mark: dr.suggested_actions.find(a => a.action === 'todo_snooze')?.params.mark ?? 0 }, 'p1:o1')
ok('あとでにできる', a1.ok === true && a1.message.length > 0)
const a2 = await act('todo_snooze', { key: dr.id, mark: 0 }, 'p1:o1')
ok('同じキーの2回目は前の結果', JSON.stringify(a2) === JSON.stringify(a1) && sql(`SELECT COUNT(*) AS n FROM audit_logs WHERE category = 'mimo'`)[0].n === 1)
ok('監査ログにミモ経由・提案ID', JSON.parse(sql(`SELECT detail_json FROM audit_logs WHERE category = 'mimo'`)[0].detail_json).proposal === 'p1:o1')
const ap = await act('approve_corrections', { correction_ids: [String(corrId)] }, 'p2:o1')
ok('打刻修正を承認', ap.ok === true && sql(`SELECT status FROM attendance_corrections WHERE correction_id = ${corrId}`)[0].status === 'approved')
const ap2 = await act('approve_corrections', { correction_ids: [String(corrId)] }, 'p3:o1')
ok('承認済みは ok: false と理由', ap2.ok === false && ap2.message.includes('承認'))
ok('操作の引数の誤りは 400', (await mimo('/actions/approve_corrections', pp(), { method: 'POST', body: JSON.stringify({ params: { correction_ids: [] }, idempotency_key: 'p4:o1' }) })).status === 400)
// カスタムロール（打刻修正のタブなし）の人が呼ぶと、内部の要求で断られて ok: false（実行されない）
ok('タブの無い操作は実行されない', (await actAs(customPp, 'approve_corrections', { correction_ids: [String(corr2Id)] }, 'p5:o1')).ok === false
  && sql(`SELECT status FROM attendance_corrections WHERE correction_id = ${corr2Id}`)[0].status === 'pending')
const h = await (await mimo('/help/search?q=' + encodeURIComponent('打刻修正の承認'), pp())).json()
ok('ヘルプの検索', h.length >= 1 && h.length <= 3 && h[0].title && h[0].body)
```

- [ ] **Step 2: 失敗を確かめる**

Run: `npm test -- w71-mimo`
Expected: `FAIL  要対応の一覧`（404）

- [ ] **Step 3: 実装する**

**要対応の一覧**
- `callAdmin('GET', '/dashboard')` の `todos`（見えているものだけ）から作る。
- ToDo を1件ずつ `AttentionItem` に写す:
  - `id`: `key`
  - `kind`: `key` の `:` より前
  - `priority`: `high` は `high`、`mid` は `normal`
  - `title`: 種類ごとの短い題（下の表）
  - `facts`: `text` から次を外したもの
    - 相談: `相談（…）` のかっこの中
    - フォロー: `「…」` の中
  - `page`: `href` の先頭の画面。`#dash-…` は `dashboard`。`href` が無いときは下の表。
- `suggested_actions`:
  - ToDo の `actions` に `done` があれば `{ action: 'todo_done', label: '対応済みにする', params: { key, mark } }`
  - `snooze` があれば `{ action: 'todo_snooze', label: '明日まで表示しない', params: { key, mark } }`
  - 日報の未提出は、先頭に `{ action: 'remind_daily_reports', label: 'リマインドを送る', params: { staff_ids: [String(staff_id)] } }` を足す。
- 労務の3種類（`contract_end`・`paid_leave`・`docs_expiring`）は外し、`total` にも数えない。
- 返すのは急ぐ順に20件まで。

| kind | title | page（href が無いとき） |
|---|---|---|
| daily_report | 日報の未提出 | reports |
| check_in_far | 現場から離れた入店 | shifts |
| late | 遅刻が続いている | staff |
| absent | 欠勤が続いている | staff |
| incident | 日報で報告された問題 | reports |
| consult | 未対応の相談 | consult |
| consult_wait | 対応中のままの相談 | consult |
| corrections | 打刻修正の承認待ち | corrections |
| provisional | 仮登録のスタッフ | staff |
| follow | フォローの期日 | follow |
| pattern_end | 繰り返し登録の終了 | shifts |
| staffing_short | 人員不足 | shifts |
| requested | 未確定のシフト | shifts |
| day_before | 前日確認がまだ | dashboard |
| （そのほか） | 要対応 | dashboard |

**読み取り**
- 返した JSON から、次の欄だけを写す（ほかは写さない）。

| 読み取り | 写す欄 |
|---|---|
| `get_today_summary` | 稼働の人数・シフト数、未報告の人の名前と報告の種類、欠勤のシフトの数、相談の件数（未対応・対応中）、未確認の日報の数、日報の未提出の数 |
| `list_pending_corrections` | 申請の ID・スタッフ名・勤務日・種類・修正前後の時刻・申請日時（理由・コメント・添付は写さない） |
| `list_missing_daily_reports` | `shift_id`・`staff_id`・`staff_name`・`work_date`・`start_time`・`end_time`・`project_name`・`site_name`・`has_login` |
| `list_open_consultations` | 相談の ID・スタッフ名・緊急度・状態・受付日時（カテゴリ・本文は写さない） |
| `list_staffing_shortage` | `staffing_ahead.short_roles` の日付・案件名・枠の名前・不足人数 |

- 欄の名前は、それぞれの API の応答を見て合わせる。
- 20件ずつ返す。続きの `cursor` は次の位置を文字列にしたもの。
- 引数は手で確かめる。誤りは 400 `{ error: 'bad_params' }`。

**操作**
1. 引数を確かめる。
   - `key` は `/^[a-z_]{1,30}(:[0-9A-Za-z_-]{1,20}){0,3}$/`、`mark` は 0 以上の整数。
   - ID の配列は数字の文字列。`staff_ids` は 1〜50件、`correction_ids` は 1〜20件。
   - 誤りは 400。
2. `mimo_action_results` に `INSERT … ON CONFLICT DO NOTHING RETURNING` で権利を取る（`result_json` は NULL）。
   - 取れなければ、ある行の `result_json` を返す。NULL（実行中）なら `{ ok: false, message: 'ほかの画面で処理中です。少し待ってからもう一度お試しください。' }`。
3. `callAdmin` で実行する。
   - `todo_*` は `POST /dashboard/todos`（`action`・`days: 1`）。
   - `remind_daily_reports` は Task 3 の API。
   - `approve_corrections` は `POST /corrections/bulk-approve`（`comment: ''`）。
4. 管理の API の 4xx は `{ ok: false, message: 応答の error の文 }` にする。承認の結果は件数と理由の文にする。例: 「2件の打刻修正を承認しました。1件はすでに承認済みでした。」。1件も承認できなければ `ok: false`。
5. 結果を `result_json` に書く。
6. `auditInsertStmt` で記録する。
   - `category: 'mimo'`、`action`: 操作名、`label`: `ミモ経由: ${ボタンの名前}`
   - `detail`: `{ via: 'mimo', proposal: idempotency_key, params, ok }`
7. 30日より前の行を消す。
8. 実行の途中で例外が出たら、権利の行を消して投げ直す（500）。

**ヘルプ**
- `MIMO_HELP` は `tour.js` の `SCREEN_TOURS` の各画面（ダッシュボード・シフト・日報・打刻修正・スタッフなど）と `docs/glossary.md` の 4・6 章から、1画面1記事で写す（10記事ほど。運用・セキュリティの資料は使わない）。
- `searchHelp` は、フェーズ1のモックの `helpSearch`（2文字ずつの一致。題は3点、本文は1点。上位3件）と同じ方法にする。

- [ ] **Step 4: 通ることを確かめる**

Run: `npm test -- w71-mimo w63-retention-coverage w4-dashboard-todo && npm run db:migrations:check && npm run typecheck`
Expected: すべて PASS

- [ ] **Step 5: コミット**

```bash
git add -A && git commit -m "ミモ: 要対応の一覧・読み取り・操作（1回だけ実行・監査ログ）・ヘルプの検索"
```

---

### Task 5: 出来事の通知と管理画面への組み込み（Mobital）

**Files:**
- Create: `src/lib/mimo-events.ts`、`public/static/mimo-glue.js`
- Modify: `src/notifications.ts`（`notifyConsultation` の受付・`notifyCorrection` の申請）、`src/index.tsx`（`csp()`・管理画面の HTML）
- Test: `scripts/test-w71-mimo.mjs`

**Interfaces:**
- Consumes: Task 1 の `signRequest`・`MIMO_APP_ID`。
- Produces:
  - `sendMimoEvent(env: any, waitUntil: (p: Promise<unknown>) => void, companyId: number, text: string): Promise<void>`
    - 会社がオプション `mimo` を使っていて、`MIMO_SECRET` と `MIMO_SERVICE_URL` があるときだけ送る。
    - 宛先 `user_ids` は、その会社の在職中の管理の4ロールの人の `String(user_id)`。
    - 送り先と署名: `POST ${MIMO_SERVICE_URL}/v1/events`。本文は `{ app_id: 'mobital', tenant_id, user_ids, text, occurred_at }`。
    - 送れなくても例外を外に出さない（`console.log` だけ）。
  - `mimo-glue.js`（画面と画面部品のあいだのつなぎ）:
    - `hashchange` と起動のときに、`document.body.dataset.mimoPage` を今の画面の名前（`window.ADMIN_TITLES`）にする。
    - `mimo:navigate-request` を受けたら、`location.hash = '#' + page` にして、`dataset.mimoPage` も同期的に変える。
    - `mimo:state-changed` を受けたら、今の画面を描き直す（`admin.js` の `route()` を呼ぶ）。

- [ ] **Step 1: 失敗するテストを書く**

テストの中で `127.0.0.1:18931` に小さな HTTP サーバーを立て、受けた要求を記録する。

```js
// スタッフ st001 が「体調不良」の相談を送る（本文「熱があります」）
await staff.post('/api/staff/consultations', { category: 'health', urgency: 'high', body: '熱があります' })
const ev = await waitFor(() => received.find(r => r.path === '/v1/events'))
const body = JSON.parse(ev.body)
ok('出来事が届く', body.app_id === 'mobital' && body.tenant_id === '1' && body.user_ids.includes(String(adminUserId)) && body.text.includes(st001Name))
ok('出来事にカテゴリ・本文を入れない', !body.text.includes('体調') && !body.text.includes('熱'))
ok('署名が合う', ev.headers['x-mimo-signature'] === hmacHex('test-mimo-secret', `${ev.headers['x-mimo-timestamp']}.POST./v1/events.${ev.body}`))
// オプションを外すと送らない
// 管理画面
const html = await (await fetch(`${BASE}/admin`, { headers: { Cookie: adminCookie } })).text()
ok('管理画面に画面部品', html.includes('http://127.0.0.1:18931/mimo.v1.js') && html.includes('data-token-url="/api/admin/mimo/token"') && html.includes('mimo-glue.js'))
const cspHeader = (await fetch(`${BASE}/admin`, { headers: { Cookie: adminCookie } })).headers.get('content-security-policy')
ok('CSP にサービスの送り元', ['script-src', 'style-src', 'connect-src', 'img-src', 'media-src'].every(d => new RegExp(`${d} [^;]*http://127\\.0\\.0\\.1:18931`).test(cspHeader)))
ok('オプションを外すと画面部品を出さない', !(await offHtml()).includes('mimo.v1.js'))
ok('本部の閲覧中は出さない', !(await hqViewHtml()).includes('mimo.v1.js'))
```

- [ ] **Step 2: 失敗を確かめる**

Run: `npm test -- w71-mimo`
Expected: `FAIL  出来事が届く`

- [ ] **Step 3: 実装する**

- 出来事の文:
  - 相談: 遅刻・欠勤（`absence`）は `` `${スタッフ名}さんから遅刻・欠勤の連絡が届きました。` ``。それ以外は `` `${スタッフ名}さんから相談が届きました。` ``。
  - 打刻修正の申請: `` `${スタッフ名}さんから打刻修正の申請が届きました。` ``。
- `csp()` はサービスの送り元（`new URL(env.MIMO_SERVICE_URL).origin`）を `script-src`・`style-src`・`connect-src`・`img-src`・`media-src` に足す（キャラクターの動画・絵はサービスの `/mimo-char/` から読む。Safari では動く WebP を fetch して `blob:` で出すので、`img-src` の `blob:` は今のまま残す）。送り元ごとに作った値を覚えておく。
- 管理画面の HTML では、会社がオプション `mimo` を使っていて、本部の閲覧でなく、`MIMO_SERVICE_URL` があるときだけ、`admin.js` の後に次を足す:
  - `<script src="${st('mimo-glue.js')}"></script>`
  - `<script src="${origin}/mimo.v1.js" data-app="mobital" data-token-url="/api/admin/mimo/token" data-service="${origin}" async></script>`
  - 画面部品はミモのサービスの版の更新に合わせて変わるので、SRI は付けない。送り元を CSP で限る。

- [ ] **Step 4: 通ることを確かめる**

Run: `npm test -- w71-mimo w41-static-version w3-security w70-ui && npm run docs && npm run docs:check && npm run typecheck`
Expected: すべて PASS。`docs/` の作り直しの差分はコミットに含める。

- [ ] **Step 5: コミットして Mobital のブランチを送る**

```bash
git add -A && git commit -m "ミモ: 出来事の通知と、管理画面への画面部品の組み込み"
git -c push.negotiate=true push -u origin claude/bold-newton-m8onav
```

---

### Task 6: ミモのサービスへの登録と、2つを動かした確認（in-app-agent）

**Files:**
- Modify: `service/scripts/seed-dev.sql`（`mobital` を `http://localhost:8788`、秘密の鍵の名前 `APP_SECRET_MOBITAL` で登録）、`service/.dev.vars.example`（`APP_SECRET_MOBITAL=dev-mobital-secret`）、`README.md`（「Mobital をつなぐ」: Mobital の `.dev.vars` の `MIMO_SECRET`、`--port 8788` での起動、会社のオプションの入れ方）
- Create: `e2e/mobital.cjs`、ルートの `package.json` に `"e2e:mobital": "node e2e/mobital.cjs"`
- Test: `e2e/mobital.cjs`

**Interfaces:**
- Consumes: Task 1〜5 の Mobital の窓口。フェーズ1の `e2e/walkthrough.cjs` の起動の書き方（`wrangler dev` に `--persist-to` の一時フォルダ、`--var AGENT_MODE:rules` など）。

- [ ] **Step 1: 失敗するテストを書く**

`e2e/mobital.cjs`（`MOBITAL_DIR` が無ければ「Mobital の場所を MOBITAL_DIR で指定してください」と出して終わる）:
- 起動の準備:
  - ミモのサービスを 8787 で起動する。秘密の鍵は `--var APP_SECRET_MOBITAL:dev-mobital-secret`。
  - Mobital を `MOBITAL_DIR` で準備して 8788 で起動する。DB は `bash scripts/setup-test-db.sh <一時フォルダ>`（ビルドの後）で作る。起動は `wrangler dev --local --port 8788 --persist-to <一時フォルダ> --var MIMO_SECRET:dev-mobital-secret --var MIMO_SERVICE_URL:http://localhost:8787`。
  - `company_options` に `(1, 'mimo', 1)` を入れる。
- 確かめること:
  1. `sample` / `admin` でログインして `/admin` を開くと、ミモのパネルが開き、最初のカードの題が `GET /mimo/attention` の先頭の項目の題と同じ。
  2. 「明日まで表示しない」を押すと ✓ の結果の文が出る。Mobital の `todo_dismissals` に、その `key` の `snooze` の行ができる。
  3. ページを読み直すと、片付けた項目はカードに戻らない。
  4. カードの画面の選択肢を押すと `location.hash` がその画面に変わる。`body.dataset.mimoPage` がその画面の名前になる。

- [ ] **Step 2: 失敗を確かめる**

Run: `MOBITAL_DIR=/home/user/mbsaas timeout 600 npm run e2e:mobital`
Expected: FAIL（`mobital` が未登録で、`/v1/turn` が app_not_found を返す）

- [ ] **Step 3: 登録と README を書く**

`seed-dev.sql` に `apps` の upsert を足す（シフトノートの行と同じ形）。`README.md` に起動の手順を書く。

- [ ] **Step 4: 通ることと、既存の確認を確かめる**

Run: `MOBITAL_DIR=/home/user/mbsaas timeout 600 npm run e2e:mobital && npm test && timeout 300 npm run e2e`
Expected: すべて PASS（`e2e:mobital` の4項目、サービスとモックのテスト、フェーズ1の9項目）

- [ ] **Step 5: コミットして送る**

```bash
git add -A && git commit -m "Register Mobital with the Mimo service and add a two-app walkthrough"
git push -u origin claude/bold-newton-m8onav
```

---

## 最後の確認

- [ ] Mobital: `npm test -- w71-mimo w4-dashboard-todo w41-custom-role w26-perms w63-retention-coverage w1-tenant-guard w3-security w41-static-version` と `npm run typecheck`・`npm run docs:check`・`npm run db:migrations:check` がすべて通る。
- [ ] in-app-agent: `npm test`・`npm run e2e`・`MOBITAL_DIR=/home/user/mbsaas npm run e2e:mobital` がすべて通る。
- [ ] AI につないだ確認（`AGENT_MODE=live`）は API キーがあるときだけ。無ければ「未確認」と報告する。
