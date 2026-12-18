// 運営者の「アカウント」の通しの確認。ミモのサービス（wrangler dev, 8788）だけを起動し、
// サービスとして署名付き API で会社名と購入を送ってから、管理画面で一覧・詳細・付与・上限のエラーをなぞる。
// AI は使わないので費用はかからない。
//   node e2e/accounts.cjs
const { spawn, execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { chromium } = require("playwright");

const ROOT = path.resolve(__dirname, "..");
const SERVICE = "http://localhost:8788";
const SECRET = "dev-shiftnote-secret";
const TOKEN = "e2e-admin-token";
const TENANT = "e2e-co";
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
  const persist = fs.mkdtempSync(path.join(os.tmpdir(), "mimo-accounts-"));
  const env = { ...process.env, WRANGLER_SEND_METRICS: "false" };
  const svc = path.join(ROOT, "service");
  const wrangler = path.join(svc, "node_modules/.bin/wrangler");
  execFileSync(wrangler, ["d1", "migrations", "apply", "DB", "--local", "--persist-to", persist], { cwd: svc, env, stdio: "ignore" });
  execFileSync(wrangler, ["d1", "execute", "DB", "--local", "--persist-to", persist, "--file", "scripts/seed-dev.sql"], { cwd: svc, env, stdio: "ignore" });
  start(
    "service",
    wrangler,
    ["dev", "--port", "8788", "--persist-to", persist, "--var", "AGENT_MODE:rules", "--var", `APP_SECRET_SHIFTNOTE:${SECRET}`, "--var", `ADMIN_TOKEN:${TOKEN}`],
    { cwd: svc, env },
  );
  await waitFor(`${SERVICE}/v1/health`);
}

/** サービス（shiftnote）として署名して呼ぶ。署名は「時刻.メソッド.パス.本文」の HMAC-SHA256。 */
async function asService(method, p, body) {
  const text = body === undefined ? "" : JSON.stringify(body);
  const ts = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac("sha256", SECRET).update(`${ts}.${method}.${p}.${text}`).digest("hex");
  const r = await fetch(`${SERVICE}${p}`, { method, body: body === undefined ? undefined : text, headers: { "X-Mimo-App": "shiftnote", "X-Mimo-Timestamp": String(ts), "X-Mimo-Signature": sig } });
  if (!r.ok) throw new Error(`${method} ${p} → ${r.status} ${await r.text()}`);
  return r.json();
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
  const admin = await browser.newPage({ viewport: { width: 1100, height: 1000 } });
  const row = () => admin.locator("#accounts-list tbody tr", { hasText: "テスト商事" });
  try {
    await check("サービスから会社名と購入 300 を送れる", async () => {
      await asService("PATCH", `/v1/accounts/${TENANT}`, { name: "テスト商事", allowance: 3000 });
      const r = await asService("POST", `/v1/accounts/${TENANT}/credits`, { kind: "purchase", credits: 300, ref_id: "pi_e2e_1" });
      expect(r.account.purchased === 300, `購入残高: ${r.account.purchased}`);
    });
    await check("管理画面の一覧に会社が出て、購入残高が 300", async () => {
      await admin.goto(`${SERVICE}/admin/`);
      await admin.locator("#token").fill(TOKEN);
      await admin.locator("#open").click();
      await row().waitFor({ timeout: 10000 });
      const cells = await row().locator("td").allInnerTexts();
      expect(cells[4] === "300", `列: ${cells.join(" | ")}`);
      expect(cells[7] === "利用中", `状態: ${cells[7]}`);
    });
    await check("詳細を開いて付与 200（理由：おわび）を記録すると、残高 500・記録の先頭が付与", async () => {
      await row().locator("button").click();
      await admin.locator("#account-title", { hasText: "テスト商事" }).waitFor({ timeout: 5000 });
      await admin.locator("#account-grant [name=credits]").fill("200");
      await admin.locator("#account-grant [name=note]").fill("おわび");
      await admin.locator("#account-grant button[type=submit]").click();
      await admin.locator("#message", { hasText: "記録しました" }).waitFor({ timeout: 5000 });
      const first = await admin.locator("#account-entries tbody tr").first().locator("td").allInnerTexts();
      expect(first[1] === "付与" && first[2] === "200" && first[4] === "おわび", `記録: ${first.join(" | ")}`);
      const cells = await row().locator("td").allInnerTexts();
      expect(cells[4] === "500", `一覧の購入残高: ${cells[4]}`);
    });
    await check("天井（20000）を超える上限はエラーになる", async () => {
      await admin.locator("#account-limits [name=cap]").fill("30000");
      await admin.locator("#account-limits button[type=submit]").click();
      await admin.locator("#message.error", { hasText: "上限は天井（20000）以下にしてください。" }).waitFor({ timeout: 5000 });
    });
    await check("天井だけ変えても、会社ごとの込み分（3000）は残る", async () => {
      await admin.locator("#account-limits [name=cap]").fill(""); // 前の確認で入れた 30000 を戻す
      const shown = await admin.locator("#account-limits [name=allowance]").inputValue();
      expect(shown === "3000", `込み分の欄: ${shown}`);
      await admin.locator("#account-limits [name=cap_max]").fill("25000");
      await admin.locator("#account-limits button[type=submit]").click();
      await admin.locator("#message", { hasText: "保存しました" }).waitFor({ timeout: 5000 });
      const r = await asService("GET", `/v1/accounts/${TENANT}`);
      expect(r.allowance === 3000, `込み分: ${r.allowance}`);
    });
  } catch (e) {
    if (process.env.E2E_SHOT) await admin.screenshot({ path: process.env.E2E_SHOT, fullPage: true }).catch(() => {});
    if (process.env.E2E_LOG) fs.writeFileSync(process.env.E2E_LOG, procs.map(({ name, log }) => `--- ${name}\n${log.join("")}`).join("\n"));
  } finally {
    await browser.close();
    stopAll();
  }
  const failed = results.filter(([ok]) => !ok).length;
  const total = 5;
  console.log(`\n${results.length - failed}/${total} 通過`);
  process.exit(failed || results.length < total ? 1 : 0);
}
main().catch((e) => {
  console.error(e);
  stopAll();
  process.exit(1);
});
