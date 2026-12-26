// 学習用ブラウザの、すべての画面とワーカーの中で、アプリのプログラムより先に動かす（write-trap.ts が入れる）。
// 書き込みを止めたあとは、プログラムからの書き込みを1つも送らない。代わりに、仕掛けだけが知る場所（tell）を読みに行き、
// 何を送ろうとしたかを伝える。通信の途中で止めるだけでは、画面を離れる・閉じる・ワーカーが終わる瞬間のものが、
// 止める前に届いてしまうことがあるため。プログラムからは、どちらも通信の失敗に見える。
// 外の変数を使わない1つの関数（scan-page.js と同じ）。

/** @param {{ tell: string, free: string[], kept: string, worker: string, locked: boolean }} o free: 止めたあとも送ってよい場所。kept: 残しておくときの名前の初め。worker: ワーカーのプログラムの印 */
export function writeGuard(o) {
  const send = self.fetch;
  const locked = () => o.locked || self.__mimoLocked === true;
  const absolute = (url) => new URL(url, self.document ? document.baseURI : location.href).href;
  const stops = (method, url) => locked() && !/^(GET|HEAD|OPTIONS)$/i.test(method) && !o.free.includes(url.split(/[?#]/)[0]);
  /** 項目名を見分けるための文字。ファイルなど、文字でないものは null。 */
  const textOf = (b) => {
    if (typeof b === "string") return b;
    if (b instanceof URLSearchParams) return String(b);
    return b instanceof FormData ? String(new URLSearchParams([...b.keys()].map((k) => [k, "1"]))) : null;
  };
  // 伝える道は2つ: 仕掛けの場所を読みに行くことと、同じアプリの画面が読めるところに残すこと。
  // 離れる・閉じる瞬間の画面からは、読みに行っても間に合わない。両方で伝わったものは、仕掛けが id で1つに数える。
  const newId = () => `${Date.now()}.${Math.random()}`;
  const text = (r) => JSON.stringify({ ...r, body: r.body && r.body.slice(0, 20000) });
  const keep = (r) => {
    try {
      localStorage.setItem(o.kept + r.id, text(r)); // ワーカーにはない
    } catch {}
    return r;
  };
  const address = (r) => `${o.tell}?${encodeURIComponent(text(r))}`;

  const guarded = async (input, init) => {
    const r = new Request(input, init);
    if (!stops(r.method, r.url)) return send(new Request(r, { keepalive: false }));
    const wrote = keep({ id: newId(), method: r.method, url: r.url, body: textOf(init?.body) });
    return send(address({ ...wrote, body: wrote.body ?? (r.body && (await r.text())) }));
  };
  self.fetch = guarded;
  if (self.Navigator) {
    Navigator.prototype.sendBeacon = function (url, body) {
      guarded(url, { method: "POST", body, mode: "no-cors", credentials: "include" }).catch(() => {});
      return true;
    };
  }
  const opened = new WeakMap();
  const { open, send: sendXhr } = XMLHttpRequest.prototype;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    open.call(this, method, url, ...rest);
    opened.set(this, { method: String(method), url: absolute(url), rest });
  };
  XMLHttpRequest.prototype.send = function (body) {
    const at = opened.get(this);
    if (!at || !stops(at.method, at.url)) return sendXhr.call(this, body);
    open.call(this, "GET", address(keep({ id: newId(), method: at.method, url: at.url, body: textOf(body) })), ...at.rest);
    sendXhr.call(this);
  };
  const { send: sendSocket } = WebSocket.prototype;
  WebSocket.prototype.send = function (body) {
    if (!locked()) return sendSocket.call(this, body);
    send(address(keep({ id: newId(), method: "WS", url: this.url, body: textOf(body) }))).catch(() => {});
  };

  // ワーカーの中にも同じものを入れる。アドレスのあるものは仕掛けが、画面の中で作ったものはここで、先頭に足す。
  if (self.Worker) {
    const blobs = new Map();
    const make = URL.createObjectURL;
    URL.createObjectURL = (x) => {
      const url = make(x);
      if (x instanceof Blob) blobs.set(url, x);
      return url;
    };
    const withGuard = (url) => {
      const at = new URL(absolute(url));
      if (/^https?:$/.test(at.protocol)) {
        at.search += `${at.search ? "&" : "?"}${o.worker}`;
        return at.href;
      }
      const first = `{ const __name = (f) => f; (${writeGuard})(${JSON.stringify({ ...o, locked: locked() })}); }\n`;
      return make(new Blob([first, blobs.get(at.href) ?? `importScripts(${JSON.stringify(at.href)})`], { type: "text/javascript" }));
    };
    self.Worker = class Worker extends self.Worker {
      constructor(url, options) {
        super(withGuard(url), options);
      }
    };
  }
  // ここを通らない送り方は、使わせない。
  for (const k of ["fetchLater", "SharedWorker", "WebSocketStream", "WebTransport", "RTCPeerConnection", "webkitRTCPeerConnection"]) delete self[k];
}
