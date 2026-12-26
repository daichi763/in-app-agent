// 学習の通しの確認。ミモのサービス（wrangler dev, 8787）とシフトノートのモック（5173）を起動し、
// 管理画面から学習用アカウントを登録して学習させ、下書きを確かめて使うまでをなぞる。代わりに操作する段は、
// 書き込みを止めたままボタンを押して覚えるので、デモアプリのデータが変わらないことも見る。
// 学習用ブラウザは手元の Chrome（wrangler dev のブラウザ機能）。AI は決まった下書き（e2e/learn-draft.json）を返す偽物なので費用はかからない。
//   node e2e/learn.cjs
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
const LEARN_LOGIN = JSON.stringify({ id: "learner@example.com", password: "learn-pass" });
const DRAFT = JSON.stringify(JSON.parse(fs.readFileSync(path.join(__dirname, "learn-draft.json"), "utf8")));
const CSV = "先月の日報をCSVで";
const PLAN = JSON.stringify({ [CSV]: { guide_id: "learned_export", values: { from: "2026-11-01", to: "2026-11-30" } } });
const procs = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function start(name, cmd, args, opts) {
  const p = spawn(cmd, args, { ...opts, stdio: ["ignore", "pipe", "pipe"], detached: true });
  const log = [];
  p.stdout.on("data", (d) => log.push(String(d)));
  p.stderr.on("data", (d) => log.push(String(d)));
  procs.push({ name, p, log });
  return p;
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

async function boot() {
  const persist = fs.mkdtempSync(path.join(os.tmpdir(), "mimo-learn-"));
  // CI=1: the local browser starts with --no-sandbox (needed when running as root, e.g. in a container).
  const env = { ...process.env, WRANGLER_SEND_METRICS: "false", ...(process.getuid && process.getuid() === 0 ? { CI: "1" } : {}) };
  const svc = path.join(ROOT, "service");
  const wrangler = path.join(svc, "node_modules/.bin/wrangler");
  execFileSync(wrangler, ["d1", "migrations", "apply", "DB", "--local", "--persist-to", persist], { cwd: svc, env, stdio: "ignore" });
  execFileSync(wrangler, ["d1", "execute", "DB", "--local", "--persist-to", persist, "--file", "scripts/seed-dev.sql"], { cwd: svc, env, stdio: "ignore" });
  start(
    "service",
    wrangler,
    [
      "dev", "--port", "8787", "--persist-to", persist,
      "--var", "AGENT_MODE:rules", "--var", `APP_SECRET_SHIFTNOTE:${SECRET}`, "--var", "TYPING_MS:0", "--var", `ADMIN_TOKEN:${TOKEN}`,
      "--var", `LEARN_LOGIN_SHIFTNOTE:${LEARN_LOGIN}`, "--var", `LEARN_FAKE_DRAFT:${DRAFT}`, "--var", `RUN_FAKE:${PLAN}`,
    ],
    { cwd: svc, env },
  );
  const mock = path.join(ROOT, "apps/shiftnote-mock");
  execFileSync("node", ["scripts/sri.mjs"], { cwd: mock, stdio: "ignore" });
  start("mock", "node", ["server.mjs"], { cwd: mock, env: { ...process.env, PORT: "5173", APP_SECRET: SECRET, MIMO_SERVICE_URL: SERVICE, LOG_WRITES: "1" } });
  await waitFor(`${SERVICE}/v1/health`);
  await waitFor(`${APP}/api/state`);
}

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push([true, name]);
    console.log(`  ✓ ${name}`);
  } catch (e) {
    results.push([false, name]);
    console.log(`  ✗ ${name}\n      ${String(e.message).split("\n")[0]}`);
    throw e;
  }
}
function expect(cond, msg) {
  if (!cond) throw new Error(msg);
}
const logOf = (name) => procs.find((p) => p.name === name).log.join("");
/** デモアプリのデータと、そこに届いた書き込み。 */
const demo = async () => ({ data: (await (await fetch(`${APP}/api/state`)).json()).state, writes: logOf("mock").split("\n").filter((l) => /^(POST|PUT|PATCH|DELETE) /.test(l)) });
const shotAt = async (page) => {
  const r = await fetch(`${SERVICE}/v1/admin/learn/shiftnote/shots/${page}`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  return r.ok ? r.headers.get("x-shot-at") : null;
};

async function main() {
  await boot();
  const browser = await chromium.launch();
  const admin = await browser.newPage({ viewport: { width: 1100, height: 1000 } });
  const firstRun = () => admin.locator("#learn-runs tr").first();
  const stages = new Set(); // 学習の間に出ていた言葉
  async function waitRun(text, ms = 420000) {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      const t = await firstRun().innerText().catch(() => "");
      stages.add(t.match(/学習中（(.+)）/)?.[1]);
      if (t.includes(text)) return t;
      if (/失敗|完了/.test(t) && !t.includes(text)) throw new Error(`学習の結果: ${t}`);
      await sleep(1000);
    }
    throw new Error(`「${text}」になりませんでした: ${await firstRun().innerText().catch(() => "")}`);
  }
  /** 利用者（デモの 森）の画面で、ミモに話しかける。 */
  async function asUser(text, then) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, acceptDownloads: true });
    const app = await ctx.newPage();
    try {
      await app.goto(APP);
      await app.locator(".agent-layer").waitFor({ timeout: 15000 });
      await app.locator(".agent-char").click();
      await app.locator(".agent-panel.open").waitFor({ timeout: 10000 });
      await app.waitForFunction(() => !document.querySelector(".agent-input button")?.disabled, null, { timeout: 15000 });
      await app.locator(".agent-input input").fill(text);
      await app.locator(".agent-input button").click();
      await then(app);
    } finally {
      await ctx.close();
    }
  }
  let shotsAfterL1 = null;
  let before = null; // 学習の前と後の、デモアプリの様子
  let after = null;
  try {
    await admin.goto(`${SERVICE}/admin/`);
    await admin.locator("#token").fill(TOKEN);
    await admin.locator("#open").click();
    await admin.locator("#learn").waitFor({ timeout: 10000 });

    await check("L1. 管理画面で学習用アカウントを登録し、［学習する］で学習が終わる", async () => {
      await admin.locator("#learn-app", { hasText: "shiftnote" }).waitFor({ timeout: 10000 });
      expect((await admin.locator("#learn-creds").innerText()).includes("設定済み"), "ログイン情報が設定済みと出ない");
      await admin.locator("#learn-login-url").fill("https://example.com/login");
      await admin.locator("#learn-tenant").fill("learn");
      await admin.locator("#learn-user").fill("learner");
      await admin.locator("#learn-save").click();
      await admin.locator("#message", { hasText: "同じアドレス" }).waitFor({ timeout: 5000 });
      await admin.locator("#learn-login-url").fill(`${APP}/login`);
      await admin.locator("#learn-save").click();
      await admin.locator("#message", { hasText: "保存しました" }).waitFor({ timeout: 5000 });
      before = await demo();
      const began = Date.now();
      await admin.locator("#learn-start").click();
      await admin.locator("#message", { hasText: "学習を始めました" }).waitFor({ timeout: 5000 });
      expect(await admin.locator("#learn-start").isDisabled(), "学習中なのに［学習する］が押せる");
      const done = await waitRun("完了");
      after = await demo();
      console.log(`    （学習にかかった時間: ${Math.round((Date.now() - began) / 1000)} 秒）`);
      expect(done.includes("2026-12-25.1") && done.includes("手動"), `版ときっかけ: ${done}`);
      expect(done.includes("（使い続け 4・下書き 4・確かめられなかった下書き 1・代わりに操作できる手順 2・案内だけの手順 2）"), `結果: ${done}`);
      expect(stages.has("押すと出る場所を見ています"), `学習中の言葉: ${[...stages].join("、")}`);
      expect(!(await admin.locator("#learn-start").isDisabled()), "終わったのに［学習する］が押せない");
      // The learning browser opens the app's screens without the Mimo widget (no greeting, no character in the shots).
      expect(!/GET \/mimo\.v1\.js/.test(logOf("service")), "学習用ブラウザがミモのウィジェットを読み込んだ");
      shotsAfterL1 = await shotAt("reports");
      expect(shotsAfterL1, "日報の画面写真がない");
    });

    const row = (title) => admin.locator("#guide-list tr", { hasText: title });
    const openGuide = async (title) => {
      await row(title).locator("button").click();
      await admin.locator("#guide-detail-title", { hasText: title }).waitFor({ timeout: 5000 });
    };
    await check("L2. 通った下書きは下書き、通らなかった下書きは理由付きで並び、写真に枠が出る", async () => {
      await row("（学習）日報のリマインドを送る").waitFor({ timeout: 10000 });
      const t = await row("（学習）日報のリマインドを送る").innerText();
      expect(t.includes("下書き") && t.includes("2026-12-25.1"), `一覧: ${t}`);
      expect((await row("打刻修正を承認する").innerText()).includes("使用中"), "手で書いた手順が使用中のままでない");
      await row("（学習）ない場所").locator("button").click();
      await admin.locator("#guide-note", { hasText: "1 番目の段: 場所が見つかりません" }).waitFor({ timeout: 5000 });
      await row("（学習）日報のリマインドを送る").locator("button").click();
      await admin.locator("#guide-detail-title", { hasText: "（学習）日報のリマインドを送る" }).waitFor({ timeout: 5000 });
      expect(await admin.locator("#guide-note").isHidden(), "通った下書きに注意書きが出ている");
      const img = admin.locator("#guide-steps .shot img").first();
      await admin.waitForFunction(() => {
        const i = document.querySelector("#guide-steps .shot img");
        return i && i.complete && i.naturalWidth > 0;
      }, null, { timeout: 10000 });
      expect((await img.evaluate((i) => i.naturalWidth)) === 1280, "写真の幅が 1280 でない");
      const box = await admin.locator("#guide-steps .guide-box").first().boundingBox();
      expect(box && box.width > 0 && box.height > 0, "枠が出ない");
      if (process.env.E2E_SHOT) await admin.screenshot({ path: process.env.E2E_SHOT, fullPage: true });
    });

    await check("L3. 確かめられていない下書きは「使う」にできず、通った下書きは「使う」で利用者に出る", async () => {
      await row("（学習）ない場所").locator("button").click();
      await admin.locator("#guide-detail-title", { hasText: "（学習）ない場所" }).waitFor({ timeout: 5000 });
      await admin.locator("#guide-use").click();
      await admin.locator("#message", { hasText: "確かめられていない手順は使えません。" }).waitFor({ timeout: 5000 });
      await row("（学習）日報のリマインドを送る").locator("button").click();
      await admin.locator("#guide-detail-title", { hasText: "（学習）日報のリマインドを送る" }).waitFor({ timeout: 5000 });
      await admin.locator("#guide-use").click();
      await admin.locator("#message", { hasText: "使うにしました" }).waitFor({ timeout: 5000 });
      // 利用者の画面で、学習した言い換えから案内が始まる
      await asUser("学習した催促のしかた", async (app) => {
        await app.waitForFunction(() => location.hash === "#reports", null, { timeout: 15000 });
        await app.locator(".agent-spot").waitFor({ state: "visible", timeout: 10000 });
      });
    });

    await check("L4. ログインした先が学習用アカウントでなければ、何も読まずに止まる", async () => {
      await admin.locator("#learn-user").fill("someone");
      await admin.locator("#learn-save").click();
      await admin.locator("#message", { hasText: "保存しました" }).waitFor({ timeout: 5000 });
      await admin.locator("#learn-start").click();
      await admin.locator("#message", { hasText: "学習を始めました" }).waitFor({ timeout: 5000 });
      const until = Date.now() + 120000;
      let t = "";
      while (Date.now() < until && !/失敗|完了/.test(t)) {
        await sleep(1000);
        t = await firstRun().innerText();
      }
      expect(t.includes("学習用アカウントではありません。学習を止めました。"), `結果: ${t}`);
      expect((await shotAt("reports")) === shotsAfterL1, "止まったはずの学習が画面写真を撮り直した");
    });

    await check("L5. 押して覚えても、デモアプリのデータは変わらず、書き込みは1つも届かない", async () => {
      expect(JSON.stringify(after.data) === JSON.stringify(before.data), "学習の前と後で、データが違う");
      const kinds = [...new Set(after.writes)].sort().join("、");
      expect(kinds === "POST /api/login、POST /mimo/token", `学習の間に届いたもの: ${kinds}`);
    });

    await check("L6. 管理画面に、データが変わるかどうかが、確かめたとおりに出る", async () => {
      for (const [title, effect] of [
        ["（学習）日報を CSV で書き出す", "データは変わりません"],
        ["（学習）お知らせを作る", "最後に変わります: ［保存する］"],
        ["（学習）お知らせを消す", "案内だけ（大切な操作です）"],
        // AI の下書きに場所がない。理由は、運営者が読んで分かる言葉で出す
        ["（学習）日報のリマインドを送る", "案内だけ（AI の下書きに誤りがありました。1 番目の段: 操作する場所が決まっていません。学び直すと直ることがあります。）"],
      ]) {
        await openGuide(title);
        const got = await admin.locator("#run-effect").innerText();
        expect(got === effect, `${title}: ${got}（期待は ${effect}）`);
        // お知らせの手順は、押して初めて出る小窓の中の場所を使う。再生で見えたので「確かめられなかった」にしない
        expect(await admin.locator("#guide-note").isHidden(), `${title}: 通った下書きに注意書きが出ている`);
      }
      // ここでは起きない結果の言葉
      await admin.route("**/v1/admin/learn?*", async (r) => {
        const res = await r.fetch();
        const body = await res.json();
        body.runs[0] = { ...body.runs[0], status: "done", error: null, summary: JSON.stringify({ kept: 3, runs_lost: 1, runs_skipped: true }) };
        await r.fulfill({ response: res, json: body });
      });
      await admin.locator("#guide-app").dispatchEvent("change");
      await admin.locator("#learn-runs tr", { hasText: "完了（使い続け 3・許可が外れた手順 1・書き込みを止められなかったため、代わりに操作は確かめていません）" }).waitFor({ timeout: 5000 });
      await admin.unroute("**/v1/admin/learn?*");
    });

    await check("L7. 学習した手順を許すと、利用者の画面で、計画カードから CSV が落ちる", async () => {
      await openGuide("（学習）日報を CSV で書き出す");
      await admin.locator("#guide-use").click();
      await admin.locator("#message", { hasText: "使うにしました" }).waitFor({ timeout: 5000 });
      await admin.locator("#run-allow").click();
      await admin.locator("#message", { hasText: "代わりに操作することを許しました。" }).waitFor({ timeout: 5000 });
      await asUser(CSV, async (app) => {
        const card = app.locator(".agent-offer .agent-card");
        await card.waitFor({ timeout: 10000 });
        const text = await card.innerText();
        expect(text.includes("期間のはじめを「2026年11月1日」にする") && text.includes("データは変わりません。"), `カード: ${text}`);
        const download = app.waitForEvent("download", { timeout: 25000 });
        await app.locator(".agent-offer").getByRole("button", { name: "代わりに操作する", exact: true }).click();
        const csv = fs.readFileSync(await (await download).path(), "utf8");
        expect(csv.startsWith("期間,2026-11-01,2026-11-30,"), `CSV の1行目: ${csv.split("\r\n")[0]}`);
      });
    });

    await check("L8. 手順と結び付いたミモのボタンが管理画面に出て、外せる", async () => {
      await openGuide("（学習）お知らせを作る");
      expect(await admin.locator("#guide-tie").isHidden(), "結び付きのない手順に、結び付きが出ている");
      await openGuide("（学習）日報のリマインドを送る");
      const tie = await admin.locator("#guide-tie").innerText();
      expect(tie.includes("リマインドを送る — 日報の未提出者にリマインドを送る。") && tie.includes("［自分で操作する］"), `結び付き: ${tie}`);
      const writing = "（学習）日報のリマインドを送る（書きかけ）";
      await admin.locator("#guide-title").fill(writing);
      await admin.locator("#guide-untie").click();
      await admin.locator("#message", { hasText: "結び付きを外しました。" }).waitFor({ timeout: 5000 });
      expect(await admin.locator("#guide-tie").isHidden(), "外したのに、結び付きが残っている");
      expect((await admin.locator("#guide-title").inputValue()) === writing, "外したら、書きかけの題名が消えた");
      await openGuide("（学習）お知らせを作る");
      await openGuide("（学習）日報のリマインドを送る");
      expect(await admin.locator("#guide-tie").isHidden(), "開き直すと、結び付きが戻っている");
      expect((await row("（学習）日報のリマインドを送る").innerText()).includes("使用中"), "結び付きを外したら、手順が使えなくなった");
    });
  } catch (e) {
    if (process.env.E2E_SHOT) await admin.screenshot({ path: process.env.E2E_SHOT, fullPage: true }).catch(() => {});
    // E2E_LOG=<file>: the service's and the mock's whole output goes there.
    if (process.env.E2E_LOG) fs.writeFileSync(process.env.E2E_LOG, procs.map(({ name, log }) => `--- ${name}\n${log.join("")}`).join("\n"));
  } finally {
    await browser.close();
    stopAll();
  }
  const failed = results.filter(([ok]) => !ok).length;
  const total = 8;
  console.log(`\n${results.length - failed}/${total} 通過`);
  process.exit(failed || results.length < total ? 1 : 0);
}
main().catch((e) => {
  console.error(e);
  stopAll();
  process.exit(1);
});
