// 押せる場所の一覧（service/src/scan-page.js の scanPage）の確かめ。サーバーは使わず、小さな HTML をブラウザに入れて試す。
// 一覧の項目を、利用時の見つけ方（mimo.v1.js の locateTarget）に渡して同じものが見つかることも確かめる。
//   node e2e/scan.cjs
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");

const SCAN = fs.readFileSync(path.resolve(__dirname, "../service/src/scan-page.js"), "utf8").replace(/^export /m, "");
const LOCATE = fs.readFileSync(path.resolve(__dirname, "../service/public/mimo.v1.js"), "utf8").match(/\/\/ <mimo-locate>\n([\s\S]*?)\/\/ <\/mimo-locate>/)[1];

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push([true, name]);
    console.log(`  ✓ ${name}`);
  } catch (e) {
    results.push([false, name]);
    console.log(`  ✗ ${name}\n      ${String(e.message).split("\n")[0]}`);
  }
}
function expect(cond, msg) {
  if (!cond) throw new Error(msg);
}

const PAGE = `
<h1>勤怠</h1>
<h2>打刻修正の申請</h2>
<table>
  <tr><th>名前</th><th>日付</th><th>操作</th></tr>
  <tr><td><a href="#e1">山田 太郎</a></td><td>12/16</td><td><button>承認</button></td></tr>
  <tr><td><a href="#e2">佐藤 花子</a></td><td>12/16</td><td><button>承認</button></td></tr>
  <tr><td>鈴木 一郎</td><td>12/15</td><td><button>承認</button></td></tr>
</table>
<h2>従業員</h2>
<label>名前<input value="山田"></label>
<label>期間のはじめ<input type="date" value="2026-12-03"></label>
<label>連絡の本文<textarea>ひみつの下書き</textarea></label>
<button data-mimo-target="x">書き出す</button>
<button style="display:none">隠れたボタン</button>
<div class="agent-layer"><button>ミモのボタン</button></div>
<a href="#help">ヘルプ</a>`;

async function main() {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  await page.setContent(`<!doctype html><html><head><title>勤怠 | テスト</title></head><body>${PAGE}</body></html>`);
  await page.addScriptTag({ content: SCAN + "\n" + LOCATE });
  const scan = await page.evaluate(() => scanPage());
  const text = JSON.stringify(scan);
  const find = (f) => scan.items.filter(f);
  try {
    await check("行ごとの［承認］3つは、列の見出しを手がかりに1件にまとまる", async () => {
      const a = find((i) => i.name === "承認");
      expect(a.length === 1, `got ${JSON.stringify(a)}`);
      expect(a[0].role === "button" && a[0].near === "操作" && a[0].count === 3, `got ${JSON.stringify(a[0])}`);
      expect(a[0].box.w > 0 && a[0].box.h > 0, "box");
    });
    await check("入力欄はラベルが名前で、値は出ない", async () => {
      const t = find((i) => i.role === "textbox");
      expect(t.length === 2 && t[0].name === "名前" && t[0].near === "従業員", `got ${JSON.stringify(t)}`);
      expect(!text.includes("山田"), "入力欄の値か、行のリンクの文字が出ている");
    });
    await check("日付の欄は役割 date で出て、値は出ない", async () => {
      const d = find((i) => i.role === "date");
      expect(d.length === 1 && d[0].name === "期間のはじめ" && d[0].count === 1, `got ${JSON.stringify(d)}`);
      expect(!text.includes("2026-12-03"), "日付の値が出ている");
    });
    await check("複数行の欄にだけ long が付き、中身は出ない", async () => {
      expect(JSON.stringify(scan.items.filter((i) => "long" in i).map((i) => [i.role, i.name, i.long])) === '[["textbox","連絡の本文",true]]', text);
      expect(!text.includes("ひみつ"), "欄の中身が出ている");
    });
    await check("表のセルの文字と行のリンクは出ない", async () => {
      for (const s of ["山田 太郎", "佐藤 花子", "鈴木 一郎", "12/16"]) expect(!text.includes(s), `「${s}」が出ている`);
    });
    await check("目印を拾う", async () => {
      const x = find((i) => i.name === "書き出す");
      expect(x.length === 1 && x[0].mark === "x", `got ${JSON.stringify(x)}`);
    });
    await check("見えないものとミモの部品は出ない。表の外のリンクは出る", async () => {
      expect(!text.includes("隠れたボタン") && !text.includes("ミモのボタン"), text);
      expect(find((i) => i.role === "link" && i.name === "ヘルプ").length === 1, "ヘルプのリンクがない");
      expect(scan.title === "勤怠 | テスト", scan.title);
    });
    await check("一覧の各項目を見つけ方に渡すと、count 個が見つかる", async () => {
      for (const item of scan.items) {
        const n = await page.evaluate(
          (i) => locateTarget({ kind: "scope", locator: i.mark ? { mark: i.mark } : { role: i.role, name: i.name, ...(i.near ? { near: i.near } : {}) } }).length,
          item,
        );
        expect(n === item.count, `${item.role} ${item.name}: ${n} 個（一覧は ${item.count}）`);
      }
    });
    await check("150件で止まり、名前は60文字まで", async () => {
      const many = Array.from({ length: 200 }, (_, i) => `<button>ボタン${i}${"あ".repeat(70)}</button>`).join("");
      await page.setContent(`<!doctype html><html><body>${many}</body></html>`);
      await page.addScriptTag({ content: SCAN });
      const s = await page.evaluate(() => scanPage());
      expect(s.items.length === 150, `got ${s.items.length}`);
      expect(s.items.every((i) => [...i.name].length <= 60), "長い名前");
    });
  } finally {
    await browser.close();
  }
  const failed = results.filter(([ok]) => !ok).length;
  console.log(`\n${results.length - failed}/${results.length} 通過`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
