// 「代わりに操作」の通しの確認。計画カード → 画面の上での操作 → 最後の確認 → 記録、できない頼みごとの要望まで。
// AI なし（AGENT_MODE=rules）。どの言葉でどの計画を立てるかは RUN_FAKE で決めておくので、費用はかからない。
// 確かめごとに別の人としてログインし（部屋が分かれる）、何本かずつ同時に走らせる。
//   node e2e/run.cjs            … すべて
//   node e2e/run.cjs R3 R8a     … 選んだものだけ（直している間に使う。R13 はほかの結果を見るので、すべてのときだけ意味がある）
const { spawn, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { chromium } = require("playwright");

const ROOT = path.resolve(__dirname, "..");
const SERVICE = "http://localhost:8787";
const APP = "http://localhost:5173";
const SECRET = "dev-shiftnote-secret";
const TOKEN = "e2e-admin-token";
const LANES = 4;
const ONLY = process.argv.slice(2);
const TODAY = "2026-12-15"; // デモアプリの今日
const DIFFERS = "この先は、画面が手順と違うため代わりに操作できません。";
const CHANGED = "画面の内容が計画と違うため、押していません。";
const REFUSED = "確認できなかったため、押していません。";
const BLOCKED = "小窓が開いている間はミモのボタンが押せないため、代わりに操作できません。";
const LOOK = "［保存する］を押しました。画面で結果をご確認ください。";

// ---- 頼む言葉と計画 ----
const CSV = "先月の日報をCSVで";
const CSV_HALL = "ホールの日報をCSVで"; // 部署の候補にない名前
const CSV_SLOW = "先月の日報を、読み込みを待ってCSVで"; // 学習のとき、期間のおわりを入れると読み込みがあった手順
const TOUR = "お知らせの作り方を見て回って";
const WISH = "会計ソフトとつなぎたい";
const PHONE = "090-1234-5678";
const BODY = "12月29日から1月3日まで休業します。\n1月4日の早番から通常どおりです。\n鍵の受け渡しは28日の遅番で行います。";
const LONG = Array.from({ length: 15 }, (_, i) => `${i + 1}. 冷蔵庫の中身と、レジの釣り銭を確かめてください。`).join("\n");
/** お知らせの確かめは、題名で数えるので、1つずつ違う題名にする。 */
const TITLES = {
  r3: "年末年始の休業について", r4: "棚卸しのお願い", r4b: "制服の返却", r4c: "鏡開きの案内", r5: "忘年会の出欠", r5b: "名札の作り直し", r6: "鍵の受け渡し", r6b: "看板の電気", r7a: "清掃の当番", r7b: "駐輪場の工事",
  r8a: "研修の日程", r8b: "健康診断の案内", r8c: "冷蔵庫の入れ替え", r8d: "新しい制服の見本", r8e: "倉庫の片付け", r17: "大掃除の分担", r18: "電気設備の点検", r9: "ロッカーの点検", r10a: "店長会議の議題", r10b: "備品の注文", r15: "消防訓練", r15b: "防犯カメラの点検",
  r19a: "閉店の前にすること", r19b: "開店の前にすること", r22: "傘立ての置き場所",
};
const askNotice = (user) => `お知らせを作って（${user}）`;
const month = { from: "2026-11-01", to: "2026-11-30" };
const FAKE = {
  [CSV]: { guide_id: "export_reports", values: month },
  [CSV_HALL]: { guide_id: "export_reports", values: { ...month, dept: "ホール" } },
  [CSV_SLOW]: { guide_id: "export_slow", values: month },
  [TOUR]: { guide_id: "tour", values: { title: "見学の案内" } },
  [WISH]: { wish: `会計ソフトと自動でつなぎたい（連絡は ${PHONE} へ）`, purpose: "経費の二重入力をなくすため" },
  ...Object.fromEntries(Object.entries(TITLES).map(([user, title]) => [askNotice(user), { guide_id: user === "r4c" ? "preview" : "create_notice", values: { title, body: user.startsWith("r19") ? LONG : BODY } }])),
};

// ---- 起動 ----
const procs = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function start(name, cmd, args, opts) {
  const p = spawn(cmd, args, { ...opts, stdio: ["ignore", "pipe", "pipe"], detached: true });
  const log = [];
  p.stdout.on("data", (d) => log.push(String(d)));
  p.stderr.on("data", (d) => log.push(String(d)));
  procs.push({ name, p, log });
}
function stopAll() {
  for (const { p } of procs) {
    try {
      process.kill(-p.pid, "SIGTERM");
    } catch {}
  }
}
async function waitFor(url, ms = 60000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {}
    await sleep(300);
  }
  throw new Error(`${url} が起動しませんでした`);
}
const persist = fs.mkdtempSync(path.join(os.tmpdir(), "mimo-run-"));
const env = { ...process.env, WRANGLER_SEND_METRICS: "false" };
const svc = path.join(ROOT, "service");
const wrangler = path.join(svc, "node_modules/.bin/wrangler");
const d1 = (...args) => execFileSync(wrangler, ["d1", ...args, "--local", "--persist-to", persist], { cwd: svc, env, stdio: ["ignore", "pipe", "ignore"] }).toString();
async function boot() {
  d1("migrations", "apply", "DB");
  d1("execute", "DB", "--file", "scripts/seed-dev.sql");
  d1("execute", "DB", "--file", "../e2e/run-seed.sql");
  const vars = { AGENT_MODE: "rules", APP_SECRET_SHIFTNOTE: SECRET, ADMIN_TOKEN: TOKEN, TYPING_MS: "0", RUN_FAKE: JSON.stringify(FAKE) };
  start("service", wrangler, ["dev", "--port", "8787", "--persist-to", persist, ...Object.entries(vars).flatMap(([k, v]) => ["--var", `${k}:${v}`])], { cwd: svc, env });
  const mock = path.join(ROOT, "apps/shiftnote-mock");
  execFileSync("node", ["scripts/sri.mjs"], { cwd: mock, stdio: "ignore" });
  start("mock", "node", ["server.mjs"], { cwd: mock, env: { ...process.env, PORT: "5173", APP_SECRET: SECRET, MIMO_SERVICE_URL: SERVICE } });
  await waitFor(`${SERVICE}/v1/health`);
  await waitFor(`${APP}/api/state`);
}

// ---- 確かめの道具 ----
function expect(cond, msg) {
  if (!cond) throw new Error(msg);
}
const same = (got, want, msg) => expect(JSON.stringify(got) === JSON.stringify(want), `${msg}: ${JSON.stringify(got)}（期待は ${JSON.stringify(want)}）`);
const results = [];
/** 確かめを n 本ずつ同時に走らせ、番号の順に結果を出す。1つ落ちても残りを続ける。 */
async function together(n, checks) {
  const queue = checks.filter(([name]) => !ONLY.length || ONLY.includes(name.split(" ")[0])).map(([name, fn], i) => ({ i, name, fn }));
  const done = [];
  const lane = async () => {
    for (let c = queue.shift(); c; c = queue.shift()) done[c.i] = await c.fn().then(() => [true, c.name], (e) => [false, c.name, String(e.message).split("\n").slice(0, 3).join("\n      ")]);
  };
  await Promise.all(Array.from({ length: n }, lane));
  for (const [ok, name, why] of done) {
    results.push([ok, name]);
    console.log(ok ? `  ✓ ${name}` : `  ✗ ${name}\n      ${why}`);
  }
}
const notices = async (user) => (await (await fetch(`${APP}/api/state`)).json()).state.notices.filter((n) => n.title === TITLES[user]).length;

async function main() {
  await boot();
  const { signPassport } = await import(path.join(ROOT, "apps/shiftnote-mock/passport.mjs"));
  const { APP_ID, TENANT_ID } = await import(path.join(ROOT, "apps/shiftnote-mock/mimo-api.mjs"));
  const people = (await (await fetch(`${APP}/api/state`)).json()).state.employees.map((e) => e.name);
  const browser = await chromium.launch();
  const pageErrors = [];
  const sent = []; // サービスへ送った中身 { user, path, body }

  /** user としてログインした画面。あいさつとカードが出て、話しかけられるところまで待つ。 */
  async function as(user, { app, init, motion, height = 800 } = {}) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height }, acceptDownloads: true, reducedMotion: motion ? "no-preference" : "reduce" });
    await ctx.route("**/mimo/token", (r) => {
      const exp = Math.floor(Date.now() / 1000) + 600;
      return r.fulfill({ json: { token: signPassport({ app_id: APP_ID, tenant_id: TENANT_ID, user_id: user, name: "森", role: "manager", exp }, SECRET), exp } });
    });
    if (app) await ctx.route(`${APP}/app.js`, async (r) => {
      const res = await r.fetch();
      return r.fulfill({ response: res, body: app(await res.text()) });
    });
    if (init) await ctx.addInitScript(init);
    ctx.on("request", (r) => r.url().startsWith(SERVICE) && r.postData() && sent.push({ user, path: new URL(r.url()).pathname, body: r.postData() }));
    const page = await ctx.newPage();
    page.on("pageerror", (e) => pageErrors.push(`${user}: ${e.message}`));
    await page.goto(APP);
    await page.locator(".agent-panel.open .agent-card-slot .agent-card-title").waitFor({ timeout: 20000 });
    return page;
  }
  const ask = async (page, text) => {
    await page.waitForFunction(() => !document.querySelector(".agent-input button").disabled);
    await page.locator(".agent-input input").fill(text);
    await page.locator(".agent-input button").click();
  };
  const plan = async (page, text) => {
    await ask(page, text);
    await page.locator(".agent-offer .agent-card").waitFor({ timeout: 8000 });
  };
  const offer = (page, label) => page.locator(".agent-offer").getByRole("button", { name: label, exact: true });
  const bubble = (page, label) => page.locator(".agent-guide").getByRole("button", { name: label, exact: true });
  const saying = (page) =>
    page.evaluate(() => { const g = document.querySelector(".agent-guide"); return !g || g.hidden ? "（吹き出しなし）" : g.innerText; }).catch(() => "（読み込み中）");
  const says = async (page, text, timeout = 15000) => {
    const until = Date.now() + timeout;
    while (!(await saying(page)).includes(text)) {
      if (Date.now() > until) throw new Error(`「${text}」と言わない。吹き出しは「${await saying(page)}」`);
      await sleep(100);
    }
  };
  const log = (page) => page.locator(".agent-log").textContent();
  const valueOf = (page, sel) => page.evaluate((s) => document.querySelector(s)?.value ?? null, sel);
  const filled = (page, sel, v) => page.waitForFunction(([s, x]) => document.querySelector(s)?.value === x, [sel, v], { timeout: 15000 });
  const ended = async (user) => {
    const until = Date.now() + 5000;
    for (;;) {
      const ends = sent.filter((s) => s.user === user && s.path === "/v1/run/end").map((s) => JSON.parse(s.body));
      if (ends.length || Date.now() > until) return ends.map((e) => e.outcome);
      await sleep(50);
    }
  };
  const commits = (user) => sent.filter((s) => s.user === user && s.path === "/v1/run/commit").length;
  /** お知らせを頼み、最後の確認まで進める。 */
  const toConfirm = async (user, opts) => {
    const page = await as(user, opts);
    await plan(page, askNotice(user));
    await offer(page, "代わりに操作する").click();
    await says(page, "この内容で［保存する］を押します。");
    return page;
  };
  /** 光っている枠が、その場所に重なっているか。 */
  const lit = (page, sel) => page.evaluate((s) => {
    const spot = document.querySelector(".agent-spot");
    const [a, b] = [spot, document.querySelector(s)].map((el) => el?.getBoundingClientRect());
    return !!a && !!b && !spot.hidden && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
  }, sel);

  const kept = {}; // R3 が終わったときにタブに残っていたもの（R13 で見る）
  try {
    await together(LANES, [
      ["R1 見るだけの頼みごと: 計画カードを承認すると、期間を入れて CSV を書き出す", async () => {
        const page = await as("r1", { motion: true });
        same(await page.locator(".agent-progress").innerText(), "1 / 4", "頼む前の件数");
        await plan(page, CSV);
        same(await page.locator(".agent-offer .agent-card-title").innerText(), "日報を CSV で書き出す", "題名");
        same(await page.locator(".agent-offer li").allInnerTexts(), ["日報の画面を開く", "期間のはじめを「2026年11月1日」にする", "期間のおわりを「2026年11月30日」にする", "［CSV を書き出す］を押す"], "カードの行");
        const card = await page.locator(".agent-offer").innerText();
        expect(card.includes("データは変わりません。") && card.includes("部署: 画面の初めの値のまま"), `カード: ${card}`);
        same(await page.locator(".agent-offer button").allInnerTexts(), ["代わりに操作する", "自分で操作する", "やめる"], "ボタン（後で・断るはない）");
        same(await page.locator(".agent-offer .agent-card").count(), 1, "カードの数");
        same([await page.locator(".agent-progress").innerText(), await page.locator(".agent-next").isVisible(), await page.locator(".agent-card-slot").isVisible()], ["", false, false], "計画カードの間の、件数・›・提案カード");
        const download = page.waitForEvent("download", { timeout: 25000 });
        await offer(page, "代わりに操作する").click();
        await filled(page, "#report-from", month.from);
        await page.keyboard.press("Shift"); // 修飾キーだけでは止まらない
        const csv = fs.readFileSync(await (await download).path(), "utf8");
        expect(csv.startsWith("期間,2026-11-01,2026-11-30,"), `CSV の1行目: ${csv.split("\r\n")[0]}`);
        await says(page, "［CSV を書き出す］を押しました。ダウンロードをご確認ください。");
        expect(!/できました|✓/.test((await log(page)) + (await saying(page))), "「できました」か「✓」と言った");
        same(await ended("r1"), ["finished"], "終わりの知らせ");
        await bubble(page, "閉じる").click();
        await page.waitForFunction(() => document.querySelector(".agent-guide").hidden);
        same(await page.locator(".agent-badge").innerText(), "4", "終わったあとの件数");
        same(commits("r1"), 0, "見るだけなのに、最後の確認をした回数");
      }],

      ["R2 頼み直すとカードは1枚だけ。［やめる］で消え、［自分で操作する］ではミモは何も入れない", async () => {
        const page = await as("r2");
        await plan(page, CSV);
        await plan(page, CSV);
        await page.waitForFunction(() => !document.querySelector(".agent-input button").disabled);
        same(await page.locator(".agent-offer .agent-card").count(), 1, "2回頼んだあとのカードの数");
        // 届かない・処理できないときは、カードを残してもう一度押せる
        const says1 = (t) => page.waitForFunction((x) => document.querySelector(".agent-log").textContent.includes(x), t, { timeout: 5000 });
        await page.route("**/v1/choose", (r) => r.abort(), { times: 1 });
        await offer(page, "やめる").click();
        await says1("通信に失敗しました。少し待ってからもう一度お試しください。");
        await page.route("**/v1/choose", (r) => (r.request().method() === "POST" ? r.fulfill({ status: 502, headers: { "access-control-allow-origin": "*" }, json: { ok: false, message: "処理できませんでした。" } }) : r.fallback()));
        await offer(page, "代わりに操作する").click({ timeout: 3000 });
        await says1("処理できませんでした。");
        await page.unroute("**/v1/choose");
        same(await page.locator(".agent-offer .agent-card").count(), 1, "失敗したあとのカードの数");
        await offer(page, "やめる").click({ timeout: 3000 });
        await page.waitForFunction(() => !document.querySelector(".agent-offer .agent-card"), null, { timeout: 5000 });
        expect(await page.locator(".agent-card-slot .agent-card").isVisible(), "提案カードが戻らない");
        await plan(page, CSV);
        await offer(page, "自分で操作する").click();
        await says(page, "期間のはじめを入れます（2026年11月1日）");
        expect(await lit(page, "#report-from"), "期間のはじめが光っていない");
        await sleep(2000);
        same(await valueOf(page, "#report-from"), TODAY, "ミモが触っていない欄の値");
        await bubble(page, "次へ").click();
        await says(page, "期間のおわりを入れます（2026年11月30日）");
        await bubble(page, "やめる").click();
        same(sent.filter((s) => s.user === "r2" && s.path !== "/v1/turn" && s.path !== "/v1/choose"), [], "案内だけなのに送ったもの");
      }],

      ["R3 データが変わる頼みごと: ［押す］まで保存せず、2回押しても増えるのは1件だけ", async () => {
        const page = await toConfirm("r3", { motion: true });
        const values = await page.locator(".agent-guide-values").innerText();
        expect(values.includes("題名") && values.includes(TITLES.r3) && values.includes("本文") && values.includes(BODY), `確認の中身: ${values}`);
        same(await page.locator(".agent-guide button:visible").allInnerTexts().then((x) => [...x].sort()), ["やめる", "押す", "自分で押す"].sort(), "ボタン");
        expect(await lit(page, ".modal [type=submit]"), "［保存する］が光っていない");
        await sleep(1500);
        same(await notices("r3"), 0, "押す前のお知らせ");
        await bubble(page, "押す").dblclick();
        await says(page, LOOK);
        same(await notices("r3"), 1, "押したあとのお知らせ");
        same(commits("r3"), 1, "最後の確認の回数");
        same(await ended("r3"), ["finished"], "終わりの知らせ");
        kept.storage = await page.evaluate(() => JSON.stringify({ ...sessionStorage }));
        expect(!/できました|✓/.test(await log(page)), "「できました」か「✓」と言った");
      }],

      ["R4 途中で利用者が画面を押すと止まり、［続ける］で最後まで。増えるのは1件だけ", async () => {
        const page = await as("r4");
        await plan(page, askNotice("r4"));
        await offer(page, "代わりに操作する").click();
        await filled(page, "#notice-title", TITLES.r4);
        await page.locator("#notice-heading").click();
        await says(page, "止めました。続けますか？", 2000);
        await sleep(1500);
        same(await valueOf(page, "#notice-body"), "", "止めている間の本文");
        await bubble(page, "続ける").click();
        await says(page, "この内容で［保存する］を押します。");
        same(await valueOf(page, "#notice-body"), BODY, "続けたあとの本文");
        await bubble(page, "押す").click();
        await says(page, LOOK);
        same(await notices("r4"), 1, "お知らせ");
      }],

      ["R4b 途中で利用者が題名を打ち直しても、［続ける］で計画の値に戻して確認する", async () => {
        const page = await as("r4b");
        await plan(page, askNotice("r4b"));
        await offer(page, "代わりに操作する").click();
        await says(page, "本文を入れます");
        await page.locator("#notice-title").pressSequentially("（仮）");
        await says(page, "止めました。続けますか？", 2000);
        await bubble(page, "続ける").click();
        await says(page, "この内容で［保存する］を押します。");
        same([await valueOf(page, "#notice-title"), await valueOf(page, "#notice-body")], [TITLES.r4b, BODY], "確認のときの欄");
        // 途中でミモを押すと、パネルが開いて代わりの操作は終わる
        await page.locator(".agent-char").click();
        await page.locator(".agent-panel.open").waitFor({ timeout: 5000 });
        same([await saying(page), await ended("r4b"), await notices("r4b")], ["（吹き出しなし）", ["stopped_by_user"], 0], "パネルを開いたあと");
      }],

      ["R4c 欄のあとに押した段があれば、値が違ってもやり直さない（同じ場所を二度押さない）", async () => {
        const page = await as("r4c", { app: (js) => js.replace("<button class=\"op\" type=\"submit\">保存する", "<button type=\"button\" onclick=\"window.previews = (window.previews ?? 0) + 1\">プレビュー</button>$&") });
        await plan(page, askNotice("r4c"));
        await offer(page, "代わりに操作する").click();
        await page.waitForFunction(() => window.previews === 1, null, { timeout: 15000 });
        await page.locator("#notice-title").pressSequentially("！");
        await says(page, "止めました。続けますか？", 2000);
        await bubble(page, "続ける").click();
        await says(page, CHANGED);
        same([await page.evaluate(() => window.previews), await notices("r4c"), await ended("r4c")], [1, 0, ["handed_over"]], "［プレビュー］を押した回数・お知らせ・終わりの知らせ");
      }],

      ["R5 ボタンの名前が手順と少しでも違えば押さず、同じ段から案内に切り替える", async () => {
        const page = await as("r5", { app: (js) => js.replace('type="submit">保存する<', 'type="submit">下書きとして保存する<') });
        await plan(page, askNotice("r5"));
        await offer(page, "代わりに操作する").click();
        await says(page, DIFFERS, 20000);
        same(await valueOf(page, "#notice-body"), BODY, "それまでに入れた本文は残る");
        await sleep(1000);
        same(await notices("r5"), 0, "お知らせ");
        same(await ended("r5"), ["mismatch"], "終わりの知らせ");
      }],

      ["R5b 切り替えたあとの案内は、入れる値を見せるだけでミモは何も入れない", async () => {
        const page = await as("r5b", { app: (js) => js.replace(">題名</label>", ">見出し</label>") });
        await plan(page, askNotice("r5b"));
        await offer(page, "代わりに操作する").click();
        await says(page, DIFFERS, 20000);
        await says(page, TITLES.r5b);
        await bubble(page, "次へ").click({ timeout: 8000 });
        await says(page, "本文を入れます");
        expect((await saying(page)).includes(BODY) && !(await saying(page)).includes(DIFFERS), `本文の段: ${await saying(page)}`);
        expect(await lit(page, "#notice-body"), "本文の欄が光っていない");
        await sleep(1500);
        same([await valueOf(page, "#notice-title"), await valueOf(page, "#notice-body")], ["", ""], "ミモが触っていない欄");
        await page.locator("#notice-title").fill(TITLES.r5b);
        await page.locator("#notice-body").fill("利用者が書いた本文");
        await bubble(page, "次へ").click();
        await says(page, "［保存する］を押します");
        await page.locator(".modal [type=submit]").click();
        await says(page, "画面で結果をご確認ください。");
        same([await notices("r5b"), await ended("r5b")], [1, ["mismatch"]], "お知らせと、終わりの知らせ");
        same(sent.filter((s) => s.user === "r5b" && s.path === "/v1/guide-miss"), [], "段の番号が違うのに送った「見つからなかった」");
      }],

      ["R6 途中で読み込み直すと、小窓を開くところからやり直す。2回目は案内に切り替える", async () => {
        const page = await as("r6");
        await plan(page, askNotice("r6"));
        await offer(page, "代わりに操作する").click();
        await filled(page, "#notice-title", TITLES.r6);
        await page.reload();
        await says(page, "この内容で［保存する］を押します。", 25000);
        same([await valueOf(page, "#notice-title"), await valueOf(page, "#notice-body")], [TITLES.r6, BODY], "やり直したあとの欄");
        await page.reload();
        await says(page, DIFFERS, 20000);
        same(await notices("r6"), 0, "お知らせ");
        same(await ended("r6"), ["mismatch"], "終わりの知らせ");
      }],

      ["R6b 小窓を開いただけで読み込み直しても、開くところからやり直す", async () => {
        const page = await as("r6b");
        await plan(page, askNotice("r6b"));
        await offer(page, "代わりに操作する").click();
        await page.locator(".modal").waitFor({ timeout: 8000 });
        await page.reload();
        await says(page, "この内容で［保存する］を押します。", 25000);
        same([await valueOf(page, "#notice-title"), await valueOf(page, "#notice-body")], [TITLES.r6b, BODY], "やり直したあとの欄");
      }],

      ["R7a ［押す］の返事が届かなければ押さず、確かめてから自分で押すよう案内する", async () => {
        const page = await toConfirm("r7a");
        await page.route("**/v1/run/commit", (r) => r.abort());
        await bubble(page, "押す").click();
        await says(page, REFUSED);
        await says(page, "画面の様子を確かめてから、ご自分で押してください。", 100);
        expect(await lit(page, ".modal [type=submit]"), "［保存する］が光っていない");
        await sleep(1000);
        same(await notices("r7a"), 0, "お知らせ");
        same(await ended("r7a"), ["handed_over"], "終わりの知らせ");
      }],

      ["R7b 押した直後に読み込み直しても、もう一度は押さない", async () => {
        const page = await toConfirm("r7b");
        const saved = page.waitForRequest((r) => r.url().endsWith("/api/notices") && r.method() === "POST");
        await bubble(page, "押す").click();
        await saved;
        await page.reload();
        await says(page, LOOK, 10000);
        await sleep(2500);
        same([await notices("r7b"), commits("r7b")], [1, 1], "お知らせと、最後の確認の回数");
        same(await ended("r7b"), ["finished"], "終わりの知らせ");
        same(await page.evaluate(() => Object.keys(sessionStorage).filter((k) => k.startsWith("mimo:guide:"))), [], "タブに残った進み具合");
      }],

      ["R8a 確認の間に欄が書き換わったり、見えなくなったりしたら押さない", async () => {
        const page = await toConfirm("r8a");
        await page.locator("#notice-title").fill("別の題名");
        await bubble(page, "押す").click();
        await says(page, `${CHANGED}ここからはご自分でお願いします。`);
        await sleep(800);
        same([await notices("r8a"), commits("r8a")], [0, 0], "お知らせと、最後の確認の回数");
        same(await ended("r8a"), ["handed_over"], "終わりの知らせ");
        const other = await toConfirm("r8d");
        await other.evaluate(() => (document.querySelector("#notice-title").hidden = true));
        await bubble(other, "押す").click();
        await says(other, CHANGED);
        await sleep(800);
        same([await notices("r8d"), commits("r8d")], [0, 0], "欄が見えないときの、お知らせと最後の確認の回数");
      }],

      ["R8b サービスに確かめている間に書き換えられても押さない。やめたときも押さない", async () => {
        const page = await toConfirm("r8b");
        let answer;
        const asked = new Promise((ok) => (answer = ok));
        await page.route("**/v1/run/commit", async (r) => {
          const res = await r.fetch();
          answer();
          await sleep(1500);
          return r.fulfill({ response: res }).catch(() => {});
        });
        await bubble(page, "押す").click();
        await asked;
        await page.locator("#notice-body").fill("書き換え");
        await says(page, CHANGED);
        const stopped = async (user, allow) => {
          const other = await toConfirm(user);
          let answered;
          const back = new Promise((ok) => (answered = ok));
          await other.route("**/v1/run/commit", async (r) => {
            const res = await r.fetch();
            await sleep(1000);
            await (allow ? r.fulfill({ response: res }) : r.abort()).catch(() => {});
            answered();
          });
          await bubble(other, "押す").click();
          await bubble(other, "やめる").click();
          await back;
          await sleep(800);
          same([await notices(user), await saying(other), await ended(user)], [0, "（吹き出しなし）", ["stopped_by_user"]], `やめたあと（返事は${allow ? "あり" : "なし"}）の、お知らせ・吹き出し・終わりの知らせ`);
        };
        await Promise.all([stopped("r8c", true), stopped("r8e", false)]);
        same(await notices("r8b"), 0, "書き換えたときのお知らせ");
      }],

      ["R9 ［保存する］がほかのものに隠れていたら押さない", async () => {
        const page = await toConfirm("r9");
        await page.evaluate(() => document.body.append(Object.assign(document.createElement("div"), { style: "position:fixed;inset:0;z-index:30" })));
        await bubble(page, "押す").click();
        await says(page, DIFFERS);
        await sleep(800);
        same([await notices("r9"), commits("r9")], [0, 0], "お知らせと、最後の確認の回数");
      }],

      ["R10 ［自分で押す］ではミモは押さず、利用者が押して終わる", async () => {
        const page = await toConfirm("r10a");
        await bubble(page, "自分で押す").click();
        await sleep(1500);
        same(await notices("r10a"), 0, "利用者が押す前のお知らせ");
        expect(await lit(page, ".modal [type=submit]"), "［保存する］が光っていない");
        await page.locator(".modal [type=submit]").click();
        await says(page, "画面で結果をご確認ください。");
        expect(!(await saying(page)).includes("できました"), "「できました」と言った");
        same([await notices("r10a"), commits("r10a")], [1, 0], "お知らせと、最後の確認の回数");
        same(await ended("r10a"), ["handed_over"], "終わりの知らせ");
        // 確認の途中で、いきなり画面のボタンを押したとき
        const other = await toConfirm("r10b");
        await other.locator(".modal [type=submit]").click();
        await says(other, "画面で結果をご確認ください。");
        await sleep(1000);
        same([await notices("r10b"), commits("r10b")], [1, 0], "いきなり押したときのお知らせと、最後の確認の回数");
        same(await ended("r10b"), ["handed_over"], "いきなり押したときの終わりの知らせ");
      }],

      ["R11 削除はカードを出さず、場所を案内するだけ", async () => {
        const page = await as("r11");
        const before = (await (await fetch(`${APP}/api/state`)).json()).state.notices.some((n) => n.id === "n1");
        await ask(page, "お知らせを削除したい");
        await says(page, "消したい行の［削除］を押します");
        // 話した窓は案内が始まると閉じるので、代わりにはしないことを、吹き出しでも先に言う
        const first = await saying(page);
        expect(first.startsWith("大切な操作のため、場所のご案内だけします。\n消したい行の［削除］を押します"), `最初の吹き出し: ${first}`);
        same(await page.locator(".agent-offer .agent-card").count(), 0, "カードの数");
        expect(await lit(page, "[data-notice-delete]"), "［削除］が光っていない");
        await sleep(1500);
        const after = (await (await fetch(`${APP}/api/state`)).json()).state.notices.some((n) => n.id === "n1");
        same([before, after], [true, true], "お知らせが残っている");
        await bubble(page, "やめる").click();
      }],

      ["R14 値が残らない欄・候補にない値の欄は利用者に頼み、［次へ］で続ける", async () => {
        const page = await as("r14", { init: () => {
          // はじめの1回だけ、入れた日付をアプリが消してしまう
          let once = true;
          addEventListener("input", (e) => e.target.id === "report-from" && once && !(once = false) && setTimeout(() => (e.target.value = ""), 100), true);
          addEventListener("DOMContentLoaded", () => document.head.append(Object.assign(document.createElement("style"), { textContent: "#view { padding-bottom: 3000px }" })));
        } });
        await plan(page, CSV_HALL);
        await offer(page, "代わりに操作する").click();
        await says(page, "この欄だけお願いします。", 20000);
        expect((await saying(page)).includes("2026年11月1日") && (await lit(page, "#report-from")), `期間のはじめを頼む文: ${await saying(page)}`);
        await page.locator("#report-from").fill(month.from);
        await bubble(page, "次へ").click();
        await says(page, "ホール", 20000);
        expect((await saying(page)).includes("この欄だけお願いします。"), `頼む値が分からない: ${await saying(page)}`);
        expect(await lit(page, "#report-dept"), "部署の欄が光っていない");
        await page.locator("#report-dept").selectOption("キッチン");
        await sleep(300);
        await says(page, "この欄だけお願いします。", 100); // 自分の欄を触っても止まらない
        const download = page.waitForEvent("download", { timeout: 15000 });
        await bubble(page, "次へ").click();
        await says(page, "［CSV を書き出す］を押します");
        await page.mouse.move(400, 500);
        await page.mouse.wheel(0, 2500); // 画面をめくっても止まらず、場所を見える所へ戻してから押す
        const csv = fs.readFileSync(await (await download).path(), "utf8");
        expect(csv.startsWith("期間,2026-11-01,2026-11-30,キッチン"), `CSV の1行目: ${csv.split("\r\n")[0]}`);
      }],

      ["R15 手前に出て、外を押すと閉じる作りの小窓でも、最後まで進める。Esc はミモだけを止める", async () => {
        const init = () => addEventListener("DOMContentLoaded", () => {
          document.head.append(Object.assign(document.createElement("style"), { textContent: ".modal { z-index: 1000 !important }" }));
          const modal = () => document.querySelector(".modal");
          for (const t of ["pointerdown", "mousedown", "click", "focusin"]) document.addEventListener(t, (e) => modal() && e.target.isConnected && !modal().contains(e.target) && !e.target.closest("[data-notice-new]") && modal().remove());
          document.addEventListener("focusout", (e) => modal()?.contains(e.target) && !modal().contains(e.relatedTarget) && modal().remove());
          document.addEventListener("keydown", (e) => e.key === "Escape" && modal()?.remove());
        });
        const page = await toConfirm("r15", { init });
        await bubble(page, "押す").click();
        await says(page, LOOK);
        same(await notices("r15"), 1, "お知らせ");
        const other = await as("r15b", { init });
        await plan(other, askNotice("r15b"));
        await offer(other, "代わりに操作する").click();
        await filled(other, "#notice-title", TITLES.r15b);
        await other.keyboard.press("Escape");
        await other.waitForFunction(() => document.querySelector(".agent-guide").hidden, null, { timeout: 2000 });
        same(await ended("r15b"), ["stopped_by_user"], "Esc の終わりの知らせ");
        await sleep(1200);
        same([await valueOf(other, "#notice-title"), await valueOf(other, "#notice-body")], [TITLES.r15b, ""], "小窓に残った欄");
      }],

      ["R17 止めている間に利用者が自分で［保存する］を押したら、そこで終わる", async () => {
        const page = await as("r17");
        await plan(page, askNotice("r17"));
        await offer(page, "代わりに操作する").click();
        await filled(page, "#notice-title", TITLES.r17);
        await page.locator("#notice-body").click();
        await says(page, "止めました。続けますか？", 2000);
        await page.locator("#notice-body").fill("自分で書いた本文");
        await page.locator(".modal [type=submit]").click();
        await says(page, "画面で結果をご確認ください。");
        same(await page.locator(".agent-guide button:visible").allInnerTexts(), ["閉じる"], "ボタン（［続ける］は残さない）");
        await sleep(1000);
        same([await notices("r17"), commits("r17"), await ended("r17")], [1, 0, ["handed_over"]], "お知らせ・最後の確認の回数・終わりの知らせ");
      }],

      ["R18 古い記録からは勝手に動き出さない。戻るボタンで前の画面が出てきても、済んだ続きをしない", async () => {
        const page = await toConfirm("r18");
        await page.evaluate(() => {
          const key = Object.keys(sessionStorage).find((k) => k.startsWith("mimo:guide:"));
          sessionStorage.setItem(key, JSON.stringify({ ...JSON.parse(sessionStorage.getItem(key)), at: Date.now() - 120_000 }));
        });
        await page.reload();
        await says(page, "止めました。続けますか？");
        await sleep(1500);
        same(await page.locator(".modal").count(), 0, "開いた小窓");
        const other = await as("r18b");
        await plan(other, CSV);
        await offer(other, "代わりに操作する").click();
        await filled(other, "#report-from", month.from);
        const back = (gone) => other.evaluate((x) => {
          if (x) for (const k of Object.keys(sessionStorage)) if (k.startsWith("mimo:guide:")) sessionStorage.removeItem(k);
          dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
        }, gone);
        let downloads = 0;
        other.on("download", () => downloads++);
        await back(false); // 記録が残っていれば、そこから続ける
        await filled(other, "#report-to", month.to);
        await back(true); // 記録がなければ（移った先で終わっていれば）、続けない
        same(await saying(other), "（吹き出しなし）", "吹き出し");
        await sleep(2500);
        same([downloads, sent.filter((s) => s.user === "r18b" && s.path === "/v1/run/end").length], [0, 0], "ダウンロードと、終わりの知らせ");
      }],

      ["R19 長い本文のカードでも、ボタンと入力欄がパネルに収まり、ミモの文も読める（低い画面でも）", async () => {
        for (const [user, height] of [["r19a", 800], ["r19b", 560]]) {
          const page = await as(user, { height });
          await plan(page, askNotice(user));
          await page.waitForFunction(() => !document.querySelector(".agent-input button").disabled);
          const bad = await page.evaluate(() => {
            const box = (el) => el.getBoundingClientRect();
            const inside = (a, b) => a.top >= b.top - 1 && a.bottom <= b.bottom + 1 && a.left >= b.left - 1 && a.right <= b.right + 1;
            const panel = document.querySelector(".agent-panel");
            const log = document.querySelector(".agent-log");
            const out = [...panel.querySelectorAll(".agent-offer button, .agent-input input, .agent-input button")].filter((el) => !inside(box(el), box(panel))).map((el) => `${el.textContent || "入力欄"}がはみ出した`);
            if (box(panel).bottom > innerHeight) out.push("パネルが画面の外へ出た");
            if (box(document.querySelector(".agent-offer")).bottom > box(document.querySelector(".agent-input")).top + 1) out.push("カードと入力欄が重なった");
            const body = document.querySelector(".agent-offer-body");
            if (body.clientHeight < 80) out.push("本文を読む所が低すぎる");
            if (body.clientHeight < parseFloat(getComputedStyle(body).maxHeight) - 1 && box(log).height > parseFloat(getComputedStyle(log).minHeight) + 1) out.push(`会話が縮みきる前に、本文を読む所が縮んだ（${body.clientHeight}・${box(log).height}）`);
            if (!inside(box(log.lastElementChild), box(log))) out.push(`ミモの文が切れた: ${log.lastElementChild.textContent}`);
            return out;
          });
          same(bad, [], `画面の高さ ${height}`);
        }
      }],

      ["R20 画面ごとに読み込み直すアプリでも続く。アプリが自分で移るのを待ち、利用者が押す段のあとも続ける", async () => {
        const moves = (ms) => {
          const count = (key, x) => sessionStorage.setItem(key, `${sessionStorage.getItem(key) ?? ""}${x} `);
          const load = (p, wait) => setTimeout(() => ((location.hash = p), location.reload()), wait);
          addEventListener("mimo:navigate-request", (e) => {
            e.stopImmediatePropagation();
            count("asked", e.detail.page);
            load(e.detail.page, 50);
          });
          addEventListener("click", (e) => {
            const a = e.target.closest?.(".sidebar nav a");
            if (!a) return;
            e.preventDefault();
            e.stopImmediatePropagation();
            count("pressed", a.dataset.page);
            load(a.dataset.page, ms);
          }, true);
        };
        // すぐ移るアプリと、少したってから移るアプリ
        await Promise.all([["r20a", 0], ["r20b", 1200]].map(async ([user, ms]) => {
          const page = await as(user, { init: `(${moves})(${ms})` });
          await plan(page, TOUR);
          await offer(page, "代わりに操作する").click();
          await says(page, "ここはご自分でお願いします。\n［お知らせを作る］を押してください", 20000);
          same(await page.evaluate(() => [sessionStorage.getItem("asked"), sessionStorage.getItem("pressed")]), ["dashboard ", "notices "], `${user}: ミモが頼んだ移動と、押したメニュー`);
          await sleep(1200);
          same(await page.locator(".modal").count(), 0, `${user}: 利用者が押す前の小窓`);
          await page.locator("[data-notice-new]").click();
          await filled(page, "#notice-title", "見学の案内");
          await says(page, "［閉じる］を押しました。画面で結果をご確認ください。");
          same([await page.locator(".modal").count(), commits(user), await ended(user)], [0, 0, ["finished"]], `${user}: 小窓・最後の確認の回数・終わりの知らせ`);
        }));
      }],

      ["R21 条件を変えるたびに画面を描き直すアプリでも、欄が戻るのを待って最後まで進む", async () => {
        const page = await as("r21", { app: (js) => js.replace("period[e.target.dataset.period] = e.target.value;", '{ $& view.textContent = "読み込み中"; setTimeout(render, 1200); }') });
        await plan(page, CSV);
        const download = page.waitForEvent("download", { timeout: 30000 });
        download.catch(() => {});
        await offer(page, "代わりに操作する").click();
        await says(page, "［CSV を書き出す］を押しました。ダウンロードをご確認ください。", 25000);
        const csv = fs.readFileSync(await (await download).path(), "utf8");
        expect(csv.startsWith("期間,2026-11-01,2026-11-30,"), `CSV の1行目: ${csv.split("\r\n")[0]}`);
        same(await ended("r21"), ["finished"], "終わりの知らせ");
      }],

      ["R22 開いた小窓のせいでミモのボタンが押せないときは、何も入れずに案内に切り替える", async () => {
        const native = 'const top = document.createElement("dialog"); top.append(...modal.childNodes); modal.append(top); $& top.showModal();';
        const page = await as("r22", { app: (js) => js.replace("document.body.append(modal);", native) });
        await plan(page, askNotice("r22"));
        await offer(page, "代わりに操作する").click();
        await says(page, BLOCKED);
        await sleep(1500);
        same([await valueOf(page, "#notice-title"), await valueOf(page, "#notice-body"), await notices("r22"), await ended("r22")], ["", "", 0, ["mismatch"]], "題名・本文・お知らせ・終わりの知らせ");
        // 小窓を閉じれば、ミモのボタンも押せる
        await page.getByRole("button", { name: "閉じる", exact: true }).first().click();
        await bubble(page, "やめる").click({ timeout: 3000 });
        await page.waitForFunction(() => document.querySelector(".agent-guide").hidden);
      }],

      ["R23 学習のときに読み込みがあった段では、その読み込みが終わってから次へ進む", async () => {
        const slow = "{ const [k, v] = [e.target.dataset.period, e.target.value]; fetch(`/api/slow?${k}`).then(() => (period[k] = v)); }";
        const page = await as("r23", { app: (js) => js.replace("period[e.target.dataset.period] = e.target.value;", slow) });
        // 先に始まった読み込み（はじめ）が終わっただけでは、進まない
        await page.route("**/api/slow?*", async (r) => (await sleep(r.request().url().endsWith("from") ? 2000 : 3500), r.fulfill({ json: {} })));
        await plan(page, CSV_SLOW);
        const download = page.waitForEvent("download", { timeout: 25000 });
        await offer(page, "代わりに操作する").click();
        const csv = fs.readFileSync(await (await download).path(), "utf8");
        expect(csv.startsWith("期間,2026-11-01,2026-11-30,"), `CSV の1行目: ${csv.split("\r\n")[0]}`);
        same(await ended("r23"), ["finished"], "終わりの知らせ");
      }],

      ["R23b 今回は読み込みが起きなくても、8秒で先へ進む。待つ間に触れば止まる", async () => {
        const page = await as("r23b");
        await plan(page, CSV_SLOW);
        const download = page.waitForEvent("download", { timeout: 25000 });
        await offer(page, "代わりに操作する").click();
        await filled(page, "#report-to", month.to);
        await sleep(1500);
        await page.locator("#page-title").click();
        await says(page, "止めました。続けますか？", 2000);
        await bubble(page, "続ける").click();
        const from = Date.now();
        await filled(page, "#report-to", month.to);
        await download;
        expect(Date.now() - from < 12000, `続けてから書き出すまで ${Date.now() - from}ms`);
        same(await ended("r23b"), ["finished"], "終わりの知らせ");
      }],

      ["R24 値を入れるたびに画面を読み込み直すアプリでも、同じ欄を入れ直し続けない", async () => {
        const reload = "{ sessionStorage.setItem(e.target.dataset.period, e.target.value); sessionStorage.setItem('n', 1 + Number(sessionStorage.getItem('n'))); location.reload(); }";
        const page = await as("r24", {
          app: (js) => js.replace("period[e.target.dataset.period] = e.target.value;", reload).replace("period ??= {", "period ??= { ...{").replace('dept: "" };', 'dept: "" }, ...Object.fromEntries(["from", "to"].flatMap((k) => (sessionStorage.getItem(k) ? [[k, sessionStorage.getItem(k)]] : []))) };'),
        });
        await plan(page, CSV);
        const download = page.waitForEvent("download", { timeout: 25000 });
        await offer(page, "代わりに操作する").click();
        const csv = fs.readFileSync(await (await download.catch(async (e) => { throw new Error(`書き出さない。読み込み直した回数: ${await page.evaluate(() => sessionStorage.getItem("n")).catch(() => "?")}`); })).path(), "utf8");
        expect(csv.startsWith("期間,2026-11-01,2026-11-30,"), `CSV の1行目: ${csv.split("\r\n")[0]}`);
        same([await page.evaluate(() => sessionStorage.getItem("n")), await ended("r24")], ["2", ["finished"]], "読み込み直した回数・終わりの知らせ");
      }],

      ["R12a できない頼みごと: 伏せたあとの要望をカードに出し、［伝える］で運営に残す", async () => {
        const page = await as("r12");
        await plan(page, WISH);
        const card = await page.locator(".agent-offer").innerText();
        expect(card.includes("会計ソフトと自動でつなぎたい") && card.includes("経費の二重入力をなくすため") && card.includes("***") && !card.includes(PHONE), `カード: ${card}`);
        same(await page.locator(".agent-offer button").allInnerTexts(), ["伝える", "伝えない"], "ボタン");
        await offer(page, "伝える").click();
        await page.waitForFunction(() => document.querySelector(".agent-log").textContent.includes("お伝えしました。実現や時期のお約束はできません。"));
        same(await page.locator(".agent-offer .agent-card").count(), 0, "カードの数");
      }],
    ]);

    // ここからは、みんなが使う設定（許可）を変えるので、1つずつ
    const admin = await browser.newPage({ viewport: { width: 1100, height: 1000 } });
    await together(1, [
      ["R12b 管理画面の「できなかった要望」に、伏せたまま並ぶ", async () => {
        await admin.goto(`${SERVICE}/admin/`);
        await admin.locator("#token").fill(TOKEN);
        await admin.locator("#open").click();
        const row = admin.locator("#request-list tr", { hasText: "会計ソフトと自動でつなぎたい" });
        await row.waitFor({ timeout: 10000 });
        const text = await row.innerText();
        expect(text.includes("***") && !text.includes(PHONE) && !text.includes("r12"), `一覧: ${text}`);
      }],

      ["R16 運営者が許すのをやめると、出ているカードは使えず、また許すと使える", async () => {
        const page = await as("r16");
        await plan(page, CSV);
        await page.reload();
        await page.locator(".agent-char").click();
        await page.locator(".agent-offer .agent-card").waitFor({ timeout: 8000 }); // 読み込み直しても、開けば出る
        await admin.locator("#guide-list button", { hasText: "日報を CSV で書き出す" }).click();
        await admin.locator("#run-stop").click();
        await admin.locator("#run-allow:visible:enabled").waitFor({ timeout: 5000 });
        await offer(page, "代わりに操作する").click();
        await page.waitForFunction(() => document.querySelector(".agent-log").textContent.includes("この手順は今は使えません。"));
        same(await page.locator(".agent-offer .agent-card").count(), 0, "カードの数");
        await admin.locator("#run-allow").click();
        await admin.locator("#run-stop:visible:enabled").waitFor({ timeout: 5000 });
        await plan(page, CSV);
      }],

      ["R13 終わったあとタブに値は残らず、画面の人の名前はサービスへ送っていない。記録は1人1行", async () => {
        expect(kept.storage, "R3 が最後まで進んでいない");
        for (const x of [TITLES.r3, BODY.split("\n")[0], "mimo:guide:"]) expect(!kept.storage.includes(x), `タブに「${x}」が残っている`);
        const all = sent.map((s) => s.body).join("\n");
        for (const name of people) for (const x of [name, name.replace(/\s/g, "")]) expect(!all.includes(x), `サービスへ「${x}」を送った`);
        for (const s of sent.filter((x) => x.path.startsWith("/v1/run/"))) {
          const keys = Object.keys(JSON.parse(s.body)).sort().join(",");
          expect(keys === (s.path === "/v1/run/end" ? "outcome,run_id,step" : "run_id"), `${s.path} に ${keys} を送った`);
        }
        const rows = JSON.parse(d1("execute", "DB", "--json", "--command", "SELECT user_id, outcome, step, committed_at IS NOT NULL AS pressed FROM run_log ORDER BY user_id"))[0].results;
        same(Object.fromEntries(rows.filter((r) => ["r1", "r3", "r5", "r7a", "r7b", "r8a", "r10a", "r15b"].includes(r.user_id)).map((r) => [r.user_id, `${r.outcome}/${r.pressed}`])),
          { r1: "finished/0", r10a: "handed_over/0", r15b: "stopped_by_user/0", r3: "finished/1", r5: "mismatch/0", r7a: "handed_over/0", r7b: "finished/1", r8a: "handed_over/0" }, "run_log");
        same(rows.length, new Set(rows.map((r) => r.user_id)).size, "1人に2行ある");
      }],
    ]);
    results.push([!pageErrors.length, "画面のエラーなし"]);
    if (pageErrors.length) console.log(`  ✗ 画面のエラー: ${pageErrors.slice(0, 5).join(" / ")}`);
  } finally {
    await browser.close();
  }
  const failed = results.filter(([ok]) => !ok).length;
  if (failed) for (const { name, log } of procs) console.log(`\n--- ${name} ---\n${log.join("").split("\n").filter((l) => /error/i.test(l)).slice(-15).join("\n")}`);
  console.log(`\n${results.length - failed}/${results.length} 通過`);
  return failed ? 1 : 0;
}
main()
  .catch((e) => {
    console.error(`FAIL: ${e.message}`);
    return 1;
  })
  .then((code) => {
    stopAll();
    process.exit(code);
  });
