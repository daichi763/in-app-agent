// 場所の見つけ方（mimo.v1.js の locateTarget）の確かめ。サーバーは使わず、小さな HTML をブラウザに入れて試す。
//   node e2e/locate.cjs
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");

const SRC = fs.readFileSync(path.resolve(__dirname, "../service/public/mimo.v1.js"), "utf8");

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

/** The part between the two markers: it must run on its own. */
function snippet() {
  const m = SRC.match(/\/\/ <mimo-locate>\n([\s\S]*?)\/\/ <\/mimo-locate>/);
  if (!m) throw new Error("mimo.v1.js に // <mimo-locate> … // </mimo-locate> がない");
  return m[1];
}

async function main() {
  const code = snippet();
  const browser = await chromium.launch();
  const page = await browser.newPage();
  /** Puts the HTML on the page and returns, for the target, the ids (data-t) of what was found. */
  const find = async (html, target) => {
    await page.setContent(`<!doctype html><html><body>${html}</body></html>`);
    await page.addScriptTag({ content: code });
    return page.evaluate((t) => locateTarget(t).map((el) => el.getAttribute("data-t")), target);
  };
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const one = (locator, id = "t1") => ({ id, kind: "one", locator });
  const scope = (locator, id = "t1") => ({ id, kind: "scope", locator });

  try {
    await check("目印が最優先", async () => {
      const got = await find(`<button data-t="a">承認</button><button data-t="b" data-mimo-target="t1">承認</button>`, one({ role: "button", name: "承認" }));
      expect(same(got, ["b"]), `got ${JSON.stringify(got)}`);
      const mark = await find(`<button data-t="a">承認</button><button data-t="b" data-mimo-target="approve-btn">承認</button>`, one({ mark: "approve-btn", role: "button", name: "承認" }));
      expect(same(mark, ["b"]), `mark: got ${JSON.stringify(mark)}`);
    });

    await check("名前がちょうど同じものを先に選ぶ", async () => {
      const got = await find(`<button data-t="a">承認済み一覧</button><button data-t="b"> 承認 </button>`, one({ role: "button", name: "承認" }));
      expect(same(got, ["b"]), `got ${JSON.stringify(got)}`);
      const contains = await find(`<button data-t="a">承認済み一覧</button><a data-t="b" href="#">承認</a>`, one({ role: "button", name: "承認" }));
      expect(same(contains, ["a"]), `含むもの: got ${JSON.stringify(contains)}`);
    });

    const tables = `
      <p class="page-note">打刻修正の申請</p>
      <table><tr><th>名前</th><th>操作</th></tr>
        <tr><td>佐藤</td><td><button data-t="a">承認</button></td></tr>
        <tr><td>鈴木</td><td><button data-t="b">承認</button></td></tr></table>
      <h2>有給の申請</h2>
      <table><tr><th>名前</th><th>操作</th></tr>
        <tr><td>田中</td><td><button data-t="c">承認</button></td></tr>
        <tr><td>中村</td><td><button data-t="d">承認</button></td></tr></table>`;
    await check("手がかりで表を絞る（範囲は2つ、一つだけなら決めつけない）", async () => {
      const got = await find(tables, scope({ role: "button", name: "承認", near: "打刻修正" }));
      expect(same(got, ["a", "b"]), `scope: got ${JSON.stringify(got)}`);
      const none = await find(tables, one({ role: "button", name: "承認", near: "打刻修正" }));
      expect(same(none, []), `one: got ${JSON.stringify(none)}`);
      const col = await find(`<table><tr><th>名前</th><th>打刻修正</th><th>有給</th></tr><tr><td>佐藤</td><td><button data-t="a">承認</button></td><td><button data-t="b">承認</button></td></tr></table>`, scope({ role: "button", name: "承認", near: "打刻修正" }));
      expect(same(col, ["a"]), `列の見出し: got ${JSON.stringify(col)}`);
    });

    await check("入力欄を名前で見つける（aria-label・label for・包む label・placeholder）", async () => {
      const aria = await find(`<input data-t="a" type="search" aria-label="従業員を検索"><input data-t="b" type="text" aria-label="店舗を検索">`, one({ role: "textbox", name: "従業員を検索" }));
      expect(same(aria, ["a"]), `aria-label: got ${JSON.stringify(aria)}`);
      const label = await find(`<label for="q">従業員を検索</label><input id="q" data-t="a"><label>メモ<textarea data-t="b"></textarea></label>`, one({ role: "textbox", name: "従業員を検索" }));
      expect(same(label, ["a"]), `label for: got ${JSON.stringify(label)}`);
      const wrap = await find(`<label for="q">従業員を検索</label><input id="q" data-t="a"><label>メモ<textarea data-t="b"></textarea></label>`, one({ role: "textbox", name: "メモ" }));
      expect(same(wrap, ["b"]), `包む label: got ${JSON.stringify(wrap)}`);
      const ph = await find(`<input data-t="a" placeholder="名前で探す"><span id="l">店舗</span><input data-t="b" aria-labelledby="l">`, one({ role: "textbox", name: "店舗" }));
      expect(same(ph, ["b"]), `aria-labelledby: got ${JSON.stringify(ph)}`);
      const ph2 = await find(`<input data-t="a" placeholder="名前で探す"><input data-t="b" placeholder="店舗">`, one({ role: "textbox", name: "名前で探す" }));
      expect(same(ph2, ["a"]), `placeholder: got ${JSON.stringify(ph2)}`);
    });

    await check("日付と月の欄を名前で見つける", async () => {
      const html = `<label>期間のはじめ<input type="date" data-t="a"></label><label>期間のおわり<input type="date" data-t="b"></label><label>対象の月<input type="month" data-t="c"></label><label>期間のはじめ<input data-t="d"></label>`;
      const got = await find(html, one({ role: "date", name: "期間のはじめ" }));
      expect(same(got, ["a"]), `date: got ${JSON.stringify(got)}`);
      const month = await find(html, one({ role: "date", name: "対象の月" }));
      expect(same(month, ["c"]), `month: got ${JSON.stringify(month)}`);
    });

    await check("CSS で見つける（役割と名前がない場所）", async () => {
      const got = await find(`<div id="view"><p class="page-note">打刻修正の申請</p><table data-t="a"><tr><td>x</td></tr></table></div><div><h2>有給</h2><table data-t="b"><tr><td>y</td></tr></table></div>`, one({ css: "table", near: "打刻修正" }));
      expect(same(got, ["a"]), `got ${JSON.stringify(got)}`);
      const plain = await find(`<div class="chart" data-t="a" style="height:10px"></div>`, one({ css: ".chart" }));
      expect(same(plain, ["a"]), `near なし: got ${JSON.stringify(plain)}`);
    });

    await check("見えないものとミモ自身の部品は数えない", async () => {
      const hidden = await find(`<button data-t="a" style="display:none">承認</button><button data-t="b">承認</button>`, one({ role: "button", name: "承認" }));
      expect(same(hidden, ["b"]), `display:none: got ${JSON.stringify(hidden)}`);
      const invisible = await find(`<div style="visibility:hidden"><button data-t="a">承認</button></div><button data-t="b">承認</button>`, one({ role: "button", name: "承認" }));
      expect(same(invisible, ["b"]), `visibility:hidden: got ${JSON.stringify(invisible)}`);
      const layer = await find(`<div class="agent-layer"><button data-t="a">承認</button></div><button data-t="b">承認</button>`, one({ role: "button", name: "承認" }));
      expect(same(layer, ["b"]), `.agent-layer: got ${JSON.stringify(layer)}`);
      const marked = await find(`<button data-t="a" data-mimo-target="t1" style="display:none">承認</button><button data-t="b">承認</button>`, one({ role: "button", name: "承認" }));
      expect(same(marked, ["b"]), `隠れた目印は次の段へ: got ${JSON.stringify(marked)}`);
    });

    await check("当てはまるものがなければ空", async () => {
      const got = await find(`<button data-t="a">却下</button>`, scope({ role: "button", name: "承認" }));
      expect(same(got, []), `got ${JSON.stringify(got)}`);
      const two = await find(`<button data-t="a">承認</button><button data-t="b">承認</button>`, one({ role: "button", name: "承認" }));
      expect(same(two, []), `一つに絞れない one: got ${JSON.stringify(two)}`);
    });
  } finally {
    await browser.close();
  }
}

main()
  .then(() => {
    console.log(`\n場所の見つけ方: ${results.length} 件すべて通りました`);
  })
  .catch((e) => {
    console.error(`\nFAIL: ${e.message}`);
    process.exit(1);
  });
