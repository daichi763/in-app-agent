# ミモ — アプリに入れるだけで、画面の仕事を先回りして手伝う AI アシスタント

ミモは、業務アプリの画面の隅に住む小さなキャラクターです。ログインした人のいまのデータを見て、急ぎのことから選択肢ボタン付きで提案し、使い方の質問にも答えます。

ミモ本体は **1つのサービス**（`service/`、Cloudflare Workers）で動きます。各アプリは「窓口」（`/mimo/*`）を5つ出し、画面に `<script>` を1行入れるだけでつながります。このリポジトリには、つなぎ方の見本として勤怠・シフト管理SaaS「シフトノート」のモック（`apps/shiftnote-mock/`）が入っています。

## 起動

```bash
npm install
```

```bash
npm run dev
```

http://localhost:5173 を開きます（ミモのサービスは http://localhost:8787）。左下の「デモ操作」で、欠勤連絡などの出来事を起こせます。

既定は AI なし（簡易モード。決まったルールで提案を作ります）です。AI につなぐときは、`service/.dev.vars` の `ANTHROPIC_API_KEY=` にキーを入れて、次で起動します。

```bash
AGENT_MODE=live npm run dev
```

## 確かめる

```bash
npm test
```

```bash
npm run e2e
```

`npm test` はサービスとモックのテスト、`npm run e2e` は両方を起動してブラウザで一通りの流れ（ログイン・ボタン・「後で」・出来事・通行証の期限切れ）を確かめます。e2e には Playwright と Chromium が要ります（`npm i -D playwright && npx playwright install chromium`）。

## 仕組み

```
アプリの画面 ── mimo.v1.js ──(通行証)──> ミモのサービス（Workers）──> Claude
   │                                   │  会話の部屋（Durable Object, 利用者ごと）
   │ /mimo/token                       │  出来事の配信（Durable Object, 会社ごと）
   ▼                                   │  費用・上限・記録（D1）
アプリのサーバー <──(利用者の通行証)── /mimo/manifest・attention・read・actions・help
   └─ 出来事 ──(署名付き)──> POST /v1/events
```

- **きっかけ**は4つ：ログイン / 質問 / ボタンの結果 / 外部の出来事。画面の移動では AI を呼びません。伝える価値がないときは黙っています。
- AI は読み取りの窓口でデータを調べ、提案カードを出します。**データを変える操作は、利用者がボタンを押したときだけ**（`POST /v1/choose`）実行します。実行内容はサービス側に保存した提案から引くので、ブラウザからは書き換えられません。
- モデルはきっかけごとに選びます（ログイン・質問は Sonnet、出来事・ボタンの結果は Haiku）。費用は会社ごとに記録し、月の上限（既定 500 円）の 80%・100% で管理者に知らせます。上限に達すると簡易モードに切り替わります。
- AI に送らないもの：健康にかかわる理由、相談の本文、連絡先、給与・単価、住所、生年月日。アプリの窓口は自由記述の欄を返さず、サービスも紛れた連絡先などを伏せてから記録します。会話と提案の記録は 30 日で消えます。

### キャラクター

![ミモの画面](docs/screenshots/mimo-b2-panel.png)

- 絵の元（512px の透過 WebM 11本と 3D の GLB）は `design/mimo-b2/` にあります。画面部品が読む素材（`service/public/mimo-char/b2/`）は `bash scripts/build-mascot.sh` で作り直せます（ffmpeg が要る）。
- 動きは場面で変わります。
  - 続ける動き: 待機・考え中・話し中・移動中・居眠り（隅で 90 秒なにもしないとき）
  - 1回だけの動き: あいさつ・出来事の知らせ・カードを指す・成功・後で・全部終わり
- 素材の形式は見る環境で変わります。
  - Chrome・Edge・Firefox: 透過の WebM（11本で約 250KB）
  - Safari: 動く WebP（WebM の透過を出せないため）
  - 「視差効果を減らす」設定: 止まった絵だけ
- 絵を差し替えるときは、フォルダの名前（`b2`）も変えてください。素材は1年キャッシュされます。

## 自分のアプリにつなぐには

1. **通行証を出す**：`POST /mimo/token` で、ログイン中の利用者の `{ app_id, tenant_id, user_id, name, role, exp }` を HS256 の JWT にして `{ token, exp }` を返す（見本：`apps/shiftnote-mock/passport.mjs`）。
2. **窓口を5つ出す**（すべて通行証で利用者を確かめ、その人の権限の範囲で答える。見本：`apps/shiftnote-mock/mimo-api.mjs`）
   | 窓口 | 返すもの |
   |---|---|
   | `GET /mimo/manifest` | アプリの説明・画面・用語・読み取りと操作の一覧（引数は JSON Schema） |
   | `GET /mimo/attention` | いま対応が必要なこと（急ぎ度・事実・おすすめの操作 3 個まで） |
   | `POST /mimo/read/:name` | 読み取りの結果（`max_rows` まで。自由記述は返さない） |
   | `POST /mimo/actions/:name` | 操作の結果 `{ ok, message }`。同じ `idempotency_key` は前の結果を返す |
   | `GET /mimo/help/search?q=` | ヘルプ記事 3 件まで |
3. **画面に1行入れる**：
   ```html
   <script src="https://<ミモのサービス>/mimo.v1.js" data-app="<app_id>" data-token-url="/mimo/token"
     integrity="sha384-…" crossorigin="anonymous" async></script>
   ```
   画面とは `window` のイベント2つ（`mimo:navigate-request` で画面を移す、`mimo:state-changed` で読み直す）と、`<body data-mimo-page="画面の名前">` でつながります。ミモは話しかけられるたびに、その名前と画面の場所（`?` 以降は送りません）を読み、マニフェストの画面の一覧と照らして「いま開いている画面」として AI に伝えます。`data-accent` でアクセントの色を変えられます。
4. **出来事を送る**（任意）：欠勤連絡などが起きたら、`POST /v1/events` に `{ app_id, tenant_id, text }` を署名付き（`X-Mimo-App`・`X-Mimo-Timestamp`・`X-Mimo-Signature = hex(HMAC(秘密鍵, ts + "." + メソッド + "." + パス + "." + 本文))`）で送ります。
5. **サービスに登録する**：D1 の `apps` に `app_id`・`base_url`・`origin`・`secret_name`（`APP_SECRET_` で始まる秘密の名前）を入れ、その秘密を Workers に設定します（開発用は `service/scripts/seed-dev.sql`）。

設計の詳細は `docs/superpowers/specs/2026-12-15-mimo-service-design.md` にあります。
