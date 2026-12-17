// 通しの確認。ミモのサービス（wrangler dev, 8787）とシフトノートのモック（5173）を起動し、
// ブラウザで前に手で確かめた流れをなぞる。AI なし（AGENT_MODE=rules）なので費用はかからない。
//   npm run e2e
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
  execFileSync(wrangler, ["d1", "execute", "DB", "--local", "--persist-to", persist, "--file", path.join(ROOT, "e2e/guide-missing.sql")], { cwd: svc, env, stdio: "ignore" });
  start("service", wrangler, ["dev", "--port", "8787", "--persist-to", persist, "--var", "AGENT_MODE:rules", "--var", `APP_SECRET_SHIFTNOTE:${SECRET}`, "--var", "TYPING_MS:4", "--var", "ADMIN_TOKEN:e2e-admin-token"], { cwd: svc, env });
  const mock = path.join(ROOT, "apps/shiftnote-mock");
  execFileSync("node", ["scripts/sri.mjs"], { cwd: mock, stdio: "ignore" });
  // 通行証は 5 秒で切れる（Review Focus 1）
  start("mock", "node", ["server.mjs"], { cwd: mock, env: { ...process.env, PORT: "5173", PASSPORT_TTL_SECONDS: "5", APP_SECRET: SECRET, MIMO_SERVICE_URL: SERVICE } });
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

async function main() {
  await boot();
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const turns = [];
  const unauthorized = [];
  const pageErrors = [];
  const turnBodies = [];
  page.on("request", (r) => {
    if (!r.url().startsWith(`${SERVICE}/v1/turn`)) return;
    const body = JSON.parse(r.postData() || "{}");
    turns.push(body.trigger?.kind);
    turnBodies.push(body);
  });
  page.on("response", (r) => r.url().startsWith(SERVICE) && r.status() === 401 && unauthorized.push(r.url()));
  page.on("pageerror", (e) => pageErrors.push(e.message));

  const log = () => page.locator(".agent-log").textContent();
  const count = async (s) => (await log()).split(s).length - 1;
  const title = () => page.locator(".agent-card-title").innerText();
  const panelOpen = () => page.locator(".agent-panel.open").count().then((n) => n > 0);
  const kpi = (k) => page.locator(`[data-kpi="${k}"]`).first().innerText();
  const waitLog = (s, timeout = 15000) => page.waitForFunction((t) => document.querySelector(".agent-log")?.textContent.includes(t), s, { timeout });
  const optionsOk = async () => {
    const n = await page.locator(".agent-options button").count();
    expect(n >= 1 && n <= 3, `選択肢が ${n} 個`);
  };
  const press = async (label) => {
    await optionsOk();
    await page.locator(".agent-options button", { hasText: label }).click();
  };

  // キャラクターの動きの名前（data-anim）を、再読み込みをまたいで記録する
  await page.addInitScript(() => {
    const seen = () => JSON.parse(sessionStorage.getItem("e2e:anims") || "[]");
    new MutationObserver((ms) => {
      for (const m of ms) {
        const a = m.target.dataset?.anim;
        if (m.attributeName === "data-anim" && a) sessionStorage.setItem("e2e:anims", JSON.stringify([...seen(), a]));
      }
    }).observe(document, { subtree: true, attributes: true, attributeFilter: ["data-anim"] });
  });

  try {
    await page.goto(APP);

    await check("1. ログインで4件の案内と「12/16 早番に欠員 1名」のカード", async () => {
      await waitLog("いま対応が必要なことが4件あります");
      await page.locator(".agent-card-title").waitFor();
      expect((await title()) === "12/16 早番に欠員 1名", `最初のカード: ${await title()}`);
      await optionsOk();
    });

    await check("8. 画面を移動しても /v1/turn は呼ばれない", async () => {
      await page.waitForFunction(() => !document.querySelector(".agent-input button")?.disabled);
      const before = turns.length;
      for (const p of ["attendance", "reports", "dashboard"]) {
        await page.locator(`.sidebar nav a[data-page="${p}"]`).click();
        await sleep(300);
      }
      await sleep(1500);
      expect(turns.length === before, `turn が ${turns.length - before} 回呼ばれた`);
    });

    await check("2. 「シフト画面を開く」で画面が移り、数字は変わらない", async () => {
      const pending = await kpi("pendingCorrections");
      await press("シフト画面を開く");
      await page.waitForFunction(() => document.getElementById("page-title").textContent === "シフト");
      await waitLog("シフト画面を開きました");
      expect((await kpi("pendingCorrections")) === pending, "承認待ちの数字が変わった");
      expect((await title()) === "12/16 早番に欠員 1名", "カードが変わった");
    });

    await check("3. 「候補者に連絡する」で ✓ の結果と「残り3件です。」", async () => {
      await press("候補者に連絡する");
      await waitLog("勤務依頼を送りました");
      expect((await log()).includes("✓ 田中 一郎さん・渡辺 翔さんに早番"), "✓ 付きの結果がない");
      await waitLog("反映しました。残り3件です。");
    });

    await check("4. 「後で」を6回押しても案内は1回、隅の数字は3、押すと同じカードから再開", async () => {
      await page.waitForFunction(() => !document.querySelector(".agent-input button")?.disabled);
      const current = await title();
      const missed = [];
      for (let i = 0; i < 6; i++) await page.locator(".agent-later").click({ force: true, timeout: 2000 }).catch((e) => missed.push(e.message.split("\n")[0]));
      await sleep(2500);
      expect((await count("では後ほど。")) === 1, `「では後ほど。」が ${await count("では後ほど。")} 回 ${missed.join(" / ")}`);
      expect(!(await panelOpen()), "パネルが閉じていない");
      expect((await page.locator(".agent-badge.show").innerText()) === "3", "隅の数字が 3 ではない");
      await page.locator(".agent-char").click();
      await page.locator(".agent-panel.open").waitFor();
      expect((await title()) === current, `再開したカード: ${await title()}`);
    });

    await check("6. 「後で」の最中の欠勤連絡は、再開すると「12/16 遅番に欠員 1名」が先頭", async () => {
      await page.locator(".agent-later").click();
      await page.waitForFunction(() => !document.querySelector(".agent-panel.open"));
      await page.locator('[data-sim="absence"]').click();
      await page.waitForFunction(() => document.querySelector(".agent-badge.show")?.textContent === "4", null, { timeout: 15000 });
      expect(!(await panelOpen()), "「後で」の最中にパネルが開いた");
      await page.locator(".agent-char").click();
      await page.locator(".agent-panel.open").waitFor();
      expect((await title()) === "12/16 遅番に欠員 1名", `先頭のカード: ${await title()}`);
    });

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

    await check("9. 再読み込みしてもあいさつは繰り返さず、残りのカードが戻る", async () => {
      const logins = turns.filter((k) => k === "login").length;
      await page.reload();
      await page.waitForFunction(() => document.querySelector(".agent-badge.show")?.textContent === "4", null, { timeout: 15000 });
      await sleep(1500);
      expect(turns.filter((k) => k === "login").length === logins, "再読み込みで login が送られた");
      await page.locator(".agent-char").click();
      await page.locator(".agent-panel.open").waitFor();
      expect((await title()) === "12/16 遅番に欠員 1名", `戻ったカード: ${await title()}`);
    });

    await check("11. 別のタブで開いても、あいさつの後に残りのカードが出る", async () => {
      const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const tab = await ctx2.newPage();
      try {
        await tab.goto(APP);
        await tab.waitForFunction(() => document.querySelector(".agent-log")?.textContent.includes("対応が必要なことが"), null, { timeout: 15000 });
        await tab.locator(".agent-card-title").waitFor({ timeout: 5000 });
        expect((await tab.locator(".agent-card-title").innerText()) === "12/16 遅番に欠員 1名", "先頭のカードが違う");
      } finally {
        await ctx2.close();
      }
    });

    await check("7. 通行証が切れてから押しても、結果の文が出る", async () => {
      // ブラウザの時計がずれていて期限を信じた、という場合を作る（サービスの 401 から取り直す道を通す）
      await page.route("**/mimo/token", async (route) => {
        const res = await route.fetch();
        const body = await res.json();
        await route.fulfill({ response: res, json: { ...body, exp: Math.floor(Date.now() / 1000) + 3600 } });
      });
      // 質問を1つ送り、画面部品にその通行証を持たせる
      await page.locator(".agent-input input").fill("有給はいつ消えますか？");
      await page.locator(".agent-input button").click();
      await waitLog("自由な質問にはお答えできません");
      // 待つ間に、通行証の期限で閉じた出来事の受信がつなぎ直して 401 を受けることもある（どちらでも取り直しの道を通る）
      const before = unauthorized.length;
      await sleep(7000);
      await press("候補者に連絡する");
      await waitLog("伊藤 さくらさん・小林 誠さんに遅番");
      expect(unauthorized.length > before, "期限切れの 401 を通っていない");
      expect(!(await log()).includes("通信に失敗"), "エラーが出た");
      await page.unroute("**/mimo/token");
    });

    await check("12. 質問には、そのとき開いている画面の名前と場所が付く", async () => {
      await page.locator('.sidebar nav a[data-page="reports"]').click();
      await page.waitForFunction(() => !document.querySelector(".agent-input button")?.disabled);
      const before = turnBodies.length;
      await page.locator(".agent-input input").fill("この画面では何ができますか？");
      await page.locator(".agent-input button").click();
      await page.waitForFunction(() => !document.querySelector(".agent-input button")?.disabled);
      const sent = turnBodies.slice(before).find((b) => b.trigger?.kind === "user_message");
      expect(sent, "質問の turn が送られていない");
      expect(sent.view?.page === "日報", `画面の名前: ${JSON.stringify(sent.view)}`);
      expect(/#reports$/.test(sent.view?.path || ""), `画面の場所: ${JSON.stringify(sent.view)}`);
      await page.locator('.sidebar nav a[data-page="dashboard"]').click();
    });

    await check("5. 全部処理すると「対応事項は以上です」、カーソルを外すと 2.5 秒以内に隅へ", async () => {
      await waitLog("残り3件です", 15000);
      for (const label of ["承認する", "本人に連絡する", "リマインドを送る"]) {
        await page.waitForFunction(() => !document.querySelector(".agent-input button")?.disabled);
        if (label === "本人に連絡する") {
          await page.locator(".agent-options button", { hasText: label }).waitFor();
          const detail = await page.locator(".agent-card-detail").innerText();
          expect(detail.includes("月末までは定時での退勤をお願いします"), `送る文がカードに出ていない: ${detail}`);
        }
        await press(label);
        await sleep(300);
      }
      await page.locator(".agent-panel").hover();
      await waitLog("対応事項は以上です");
      await sleep(4500); // カーソルが乗っている間は閉じない
      expect(await panelOpen(), "カーソルが乗っているのに閉じた");
      await page.mouse.move(10, 400);
      const t0 = Date.now();
      await page.waitForFunction(() => !document.querySelector(".agent-panel.open"), null, { timeout: 2500 });
      console.log(`      （${Date.now() - t0}ms で隅へ）`);
    });

    await check("10. キャラクターが場面ごとに動き、隅では待機の動画が流れている", async () => {
      const seen = await page.evaluate(() => JSON.parse(sessionStorage.getItem("e2e:anims") || "[]"));
      // 「talk」は入れない: このテストは1文字 4ms で書くので、あいさつ・成功の動きの最中に話し終わる
      for (const a of ["greet", "think", "point", "walk", "success", "later", "notify", "all_done", "idle"]) {
        expect(seen.includes(a), `「${a}」の動きが出ていない: ${seen.join(",")}`);
      }
      await page.waitForFunction(() => document.querySelector(".agent-char")?.dataset.anim === "idle", null, { timeout: 5000 });
      await sleep(300);
      const v = await page.evaluate(() => {
        const el = document.querySelector(".agent-char video.on");
        return el && { src: el.currentSrc, paused: el.paused, ready: el.readyState, shown: getComputedStyle(el).opacity };
      });
      expect(v && v.src.endsWith("/mimo-char/b2/idle.webm") && !v.paused && v.ready >= 2 && v.shown === "1", `待機の動画: ${JSON.stringify(v)}`);
    });

    await check("13. 管理画面で AI を OpenAI に切り替えて保存でき、開き直しても残る", async () => {
      const admin = await browser.newPage({ viewport: { width: 1100, height: 900 } });
      try {
        await admin.goto(`${SERVICE}/admin/`);
        await admin.locator("#token").fill("違うトークン");
        await admin.locator("#open").click();
        await admin.locator("#message", { hasText: "トークンが違います" }).waitFor({ timeout: 5000 });
        await admin.locator("#token").fill("e2e-admin-token");
        await admin.locator("#open").click();
        await admin.locator("#settings:not([hidden])").waitFor({ timeout: 5000 });
        expect(await admin.locator('input[name="provider"][value="anthropic"]').isChecked(), "最初は Claude のはず");
        await admin.locator('input[name="provider"][value="openai"]').check();
        expect((await admin.locator('select[data-trigger="user_message"]').inputValue()) === "gpt-6.1-terra", "質問はおすすめの Terra になるはず");
        expect((await admin.locator('select[data-trigger="external_event"]').inputValue()) === "gpt-6-luna", "出来事はおすすめの Luna になるはず");
        expect((await admin.locator('select[data-trigger="login"] option').allInnerTexts()).every((t) => t.startsWith("GPT")), "OpenAI のモデルだけが選べるはず");
        await admin.locator('select[data-trigger="user_message"]').selectOption("gpt-6.2-sol");
        await admin.locator("#save").click();
        await admin.locator("#message", { hasText: "保存しました" }).waitFor({ timeout: 5000 });
        await admin.reload();
        await admin.locator("#settings:not([hidden])").waitFor({ timeout: 5000 }); // トークンはタブを閉じるまで覚えている
        expect(await admin.locator('input[name="provider"][value="openai"]').isChecked(), "開き直したら OpenAI のはず");
        expect((await admin.locator('select[data-trigger="user_message"]').inputValue()) === "gpt-6.2-sol", "質問は Sol のはず");
        expect((await admin.locator("#key-openai").innerText()).includes("未設定"), "OpenAI のキーが未設定と出るはず");
      } finally {
        await admin.close();
      }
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
      const firstMsg = () => page.locator(".agent-msg").first().textContent();
      const reading = await firstMsg();
      await page.locator('[data-sim="new_correction"]').click(); // 新しい申請は必ず新しい項目になる（残業はここまでに処理済み）
      await page.locator(".agent-newer").waitFor({ state: "visible", timeout: 15000 });
      expect((await page.locator(".agent-log").evaluate((el) => el.scrollTop)) < 5, "読んでいる位置が動いた");
      expect((await firstMsg()) === reading, "読んでいる途中で古い発言が消えた");
      await page.locator(".agent-newer").click();
      await page.locator(".agent-newer").waitFor({ state: "hidden" });
      expect(await page.locator(".agent-log").evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight < 40), "一番下へ行かない");
      // 共有の端末で前の利用者のログがタブに残っていても、次の読み込みで消える
      await page.evaluate(() => sessionStorage.setItem("mimo:log:shiftnote:other:u9", JSON.stringify([["", "前の人の発言"]])));
      await page.reload();
      await page.locator(".agent-char").click();
      await page.locator(".agent-panel.open").waitFor();
      expect((await log()).includes("確認 54"), "再読み込みでログが戻らない");
      expect((await page.evaluate(() => sessionStorage.getItem("mimo:log:shiftnote:other:u9"))) === null, "前の利用者のログが残っている");
    });

    await check("19. 管理画面で手順の一覧を見て、一言を直して使わないにでき、開き直しても残る", async () => {
      const admin = await browser.newPage({ viewport: { width: 1100, height: 900 } });
      try {
        await admin.goto(`${SERVICE}/admin/`);
        await admin.locator("#token").fill("e2e-admin-token");
        await admin.locator("#open").click();
        await admin.locator("#guides").waitFor({ timeout: 5000 });
        const row = (title) => admin.locator("#guide-list tr", { hasText: title });
        await row("打刻修正を承認する").waitFor({ timeout: 5000 });
        expect((await row("打刻修正を承認する").innerText()).includes("使用中"), "使用中と出ない");
        await row("見つからない場所の案内").locator("button").click();
        await admin.locator("#guide-detail:not([hidden])").waitFor({ timeout: 5000 });
        expect((await admin.locator("#guide-detail").innerText()).includes("ありもしない場所"), "場所の名前が出ない");
        await admin.locator("#guide-detail .guide-say").first().fill("ここを押します（直しました）");
        await admin.locator("#guide-save").click();
        await admin.locator("#message", { hasText: "保存しました" }).waitFor({ timeout: 5000 });
        await admin.locator("#guide-off").click();
        await admin.locator("#message", { hasText: "使わない" }).waitFor({ timeout: 5000 });
        await admin.reload();
        await admin.locator("#settings:not([hidden])").waitFor({ timeout: 5000 });
        await row("見つからない場所の案内").waitFor({ timeout: 5000 });
        expect((await row("見つからない場所の案内").innerText()).includes("使わない"), "使わないと出ない");
        await row("見つからない場所の案内").locator("button").click();
        await admin.locator("#guide-detail:not([hidden])").waitFor({ timeout: 5000 });
        expect((await admin.locator("#guide-detail .guide-say").first().inputValue()) === "ここを押します（直しました）", "直した一言が残っていない");
      } finally {
        await admin.close();
      }
    });

    expect(!pageErrors.length, `画面のエラー: ${pageErrors.join(" / ")}`);
  } catch (e) {
    if (process.env.E2E_SHOT) {
      await page.screenshot({ path: process.env.E2E_SHOT }).catch(() => {});
      console.error("debug:", await page.evaluate(() => ({ sendDisabled: document.querySelector(".agent-input button")?.disabled })), turns);
    }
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
