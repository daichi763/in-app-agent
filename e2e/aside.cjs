// 提案カードの「後で」「断る」と、チャットの答えボタンの確認。AI なし（AGENT_MODE=rules）。
// 「後で」は SNOOZE_MS で 4 秒に縮める。答えボタンは /v1/turn の返事をこの中で作る（費用はかからない）。
//   node e2e/aside.cjs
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
  start("service", wrangler, ["dev", "--port", "8787", "--persist-to", persist, "--var", "AGENT_MODE:rules", "--var", `APP_SECRET_SHIFTNOTE:${SECRET}`, "--var", "TYPING_MS:0", "--var", "SNOOZE_MS:4000"], { cwd: svc, env });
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
  const log = (p = page) => p.locator(".agent-log").textContent();
  const title = (p = page) => p.locator(".agent-card-title").innerText();
  const waitLog = (s, p = page, timeout = 15000) => p.waitForFunction((t) => document.querySelector(".agent-log")?.textContent.includes(t), s, { timeout });
  const aside = (how) => page.locator(`.agent-card-aside [data-aside="${how}"]`).click();

  try {
    await page.goto(APP);
    await waitLog("いま対応が必要なことが4件あります");
    await page.locator(".agent-card-title").waitFor();
    let declined;

    await check("1. カードの「断る」で文が出て、次のカードへ進む", async () => {
      declined = await title();
      await aside("decline");
      await waitLog(`「${declined}」はもう出しません。内容が変わったらお知らせします。`);
      await page.waitForFunction((t) => document.querySelector(".agent-card-title")?.textContent !== t, declined, { timeout: 5000 });
    });

    await check("2. カードの「後で」で文が出て、4秒後に同じカードが戻り、知らせが出る", async () => {
      const later = await title();
      await aside("later");
      await waitLog(`「${later}」は3時間後にもう一度お知らせします。`);
      expect((await title()) !== later, "後でにしたカードがまだ出ている");
      const denom = async () => Number(((await page.locator(".agent-progress").innerText()).split("/")[1] || "0").trim());
      const before = await denom();
      await waitLog(`後回しにしていた「${later}」の時間です。`, page, 10000);
      expect((await denom()) === before + 1, `戻ったあとの進み具合: ${await page.locator(".agent-progress").innerText()}（前は /${before}）`);
    });

    await check("3. 新しくログインし直しても、断ったカードは出ない", async () => {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const p2 = await ctx.newPage();
      try {
        await p2.goto(APP);
        await waitLog("いま対応が必要なことが3件あります", p2);
        await p2.locator(".agent-card-title").waitFor();
        expect((await title(p2)) !== declined, `断ったカードが出た: ${declined}`);
        expect(!(await log(p2)).includes(declined), "断ったカードの題がログにある");
      } finally {
        await ctx.close();
      }
    });

    await check("4. 答えボタンを押すと発言として送られ、ボタンは消える", async () => {
      const sent = [];
      await page.route(`${SERVICE}/v1/turn`, async (route) => {
        const req = route.request();
        if (req.method() !== "POST") return route.continue();
        const trigger = JSON.parse(req.postData() || "{}").trigger;
        if (trigger?.kind !== "user_message") return route.continue();
        sent.push(trigger.text);
        const events = sent.length === 1
          ? [{ type: "mode", mode: "live" }, { type: "text", text: "どの申請ですか？" }, { type: "replies", replies: ["Aさんの申請", "全部見せて"] }, { type: "done" }]
          : [{ type: "mode", mode: "live" }, { type: "text", text: "承知しました。" }, { type: "done" }];
        await route.fulfill({
          status: 200,
          headers: { "Content-Type": "text/event-stream", "Access-Control-Allow-Origin": APP },
          body: events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""),
        });
      });
      if (!(await page.locator(".agent-panel.open").count())) {
        await page.locator(".agent-char").click();
        await page.locator(".agent-panel.open").waitFor();
      }
      await page.waitForFunction(() => !document.querySelector(".agent-input button")?.disabled);
      await page.locator(".agent-input input").fill("承認したい");
      await page.locator(".agent-input button").click();
      await page.locator(".agent-reply").first().waitFor({ timeout: 5000 });
      expect((await page.locator(".agent-reply").count()) === 2, `答えボタンが ${await page.locator(".agent-reply").count()} 個`);
      await page.locator(".agent-reply", { hasText: "全部見せて" }).click();
      expect((await page.locator(".agent-reply").count()) === 0, "押したあとも答えボタンが残っている");
      await waitLog("承知しました。");
      const users = await page.locator(".agent-msg.user").allInnerTexts();
      expect(users.at(-1) === "全部見せて", `最後の発言: ${users.at(-1)}`);
      expect(sent.join("|") === "承認したい|全部見せて", `送られた発言: ${sent.join("|")}`);
      await page.unroute(`${SERVICE}/v1/turn`);
    });

    await check("5. パソコンの時計が1時間進んでいても、戻るまで読み直しを繰り返さない", async () => {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      await ctx.addInitScript(() => {
        const real = Date.now.bind(Date);
        Date.now = () => real() + 3_600_000;
      });
      const p3 = await ctx.newPage();
      const states = [];
      p3.on("request", (r) => r.method() === "GET" && r.url().startsWith(`${SERVICE}/v1/state`) && states.push(Date.now()));
      try {
        await p3.goto(APP);
        await waitLog("いま対応が必要なことが", p3);
        await p3.locator(".agent-card-title").waitFor();
        const t = await title(p3);
        const before = states.length;
        await p3.locator('.agent-card-aside [data-aside="later"]').click();
        await waitLog(`「${t}」は3時間後にもう一度お知らせします。`, p3);
        await sleep(3000);
        expect(states.length - before === 0, `戻る前に /v1/state を ${states.length - before} 回読んだ`);
        await waitLog(`後回しにしていた「${t}」の時間です。`, p3, 10000);
      } finally {
        await ctx.close();
      }
    });

    // 新しく開いて、あいさつとカードが出るまで待つ
    const fresh = async (opts = {}) => {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const p = await ctx.newPage();
      p.on("pageerror", (e) => pageErrors.push(e.message));
      if (opts.before) await opts.before(p);
      await p.goto(APP);
      await waitLog("おはようございます", p);
      await p.locator(".agent-card-title").waitFor();
      return { ctx, p };
    };

    await check("6. 別の場所で増えたカードは「後回しにしていた」と言わない", async () => {
      const { ctx, p } = await fresh();
      try {
        const t = await title(p);
        await p.locator('.agent-card-aside [data-aside="later"]').click();
        await waitLog(`「${t}」は3時間後にもう一度お知らせします。`, p);
        await p.route(`${SERVICE}/v1/state`, async (route) => {
          if (route.request().method() !== "GET") return route.continue();
          const res = await route.fetch();
          const body = await res.json();
          body.openProposals.push({ id: "pZ9", title: "よそのカード", summary: "別のタブで出たカード", priority: "low", options: [] });
          await route.fulfill({ response: res, json: body });
        });
        await waitLog(`後回しにしていた「${t}」の時間です。`, p, 10000);
        expect(!(await log(p)).includes("後回しにしていた「よそのカード」"), "よそのカードまで「後回しにしていた」と言った");
      } finally {
        await ctx.close();
      }
    });

    await check("7. 選択肢の処理中は「後で」「断る」も押せない", async () => {
      const { ctx, p } = await fresh();
      try {
        await p.route(`${SERVICE}/v1/choose`, async (route) => {
          if (route.request().method() !== "POST") return route.continue();
          await sleep(2000);
          await route.fulfill({ status: 200, headers: { "Access-Control-Allow-Origin": APP }, json: { ok: true, kind: "navigate", page: "dashboard", proposalTitle: "x", optionLabel: "y", remaining: 1, open: true } });
        });
        await p.locator(".agent-options button").first().click();
        await sleep(300);
        const states = await p.$$eval(".agent-card-aside button", (bs) => bs.map((b) => b.disabled));
        expect(states.length === 2 && states.every(Boolean), `処理中の「後で」「断る」: ${JSON.stringify(states)}`);
        await p.waitForFunction(() => [...document.querySelectorAll(".agent-card-aside button")].every((b) => !b.disabled), null, { timeout: 5000 });
      } finally {
        await ctx.close();
      }
    });

    await check("8. 案内の途中に時間が来たカードは、案内が終わってから隅で知らせる", async () => {
      const { ctx, p } = await fresh();
      try {
        const t = await title(p);
        await p.locator('.agent-card-aside [data-aside="later"]').click();
        await waitLog(`「${t}」は3時間後にもう一度お知らせします。`, p);
        await p.waitForFunction(() => !document.querySelector(".agent-input button")?.disabled);
        await p.locator(".agent-input input").fill("打刻修正はどうやって承認しますか？");
        await p.locator(".agent-input button").click();
        await p.locator(".agent-guide:not([hidden])").waitFor({ timeout: 10000 });
        await sleep(6000);
        expect(!(await log(p)).includes(`後回しにしていた「${t}」`), "案内の途中で知らせた");
        await p.locator(".agent-guide-stop").click();
        await p.waitForFunction((x) => document.querySelector(".agent-peek.show")?.textContent.includes(x), `後回しにしていた「${t}」`, { timeout: 6000 });
      } finally {
        await ctx.close();
      }
    });

    await check("9. 答えボタンは最後の発言の下に出て、黙って終わる知らせでは消えない", async () => {
      const { ctx, p } = await fresh();
      let events = 0;
      try {
        await p.route(`${SERVICE}/v1/turn`, async (route) => {
          const req = route.request();
          if (req.method() !== "POST") return route.continue();
          const trigger = JSON.parse(req.postData() || "{}").trigger;
          let out;
          if (trigger?.kind === "user_message") out = [{ type: "mode", mode: "live" }, { type: "text", text: "どの申請ですか？" }, { type: "replies", replies: ["Aさんの申請", "全部見せて"] }, { type: "text", text: "（名前でも結構です）" }, { type: "done" }];
          else if (trigger?.kind === "external_event") (events++, (out = [{ type: "mode", mode: "live" }, { type: "silent" }, { type: "done" }]));
          else return route.continue();
          await route.fulfill({ status: 200, headers: { "Content-Type": "text/event-stream", "Access-Control-Allow-Origin": APP }, body: out.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") });
        });
        await p.waitForFunction(() => !document.querySelector(".agent-input button")?.disabled);
        await p.locator(".agent-input input").fill("承認したい");
        await p.locator(".agent-input button").click();
        await waitLog("（名前でも結構です）", p);
        await p.locator(".agent-reply").first().waitFor({ timeout: 5000 });
        const last = await p.evaluate(() => document.querySelector(".agent-log").lastElementChild?.className);
        expect(last === "agent-replies", `ログの最後: ${last}`);
        await p.locator('[data-sim="new_correction"]').click();
        await p.waitForFunction(() => true, null, { timeout: 100 });
        for (let i = 0; i < 50 && !events; i++) await sleep(200);
        expect(events > 0, "出来事の知らせが来なかった");
        await sleep(1000);
        expect((await p.locator(".agent-reply").count()) === 2, `黙って終わる知らせのあとの答えボタン: ${await p.locator(".agent-reply").count()} 個`);
      } finally {
        await ctx.close();
      }
    });

    await check("10. 右上の「後で」で隅へ戻る途中にカードが戻っても、隅へ戻る", async () => {
      const { ctx, p } = await fresh();
      try {
        // 最後の1枚まで断る（「1 / N」の N に届いたら最後）
        for (let i = 0; i < 10; i++) {
          const prog = (await p.locator(".agent-progress").innerText()).split("/").map((x) => Number(x.trim()));
          if (prog.length < 2 || prog[0] >= prog[1]) break;
          const t = await title(p);
          await p.locator('.agent-card-aside [data-aside="decline"]').click();
          await waitLog(`「${t}」はもう出しません`, p);
          await p.waitForFunction((x) => document.querySelector(".agent-card-title")?.textContent !== x, t, { timeout: 5000 });
        }
        const t = await title(p);
        await p.locator('.agent-card-aside [data-aside="later"]').click();
        await waitLog(`「${t}」は3時間後にもう一度お知らせします。`, p);
        await p.hover(".agent-log");
        await sleep(3700);
        await p.locator(".agent-later").click();
        await sleep(4000);
        expect(!(await p.locator(".agent-panel.open").count()), "隅へ戻らずパネルが開いたまま");
      } finally {
        await ctx.close();
      }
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
