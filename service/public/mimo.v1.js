// ミモの画面部品。アプリの画面に次の1行を入れるだけで動く。
//   <script src="https://<service>/mimo.v1.js" data-app="shiftnote" data-token-url="/mimo/token" async></script>
// アプリとは window のイベント2つだけでつながる:
//   mimo:navigate-request（detail: { page }）… 画面を移してほしい
//   mimo:state-changed … データが変わったので画面を読み直してほしい
// 表示中の画面の名前は <body data-mimo-page="…"> から読む。
(() => {
  const script = document.currentScript;
  if (!script || window.__mimo) return;
  window.__mimo = true;

  const cfg = script.dataset;
  const SERVICE = (cfg.service || new URL(script.src).origin).replace(/\/$/, "");
  const TOKEN_URL = cfg.tokenUrl || "/mimo/token";
  const SIZE = 56;
  const MARGIN = 28;
  const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const css = document.createElement("link");
  css.rel = "stylesheet";
  css.href = `${SERVICE}/mimo.v1.css`;
  document.head.append(css);

  // ---------- 通行証 ----------
  let passport = null; // { token, exp, margin }
  let fetching = null;
  // Renewed once half its life is gone (at least 60 s before the end), so a turn that runs
  // long inside the service still carries a valid passport to the app.
  async function freshToken(force = false) {
    if (!force && passport && passport.exp - passport.margin > Date.now() / 1000) return passport.token;
    fetching ??= fetch(TOKEN_URL, { method: "POST", credentials: "same-origin" })
      .then((r) => {
        if (!r.ok) throw new Error(`token ${r.status}`);
        return r.json();
      })
      .then((p) => (passport = { ...p, margin: Math.max(60, (p.exp - Date.now() / 1000) / 2) }))
      .finally(() => (fetching = null));
    return (await fetching).token;
  }

  /** Calls the service with the passport; on 401 fetches a new one and retries once. */
  async function api(path, body) {
    const send = async (force) =>
      fetch(`${SERVICE}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { Authorization: `Bearer ${await freshToken(force)}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const res = await send(false);
    if (res.status !== 401) return res;
    return send(true);
  }

  /** app:tenant:user from the passport (read only, for keys; the service checks it). */
  function whoAmI() {
    try {
      const p = JSON.parse(atob(passport.token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
      return `${p.app_id}:${p.tenant_id}:${p.user_id}`;
    } catch {
      return cfg.app || "";
    }
  }

  const pageName = () => (document.body.dataset.mimoPage || document.title).slice(0, 100);
  const signal = (name, detail) => window.dispatchEvent(new CustomEvent(name, { detail }));

  // ---------- 状態 ----------
  const ui = buildDom();
  if (cfg.accent) ui.layer.style.setProperty("--agent-accent", cfg.accent);
  let mode = "home"; // home | active
  let busy = false;
  let queue = []; // 未処理の提案カード
  let batch = { total: 0, done: 0 };
  let snoozedUntil = 0;
  let closeTimer = null;
  let leaving = false; // 「後で」を押してから隅に戻るまでの間
  let currentMsg = null;

  // ---------- 位置と移動 ----------
  const homePos = () => ({ x: innerWidth - SIZE - MARGIN, y: innerHeight - SIZE - MARGIN });
  const activePos = () => ({ x: innerWidth - SIZE - MARGIN, y: 84 });
  let pos = homePos();
  place(pos, false);

  function place(p, animate = true) {
    const dx = p.x - pos.x;
    const dy = p.y - pos.y;
    pos = p;
    ui.char.style.setProperty("--x", `${p.x}px`);
    ui.char.style.setProperty("--y", `${p.y}px`);
    if (animate && !reduceMotion && (dx || dy)) {
      ui.char.style.setProperty("--tilt", `${Math.max(-8, Math.min(8, dx / 40))}deg`);
      ui.char.style.setProperty("--look", `${Math.sign(dx) * 2}px`);
      ui.char.classList.add("moving");
      setTimeout(() => ui.char.classList.remove("moving"), 1050);
    }
    ui.panel.style.right = `${MARGIN + SIZE + 14}px`;
    ui.panel.style.top = `${activePos().y - 4}px`;
    ui.peek.style.right = `${MARGIN + SIZE + 10}px`;
    ui.peek.style.bottom = `${MARGIN + 16}px`;
  }
  addEventListener("resize", () => place(mode === "active" ? activePos() : homePos(), false));

  function activate() {
    clearTimeout(closeTimer);
    leaving = false;
    hidePeek();
    if (mode === "active") return Promise.resolve();
    mode = "active";
    place(activePos());
    return new Promise((r) =>
      setTimeout(() => {
        ui.panel.classList.add("open");
        r();
      }, reduceMotion ? 0 : 900),
    );
  }

  function goHome() {
    clearTimeout(closeTimer);
    leaving = false;
    mode = "home";
    ui.panel.classList.remove("open");
    setTimeout(() => place(homePos()), 200);
    updateBadge();
  }

  function scheduleClose(ms = 4000) {
    if (leaving) return; // すでに「後で」で戻る途中
    clearTimeout(closeTimer);
    closeTimer = setTimeout(() => {
      // 新しい提案が来た・応答中なら閉じない（その流れが次の閉じ方を決める）
      if (mode !== "active" || queue.length || busy) return;
      // 入力中・カーソルを乗せている間は待ち、離れたら閉じる
      if (ui.panel.matches(":hover") || document.activeElement === ui.input) return scheduleClose(1500);
      goHome();
    }, ms);
  }

  // ---------- 表示 ----------
  function addMsg(text, cls = "") {
    const el = document.createElement("div");
    el.className = `agent-msg ${cls}`;
    el.textContent = text;
    ui.log.append(el);
    ui.log.scrollTop = ui.log.scrollHeight;
    return el;
  }

  function showTyping(label = "") {
    hideTyping();
    ui.typing = document.createElement("div");
    ui.typing.className = "agent-typing";
    ui.typing.innerHTML = "<i></i><i></i><i></i>";
    if (label) ui.typing.append(` ${label}`);
    ui.log.append(ui.typing);
    ui.log.scrollTop = ui.log.scrollHeight;
  }
  function hideTyping() {
    ui.typing?.remove();
    ui.typing = null;
  }

  function showPeek(text) {
    ui.peek.textContent = text;
    ui.peek.classList.add("show");
  }
  function hidePeek() {
    ui.peek.classList.remove("show");
  }

  function updateBadge() {
    ui.badge.textContent = queue.length;
    ui.badge.classList.toggle("show", mode === "home" && queue.length > 0);
  }

  function renderProgress() {
    ui.progress.textContent = queue.length && batch.total > 1 ? `${Math.min(batch.done + 1, batch.total)} / ${batch.total}` : "";
  }

  function renderCard() {
    ui.cardSlot.innerHTML = "";
    renderProgress();
    updateBadge();
    const p = queue[0];
    if (!p) return;
    const card = document.createElement("div");
    card.className = "agent-card";
    card.dataset.priority = p.priority;
    const title = document.createElement("div");
    title.className = "agent-card-title";
    title.textContent = p.title;
    const summary = document.createElement("div");
    summary.className = "agent-card-summary";
    summary.textContent = p.summary;
    const opts = document.createElement("div");
    opts.className = "agent-options";
    p.options.forEach((o, i) => {
      const b = document.createElement("button");
      b.textContent = o.label;
      if (i === 0) b.className = "primary";
      b.addEventListener("click", () => choose(p, o, opts));
      opts.append(b);
    });
    const details = p.options.filter((o) => o.detail).map((o) => {
      const d = document.createElement("div");
      d.className = "agent-card-detail";
      d.textContent = `${o.label}：「${o.detail}」`;
      return d;
    });
    card.append(title, summary, ...details, opts);
    ui.cardSlot.append(card);
  }

  function budgetNotice(level, upgradeUrl) {
    const el = addMsg(`今月のAI利用枠の${level}%に達しました。`, "notice");
    if (upgradeUrl) {
      const a = document.createElement("a");
      a.href = upgradeUrl;
      a.target = "_blank";
      a.rel = "noopener";
      a.textContent = "利用枠を増やす";
      el.append(a);
    }
  }

  // 急ぐものから並べる。いま画面に出ているカードは、押し間違いを防ぐため差し替えない。
  const RANK = { high: 0, normal: 1, low: 2 };
  function enqueue(cards, keepCurrent) {
    const known = new Set(queue.map((q) => q.id));
    const fresh = cards.filter((c) => !known.has(c.id));
    const showing = keepCurrent && queue.length ? queue.slice(0, 1) : [];
    const rest = [...queue.slice(showing.length), ...fresh];
    rest.sort((a, b) => (RANK[a.priority] ?? 1) - (RANK[b.priority] ?? 1)); // 安定ソートなので同じ急ぎ度は届いた順
    queue = [...showing, ...rest];
    return fresh.length;
  }

  // ---------- 操作 ----------
  async function choose(p, o, opts) {
    const buttons = opts.querySelectorAll("button");
    buttons.forEach((b) => (b.disabled = true));
    const enable = () => buttons.forEach((b) => (b.disabled = false));
    let res;
    try {
      const r = await api("/v1/choose", { proposalId: p.id, optionId: o.id });
      res = await r.json();
      if (r.status === 404 || r.status === 409) {
        // もう処理済み（別のタブなど）。カードを下げる。
        addMsg(res.message ?? "この提案はすでに処理済みです。", "notice");
        queue = queue.filter((q) => q.id !== p.id);
        renderCard();
        return;
      }
      if (!r.ok) throw new Error(`choose ${r.status}`);
    } catch {
      addMsg("通信に失敗しました。少し待ってからもう一度お試しください。", "notice");
      enable();
      return;
    }

    if (res.kind === "navigate") {
      signal("mimo:navigate-request", { page: res.page });
      addMsg(`${pageName()}画面を開きました。確認できたら、こちらで続きを選んでください。`);
      enable();
      return;
    }
    // 結果は必ず言葉で残す。✓ は成功したときだけ。
    addMsg(res.ok ? `✓ ${res.message}` : res.message, res.ok ? "result" : "result fail");
    if (res.open) {
      // 処理できなかった。カードは残し、もう一度押せるようにする。
      enable();
      return;
    }
    queue = queue.filter((q) => q.id !== p.id);
    batch.done++;
    renderCard();
    signal("mimo:state-changed");
    turn({ kind: "action_result", proposalTitle: res.proposalTitle, optionLabel: res.optionLabel, result: res.message, ok: res.ok });
  }

  // サービスの SSE を読みながら表示する
  async function readSse(body, onEvent) {
    const reader = body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buf += value;
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const chunk = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (chunk.startsWith("data: ")) await onEvent(JSON.parse(chunk.slice(6)));
      }
    }
  }

  async function turn(trigger, { quietUnlessContent = false } = {}) {
    busy = true;
    ui.send.disabled = true;
    ui.char.classList.add("thinking");
    currentMsg = null;
    let opened = mode === "active";
    const ensureOpen = async () => {
      if (opened) return;
      opened = true;
      if (Date.now() < snoozedUntil) return; // 「後で」直後は隅で小さく知らせるだけ
      await activate();
    };
    if (!quietUnlessContent) {
      await ensureOpen();
      showTyping();
    }
    let peekText = "";

    try {
      const res = await api("/v1/turn", { trigger });
      if (!res.ok || !res.body) throw new Error(`turn ${res.status}`);
      await readSse(res.body, async (e) => {
        if (e.type === "mode") ui.mode.textContent = e.mode === "live" ? "AI" : "簡易";
        if (e.type === "status" && mode === "active") showTyping(e.text);
        if (e.type === "text") {
          await ensureOpen();
          hideTyping();
          ui.char.classList.remove("thinking");
          ui.char.classList.add("talking");
          if (!currentMsg) currentMsg = addMsg("");
          currentMsg.textContent += e.text;
          peekText += e.text;
          if (mode === "home") showPeek(peekText);
          ui.log.scrollTop = ui.log.scrollHeight;
        }
        if (e.type === "proposals") {
          const wasShowing = mode === "active";
          await ensureOpen();
          if (!queue.length) batch = { total: 0, done: 0 };
          batch.total += enqueue(e.proposals, wasShowing);
          currentMsg = null;
          renderCard();
        }
        if (e.type === "notice" || e.type === "error") addMsg(e.text, "notice");
        if (e.type === "budget") budgetNotice(e.level, e.upgradeUrl);
      });
    } catch {
      addMsg("通信に失敗しました。少し待ってからもう一度お試しください。", "notice");
    } finally {
      hideTyping();
      busy = false;
      ui.send.disabled = false;
      ui.char.classList.remove("thinking", "talking");
      updateBadge();
      // 片付いたら隅へ戻る
      if (mode === "active" && !queue.length && trigger.kind !== "user_message") scheduleClose(trigger.kind === "action_result" ? 3500 : 6000);
      if (mode === "home" && peekText) setTimeout(hidePeek, 7000);
    }
  }

  function notifyEvent(text) {
    if (busy) return void setTimeout(() => notifyEvent(text), 1500);
    turn({ kind: "external_event", text }, { quietUnlessContent: true });
  }

  // 会社の出来事を受け取る。通行証の期限でサービスが閉じたらすぐ、エラーなら 3 秒後につなぎ直す。
  async function listen() {
    for (;;) {
      let clean = false;
      try {
        const res = await api("/v1/stream");
        if (res.ok && res.body) {
          await readSse(res.body, (e) => {
            if (e.type === "external_event") notifyEvent(e.text);
          });
          clean = true;
        }
      } catch {
        // つなぎ直す
      }
      await sleep(clean ? 0 : 3000);
    }
  }

  function later() {
    // 連打しても、案内は1回だけ
    if (mode !== "active" || leaving) return;
    leaving = true;
    clearTimeout(closeTimer);
    snoozedUntil = Date.now() + 2 * 60 * 1000;
    const n = queue.length;
    addMsg(n ? `では後ほど。残り${n}件は、右下の私を押せばいつでも再開できます。` : "では後ほど。必要なときは右下の私を押してください。");
    closeTimer = setTimeout(goHome, 1300); // この間にキャラクターを押せば取り消される
  }

  // ---------- 入力 ----------
  ui.later.addEventListener("click", later);
  addEventListener("keydown", (e) => {
    if (e.key === "Escape" && mode === "active") later();
  });
  const resume = async () => {
    snoozedUntil = 0;
    if (mode === "active") return void activate(); // 「後で」で戻る途中なら取り消す
    await activate();
    if (!queue.length) addMsg("何かお手伝いしましょうか？ 使い方やデータのことなど、何でも聞いてください。");
    renderCard();
    ui.input.focus({ preventScroll: true });
  };
  ui.char.addEventListener("click", resume);
  ui.peek.addEventListener("click", resume);
  ui.form.addEventListener("submit", (e) => {
    e.preventDefault();
    const text = ui.input.value.trim();
    if (!text || busy) return;
    ui.input.value = "";
    addMsg(text, "user");
    turn({ kind: "user_message", text });
  });

  // ---------- 起動 ----------
  async function start() {
    try {
      // 再読み込みの前に出ていたカードを戻す
      const r = await api("/v1/state");
      if (r.ok) {
        const s = await r.json();
        enqueue(s.openProposals ?? [], false);
        batch = { total: queue.length, done: 0 };
        updateBadge();
      }
    } catch {
      // 次のきっかけで取り戻す
    }
    // A reload or the next page of a multi-page app is not a new login: greet once per tab and user.
    const key = `mimo:greeted:${whoAmI()}`;
    if (sessionStorage.getItem(key)) {
      if (queue.length) renderCard();
    } else {
      sessionStorage.setItem(key, "1");
      setTimeout(() => turn({ kind: "login", page: pageName() }), 700);
    }
    listen();
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true });
  else start();

  function buildDom() {
    const layer = document.createElement("div");
    layer.className = "agent-layer";
    layer.innerHTML = `
      <div class="agent-panel" role="dialog" aria-label="アシスタント">
        <div class="agent-head">
          <span class="agent-name">ミモ</span><span class="agent-mode"></span>
          <span class="agent-progress"></span>
          <button class="agent-later" type="button">後で</button>
        </div>
        <div class="agent-log" aria-live="polite"></div>
        <div class="agent-card-slot"></div>
        <form class="agent-input">
          <input type="text" placeholder="使い方やデータについて質問する" aria-label="アシスタントへの質問" maxlength="2000" />
          <button type="submit">送信</button>
        </form>
      </div>
      <div class="agent-peek" role="status"></div>
      <button class="agent-char" type="button" aria-label="アシスタントを開く">
        <span class="agent-blob"></span>
        <span class="agent-eyes"><span class="agent-eye"></span><span class="agent-eye"></span></span>
        <span class="agent-badge"></span>
      </button>`;
    document.body.append(layer);
    const $ = (s) => layer.querySelector(s);
    return {
      layer, panel: $(".agent-panel"), log: $(".agent-log"), cardSlot: $(".agent-card-slot"),
      progress: $(".agent-progress"), mode: $(".agent-mode"), later: $(".agent-later"),
      form: $(".agent-input"), input: $(".agent-input input"), send: $(".agent-input button"),
      peek: $(".agent-peek"), char: $(".agent-char"), badge: $(".agent-badge"),
    };
  }
})();
