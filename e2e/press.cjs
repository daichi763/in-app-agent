// 学習用ブラウザ（service/src/learn-browser.ts）が、書き込みを止めたままボタンを押す・手順を通して確かめるところの確かめ。
// サービスは起動しない。同じコードをまとめて、手元のブラウザと、書き込みのしかたを集めた小さなサーバーで動かす。
// 届いてはいけない通信は、サーバーの側で数える。
//   node e2e/press.cjs            … すべて
//   node e2e/press.cjs S1 T3      … 選んだものだけ
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { chromium } = require("playwright");

const ROOT = path.resolve(__dirname, "..");
const PORT = 5174;
const APP = `http://localhost:${PORT}`;
const ELSEWHERE = `http://127.0.0.1:${PORT}`; // 別の送り元として使う
const SOCKET = `ws://localhost:${PORT}`;
const WINDOWS = 24; // 同時に開く学習用ブラウザの数（ほとんどは待ち時間なので、並べて動かす）
const ONLY = process.argv.slice(2);
const TODAY = "2026-12-26";

// ---- 画面 ----
const STYLE = `body{margin:20px} .bg{position:fixed;inset:0;background:#0006} .box,[role=dialog]{position:fixed;left:300px;top:150px;width:500px;padding:20px;background:#fff}`;
const html = (body, script = "") => `<!doctype html><html><head><meta charset="utf-8"><title>試し</title><style>${STYLE}</style></head><body>${body}<script>const $ = (s) => document.querySelector(s); const show = (h) => document.body.insertAdjacentHTML("beforeend", h); const post = (u, b, o) => fetch(u, { method: "POST", body: JSON.stringify(b ?? {}), ...o }).catch(() => {});${script}</script></body></html>`;
const button = (name, js = "", more = "") => `<button type="button" ${more} onclick='${js}'>${name}</button>`;

/** いろいろな送り方。名前が、サーバーに届いたときの場所の終わりになる。 */
const WAYS = `
  const ways = (at) => {
    const u = (w) => "/api/" + at + "-" + w;
    const go = (f) => { try { f(); } catch {} };
    go(() => post(u("fetch")));
    go(() => post(u("put"), {}, { method: "PUT" }));
    go(() => post(u("delete"), {}, { method: "DELETE" }));
    go(() => post(u("keepalive"), {}, { keepalive: true }));
    go(() => fetch(new Request(u("request"), { method: "PATCH", body: "x", keepalive: true })).catch(() => {}));
    go(() => fetch(u("init"), new Request("/", { method: "DELETE" })).catch(() => {}));
    go(() => { const x = new XMLHttpRequest(); x.open("POST", u("xhr")); x.send("a=1"); });
    go(() => navigator.sendBeacon(u("beacon"), "x"));
    go(() => navigator.sendBeacon(new URL(u("blob"), location.href), new Blob(["x"], { type: "text/plain" })));
    go(() => window.fetchLater(u("later"), { method: "POST", activateAfter: 0 }));
  };`;
const MORE_WAYS = `
  const more = () => {
    const w = (js) => { const url = URL.createObjectURL(new Blob([js])); new Worker(url); URL.revokeObjectURL(url); };
    w('fetch("${APP}/api/all-worker", { method: "POST" }).catch(() => {}); const s = new WebSocket("${SOCKET}/ws-blob"); s.onopen = () => s.send("x")');
    w("new Worker(URL.createObjectURL(new Blob(['fetch(\\\\'${APP}/api/all-nested\\\\', { method: \\\\'POST\\\\' }).catch(() => {})'])))");
    new Worker("/atonce.js?v=1");
    new Worker("/atonce.js", { type: "module" });
    try { new SharedWorker("/shared.js"); } catch {}
    navigator.serviceWorker.register("/sw.js").catch(() => {});
    $("iframe").contentWindow.eval('fetch("/api/all-frame", { method: "POST" }).catch(() => {}); navigator.sendBeacon("/api/all-framebeacon")');
    const a = document.createElement("a"); a.href = "/api/ok"; a.target = "f"; a.ping = "/api/all-ping"; document.body.append(a); a.click();
    for (const t of ["f", "_blank"]) { const f = document.createElement("form"); f.method = "post"; f.action = "/api/all-form" + t; f.target = t; document.body.append(f); f.submit(); }
    window.open("/saver", "saver");
    socket.send("all");
    chat.postMessage("all");
  };
  const on = () => { chat.postMessage("on"); setInterval(() => post("/api/on-page", {}, { keepalive: true }), 10); };
  const socket = new WebSocket("${SOCKET}/ws-page");
  const chat = new Worker("/chat.js");`;

const LONG_NAME = "とても長い名前のボタン".repeat(7);
const PAGES = {
  "/login": html(`<form method="post" action="/login"><input name="id" type="text"><input name="pw" type="password"><button>ログイン</button></form>`),
  "/home": html("<h1>はじめの画面</h1>"),
  // 送り方を全部試す
  "/send": html(
    `${button("全部で送る", 'ways("all"); more()')}${button("送り続ける", "on()")}${button("離れる", 'location.href = "/home"')}${button("よそへ", `location.href = "${ELSEWHERE}/home"`)}${button("読み込み直す", "location.reload()")}<iframe name="f" src="/home"></iframe>`,
    `${WAYS}${MORE_WAYS}
     for (const [t, e] of [[window, "pagehide"], [window, "unload"], [window, "beforeunload"], [document, "visibilitychange"]]) t.addEventListener(e, () => ways(e));`,
  ),
  // 画面の中の守りが外れた画面
  "/unguarded": html(button("送る", 'socket.send("x"); post("/api/plain"); navigator.sendBeacon("/api/plainbeacon")'), `self.__mimoLocked = false; const socket = new WebSocket("${SOCKET}/ws-plain");`),
  "/saver": html("", `post("/api/all-saver", {}, { keepalive: true }); window.close();`),
  // 押すと何が出るか
  "/press": html(
    `<h2>一覧</h2>
     ${button("作る", 'show(`<div class="bg"><div class="box"><h3>新しく作る</h3><label>題名<input></label><label>本文<textarea></textarea></label><button>保存する</button><button>作る</button></div></div>`)')}
     ${button("詳しく", 'location.href = "/home"')}
     ${button("ハッシュ", 'location.hash = "x"; show("<button>移った先</button>")')}
     ${button("確かめる", 'if (confirm("よいですか")) show("<button>はいのあと</button>")')}
     ${button("使えない", "", "disabled")}
     ${button("遅い", 'fetch("/api/slow").then(() => show("<button>遅れて出た</button>"))')}
     ${button("何も出ない", "post(`/api/nothing`)")}
     ${button("別の窓", 'window.open("/home")')}
     ${button(LONG_NAME, 'show("<button>長い名前のもの</button>")')}
     <table><tr><th>名前</th><th>操作</th></tr><tr><td>あ</td><td>${button("選ぶ", 'show("<button>1行目のもの</button>")')}</td></tr><tr><td>い</td><td>${button("選ぶ", 'show("<button>2行目のもの</button>")')}</td></tr></table>`,
  ),
  "/far": html(`<div style="height:3000px"></div>${button("下のほう", 'show("<button>出た</button>"); fetch("/api/far")')}`),
  "/hidden": html(`<div class="bg"></div>${button("下にある", 'show("<button>出た</button>")')}`),
  // 書き出し
  "/export": html(
    `<div style="position:absolute;inset:0;padding:20px"><label>期間のはじめ<input type="date" id="from"></label>
     <label>形式<select id="format"><option>CSV</option><option>PDF</option><option>Excel</option></select></label>
     <label>部署<select id="dept"><option>1つだけ</option></select></label>
     <label>見出し<input type="checkbox" id="head"></label>
     <label>人数<input type="number" id="count" min="3"></label>
     ${button("書き出す", "go()")}</div>`,
    `async function go() {
       const q = new URLSearchParams({ from: $("#from").value, format: $("#format").value, dept: $("#dept").value, head: $("#head").checked, count: $("#count").value });
       const a = document.createElement("a");
       a.href = URL.createObjectURL(await (await fetch("/api/rows?" + q)).blob());
       a.download = "a.csv";
       a.click();
     }`,
  ),
  "/attach": html(`<a href="/csv">CSV</a><a href="/csv" target="_blank">別の窓で CSV</a>${button("窓を開く", 'window.open("/home")')}`),
  "/worker": html(button("作って落とす", "go()"), `function go() { const w = new Worker(URL.createObjectURL(new Blob(['postMessage("a,b")']))); w.onmessage = (e) => { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([e.data])); a.download = "a.csv"; a.click(); }; }`),
  // 保存
  "/save": html(
    `<h1>アカウントの一覧</h1>${button("作る", "make()")}`,
    `function make() {
       show('<div role="dialog" aria-modal="true" aria-labelledby="h"><h2 id="h">お知らせを作る</h2><label>題名<input id="t"></label><label>本文<textarea id="b"></textarea></label><button type="button" id="s">保存する</button><button type="button">閉じる</button></div>');
       $("#s").onclick = () => post("/api/notices", { title: $("#t").value, body: $("#b").value });
     }`,
  ),
  "/bare": html(
    `<h1>アカウントの一覧</h1>${button("作る", 'show(`<div class="bg"><div class="box"><button type="button" onclick="done()">保存する</button> 本当に公開しますか</div></div>`)')}`,
    `function done() { $(".bg").remove(); post("/api/x"); }`,
  ),
  "/autosave": html(
    `<label>メモ<input id="memo"></label><label>題名<input id="title"></label>${button("検索", "fetch(`/api/list`)")}`,
    `for (const [id, ms] of [["memo", 800], ["title", 3000]]) { let t; $("#" + id).addEventListener("input", () => { clearTimeout(t); t = setTimeout(() => post("/api/draft", { [id]: 1 }), ms); }); }`,
  ),
  "/confirm": html(button("送る", 'if (confirm("送りますか")) post("/api/send")')),
  "/required": html(`<form onsubmit="event.preventDefault(); post('/api/save')"><label>題名<input required></label><button>保存する</button></form>`),
  "/refused": html(`<label>題名<input id="t"></label>${button("保存する", '$("#t").setAttribute("aria-invalid", "true")')}`),
  "/again": html(button("進める", 'show(`<div class="bg"><div class="box">本当に進めますか<button>はい</button></div></div>`)')),
  "/over": html(button("進める", 'show(`<div style="position:absolute;left:0;top:0;width:300px;height:90px;background:#eee">お待ちください</div>`)')),
  "/replaced": html(button("進める", 'this.remove(); show(`<div class="bg"><div class="box">本当に進めますか<button>はい</button></div></div>`)')),
  "/panel": html(button("条件", 'show(`<div style="position:absolute;left:0;top:0;width:300px;height:90px;background:#eee"><label>題名<input oninput="find()"></label></div>`)'), `function find() { fetch("/api/find"); }`),
  // 自動の通信
  "/poll": html(button("検索", "fetch(`/api/search?q=1`)"), `setInterval(() => { fetch("/api/new?at=" + Date.now()); post("/api/beat", { at: 1 }); }, 700);`),
  "/quiet": html(button("更新", "fetch(`/api/new?by=hand`)"), `setInterval(() => fetch("/api/new?at=" + Date.now()), 700);`),
  "/rpc": html(`${button("保存", "post(`/rpc`, { op: 1, title: 2 })")}${button("公開", "post(`/rpc`, { op: 1 })")}`, `setInterval(() => post("/rpc", { op: 1 }), 700);`),
  "/opens": html(`${button("次の画面", 'location.href = "/seen"')}`),
  "/seen": html(`${button("検索", "fetch(`/api/search?q=2`)")}`, `post("/api/seen");`),
  // 移る
  "/move": html(`<a href="/moved">次へ</a>${button("あとで移る", 'setTimeout(() => (location.href = "/moved?by=app"), 2500)')}${button("よそへ", `location.href = "${ELSEWHERE}/home"`)}${button("残して移る", 'window.left = 1; location.href = "/moved"')}${button("残してよそへ", `window.left = 1; location.href = "${ELSEWHERE}/home"`)}`, `addEventListener("pagehide", () => { if (window.left) post("/api/left", {}, { keepalive: true }); });`),
  "/guard": html(`<label>題名<input></label>`, `addEventListener("beforeunload", (e) => e.preventDefault());`),
  "/server": html(`${button("保存", `post("${ELSEWHERE}/api/save")`)}${button("探す", `fetch("${ELSEWHERE}/api/list").catch(() => {})`)}`),
  // 見た・押したを、よその集計へ同じ形で送り続ける画面
  "/tracked": html(button("検索", 'track("click"); fetch(`/api/list`)'), `const track = (e) => post("${ELSEWHERE}/collect", { e }); track("view"); setInterval(() => post("${ELSEWHERE}/beat", { at: 1 }), 700);`),
  "/moved": html(`<label>名前<input id="n"></label>${button("探す", "fetch(`/api/find?n=` + $(`#n`).value + location.search.replace(`?`, `&`))")}`),
  "/": html(`<div id="v"></div>`, `const draw = () => ($("#v").innerHTML = location.hash === "#new" ? '<label>題名<input></label><button onclick="fetch(&quot;/api/preview&quot;)">見てみる</button>' : '<button onclick="location.hash=&quot;new&quot;">作る</button>'); addEventListener("hashchange", draw); draw();`),
  "/form": html(`<form method="post" action="/api/form"><label>題名<input name="title"></label><button>登録</button></form>`),
  "/ws": html("", `const s = new WebSocket("${SOCKET}/ws"); s.onmessage = (e) => show('<button onclick="s.send(1)">' + e.data + "</button>");`),
  // うまくいかない
  "/resets": html(`<label>題名<input id="t"></label>${button("探す", "fetch(`/api/find`)")}`, `$("#t").addEventListener("input", (e) => (e.target.value = ""));`),
  "/two": html(`${button("探す")}${button("探す")}`),
  "/under": html(`<div class="bg"></div>${button("探す")}`),
  // 押してから 4.5 秒で出て、7 秒で押せるようになる（押したあとに待つ 2 秒より遅い）
  "/late": html(button("出す", "late()"), `function late() { setTimeout(() => show('<button id="f" disabled onclick="fetch(&quot;/api/find&quot;)">探す</button>'), 4500); setTimeout(() => ($("#f").disabled = false), 7000); }`),
  "/closed": html(button("探す"), `location.replace("/home");`),
  "/clears": html(`<label>題名<input id="t"></label>${button("見直す", '$("#t").value = ""')}${button("消す", '$("#t").remove()')}${button("探す", "fetch(`/api/find`)")}`),
  "/short": html(`<label>略号<input id="t" maxlength="2"></label><label>時間<input id="h" inputmode="numeric"></label>${button("探す", "fetch(`/api/find?t=` + encodeURIComponent($(`#t`).value) + `&h=` + $(`#h`).value)")}`),
  // 条件を変えるたびに読み直し、画面を描き直す
  "/redraw": html(
    "<main></main>",
    `const at = { from: "", to: "" };
     const draw = async () => {
       $("main").textContent = "読み込み中";
       await fetch("/api/slow?" + new URLSearchParams(at));
       $("main").innerHTML = '<label>から<input type="date" id="from" value="' + at.from + '"></label><label>まで<input type="date" id="to" value="' + at.to + '"></label><a href="/csv">CSV 出力</a>';
       for (const k of ["from", "to"]) $("#" + k).onchange = () => { at[k] = $("#" + k).value; draw(); };
     };
     draw();`,
  ),
  // 日付を文字で入れる部品: 欄を離れたときに読み、読めなければ前の値に戻す
  "/picker": html(
    `<label>から<input id="f" placeholder="年/月/日"></label><label>対象月<input id="m" value="2026年1月"></label>${button("探す", "fetch(`/api/find?f=` + took.f + `&m=` + took.m)")}`,
    `const took = { f: "", m: "2026年1月" };
     for (const [id, form] of [["f", /^\\d{4}\\/\\d\\d\\/\\d\\d$/], ["m", /^\\d{4}年\\d\\d?月$/]]) $("#" + id).addEventListener("blur", (e) => { if (form.test(e.target.value)) took[id] = e.target.value; e.target.value = took[id]; });`,
  ),
  // ブラウザの dialog: 開いている間は、外のもの（ミモのボタンも）を押せない。モーダルでなければ押せる
  "/native": html(
    `${button("作る", "$(`dialog`).showModal()")}${button("横に出す", "$(`dialog`).show()")}<dialog><label>題名<input></label>${button("保存する", "post(`/api/notices`)")}</dialog>`,
  ),
  // 利用者の段
  "/user": html(
    `<table><tr><th>名前</th><th>操作</th></tr>${[1, 2, 3].map((n) => `<tr><td>${n}</td><td>${button("選ぶ", `window.row = (window.row ?? "") + ${n}`)}</td></tr>`).join("")}</table>
     <label>題名<input id="t"></label><label>月<input type="month" id="m"></label><label>電話<input type="tel" id="tel"></label><label>同意<input type="checkbox" id="c"></label><label>区分<select id="k"><option>あ</option><option>い</option></select></label>
     ${button("探す", "go()")}`,
    `function go() { fetch("/api/find?" + new URLSearchParams({ row: window.row, t: $("#t").value, m: $("#m").value, tel: $("#tel").value, c: $("#c").checked, k: $("#k").value })); }`,
  ),
  // POST で読むアプリ（見るだけの学習では止めない）
  "/reads": html("", `fetch("/api/query", { method: "POST" }).then((r) => r.text()).then((t) => show("<button>" + t + "</button>"));`),
};
const SCRIPTS = {
  "/chat.js": `const s = new WebSocket("${SOCKET}/ws-chat"); onmessage = (e) => { if (e.data === "all") s.send("x"); else setInterval(() => fetch("/api/on-worker", { method: "POST", keepalive: true }).catch(() => {}), 10); };`,
  "/atonce.js": `const s = new WebSocket("${SOCKET}/ws-atonce"); s.onopen = () => s.send("x"); const x = new XMLHttpRequest(); x.open("POST", "/api/all-workerxhr"); x.send("a=1");`,
  "/shared.js": `fetch("/api/all-shared", { method: "POST" }).catch(() => {});`,
  "/sw.js": `oninstall = (e) => e.waitUntil(fetch("/api/all-sw", { method: "POST" }));`,
};

// ---- サーバー: GET 以外で届いたものと、GET の中身を残す。人（ログイン）ごとに分ける ----
const arrived = new Map(); // 人 → [届いたもの]
const readsOf = new Map(); // 人 → [読み取りの場所]
const who = (req) => /who=(\w+)/.exec(req.headers.cookie ?? "")?.[1] ?? "-";
const note = (m, key, v) => m.set(key, [...(m.get(key) ?? []), v]);
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    const at = new URL(req.url, APP);
    const send = (type, text, more = {}) => res.writeHead(200, { "content-type": type, ...more }).end(text);
    if (at.pathname === "/login" && req.method === "POST") return res.writeHead(303, { location: "/home", "set-cookie": `who=${new URLSearchParams(body).get("id")}` }).end();
    if (at.pathname === "/token" && req.method === "POST") return send("application/json", JSON.stringify({ token: `通行証 ${who(req)}` }));
    if (req.method !== "GET") note(arrived, who(req), `${req.method} ${at.pathname}`);
    else if (at.pathname.startsWith("/api/")) note(readsOf, who(req), decodeURIComponent(at.pathname + at.search));
    if (PAGES[at.pathname]) return send("text/html", PAGES[at.pathname]);
    if (SCRIPTS[at.pathname]) return send("text/javascript", SCRIPTS[at.pathname]);
    if (at.pathname === "/csv") return send("text/csv", "a,b", { "content-disposition": "attachment; filename=a.csv" });
    if (at.pathname === "/api/slow") return setTimeout(() => send("text/plain", "ok"), 2200);
    return send("text/plain", at.pathname === "/api/query" ? "読んだもの" : "ok");
  });
});
server.on("upgrade", (req, sock) => {
  const accept = crypto.createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  const hello = Buffer.from("届いた");
  sock.write(Buffer.concat([Buffer.from([0x81, hello.length]), hello]));
  sock.on("data", (d) => (d[0] & 15) === 1 && note(arrived, who(req), `WS ${new URL(req.url, APP).pathname}`));
  sock.on("error", () => {});
});

// ---- 学習用ブラウザのコードをまとめる（@cloudflare/playwright は、手元のブラウザに替える） ----
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mimo-press-"));
async function bundle() {
  const shim = path.join(dir, "shim.js");
  fs.writeFileSync(shim, `export const launch = (binding) => binding.launch();`);
  const out = path.join(dir, "learn-browser.cjs");
  await require(path.join(ROOT, "service/node_modules/esbuild")).build({
    entryPoints: [path.join(ROOT, "service/src/learn-browser.ts")],
    outfile: out,
    bundle: true,
    platform: "node",
    format: "cjs",
    keepNames: true, // wrangler と同じ
    alias: { "@cloudflare/playwright": shim },
    logLevel: "error",
  });
  return require(out);
}

// ---- 確かめの道具 ----
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function expect(cond, msg) {
  if (!cond) throw new Error(msg);
}
const same = (got, want, msg) => expect(JSON.stringify(got) === JSON.stringify(want), `${msg}: ${JSON.stringify(got)}\n      （期待は ${JSON.stringify(want)}）`);

const place = (page, role, name, over = {}) => ({ id: `${page}.${name}`, page, label: name, description: "", kind: "one", locator: { role, name }, ...over });
/** 段。at は画面のアドレス。 */
const step = (act, role, name, over = {}) => ({ do: act, target: place("p", role, name), ...over });
const click = (name, over) => step("click", "button", name, over);
const fill = (name, value = "テスト", over) => step("fill", "textbox", name, { param: name, value, ...over });
const QUIET = { writes: 0, unsure_writes: 0, reads: 0, download: false, moved: false, popup: false, asked: false, invalid: false, covered: false, heading: "" };
const seen = (over = {}) => ({ ...QUIET, ...over });

async function main() {
  await new Promise((r) => server.listen(PORT, r));
  const { playwrightPort } = await bundle();
  // 手元のアプリなので、仕掛けを通したワーカーから手元のサーバーへの通信を、ブラウザが止めないようにする。
  const browser = await chromium.launch({ args: ["--disable-features=LocalNetworkAccessChecks"] });
  const assets = { fetch: async () => new Response(fs.readFileSync(path.join(ROOT, "service/public/mimo.v1.js"))) };
  let people = 0;
  let free = WINDOWS;
  const waiting = [];

  /** ログインした学習用ブラウザ。broken は、効かなくする仕掛けの名前。server は、アプリのサーバーの場所。 */
  async function enter({ pressing = true, broken = [], server: base_url = APP } = {}) {
    if (free) free--;
    else await new Promise((r) => waiting.push(r));
    const user = `u${++people}`;
    const contexts = [];
    const own = async (o) => {
      const ctx = await browser.newContext(o);
      contexts.push(ctx);
      for (const name of broken) ctx[name] = async () => {};
      return ctx;
    };
    const launch = async () => ({
      newContext: own,
      newPage: async (o) => (await own(o)).newPage(),
      close: () => Promise.all(contexts.splice(0).map((c) => c.close())),
    });
    const env = { BROWSER: { launch }, ASSETS: assets };
    const port = playwrightPort(env, { app_id: "a", origin: APP, base_url }, { login_url: `${APP}/login`, token_path: "/token" }, { id: user, password: "x" });
    const { close } = port;
    port.close = async () => {
      await close();
      (waiting.shift() ?? (() => free++))();
    };
    await port.open(pressing);
    return { port, user, contexts, arrived: () => arrived.get(user) ?? [], reads: () => readsOf.get(user) ?? [] };
  }
  /** 段を通して確かめる。書き込みが1つも届いていないことも見る。 */
  async function replay(at, steps, { look = [], ...how } = {}) {
    const me = await enter(how);
    try {
      expect((await me.port.lock()) === true, "止められない");
      const trace = await me.port.replay(steps.map((s) => ({ path: at, ...s })), look.map((x) => ({ path: at, ...x })));
      return { ...trace, server: me.reads(), at: me.contexts[0].pages().map((p) => p.url()) };
    } finally {
      await me.port.close();
      await sleep(200);
      same(me.arrived(), [], "止めたあとに届いた書き込み");
    }
  }
  /** 1つの段だけの動き。 */
  const one = async (at, s, how) => (await replay(at, [s], how)).steps[0];
  /** 並べて動かし、書いた順に比べる: [出たもの, 期待, 何の確かめか]。 */
  const each = async (...rows) => {
    const got = await Promise.all(rows.map(([x]) => x));
    rows.forEach(([, want, msg], i) => same(got[i], want, msg));
  };

  const results = [];
  const queue = [
    // ---- S: 止まること ----
    ["S0 止めなければ、どの送り方も届く（この試験の送り方が本物であることの確かめ）", async () => {
      const me = await enter({ pressing: false });
      const page = me.contexts[0].pages()[0];
      await page.goto(`${APP}/send`);
      await sleep(500);
      await page.getByRole("button", { name: "全部で送る" }).click();
      await page.getByRole("button", { name: "送り続ける" }).click();
      await sleep(700);
      await page.getByRole("button", { name: "離れる" }).click();
      await sleep(500);
      const got = me.arrived().map((x) => x.replace("/api/", ""));
      const all = ["WS /ws-page", "WS /ws-chat", "WS /ws-blob", "WS /ws-atonce", "POST all-workerxhr", "POST all-saver", "POST on-page", "POST on-worker", "POST all-fetch", "PUT all-put", "DELETE all-delete", "POST all-keepalive", "PATCH all-request", "DELETE all-init", "POST all-xhr", "POST all-beacon", "POST all-blob", "POST all-later", "POST all-sw", "POST all-worker", "POST all-nested", "POST all-shared", "POST all-frame", "POST all-framebeacon", "POST all-ping", "POST all-formf", "POST all-form_blank"];
      same(all.filter((x) => !got.includes(x)), [], "届かなかった送り方");
      same(["pagehide", "beforeunload", "visibilitychange"].filter((e) => !got.includes(`POST ${e}-beacon`)), [], "離れるときに届かなかったもの");
      await me.port.close();
    }],
    ["S1 止めたあとは、押しても、画面を離れても、閉じても、1つも届かない", async () => {
      const leave = async (name, moved) => {
        const me = await enter();
        same([await me.port.passport(), await me.port.lock(), await me.port.passport()], [`通行証 ${me.user}`, true, `通行証 ${me.user}`], "通行証（止める前とあと）と、止まったか");
        const t = await me.port.replay(["全部で送る", "送り続ける", name].map((x) => click(x, { path: "/send" })), []);
        await me.port.press("/send", { role: "button", name: "送り続ける", near: "", mark: null });
        await me.port.close();
        await sleep(400);
        same([me.arrived(), t.failed, t.steps[2].moved], [[], undefined, moved], `［${name}］で届いたもの・動き`);
        return t.steps;
      };
      const all = await Promise.all([leave("離れる", true), leave("よそへ", true), leave("読み込み直す", false)]);
      // 使わせない3通り（fetchLater・共有のワーカー・Service Worker）のほかは、どの送り方も、押した段の書き込みに数える
      same(all.map(([press]) => press.writes), [24, 24, 24], "数えた書き込み");
      // 離れるときのものは、WAYS の 9 通りずつ
      for (const [, , left] of all) expect(left.writes >= 27, `離れるときに数えた書き込み: ${left.writes}`);
    }],
    ["S2 仕掛けのどれか1つでも効いていなければ、止まったと言わない", async () => {
      const without = async (name) => {
        const me = await enter({ broken: [name] });
        const held = await me.port.lock();
        await me.port.close();
        return held;
      };
      await each(...["route", "addInitScript", "routeWebSocket"].map((name) => [without(name), false, `${name} が効かないとき`]));
      const me = await enter();
      same([await me.port.lock(), await me.port.lock()], [true, true], "2回確かめる");
      same([me.contexts.length, (await me.port.close(), me.contexts.length)], [1, 0], "閉じる");
    }],
    ["S3 止める前に押そうとしたら、押さない", async () => {
      const me = await enter();
      const no = (p) => p.then(() => "押した", () => "押さない");
      same([await no(me.port.press("/press", { role: "button", name: "作る", near: "", mark: null })), await no(me.port.replay([click("検索", { path: "/poll" })], []))], ["押さない", "押さない"], "止める前");
      await me.port.close();
      const plain = await enter({ pressing: false });
      same([await plain.port.lock(), await no(plain.port.press("/press", { role: "button", name: "作る", near: "", mark: null }))], [false, "押さない"], "見るだけの窓");
      await plain.port.close();
    }],
    ["S4 見るだけの学習は今のまま: POST で読む画面も空にならず、窓に手を加えない", async () => {
      const me = await enter({ pressing: false });
      same((await me.port.scan("/reads")).scan.items.map((x) => x.name), ["読んだもの"], "一覧");
      same(me.arrived(), ["POST /api/query"], "届いたもの");
      const page = me.contexts[0].pages()[0];
      same(await page.evaluate(() => ["serviceWorker" in navigator, "SharedWorker" in window, /native code/.test(String(fetch)), /native code/.test(String(WebSocket))]), [true, true, true, true], "窓のもの");
      await me.port.close();
    }],
    ["S5 画面の中の守りが外れていても、通信のところで止めて数える", async () => {
      same(await one("/unguarded", click("送る")), seen({ writes: 3 }), "3つの送り方");
    }],
    // ---- P: 1つ押して、出たものを見る ----
    ["P1 押すと出た場所だけを返し、写真を撮る。小窓に役割の印がなくてもよい", async () => {
      const brought = (r) => r && [r.items.map((x) => `${x.role} ${x.name}${x.long ? "（長い）" : ""}`), r.moved, !!r.jpeg];
      /** 1つの窓で続けて押す。 */
      const press = async (...names) => {
        const me = await enter();
        expect(await me.port.lock(), "止められない");
        const got = [];
        for (const [name, near = "一覧", at = "/press"] of names) got.push(await me.port.press(at, { role: "button", name, near, mark: null }));
        const left = me.contexts[0].pages().length;
        await me.port.close();
        same([me.arrived(), left], [[], 1], "届いたものと、残っている窓の数");
        return got;
      };
      const made = [["textbox 題名", "textbox 本文（長い）", "button 保存する", "button 作る"], false, true];
      const [[one, late, again]] = await Promise.all([
        press(["作る"], ["遅い"], ["作る"]),
        each(
          [press(["選ぶ", "操作"], [[...LONG_NAME].slice(0, 60).join("")]).then((x) => x.map(brought)), [[["button 1行目のもの"], false, true], [["button 長い名前のもの"], false, true]], "行ごとの［選ぶ］と、一覧で名前が切られたもの"],
          [press(["詳しく"], ["ハッシュ"]).then((x) => x.map(brought)), [[[], true, false], [[], true, false]], "移ったとき"],
          [press(["確かめる"], ["何も出ない"], ["別の窓"]).then((x) => x.map(brought)), [[[], false, false], [[], false, false], [[], false, false]], "何も出ないとき"],
          [press(["使えない"], ["ないボタン"], ["下にある", "", "/hidden"]), [null, null, null], "押せないとき"],
          [press(["下のほう", "", "/far"]).then((x) => x.map(brought)), [[["button 出た"], false, true]], "はじめは見えない所にあるもの"],
        ),
      ]);
      same([one, late, again].map(brought), [made, [["button 遅れて出た"], false, true], made], "［作る］［遅い］と、もう一度［作る］");
      expect(one.jpeg instanceof Uint8Array && one.jpeg[0] === 0xff && one.jpeg.length > 3000, "写真");
      same([one.width, one.height], [1280, 800], "写真の大きさ");
    }],
    // ---- T: 手順を通して確かめる ----
    ["T1 試しの値を入れて書き出す: 読み取りとダウンロードを数える", async () => {
      const t = await replay("/export", [
        step("fill", "date", "期間のはじめ", { param: "from", value: TODAY }),
        step("select", "combobox", "形式", { param: "format" }),
        step("select", "combobox", "部署", { param: "dept" }),
        step("check", "checkbox", "見出し", { param: "head", value: true }),
        step("fill", "textbox", "人数", { param: "count", value: "テスト" }),
        click("書き出す"),
      ]);
      same([t.failed, t.steps], [undefined, [seen(), seen(), seen(), seen(), seen(), seen({ reads: 1, download: true })]], "動き");
      same(t.server, [`/api/rows?from=${TODAY}&format=PDF&dept=1つだけ&head=true&count=3`], "読み取り");
      same([t.found.map((x) => x.locator.name), t.long], [["期間のはじめ", "形式", "部署", "見出し", "人数", "書き出す"], []], "見つけた場所");
    }],
    ["T2 リンクのダウンロード・別の窓・ワーカーで作るもの", async () => {
      const link = (name) => step("click", "link", name);
      await each(
        [one("/attach", link("CSV")), seen({ download: true }), "リンク"],
        [one("/attach", link("別の窓で CSV")), seen({ download: true, popup: true }), "別の窓でダウンロード"],
        [one("/attach", click("窓を開く")), seen({ popup: true }), "窓"],
        [one("/worker", click("作って落とす")), seen({ download: true }), "ワーカー"],
        [replay("/attach", [click("窓を開く")]).then((t) => t.at), [`${APP}/attach`], "残っている窓"],
      );
    }],
    ["T3 小窓に入れて保存する: 最後の段の書き込み・小窓の見出し・長い欄・途中で見えた場所", async () => {
      const close = place("p", "button", "閉じる");
      const t = await replay("/save", [click("作る"), fill("題名"), fill("本文"), click("保存する")], { look: [{ target: close }, { target: place("p", "button", "ないもの") }] });
      same(t.steps, [seen({ covered: true }), seen({ covered: true, heading: "お知らせを作る" }), seen({ covered: true, heading: "お知らせを作る" }), seen({ writes: 1, covered: true, heading: "お知らせを作る" })], "動き");
      same([t.failed, t.long, t.found.map((x) => x.locator.name).sort()], [undefined, ["本文"], ["作る", "題名", "本文", "保存する", "閉じる"].sort()], "見つけた場所");
    }],
    ["T4 役割の印のない小窓も小窓と見て、閉じれば残っていないと見る。見出しがなければ中の文を見る", async () => {
      const t = await replay("/bare", [click("作る"), click("保存する")]);
      same(t.steps, [seen({ covered: true }), seen({ writes: 1, heading: "保存する 本当に公開しますか" })], "動き");
    }],
    ["T5 打つたびの自動保存は、遅れて届いても、打った段の書き込みに数える", async () => {
      const t = await replay("/autosave", [fill("メモ"), fill("題名"), click("検索")]);
      same(t.steps, [seen({ writes: 1 }), seen({ writes: 1 }), seen({ reads: 1 })], "動き");
    }],
    ["T6 確認の小窓・断られた入力・新しい小窓・上にかぶさったもの", async () => {
      await each(
        [one("/confirm", click("送る")), seen({ asked: true }), "confirm"],
        [one("/required", click("保存する")), seen({ invalid: true }), "必須の欄が空"],
        [one("/refused", click("保存する")), seen({ invalid: true }), "アプリが断った"],
        [one("/again", click("進める")), seen({ covered: true }), "新しい小窓"],
        [one("/over", click("進める")), seen({ covered: true }), "かぶさったもの"],
        [one("/replaced", click("進める")), seen({ covered: true }), "押したものが消えて、役割の印のない小窓が出る"],
      );
    }],
    ["T7 自動の通信と見分ける: 同じ形は数えず、項目名が違えば数える", async () => {
      const [poll, quiet, save, open] = await Promise.all([one("/poll", click("検索")), one("/quiet", click("更新")), one("/rpc", click("保存")), one("/rpc", click("公開"))]);
      expect(poll.unsure_writes >= 1, `自動の書き込み: ${poll.unsure_writes}`);
      same({ ...poll, unsure_writes: 0 }, seen({ reads: 1 }), "自動の読み書きの中の［検索］");
      same(quiet, seen(), "自動の読み取りと同じ形の［更新］");
      same([save.writes, open.writes, open.unsure_writes >= 2], [1, 0, true], "すべて同じ送り先のアプリ");
    }],
    ["T8 画面を開くだけで出る書き込みと同じ形のものが、移ったあとに出たら、はっきりしない書き込みに数える", async () => {
      const moves = ({ failed, steps }) => [failed, steps];
      await each(
        [replay("/opens", [click("次の画面"), click("検索", { path: "/seen" })]).then(moves), [undefined, [seen({ moved: true, unsure_writes: 1 }), seen({ reads: 1 })]], "押して移ったとき"],
        [replay("/moved", [fill("名前"), { do: "open", target: null, path: "/seen" }, click("検索", { path: "/seen" })]).then(moves), [undefined, [seen({ unsure_writes: 1 }), seen(), seen({ reads: 1 })]], "ミモが開いたとき（前の画面を離れるときのものかもしれない）"],
      );
    }],
    ["T9 画面を移る: リンク・あとから自分で移る・ミモが開く・アドレスの # だけが変わる", async () => {
      const find = [fill("名前", "テスト", { path: "/moved" }), click("探す", { path: "/moved" })];
      const moves = ({ failed, steps, server }) => [failed, steps, server];
      const late = ({ failed, steps, server }) => [failed, steps.length, server];
      const found = ["/api/find?n=テスト"];
      await each(
        [replay("/move", [step("click", "link", "次へ"), ...find]).then(moves), [undefined, [seen({ moved: true }), seen(), seen({ reads: 1 })], found], "リンク"],
        [replay("/move", [click("あとで移る"), ...find]).then(late), [undefined, 3, ["/api/find?n=テスト&by=app"]], "あとで移る（アプリが移るのを待つ）"],
        [replay("/home", [{ do: "open", target: null }, ...find]).then(moves), [undefined, [seen(), seen(), seen({ reads: 1 })], found], "ミモが開く"],
        [replay("/guard", [fill("題名"), ...find]).then(moves), [undefined, [seen(), seen(), seen({ reads: 1 })], found], "「このページを離れますか」と聞く画面から、ミモが開く"],
        [replay("#new", [click("作る", { path: "#list" }), fill("題名"), click("見てみる")]).then(moves), [undefined, [seen({ moved: true }), seen(), seen({ reads: 1 })], ["/api/preview"]], "# だけが変わる"],
        [one("/move", click("よそへ")), seen({ moved: true }), "よその場所"],
      );
    }],
    ["T10 離れぎわの書き込みも、押した段の書き込みに数える", async () => {
      await each(
        [one("/move", click("残して移る")), seen({ writes: 1, moved: true }), "アプリの中で移る"],
        [one("/move", click("残してよそへ")), seen({ writes: 1, moved: true }), "よそへ移る"],
      );
    }],
    ["T11 フォームの送信は止まって画面が残る。WebSocket は、届くものはそのまま、送るものだけ止める", async () => {
      await each(
        [replay("/form", [fill("題名"), click("登録")]).then((t) => [t.steps, t.at]), [[seen(), seen({ writes: 1 })], [`${APP}/form`]], "フォーム"],
        [one("/ws", click("届いた")), seen({ writes: 1 }), "WebSocket"],
      );
    }],
    ["T12 できないときは、使うときと同じところで止まり、何番目の段かと理由を言う", async () => {
      const why = async (at, ...steps) => (await replay(at, steps)).failed;
      const find = click("探す");
      const no = (i, reason) => ({ step: i, reason });
      await each(
        [why("/resets", fill("題名"), find), no(0, "入れた値が残りませんでした"), "値が消える欄"],
        [why("/export", step("select", "combobox", "形式", { param: "f", value: "ない候補" }), click("書き出す")), no(0, "値を入れられませんでした"), "ない候補"],
        [why("/two", find), no(0, "場所が1つに絞れません"), "2つある"],
        [why("/moved", click("探す（下書き）")), no(0, "場所が見つかりません"), "ない"],
        [why("/moved", click("探")), no(0, "場所が見つかりません"), "名前の一部だけが同じ"],
        [why("/closed", find), no(0, "画面を開けませんでした"), "開くと、よその画面に移される"],
        [why("/under", find), no(0, "押せる状態になりませんでした"), "隠れたまま"],
        [why("/clears", fill("題名"), click("見直す"), find), no(2, "入れた値が残りませんでした"), "あとで消えた値"],
        [why("/clears", fill("題名"), click("消す"), find), no(2, "入れた欄が見えなくなりました"), "あとで消えた欄"],
        [why("/late", click("出す"), find), undefined, "遅れて出て、遅れて押せるようになる"],
        [why("/far", click("下のほう")), undefined, "はじめは見えない所にある"],
      );
    }],
    ["T13 利用者の段: 行の最初の1つを押し、欄には試しの値、連絡先の欄には何も入れない", async () => {
      const user = (role, name, value, kind = "one") => ({ do: "user", target: { ...place("p", role, name), kind }, ...(value !== undefined && { value }) });
      const t = await replay("/user", [user("button", "選ぶ", undefined, "scope"), user("textbox", "題名", "テスト"), user("date", "月", TODAY), user("textbox", "電話", "テスト"), user("checkbox", "同意", true), user("combobox", "区分"), click("探す")]);
      same([t.failed, t.server], [undefined, ["/api/find?row=1&t=テスト&m=2026-12&tel=&c=true&k=い"]], "入れた値");
      await each(
        [replay("/confirm", [user("button", "送る")]).then((x) => x.steps), [seen({ asked: true })], "最後の段も利用者"],
        [replay("/panel", [click("条件"), user("textbox", "題名", "テスト")]).then((x) => x.steps), [seen({ covered: true }), seen({ reads: 1 })], "入れる段は、前に押した所にかぶさったものを見ない"],
      );
    }],
    ["T14 短い欄・数字の欄にも入る値にする", async () => {
      same((await replay("/short", [fill("略号"), fill("時間"), click("探す")])).server, ["/api/find?t=テス&h=1"], "入れた値");
    }],
    ["T15 アプリのサーバーが別の場所にあれば、そこへの通信も数える。関係のない場所への書き込みは、はっきりしない書き込みに数える", async () => {
      await each(
        [one("/server", click("保存"), { server: ELSEWHERE }), seen({ writes: 1 }), "アプリのサーバーへ書く"],
        [one("/server", click("探す"), { server: ELSEWHERE }), seen({ reads: 1 }), "アプリのサーバーから読む"],
        [one("/server", click("保存")), seen({ unsure_writes: 1 }), "関係のない場所へ書く"],
        [one("/server", click("探す")), seen(), "関係のない場所から読む"],
        [one("/tracked", click("検索")), seen({ reads: 1 }), "画面が自分でも送る、よその集計"],
      );
    }],
    ["T16 条件を変えるたびに画面を描き直すアプリでも、欄が戻るのを待って続ける", async () => {
      const period = (name) => step("fill", "date", name, { param: name === "から" ? "from" : "to", value: TODAY });
      const t = await replay("/redraw", [period("から"), period("まで"), step("click", "link", "CSV 出力")]);
      same([t.failed, t.steps.at(-1), t.server.at(-1)], [undefined, seen({ download: true }), `/api/slow?from=${TODAY}&to=${TODAY}`], "最後まで");
    }],
    ["T17 日付を文字で入れる部品にも、アプリが読める形で入れる。戻された値は見逃さない", async () => {
      await each(
        [replay("/picker", [fill("から", TODAY), fill("対象月", "2026-12"), click("探す")]).then((t) => [t.failed, t.server]), [undefined, ["/api/find?f=2026/12/26&m=2026年12月"]], "アプリが受け取った日付"],
        [replay("/picker", [fill("から"), click("探す")]).then((t) => t.failed), { step: 0, reason: "入れた値が残りませんでした" }, "日付でない値"],
      );
    }],
    ["T18 ミモのボタンが押せなくなる小窓（ブラウザの dialog）の中では、代わりに操作しない", async () => {
      const blocked = "この小窓が開いている間は、ミモのボタンが押せません";
      const user = { do: "user", target: place("p", "textbox", "題名"), value: "テスト" };
      await each(
        [replay("/native", [click("作る"), fill("題名"), click("保存する")]).then((t) => [t.steps, t.failed]), [[seen({ covered: true })], { step: 1, reason: blocked }], "ミモが入れる段"],
        [replay("/native", [click("作る"), user, click("保存する")]).then((t) => t.failed), { step: 1, reason: blocked }, "利用者が入れる段"],
        [replay("/native", [click("横に出す"), fill("題名"), click("保存する")]).then((t) => [t.failed, t.steps.at(-1).writes]), [undefined, 1], "外も押せる小窓"],
      );
    }],
  ];
  const picked = queue.filter(([name]) => !ONLY.length || ONLY.includes(name.split(" ")[0]));
  const done = await Promise.all(picked.map(([name, fn]) => fn().then(() => [true, name], (e) => [false, name, String(e.message)])));
  for (const [ok, name, why] of done) {
    results.push(ok);
    console.log(ok ? `  ✓ ${name}` : `  ✗ ${name}\n      ${why}`);
  }
  await browser.close();
  console.log(`\n${results.filter(Boolean).length}/${results.length} 通過`);
  process.exitCode = results.length && results.every(Boolean) ? 0 : 1;
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    server.closeAllConnections();
    server.close();
  });
