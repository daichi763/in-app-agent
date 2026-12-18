// 提案カードを左右に切り替えて見る確認。AI なし（AGENT_MODE=rules）なので費用はかからない。
// 壊さない確かめ（見るだけ）を先に、カードを減らす確かめ（断る・後で）を後に並べる（同じ利用者の状態を引き継ぐため）。
//   node e2e/swipe.cjs
const { spawn, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { chromium } = require("playwright");

const ROOT = path.resolve(__dirname, "..");
const SERVICE = "http://localhost:8787";
const APP = "http://localhost:5173";
const SECRET = "dev-shiftnote-secret";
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
  const persist = fs.mkdtempSync(path.join(os.tmpdir(), "mimo-e2e-"));
  const env = { ...process.env, WRANGLER_SEND_METRICS: "false" };
  const svc = path.join(ROOT, "service");
  const wrangler = path.join(svc, "node_modules/.bin/wrangler");
  execFileSync(wrangler, ["d1", "migrations", "apply", "DB", "--local", "--persist-to", persist], { cwd: svc, env, stdio: "ignore" });
  execFileSync(wrangler, ["d1", "execute", "DB", "--local", "--persist-to", persist, "--file", "scripts/seed-dev.sql"], { cwd: svc, env, stdio: "ignore" });
  start("service", wrangler, ["dev", "--port", "8787", "--persist-to", persist, "--var", "AGENT_MODE:rules", "--var", `APP_SECRET_SHIFTNOTE:${SECRET}`, "--var", "TYPING_MS:0"], { cwd: svc, env });
  const mock = path.join(ROOT, "apps/shiftnote-mock");
  execFileSync("node", ["scripts/sri.mjs"], { cwd: mock, stdio: "ignore" });
  start("mock", "node", ["server.mjs"], { cwd: mock, env: { ...process.env, PORT: "5173", APP_SECRET: SECRET, MIMO_SERVICE_URL: SERVICE } });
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
    // 続けて残りも確かめ、最後にまとめて失敗にする
  }
}
function expect(cond, msg) {
  if (!cond) throw new Error(msg);
}


async function main() {
  await boot();
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  const title = () => page.locator(".agent-card-title").innerText();
  const prog = () => page.locator(".agent-progress").innerText();
  const dots = () => page.$$eval(".agent-dot", (els) => els.map((e) => e.classList.contains("on")));
  const waitLog = (s, timeout = 15000) => page.waitForFunction((t) => document.querySelector(".agent-log")?.textContent.includes(t), s, { timeout });
  const prev = page.locator(".agent-prev");
  const next = page.locator(".agent-next");
  const aside = (how) => page.locator(`.agent-card-aside [data-aside="${how}"]`).click();
  const idle = () => page.waitForFunction(() => !document.querySelector(".agent-input button")?.disabled, null, { timeout: 15000 });
  // いちばん左へ戻ってから、右へ1枚ずつ進めてタイトルを集め、いちばん左に戻す
  const titles = async () => {
    while (await prev.isEnabled()) await prev.click();
    const all = [await title()];
    while (await next.isEnabled()) {
      await next.click();
      all.push(await title());
    }
    while (await prev.isEnabled()) await prev.click();
    return all;
  };
  let first;

  try {
    await page.goto(APP);
    await waitLog("いま対応が必要なことが4件あります");
    await page.locator(".agent-card-title").waitFor();
    await idle();

    await check("1. 最初は「1 / 4」、‹ は押せず › は押せる、点は4つで1つ目", async () => {
      first = await title();
      expect((await prog()) === "1 / 4", `数字: ${await prog()}`);
      expect(await prev.isDisabled(), "‹ が押せる");
      expect(await next.isEnabled(), "› が押せない");
      const d = await dots();
      expect(d.length === 4 && d[0] && !d[1], `点: ${JSON.stringify(d)}`);
    });

    await check("2. › で次のカード「2 / 4」、‹ で最初に戻る", async () => {
      await next.click();
      expect((await title()) !== first, "› でカードが変わらない");
      expect((await prog()) === "2 / 4", `数字: ${await prog()}`);
      const d = await dots();
      expect(!d[0] && d[1], `点: ${JSON.stringify(d)}`);
      await prev.click();
      expect((await title()) === first, `‹ で戻ったカード: ${await title()}`);
    });

    await check("8. 2枚目を見たまま読み込み直すと、最初のカードから", async () => {
      await next.click();
      await page.reload();
      // 読み込み直すとパネルは隅に戻る（あいさつは繰り返さない）。キャラクターを押して開く。
      await page.waitForFunction(() => document.querySelector(".agent-badge.show")?.textContent === "4", null, { timeout: 15000 });
      await page.locator(".agent-char").click();
      await page.locator(".agent-panel.open").waitFor();
      await page.locator(".agent-card-title").waitFor();
      expect((await title()) === first, `読み込み直したあとのカード: ${await title()}`);
      expect((await prog()) === "1 / 4", `数字: ${await prog()}`);
    });

    await check("9. 動きを減らす設定では、すべる動きを出さない", async () => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      try {
        await next.click();
        const anim = await page.$eval(".agent-card", (el) => getComputedStyle(el).animationName);
        expect(anim === "none", `animation-name: ${anim}`);
        await prev.click();
      } finally {
        await page.emulateMedia({ reducedMotion: null });
      }
    });

    // ---- ここから下はカードの数が変わる ----

    await check("6. 2枚目を見ている間に新しいカードが届いても、見ているカードは変わらない", async () => {
      await next.click();
      const seen = await title();
      await page.locator('[data-sim="absence"]').click();
      await page.waitForFunction(() => document.querySelector(".agent-progress")?.textContent.endsWith("/ 5"), null, { timeout: 15000 });
      await idle();
      expect((await title()) === seen, `見ていたカード「${seen}」が「${await title()}」に変わった`);
    });

    await check("7. 「後で」の通信中は › が押せず、結果は押したカードに付く", async () => {
      await page.route("**/v1/defer", async (route) => {
        await sleep(1500);
        await route.continue();
      });
      try {
        const t = await title();
        await aside("later");
        expect(await next.isDisabled(), "通信中に › が押せる");
        await next.click({ force: true }).catch(() => {});
        expect((await title()) === t, `通信中にカードが「${await title()}」に変わった`);
        await waitLog(`「${t}」は3時間後にもう一度お知らせします。`);
      } finally {
        await page.unroute("**/v1/defer");
      }
    });

    await check("3. 2枚目で「断る」と、もとの3枚目が出て「2 / 3」", async () => {
      const all = await titles();
      expect(all.length === 4, `残り: ${all.join(" / ")}`);
      await next.click();
      await aside("decline");
      await waitLog(`「${all[1]}」はもう出しません`);
      await page.waitForFunction((t) => document.querySelector(".agent-card-title")?.textContent === t, all[2], { timeout: 5000 });
      expect((await prog()) === "2 / 3", `数字: ${await prog()}`);
    });

    await check("4. 最後のカードで「断る」と、一つ左が出て「2 / 2」", async () => {
      const all = await titles();
      while (await next.isEnabled()) await next.click();
      await aside("decline");
      await waitLog(`「${all.at(-1)}」はもう出しません`);
      await page.waitForFunction((t) => document.querySelector(".agent-card-title")?.textContent === t, all.at(-2), { timeout: 5000 });
      expect((await prog()) === "2 / 2", `数字: ${await prog()}`);
    });

    await check("5. 残り1枚なら、数字・‹ ›・点は出ない", async () => {
      const t = await title();
      await aside("decline");
      await waitLog(`「${t}」はもう出しません`);
      await page.waitForFunction((x) => document.querySelector(".agent-card-title")?.textContent !== x, t, { timeout: 5000 });
      expect((await prog()) === "", `数字: ${await prog()}`);
      expect(!(await prev.isVisible()) && !(await next.isVisible()), "‹ › が見えている");
      expect((await dots()).length === 0, "点が出ている");
    });

    expect(!pageErrors.length, `画面のエラー: ${pageErrors.join(" / ")}`);
    const failed = results.filter(([ok]) => !ok).map(([, n]) => n);
    expect(!failed.length, `${failed.length} 件失敗: ${failed.join(" / ")}`);
  } catch (e) {
    if (process.env.E2E_SHOT) await page.screenshot({ path: process.env.E2E_SHOT }).catch(() => {});
    throw e;
  } finally {
    await browser.close();
  }
}

main()
  .then(() => {
    stopAll();
    console.log(`\n${results.length} 件すべて通りました`);
    process.exit(0);
  })
  .catch((e) => {
    console.error(`\nFAIL: ${e.message}`);
    for (const { name, log } of procs) console.error(`--- ${name} (末尾) ---\n${log.join("").split("\n").slice(-15).join("\n")}`);
    stopAll();
    process.exit(1);
  });
