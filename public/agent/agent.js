// 画面内エージェントの UI。サーバーの /api/agent（Claude）と /api/action（操作の実行）を呼ぶ。
// 画面側とは createAgent({ onStateChange, onNavigate }) の2つだけでつながる。

const SIZE = 56;
const MARGIN = 28;
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;

export function createAgent({ onStateChange, onNavigate }) {
  const sessionId = crypto.randomUUID();
  const ui = buildDom();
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
    card.append(title, summary, opts);
    ui.cardSlot.append(card);
  }

  // 急ぐものから並べる。いま画面に出ているカードは、押し間違いを防ぐため差し替えない。
  const RANK = { high: 0, normal: 1, low: 2 };
  function enqueue(cards, keepCurrent) {
    const showing = keepCurrent && queue.length ? queue.slice(0, 1) : [];
    const rest = [...queue.slice(showing.length), ...cards];
    rest.sort((a, b) => (RANK[a.priority] ?? 1) - (RANK[b.priority] ?? 1)); // 安定ソートなので同じ急ぎ度は届いた順
    queue = [...showing, ...rest];
  }

  // ---------- 操作 ----------
  async function choose(p, o, opts) {
    opts.querySelectorAll("button").forEach((b) => (b.disabled = true));
    const res = await fetch("/api/action", {
      method: "POST",
      body: JSON.stringify({ sessionId, proposalId: p.id, optionId: o.id }),
    }).then((r) => r.json());

    if (res.kind === "navigate") {
      onNavigate(res.page);
      addMsg(`${pageName(res.page)}画面を開きました。確認できたら、こちらで続きを選んでください。`);
      opts.querySelectorAll("button").forEach((b) => (b.disabled = false));
      return;
    }
    // 結果は必ず言葉で残す
    addMsg(`✓ ${res.message}`, res.ok ? "result" : "result fail");
    queue = queue.filter((q) => q.id !== p.id);
    batch.done++;
    renderCard();
    if (res.state) onStateChange(res.state);
    turn({ kind: "action_result", proposalTitle: res.proposalTitle, optionLabel: res.optionLabel, result: res.message });
  }

  // サーバーの SSE を読みながら表示する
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
      const res = await fetch("/api/agent", { method: "POST", body: JSON.stringify({ sessionId, trigger }) });
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += value;
        let i;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (!line.startsWith("data: ")) continue;
          const e = JSON.parse(line.slice(6));
          if (e.type === "mode") ui.mode.textContent = e.mode === "live" ? "AI" : "デモ";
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
            enqueue(e.proposals, wasShowing);
            batch.total += e.proposals.length;
            currentMsg = null;
            renderCard();
          }
          if (e.type === "notice") addMsg(e.text, "notice");
          if (e.type === "error") addMsg(e.text, "notice");
        }
      }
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

  return {
    start({ page }) {
      setTimeout(() => turn({ kind: "login", page }), 700);
    },
    notifyEvent(text) {
      if (busy) return setTimeout(() => this.notifyEvent(text), 1500);
      turn({ kind: "external_event", text }, { quietUnlessContent: true });
    },
    notifyPageView(page) {
      if (busy) return;
      turn({ kind: "page_view", page }, { quietUnlessContent: true });
    },
  };
}

const pageName = (p) => ({ dashboard: "ダッシュボード", attendance: "勤怠", shifts: "シフト", reports: "日報", employees: "従業員" })[p] ?? p;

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
        <input type="text" placeholder="使い方やデータについて質問する" aria-label="アシスタントへの質問" />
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
    panel: $(".agent-panel"), log: $(".agent-log"), cardSlot: $(".agent-card-slot"),
    progress: $(".agent-progress"), mode: $(".agent-mode"), later: $(".agent-later"),
    form: $(".agent-input"), input: $(".agent-input input"), send: $(".agent-input button"),
    peek: $(".agent-peek"), char: $(".agent-char"), badge: $(".agent-badge"),
  };
}
