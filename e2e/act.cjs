// 代わりに操作するときの部品（mimo.v1.js の <mimo-act> と、locateTarget の完全一致）の確かめ。
// サーバーは使わず、小さな HTML をブラウザに入れて試す。
//   node e2e/act.cjs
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
  }
}
function expect(cond, msg) {
  if (!cond) throw new Error(msg);
}
const same = (got, want, msg) => expect(JSON.stringify(got) === JSON.stringify(want), `${msg}: ${JSON.stringify(got)}（期待は ${JSON.stringify(want)}）`);

/** The two parts between the markers: together they must run on their own. */
function snippet(name) {
  const m = SRC.match(new RegExp(`// <${name}>\\n([\\s\\S]*?)// </${name}>`));
  if (!m) throw new Error(`mimo.v1.js に // <${name}> … // </${name}> がない`);
  return m[1];
}

async function main() {
  const code = snippet("mimo-locate") + "\n" + snippet("mimo-act");
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  const load = async (html) => {
    await page.setContent(`<!doctype html><html><body>${html}</body></html>`);
    await page.addScriptTag({ content: code });
    // $("#x") の代わり。イベントの数も数える。
    await page.evaluate(() => {
      window.q = (s) => document.querySelector(s);
      window.seen = [];
      for (const t of ["input", "change", "click"]) document.addEventListener(t, (e) => seen.push(`${t}:${e.target.id}`));
    });
  };
  const exact = async (html, target) => {
    await load(html);
    return page.evaluate((t) => locateTarget(t, document, true).map((el) => el.id), target);
  };
  const one = (locator, id = "t1") => ({ id, kind: "one", locator });

  try {
    await check("A1 名前が完全に同じものだけを見つける。目印でも名前を比べ、CSS は使わない", async () => {
      const two = `<button id="a">保存する</button><button id="b">保存する（下書き）</button>`;
      same(await exact(`<button id="b">保存する（下書き）</button>`, one({ role: "button", name: "保存する" })), [], "含むだけのものが1つ");
      same(await exact(two, one({ role: "button", name: "保存する" })), ["a"], "ちょうど同じ");
      same(await exact(`<button id="a"> 保存\n する </button>`, one({ role: "button", name: "保存 する" })), ["a"], "空白をならす");
      same(await exact(`<button id="a">保存する</button><button id="b">保存する</button>`, one({ role: "button", name: "保存する" })), [], "2つある");
      same(await exact(`<button id="a" data-mimo-target="t1">削除する</button>`, one({ role: "button", name: "保存する" })), [], "目印の名前が違う");
      same(await exact(`<button id="a" data-mimo-target="t1">削除する</button><button id="b">保存する</button>`, one({ role: "button", name: "保存する" })), [], "目印の名前が違えば、ほかの同じ名前にも移らない");
      same(await exact(`<a id="a" href="#" data-mimo-target="t1">保存する</a>`, one({ role: "button", name: "保存する" })), [], "目印の役割が違う");
      same(await exact(`<button id="a" data-mimo-target="t1">保存する</button><button id="b">保存する</button>`, one({ role: "button", name: "保存する" })), ["a"], "目印と名前が合う");
      same(await exact(`<button id="a" class="save">保存する</button>`, one({ css: ".save" })), [], "CSS だけ");
      same(await exact(`<button id="a" data-mimo-target="t1">保存する</button>`, one({ mark: "t1" })), [], "目印だけで名前がない");
      same(await exact(`<button id="a" class="save">保存</button>`, one({ role: "button", name: "保存する", css: ".save" })), [], "名前が違えば CSS に移らない");
      const near = `<h2>お知らせ</h2><div><button id="a">保存する</button></div><h2>設定</h2><div><button id="b">保存する</button></div>`;
      same(await exact(near, one({ role: "button", name: "保存する", near: "設定" })), ["b"], "手がかりで1つに絞れる");
    });

    await check("A2 隠れている・使えないものは押せない。ミモ自身の部品は数えない", async () => {
      await load(`<button id="a">保存する</button><div id="cover" style="position:fixed;inset:0"></div>
        <button id="off" disabled>x</button><fieldset disabled><button id="set">x</button></fieldset><div aria-disabled="true"><button id="aria">x</button></div>`);
      same(await page.evaluate(() => pressable(q("#a"))), false, "膜の下");
      await page.evaluate(() => (q("#cover").className = "agent-layer"));
      same(await page.evaluate(() => pressable(q("#a"))), true, "ミモの膜だけ");
      await page.evaluate(() => q("#cover").remove());
      same(await page.evaluate(() => ["#a", "#off", "#set", "#aria"].map((s) => pressable(q(s)))), [true, false, false, false], "膜なし");
      same(await page.evaluate(() => { const b = q("#a"); b.remove(); return pressable(b); }), false, "画面から外れた");
      await load(`<button id="in"><span style="display:block">中の文字</span></button><label><input type="checkbox" id="c" style="opacity:0"><i style="position:relative;left:-16px;background:#ccc">□</i></label>
        <div style="margin-top:3000px"><button id="far">x</button></div><div inert><button id="inert">x</button></div>`);
      same(await page.evaluate(() => ["#in", "#c", "#far", "#inert"].map((s) => pressable(q(s)))), [true, true, false, false], "中身・label・画面の外・inert");
    });

    await check("A3 文字を入れると input と change が1回ずつ出て、React のような欄にも届く", async () => {
      await load(`<input id="t" value="前"><textarea id="m"></textarea>`);
      same(await page.evaluate(() => [putValue(q("#t"), "fill", "年末年始"), hasValue(q("#t"), "fill", "年末年始"), seen]), [true, true, ["input:t", "change:t"]], "入れた");
      same(await page.evaluate(() => [putValue(q("#m"), "fill", "1行目\r\n2行目"), hasValue(q("#m"), "fill", "1行目\r\n2行目"), hasValue(q("#m"), "fill", "1行目")]), [true, true, false], "複数行");
      // React は、要素に付けた value の入れ口で「自分が入れた値」を覚え、同じ値の input は知らせとして扱わない。
      await load(`<input id="r">`);
      await page.evaluate(() => {
        const el = q("#r");
        const native = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
        let tracked = "";
        window.state = "";
        Object.defineProperty(el, "value", { configurable: true, get: () => native.get.call(el), set: (v) => { tracked = v; native.set.call(el, v); } });
        el.addEventListener("input", () => {
          const now = native.get.call(el);
          if (now !== tracked) { tracked = now; window.state = now; } else native.set.call(el, window.state);
        });
      });
      same(await page.evaluate(() => [putValue(q("#r"), "fill", "休業"), window.state, hasValue(q("#r"), "fill", "休業")]), [true, "休業", true], "React のような欄");
    });

    await check("A4 日付と月の欄に入る。日付でない値は残らない", async () => {
      await load(`<input id="d" type="date"><input id="m" type="month">`);
      same(await page.evaluate(() => [putValue(q("#d"), "fill", "2026-11-01"), hasValue(q("#d"), "fill", "2026-11-01"), q("#d").value]), [true, true, "2026-11-01"], "日付");
      same(await page.evaluate(() => [putValue(q("#m"), "fill", "2026-11"), hasValue(q("#m"), "fill", "2026-11")]), [true, true], "月");
      same(await page.evaluate(() => { putValue(q("#d"), "fill", "あ"); return hasValue(q("#d"), "fill", "あ"); }), false, "日付でない値");
    });

    await check("A5 候補は、空白と全角半角をならして完全に同じものがちょうど1つのときだけ選ぶ", async () => {
      const opts = (...o) => `<select id="s"><option value="">選んでください</option>${o.join("")}</select>`;
      const pick = (v) => page.evaluate((x) => [putValue(q("#s"), "select", x), hasValue(q("#s"), "select", x), q("#s").value, seen.length], v);
      await load(opts(`<option value="1">Ａ店　本館</option>`, `<option value="2">A店 別館</option>`));
      same(await pick("A店本館"), [true, true, "1", 2], "ならして同じ");
      await load(opts(`<option value="1">本館</option>`, `<option value="2">本 館</option>`));
      same(await pick("本館"), [false, false, "", 0], "2つある");
      await load(opts(`<option value="1">本館</option>`));
      same(await pick("別館"), [false, false, "", 0], "候補にない");
      same(await pick("館"), [false, false, "", 0], "含むだけ");
      await load(opts(`<option value="1" disabled>本館</option>`));
      same(await pick("本館"), [false, false, "", 0], "選べない候補");
      await load(`<div id="s" role="combobox">本館</div>`);
      same(await page.evaluate(() => putValue(q("#s"), "select", "本館")), false, "select でない部品");
    });

    await check("A6 入れてはいけない欄・入りきらない値では何も変えない", async () => {
      await load(`<input id="max" maxlength="5" value="前"><input id="tel" type="tel" value="前"><input id="ro" readonly value="前"><input id="off" disabled value="前">
        <input id="auto" autocomplete="shipping street-address" value="前"><input id="pw" type="password"><input id="mail" type="email"><input id="file" type="file"><input id="cc" autocomplete="cc-number"><input id="ok" autocomplete="off" value="前"><div id="rich" role="textbox" contenteditable>前</div>`);
      same(await page.evaluate(() => putValue(q("#max"), "fill", "123456")), false, "長すぎる");
      for (const s of ["#tel", "#ro", "#off", "#auto", "#rich"]) same(await page.evaluate((x) => putValue(q(x), "fill", "新"), s), false, s);
      same(await page.evaluate(() => ["#max", "#tel", "#ro", "#off", "#auto"].map((s) => q(s).value)), ["前", "前", "前", "前", "前"], "値");
      same(await page.evaluate(() => seen.length), 0, "知らせ");
      same(await page.evaluate(() => ["#tel", "#auto", "#pw", "#mail", "#file", "#cc", "#ok", "#max"].map((s) => isPrivateField(q(s)))), [true, true, true, true, true, true, false, false], "利用者が入れる欄");
      same(await page.evaluate(() => putValue(q("#ok"), "fill", "新")), true, "ふつうの欄");
    });

    await check("A7 印は、いまと違うときだけ押す", async () => {
      await load(`<input type="checkbox" id="c"><div role="checkbox" aria-checked="false" id="d" onclick="this.setAttribute('aria-checked', this.getAttribute('aria-checked') !== 'true')">x</div>`);
      same(await page.evaluate(() => [putValue(q("#c"), "check", false), seen.length, hasValue(q("#c"), "check", false)]), [true, 0, true], "同じなら押さない");
      same(await page.evaluate(() => [putValue(q("#c"), "check", true), q("#c").checked, hasValue(q("#c"), "check", true)]), [true, true, true], "付ける");
      same(await page.evaluate(() => [putValue(q("#d"), "check", true), hasValue(q("#d"), "check", true)]), [true, true], "role=checkbox");
    });

    await check("A8 日付を文字で入れる欄には、その欄の書き方で入れて、欄を離れる", async () => {
      const typed = async (attrs, v) => {
        await load(`<input id="t" ${attrs}>`);
        return page.evaluate((x) => [putValue(q("#t"), "fill", x), q("#t").value, hasValue(q("#t"), "fill", x)], v);
      };
      // 書き方は、いまの値か、例の文から見る
      for (const [attrs, v, want] of [
        [`placeholder="年/月/日"`, "2026-11-01", "2026/11/01"],
        [`value="2026/12/20"`, "2026-11-01", "2026/11/01"],
        [`placeholder="例: ２０２６．１２．１"`, "2026-11-01", "2026.11.01"],
        [`placeholder="yyyy年mm月dd日"`, "2026-11-01", "2026年11月01日"],
        [`value="2026年1月"`, "2026-11", "2026年11月"],
        [`placeholder="YYYY-MM-DD"`, "2026-11-01", "2026-11-01"],
        [`placeholder="例: 山田"`, "2026-11-01", "2026-11-01"],
        [`placeholder="年/月/日"`, "11月の予定", "11月の予定"],
      ]) same(await typed(attrs, v), [true, want, true], `${attrs} に「${v}」`);
      same(await typed(`value="2026年1月1日" maxlength="10"`, "2026-11-01"), [false, "2026年1月1日", false], "入りきらない書き方");
      await load(`<input id="t" type="search" placeholder="年/月/日"><textarea id="m" placeholder="年/月/日"></textarea>`);
      same(await page.evaluate(() => ["#t", "#m"].map((s) => (putValue(q(s), "fill", "2026-11-01"), q(s).value))), ["2026-11-01", "2026-11-01"], "日付の欄にならない欄");
      // 同じ日付かどうかは、書き方ではなく数で見る
      await load(`<input id="t">`);
      same(await page.evaluate(() => ["2026/11/1", "2026年11月1日（日）", "2026/11/01 (Sun)", "11/01/2026", "2026/11/02", "2026/11", "2026/11/01 12:00", ""].map((v) => ((q("#t").value = v), hasValue(q("#t"), "fill", "2026-11-01")))), [true, true, true, false, false, false, false, false], "日付");
      same(await page.evaluate(() => ["2026/11", "2026年11月", "2026/11/01"].map((v) => ((q("#t").value = v), hasValue(q("#t"), "fill", "2026-11")))), [true, true, false], "月");

      // 知らせの順。選ぶだけの欄と印では、離れたことにしない
      await load(`<input id="t"><textarea id="m"></textarea><select id="s"><option>あ</option><option>い</option></select>`);
      await page.evaluate(() => { seen.length = 0; for (const t of ["blur", "focusout"]) document.addEventListener(t, (e) => seen.push(`${t}:${e.target.id}:${e.bubbles}`), true); });
      same(await page.evaluate(() => { putValue(q("#t"), "fill", "a"); putValue(q("#m"), "fill", "b"); putValue(q("#s"), "select", "い"); return seen; }),
        ["input:t", "change:t", "blur:t:false", "focusout:t:true", "input:m", "change:m", "blur:m:false", "focusout:m:true", "input:s", "change:s"], "知らせ");

      // 行き先は、部品の外で、小窓の中（部品は「離れた」と見て値を読み、小窓は「外へ出た」と見て閉じない）
      await load(`<div role="dialog" id="box"><span id="part"><input id="in"><button>暦</button></span></div><input id="out">`);
      await page.evaluate(() => { window.left = []; for (const t of ["blur", "focusout"]) document.addEventListener(t, (e) => left.push([q("#part").contains(e.relatedTarget), q("#box").contains(e.relatedTarget), e.relatedTarget?.id ?? null]), true); });
      same(await page.evaluate(() => { putValue(q("#in"), "fill", "a"); putValue(q("#out"), "fill", "b"); return left; }), [[false, true, "box"], [false, true, "box"], [false, false, null], [false, false, null]], "行き先（部品の中か・小窓の中か）");

      // 欄を離れたときに読み、読めなければ前の値に戻す部品（flatpickr など）
      await load(`<input id="p" placeholder="年/月/日" value="2026/12/20">`);
      await page.evaluate(() => {
        window.taken = "2026/12/20";
        q("#p").addEventListener("blur", () => { if (/^\d{4}\/\d\d\/\d\d$/.test(q("#p").value)) taken = q("#p").value; q("#p").value = taken; });
      });
      same(await page.evaluate(() => [putValue(q("#p"), "fill", "2026-11-01"), taken, hasValue(q("#p"), "fill", "2026-11-01")]), [true, "2026/11/01", true], "読める日付");
      same(await page.evaluate(() => [putValue(q("#p"), "fill", "テスト"), taken, hasValue(q("#p"), "fill", "テスト")]), [true, "2026/11/01", false], "読めない文字");
    });
  } finally {
    await browser.close();
  }
  const failed = results.filter(([ok]) => !ok).length;
  console.log(`\n${results.length - failed}/${results.length} 通過`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => {
  console.error(`FAIL: ${e.message}`);
  process.exit(1);
});
