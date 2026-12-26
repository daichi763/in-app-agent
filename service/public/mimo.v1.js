// ミモの画面部品。アプリの画面に次の1行を入れるだけで動く。
//   <script src="https://<service>/mimo.v1.js" data-app="shiftnote" data-token-url="/mimo/token" async></script>
// アプリとは window のイベント2つだけでつながる:
//   mimo:navigate-request（detail: { page }）… 画面を移してほしい
//   mimo:state-changed … データが変わったので画面を読み直してほしい
// 表示中の画面の名前は <body data-mimo-page="…"> から読む（なければタブの題名）。
// 話しかけるたびに、そのときの画面の名前と場所（? 以降は送らない）をサービスへ添える。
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
  // キャラクターの素材（scripts/build-mascot.sh が作る）。版が変わったら b2 の名前ごと変える（1年キャッシュするため）
  const CHAR = `${(cfg.service || new URL(script.src).origin).replace(/\/$/, "")}/mimo-char/b2`;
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

  /** Calls the service with the passport; on 401 fetches a new one and retries once. opts: extra fetch options (keepalive). */
  async function api(path, body, opts = {}) {
    const send = async (force) =>
      fetch(`${SERVICE}${path}`, {
        ...opts,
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
  // 検索語などが入りうる「?」以降は送らない
  const currentView = () => ({ page: pageName(), path: (location.pathname + location.hash).replace(/\?[^#]*/g, "").slice(0, 200) });
  const signal = (name, detail) => window.dispatchEvent(new CustomEvent(name, { detail }));

  // ---------- 画面の場所を見つける ----------
  // <mimo-locate>
  // 目印 → 役割と名前（近くの手がかりで絞る）→ CSS の順に試し、最初に見つかった段で決める。
  // 見えるものだけを数え、ミモ自身の部品（.agent-layer の中）は除く。
  // kind "one" はちょうど1つに絞れたときだけ返し、"scope"（一覧の行ごとにある場所）は当てはまるすべてを返す。
  // exact（代わりに操作するとき）は、役割と名前が完全に同じものだけ。目印で見つけても名前を比べ、
  // 「名前を含む」と CSS は使わない。目印の付いたものの名前が違えば、画面が手順と違うので、ほかを探さない。
  // この印の間は外の変数を使わない（e2e/locate.cjs が取り出して確かめる）。
  function locateTarget(target, doc = document, exact = false) {
    const loc = (target && target.locator) || {};
    const view = doc.defaultView || window;
    const squash = (s) => String(s == null ? "" : s).replace(/\s+/g, " ").trim();
    const ROLES = {
      button: "button, input[type=button], input[type=submit], [role=button]",
      link: "a[href], [role=link]",
      textbox:
        "input:not([type]), input[type=text], input[type=search], input[type=email], input[type=tel], input[type=number], input[type=password], textarea, [role=textbox], [role=searchbox]",
      checkbox: "input[type=checkbox], [role=checkbox]",
      combobox: "select, [role=combobox]",
      date: "input[type=date], input[type=month]",
    };
    const SECTION_HEADS = "h1, h2, h3, h4, caption, legend, .page-note";
    const HEADS = `${SECTION_HEADS}, th`;

    const visible = (el) => {
      if (el.closest(".agent-layer")) return false;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) return false;
      const st = view.getComputedStyle(el);
      return st.display !== "none" && st.visibility !== "hidden";
    };
    const all = (sel) => {
      try {
        return [...doc.querySelectorAll(sel)].filter(visible);
      } catch {
        return []; // a selector this browser cannot read
      }
    };
    const isField = (el) => /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName);
    const labelText = (lab, el) => {
      const c = lab.cloneNode(true);
      for (const x of c.querySelectorAll("input, textarea, select, button")) x.remove();
      return squash(c.textContent);
    };
    const nameOf = (el) => {
      const aria = el.getAttribute("aria-label");
      if (aria && squash(aria)) return squash(aria);
      const by = el.getAttribute("aria-labelledby");
      if (by) {
        const t = by.split(/\s+/).map((id) => doc.getElementById(id)).filter(Boolean).map((x) => squash(x.textContent)).join(" ");
        if (t) return t;
      }
      if (isField(el)) {
        const t = [...(el.labels || [])].map((l) => labelText(l, el)).filter(Boolean).join(" ");
        if (t) return t;
        if (el.placeholder) return squash(el.placeholder);
        if (el.tagName === "INPUT" && /^(button|submit)$/i.test(el.type)) return squash(el.value);
        return "";
      }
      return squash(el.textContent);
    };

    // 手がかり (a): 表のセルにあり、その列の見出しが手がかりを含む。
    const byColumn = (el, near) => {
      const cell = el.closest("td, th");
      const table = cell && cell.closest("table");
      if (!table) return false;
      const head = [...table.rows].find((r) => r.querySelector("th"));
      const th = head && head.cells[cell.cellIndex];
      return !!th && th !== cell && squash(th.textContent).includes(near);
    };
    // 手がかり (b): 6段上までの要素について、その要素自身か、前にある兄弟（近い順）の見出しが手がかりを含む。
    // 手がかりを含まない章の見出し（h1〜h4・caption・legend・.page-note）を越えたら、そこで止める（別の章のもの）。
    const byHeading = (el, near) => {
      let node = el;
      for (let up = 0; up <= 6 && node && node !== doc.body; up++, node = node.parentElement) {
        if (node.matches(HEADS) && squash(node.textContent).includes(near)) return true;
        for (let sib = node.previousElementSibling; sib; sib = sib.previousElementSibling) {
          // 列の見出し（前の行の th）は (a) が見る。ここで数える th は、同じ行の見出し（兄弟そのもの）だけ。
          const heads = sib.matches(HEADS) ? [sib] : [...sib.querySelectorAll(SECTION_HEADS)];
          for (let i = heads.length - 1; i >= 0; i--) {
            if (squash(heads[i].textContent).includes(near)) return true;
            if (heads[i].matches(SECTION_HEADS)) return false;
          }
        }
      }
      return false;
    };

    const decide = (found) => {
      if (!found.length) return null;
      if (target.kind === "scope") return found;
      return found.length === 1 ? found : [];
    };

    if (exact && !(loc.name && ROLES[loc.role])) return [];
    // 1. 目印
    const mark = loc.mark || target.id;
    if (mark) {
      const esc = view.CSS && view.CSS.escape ? view.CSS.escape(mark) : String(mark).replace(/["\\]/g, "\\$&");
      const marked = all(`[data-mimo-target="${esc}"]`);
      const r = decide(exact ? marked.filter((el) => el.matches(ROLES[loc.role]) && nameOf(el) === squash(loc.name)) : marked);
      if (r) return r;
      if (exact && marked.length) return [];
    }
    // 2. 役割と名前（ちょうど同じ → 含む）、手がかりで絞る
    if (loc.role && loc.name && ROLES[loc.role]) {
      const want = squash(loc.name);
      const cands = all(ROLES[loc.role]).map((el) => [el, nameOf(el)]);
      let found = cands.filter(([, n]) => n === want).map(([el]) => el);
      if (!found.length && !exact) found = cands.filter(([, n]) => n.includes(want)).map(([el]) => el);
      if (loc.near) found = found.filter((el) => byColumn(el, loc.near) || byHeading(el, loc.near));
      const r = decide(found);
      if (r) return r;
    }
    // 3. CSS
    if (loc.css && !exact) {
      let found = all(loc.css);
      if (loc.near) found = found.filter((el) => byHeading(el, loc.near));
      const r = decide(found);
      if (r) return r;
    }
    return [];
  }
  // </mimo-locate>

  // <mimo-act>
  // 代わりに操作するときの、押す・入れる部品。学習の確かめ（service/src/learn-browser.ts）でも同じものを使う。
  // この印の間は外の変数を使わない（e2e/act.cjs が取り出して確かめる）。

  /** いま押してよいか: 使える状態で、真ん中がほかのもの（重なった小窓など）に隠れていない。ミモ自身の部品は数えない。 */
  function pressable(el) {
    if (!el || !el.isConnected || el.matches(":disabled") || el.closest('[aria-disabled="true"]')) return false;
    const r = [...el.getClientRects()].find((x) => x.width && x.height);
    if (!r) return false;
    const under = el.ownerDocument.elementsFromPoint(r.left + r.width / 2, r.top + r.height / 2).find((x) => !x.closest(".agent-layer"));
    if (!under) return false; // outside the viewport
    const label = under.closest("label");
    return el.contains(under) || (!!label && label.control === el);
  }

  /** 利用者が自分で入れる欄か（連絡先・住所・生年月日・パスワード・カード番号・ファイル）。 */
  function isPrivateField(el) {
    if (/^(password|email|tel|file)$/i.test(el.type || "")) return true;
    return (el.getAttribute("autocomplete") || "").toLowerCase().split(/\s+/).some((w) => /^(tel|email|street-address|address-|postal-code|bday|cc-)/.test(w));
  }

  /** 欄の値が、入れたい値と同じか。how は "fill"（文字・日付・月）・"select"（候補）・"check"（印）。 */
  function hasValue(el, how, value) {
    const lines = (s) => String(s).replace(/\r\n?/g, "\n");
    const flat = (s) => String(s).normalize("NFKC").replace(/\s+/g, "");
    if (how === "check") return (el.type === "checkbox" ? el.checked : el.getAttribute("aria-checked") === "true") === value;
    if (how === "select") return !!el.selectedOptions && el.selectedOptions.length === 1 && flat(el.selectedOptions[0].label) === flat(value);
    if (typeof el.value !== "string") return false;
    // 「2026/11/1」も「2026年11月1日（日）」も、2026-11-01 と同じ日
    const day = (s) => (flat(s).match(/^(\d{4})[-/.年](\d\d?)(?:[-/.月](\d\d?))?[月日]?(?:\(.*\))?$/) || []).slice(1).map((n) => Number(n || 0)).join();
    return lines(el.value) === lines(value) || (/^\d{4}-\d\d(-\d\d)?$/.test(value) && day(el.value) === day(value));
  }

  /** 日付（2026-11-01・2026-11）を文字で入れる欄なら、その欄の書き方に直す。書き方は、いまの値か例の文（年/月/日 など）から見る。 */
  function inFieldForm(el, text) {
    if (el.type !== "text" || !/^\d{4}-\d\d(-\d\d)?$/.test(text)) return text;
    const form = /(?:\d{4}|y{4}|年)\s?([-/.年])\s?(?:\d|m|月)/i;
    const mark = [el.value, el.placeholder].map((s) => (form.exec(s.normalize("NFKC")) || [])[1]).find(Boolean) || "-";
    const [y, m, d] = text.split("-");
    return mark === "年" ? `${y}年${m}月${d ? `${d}日` : ""}` : [y, m, d].filter(Boolean).join(mark);
  }

  /** 値を入れる。入れてよい形でなければ、何も変えずに false。残ったかどうかは、少し待って hasValue で見る。 */
  function putValue(el, how, value) {
    if (!el || !el.isConnected || el.matches(":disabled")) return false;
    const view = el.ownerDocument.defaultView;
    const tell = () => ["input", "change"].forEach((t) => el.dispatchEvent(new view.Event(t, { bubbles: true })));
    if (how === "check") {
      if (typeof value !== "boolean") return false;
      if (!hasValue(el, how, value)) el.click();
      return true;
    }
    if (how === "select") {
      if (el.tagName !== "SELECT" || el.multiple) return false;
      const flat = (s) => String(s).normalize("NFKC").replace(/\s+/g, "");
      const hits = [...el.options].filter((o) => flat(o.label) === flat(value));
      if (hits.length !== 1 || hits[0].matches(":disabled")) return false;
      el.selectedIndex = hits[0].index;
      tell();
      return true;
    }
    if (how !== "fill" || !/^(INPUT|TEXTAREA)$/.test(el.tagName) || el.readOnly || isPrivateField(el)) return false;
    const text = inFieldForm(el, String(value).replace(/\r\n?/g, "\n"));
    if (el.maxLength >= 0 && text.length > el.maxLength) return false;
    // React などは要素に付けた value の入れ口で変化を見ているので、元の入れ口から入れて知らせる。
    const proto = el.tagName === "TEXTAREA" ? view.HTMLTextAreaElement.prototype : view.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, text);
    tell();
    // 欄を離れたときに初めて値を読む部品（日付の部品に多い）のため。外へ出たと見て閉じる小窓があるので、行き先は小窓の中にする
    const relatedTarget = el.closest("[role=dialog], [role=alertdialog], [aria-modal=true], dialog, [popover], form");
    el.dispatchEvent(new view.FocusEvent("blur", { relatedTarget }));
    el.dispatchEvent(new view.FocusEvent("focusout", { bubbles: true, relatedTarget }));
    return true;
  }
  // </mimo-act>

  // ---------- 状態 ----------
  const ui = buildDom();
  if (cfg.accent) ui.layer.style.setProperty("--agent-accent", cfg.accent);
  let mode = "home"; // home | active | guide
  let busy = false;
  let queue = []; // 未処理の提案カード
  let viewing = null; // 見ているカードの id（位置ではなく id で持つ：届いた・消えたで位置がずれても見失わない）
  let cardBusy = false; // カードのボタンで通信している間は、切り替えない
  let offer = null; // 計画カード・要望カード { kind: "plan" | "wish", card }。1枚だけで、queue（件数・‹ ›）には入れない
  let snoozedUntil = 0;
  let closeTimer = null;
  let leaving = false; // 「後で」を押してから隅に戻るまでの間
  let currentMsg = null;
  let pointedAt = null; // 最後に指したカード

  // ---------- キャラクターの動き ----------
  // 続ける動き（待機・考え中・話し中・移動中・居眠り）と、1回だけの動き（あいさつ・知らせ・カードを指す・成功・後で・全部終わり）。
  // 続ける動きは .thinking・.talking・.moving のクラスと居眠りから決まる。1回だけの動きは終わるまで続け、終わったら続ける動きに戻る。
  // Chrome・Edge・Firefox は透過の WebM、Safari（WebM の透過を出せない）は動く WebP。動きを減らす設定では止まった絵だけにする。
  const mascot = (() => {
    const el = ui.char;
    const LOOPS = ["idle", "think", "talk", "walk", "sleep"];
    const ONCE = { greet: 1500, notify: 1500, point: 1000, success: 1200, later: 1500, all_done: 2000 };
    const SLEEP_AFTER = 90 * 1000;
    const ua = navigator.userAgent;
    const useWebp = /AppleWebKit/.test(ua) && !/Chrome|Chromium|Edg\//.test(ua);
    const videos = {};
    const blobs = {};
    let shown = null;
    let oneShot = null;
    let onceTimer = null;
    let lastActive = Date.now();
    let sleeping = false;

    function video(name) {
      if (videos[name]) return videos[name];
      const v = document.createElement("video");
      Object.assign(v, { muted: true, playsInline: true, preload: "auto", loop: LOOPS.includes(name), src: `${CHAR}/${name}.webm` });
      v.setAttribute("muted", "");
      ui.anim.append(v);
      return (videos[name] = v);
    }
    function reveal(next) {
      // 次の絵が出てから前の絵を隠す（切り替えでちらつかないように）
      if (shown && shown !== next) {
        shown.classList.remove("on");
        if (shown.pause) shown.pause();
      }
      next.classList.add("on");
      shown = next;
      el.classList.add("anim-ready");
    }
    function playVideo(name) {
      const v = video(name);
      v.currentTime = 0;
      v.play()?.catch(() => {});
      if (v.readyState >= 2) reveal(v);
      else v.addEventListener("loadeddata", () => el.dataset.anim === name && reveal(v), { once: true });
    }
    let img = null;
    let imgUrl = null;
    async function playWebp(name) {
      img ??= ui.anim.appendChild(Object.assign(document.createElement("img"), { alt: "" }));
      blobs[name] ??= fetch(`${CHAR}/${name}.webp`).then((r) => (r.ok ? r.blob() : null)).catch(() => null);
      const b = await blobs[name];
      if (!b || el.dataset.anim !== name) return;
      // 新しい URL にすると、1回だけの動きも最初から流れる
      const old = imgUrl;
      imgUrl = URL.createObjectURL(b);
      img.onload = () => {
        reveal(img);
        if (old) URL.revokeObjectURL(old);
      };
      img.src = imgUrl;
    }
    function show(name) {
      el.dataset.anim = name;
      if (reduceMotion) return;
      if (useWebp) playWebp(name);
      else playVideo(name);
    }
    function baseName() {
      if (el.classList.contains("moving")) return "walk";
      if (el.classList.contains("talking")) return "talk";
      if (el.classList.contains("thinking")) return "think";
      return sleeping ? "sleep" : "idle";
    }
    function refresh() {
      if (oneShot) return;
      const next = baseName();
      if (el.dataset.anim !== next) show(next);
    }
    let pending = null;
    /** wait: ほかの1回だけの動きの最中なら、それが終わってから流す（カードを指すのは、あいさつ・成功の後） */
    function once(name, { wait = false } = {}) {
      wake();
      if (wait && oneShot) {
        pending = name;
        return;
      }
      clearTimeout(onceTimer);
      oneShot = name;
      pending = null;
      show(name);
      onceTimer = setTimeout(() => {
        oneShot = null;
        const next = pending;
        pending = null;
        if (next) once(next);
        else refresh();
      }, ONCE[name]);
    }
    function wake() {
      lastActive = Date.now();
      if (sleeping) {
        sleeping = false;
        refresh();
      }
    }
    // 隅で何もしないまましばらくたったら居眠りする
    setInterval(() => {
      if (!sleeping && mode === "home" && !busy && Date.now() - lastActive > SLEEP_AFTER) {
        sleeping = true;
        refresh();
      }
    }, 5000);
    new MutationObserver(() => {
      if (el.classList.contains("moving") || el.classList.contains("thinking")) lastActive = Date.now();
      refresh();
    }).observe(el, { attributes: true, attributeFilter: ["class"] });
    el.addEventListener("pointerenter", wake);
    if (!reduceMotion && !useWebp) for (const n of [...LOOPS, ...Object.keys(ONCE)]) video(n); // 切り替えで待たないよう先に読む
    show("idle");
    return { once, wake };
  })();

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
  addEventListener("resize", () => (mode === "guide" ? reflow() : place(mode === "active" ? activePos() : homePos(), false)));

  function activate() {
    clearTimeout(closeTimer);
    leaving = false;
    hidePeek();
    const wasActive = mode === "active";
    mode = "active";
    renderNav(); // ‹ › が押せるかは mode と leaving で決まる
    if (wasActive) return Promise.resolve();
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
    renderNav();
  }

  function scheduleClose(ms = 4000) {
    if (leaving) return; // すでに「後で」で戻る途中
    clearTimeout(closeTimer);
    closeTimer = setTimeout(() => {
      // 新しい提案が来た・計画や要望のカードが出ている・応答中なら閉じない（その流れが次の閉じ方を決める）
      if (mode !== "active" || queue.length || offer || busy) return;
      // 入力中・カーソルを乗せている間は待ち、離れたら閉じる
      if (ui.panel.matches(":hover") || document.activeElement === ui.input) return scheduleClose(1500);
      goHome();
    }, ms);
  }

  // ---------- 表示 ----------
  // ログは直近 LOG_MAX 件。上へさかのぼって読んでいる間は下へ戻さず、「新しい発言」の印を出す。
  const LOG_MAX = 100;
  const atBottom = () => ui.log.scrollHeight - ui.log.scrollTop - ui.log.clientHeight < 40;
  // 古い発言は、一番下にいるときだけ外す（上を読んでいる間に読んでいるものを消さない）
  function trim() {
    const msgs = ui.log.querySelectorAll(".agent-msg");
    for (let i = 0; i < msgs.length - LOG_MAX; i++) msgs[i].remove();
  }
  function toBottom() {
    trim();
    ui.log.scrollTop = ui.log.scrollHeight;
    ui.newer.hidden = true;
  }
  function grow(mutate, force = false) {
    const bottom = atBottom();
    mutate();
    if (bottom || force) toBottom();
    else ui.newer.hidden = false;
  }
  function addMsg(text, cls = "") {
    const el = document.createElement("div");
    el.className = `agent-msg ${cls}`;
    el.textContent = text;
    grow(() => ui.log.append(el), cls === "user");
    saveLog();
    return el;
  }

  // 再読み込み（ページを移るたびに読み込み直すアプリ）でもログが消えないよう、このタブの中にだけ残す
  const logKey = () => `mimo:log:${whoAmI()}`;
  function saveLog() {
    try {
      const rows = [...ui.log.querySelectorAll(".agent-msg")].slice(-LOG_MAX).map((el) => [el.className.replace(/^agent-msg ?/, ""), el.textContent]);
      sessionStorage.setItem(logKey(), JSON.stringify(rows));
    } catch {
      // 保存できなくても会話は続ける
    }
  }
  function restoreLog() {
    try {
      // 共有の端末で、前の利用者のログをこのタブに残さない
      for (let i = sessionStorage.length - 1; i >= 0; i--) {
        const k = sessionStorage.key(i);
        if (k && /^mimo:(log|guide):/.test(k) && k !== logKey() && k !== guideKey()) sessionStorage.removeItem(k);
      }
      const rows = JSON.parse(sessionStorage.getItem(logKey()) || "[]");
      for (const [cls, text] of rows.slice(-LOG_MAX)) {
        const el = document.createElement("div");
        el.className = `agent-msg ${cls}`;
        el.textContent = text;
        ui.log.append(el);
      }
      toBottom();
    } catch {
      // 壊れた記録は使わない
    }
  }

  function showTyping(label = "") {
    hideTyping();
    ui.typing = document.createElement("div");
    ui.typing.className = "agent-typing";
    ui.typing.innerHTML = "<i></i><i></i><i></i>";
    if (label) ui.typing.append(` ${label}`);
    grow(() => ui.log.append(ui.typing));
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

  // 見ているカード。見当たらなければ先頭にそろえる。
  function current() {
    let p = queue.find((q) => q.id === viewing);
    if (!p) {
      p = queue[0];
      viewing = p?.id ?? null;
    }
    return p;
  }
  // 片付いたカードを外す。見ていたカードなら、同じ位置（右隣）、なければ左隣を見る。
  function drop(id) {
    const i = queue.findIndex((q) => q.id === id);
    if (i < 0) return;
    queue.splice(i, 1);
    if (viewing === id) viewing = (queue[i] ?? queue[i - 1])?.id ?? null;
  }
  const canMove = () => mode === "active" && !cardBusy && !leaving && !offer;
  // 左右へ1枚。端・処理中・パネルが開いていないときは動かない。
  function move(step) {
    if (!canMove()) return false;
    const i = queue.indexOf(current());
    const to = queue[i + step];
    if (!to) return false;
    viewing = to.id;
    const hadFocus = ui.cardSlot.contains(document.activeElement); // 消えるカードのボタンにいたら、カードの場所に残す
    renderCard({ from: step > 0 ? "right" : "left" });
    if (hadFocus) ui.cardSlot.focus({ preventScroll: true });
    return true;
  }
  // 数字・‹ ›・点を、カードを描き直さずに合わせる
  const MAX_DOTS = 10;
  function renderNav() {
    const n = offer ? 0 : queue.length; // 計画・要望のカードが出ている間は、提案カードを隠しておく
    const i = n ? queue.indexOf(current()) : -1;
    ui.panel.classList.toggle("has-offer", !!offer);
    ui.progress.textContent = n > 1 ? `${i + 1} / ${n}` : "";
    ui.prev.hidden = ui.next.hidden = n <= 1;
    ui.prev.disabled = !canMove() || i <= 0;
    ui.next.disabled = !canMove() || i >= n - 1;
    ui.dots.replaceChildren(
      ...(n > 1 && n <= MAX_DOTS
        ? queue.map((_, k) => {
            const d = document.createElement("span");
            d.className = k === i ? "agent-dot on" : "agent-dot";
            return d;
          })
        : []),
    );
  }

  // from: 利用者が切り替えたときの向き（すべり込み）。ひとりでに出たとき（開いた・片付いた）だけミモが指さす。
  function renderCard({ from } = {}) {
    const p = current();
    renderNav();
    updateBadge();
    // 通信中のカードは描き直さない（押せないボタンが押せるボタンに戻ってしまう）
    if (cardBusy && p && ui.cardSlot.firstElementChild?.dataset.id === p.id) return;
    ui.cardSlot.innerHTML = "";
    if (!p) return;
    const card = document.createElement("div");
    card.dataset.id = p.id;
    card.className = from ? `agent-card from-${from}` : "agent-card";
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
    // 1件ずつの「後で」「断る」。アプリのデータは変えず、AI も呼ばない。
    const aside = document.createElement("div");
    aside.className = "agent-card-aside";
    for (const [how, label] of [["later", "後で"], ["decline", "断る"]]) {
      const b = document.createElement("button");
      b.type = "button";
      b.dataset.aside = how;
      b.textContent = label;
      b.addEventListener("click", () => setAside(p, how, card));
      aside.append(b);
    }
    card.append(title, summary, ...details, opts, aside);
    if (!from && mode === "active" && pointedAt !== p.id) {
      pointedAt = p.id;
      mascot.once("point", { wait: true });
    }
    ui.cardSlot.append(card);
  }

  // ---- 計画カード・要望カード ----
  // 頼みごとへの答えとして出すカード。値と文は利用者の言葉が入るので、必ず textContent で入れる。
  const OFFER = {
    plan: {
      title: (c) => c.title,
      buttons: [["run", "代わりに操作する"], ["self", "自分で操作する"], ["stop", "やめる"]],
      body: (c) => [node("ol", "agent-offer-steps", c.lines.map((t) => node("li", "", t))), ...c.notes.map((t) => node("div", "agent-offer-note", t))],
      foot: (c) => c.effect,
    },
    wish: {
      title: () => "運営に伝える内容",
      buttons: [["send", "伝える"], ["no", "伝えない"]],
      body: (c) => rows([{ label: "やりたいこと", value: c.wish }, { label: "使い道", value: c.purpose }]),
      foot: () => "",
    },
  };
  /** tag の要素。inside は文字（そのままの文字として入れる）か、子の要素の並び。 */
  function node(tag, cls, inside = "") {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (typeof inside === "string") el.textContent = inside;
    else el.append(...inside);
    return el;
  }
  /** 名前と値の並び（値は長いことがある）。値が空のものは出さない。 */
  const rows = (list) => list.filter((x) => x && x.value).map(({ label, value }) => node("div", "agent-row", [node("span", "agent-row-label", label), node("span", "agent-row-value", value)]));

  /** カードを出す（前のカードは消える）。null なら片付ける。 */
  function setOffer(next) {
    offer = next;
    ui.offer.replaceChildren();
    renderNav();
    if (!next) return;
    const { title, buttons, body, foot } = OFFER[next.kind];
    const opts = node("div", "agent-options", buttons.map(([id, label], i) => {
      const b = node("button", i === 0 ? "primary" : "", label);
      b.type = "button";
      b.addEventListener("click", () => answerOffer(next, id));
      return b;
    }));
    const end = foot(next.card);
    ui.offer.append(node("div", "agent-card", [
      node("div", "agent-card-title", title(next.card)),
      node("div", "agent-offer-body", body(next.card)),
      ...(end ? [node("div", "agent-offer-foot", end)] : []),
      opts,
    ]));
    ui.log.scrollTop = ui.log.scrollHeight; // カードの分だけ低くなるので、最後の文が見えるように
    if (mode === "active") mascot.once("point", { wait: true });
  }
  async function answerOffer(o, optionId) {
    const buttons = ui.offer.querySelectorAll("button");
    buttons.forEach((b) => (b.disabled = true));
    let r;
    let res;
    try {
      r = await api("/v1/choose", { proposalId: o.card.id, optionId });
      res = await r.json();
      if (!r.ok && !res.message) throw new Error(`choose ${r.status}`);
    } catch {
      addMsg("通信に失敗しました。少し待ってからもう一度お試しください。", "notice");
      buttons.forEach((b) => (b.disabled = false));
      return;
    }
    if (res.message) addMsg(res.message, r.ok ? "" : "notice");
    if (r.status >= 500) return void buttons.forEach((b) => (b.disabled = false)); // もう一度押せる
    if (offer !== o) return; // 待っている間に、新しいカードに替わった
    setOffer(null);
    if (res.kind === "guide") runGuide(res.guide);
    if (res.kind === "run") {
      const { run_id, ...g } = res.run;
      runGuide(g, { moving: true, auto: { run_id, state: "going", restarts: 0, pressedLast: false, put: [] } });
    }
  }

  // クレジットの知らせ（会社の管理者だけに、月に1回ずつ届く）。
  const BUDGET_TEXT = {
    allowance_80: "今月の込み分の80%を使いました。",
    allowance_100: "今月の込み分を使い切りました。ここからは追加のクレジットを使います。",
    no_credits: "AIのクレジットがなくなりました。追加すると、またAIでお答えします。",
    cap_80: "今月の上限の80%を使いました。",
    cap_100: "今月の上限に達しました。上限は会社の管理者が変えられます。",
  };
  function budgetNotice(kind, upgradeUrl) {
    const text = BUDGET_TEXT[kind];
    if (!text) return;
    const el = addMsg(text, "notice");
    if (upgradeUrl) {
      const a = document.createElement("a");
      a.href = upgradeUrl;
      a.target = "_blank";
      a.rel = "noopener";
      a.textContent = "クレジットを追加";
      el.append(a);
    }
  }

  // 急ぐものから並べる。見ているカードは、押し間違いを防ぐため差し替えない（並びの中の位置は変わることがある）。
  // keepViewing が false（パネルを開いていない）なら、次に開いたときは急ぐものから見せる。
  const RANK = { high: 0, normal: 1, low: 2 };
  function enqueue(cards, keepViewing) {
    const known = new Set(queue.map((q) => q.id));
    const fresh = cards.filter((c) => !known.has(c.id));
    queue = [...queue, ...fresh].sort((a, b) => (RANK[a.priority] ?? 1) - (RANK[b.priority] ?? 1)); // 安定ソートなので同じ急ぎ度は届いた順
    if (!keepViewing) viewing = null;
    return fresh.length;
  }

  // ---------- 操作 ----------
  async function choose(p, o, opts) {
    // 処理中は「後で」「断る」も押せないようにする（カードのボタンすべて）
    const buttons = (opts.closest(".agent-card") ?? opts).querySelectorAll("button");
    buttons.forEach((b) => (b.disabled = true));
    cardBusy = true;
    renderNav();
    const enable = () => {
      buttons.forEach((b) => (b.disabled = false));
      cardBusy = false;
      renderNav();
    };
    let res;
    try {
      const r = await api("/v1/choose", { proposalId: p.id, optionId: o.id });
      res = await r.json();
      if (r.status === 404 || r.status === 409) {
        // もう処理済み（別のタブなど）。カードを下げる。
        addMsg(res.message ?? "この提案はすでに処理済みです。", "notice");
        cardBusy = false;
        drop(p.id);
        renderCard();
        return;
      }
      if (!r.ok) throw new Error(`choose ${r.status}`);
    } catch {
      addMsg("通信に失敗しました。少し待ってからもう一度お試しください。", "notice");
      enable();
      return;
    }

    if (res.kind === "guide") {
      // 「自分で操作する」: データは変えない。カードは残し、押してすぐ付き添いを始める。
      enable();
      if (res.ok) runGuide(res.guide);
      else addMsg(res.message, "notice");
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
    if (res.ok) mascot.once("success");
    cardBusy = false;
    drop(p.id);
    renderCard();
    signal("mimo:state-changed");
    turn({ kind: "action_result", proposalTitle: res.proposalTitle, optionLabel: res.optionLabel, result: res.message, ok: res.ok });
  }

  // 「後で」（3時間後にまた出す）・「断る」（中身が変わるまで出さない）
  async function setAside(p, how, card) {
    const buttons = card.querySelectorAll("button");
    buttons.forEach((b) => (b.disabled = true));
    cardBusy = true;
    renderNav();
    let res;
    try {
      const r = await api("/v1/defer", { proposalId: p.id, how });
      res = await r.json();
      if (r.status === 404 || r.status === 409) {
        addMsg(res.message ?? "この提案はすでに処理済みです。", "notice");
        cardBusy = false;
        drop(p.id);
        renderCard();
        return;
      }
      if (!r.ok) throw new Error(`defer ${r.status}`);
    } catch {
      addMsg("通信に失敗しました。少し待ってからもう一度お試しください。", "notice");
      buttons.forEach((b) => (b.disabled = false));
      cardBusy = false;
      renderNav();
      return;
    }
    addMsg(res.message);
    cardBusy = false;
    drop(p.id);
    renderCard();
    scheduleWake(res.wakeIn);
    if (mode === "active" && !queue.length && !busy) scheduleClose(3500);
  }

  // 「後で」にしたカードは、時間が来たら読み直して戻す。タイマーは1本だけ。
  // 待つ長さはサービスが「あと何ミリ秒」で返す（この端末の時計がずれていても読み直しを繰り返さない）。
  let wakeTimer = null;
  let wakeAt = 0;
  function scheduleWake(wakeIn) {
    if (typeof wakeIn !== "number") return;
    const delay = Math.min(Math.max(wakeIn + 500, 1000), 2 ** 31 - 1); // setTimeout は約24日までしか待てない
    const at = Date.now() + delay;
    if (wakeTimer && wakeAt <= at) return;
    clearTimeout(wakeTimer);
    wakeAt = at;
    wakeTimer = setTimeout(wake, delay);
  }
  async function wake() {
    // 付き添いの途中・応答中は割り込まない（終わってから知らせる）
    if (busy || mode === "guide") {
      wakeAt = Date.now() + 1500;
      wakeTimer = setTimeout(wake, 1500);
      return;
    }
    wakeTimer = null;
    wakeAt = 0;
    let s;
    try {
      const r = await api("/v1/state");
      if (!r.ok) throw new Error(`state ${r.status}`);
      s = await r.json();
    } catch {
      return void scheduleWake(60_000); // 少し待って読み直す
    }
    const known = new Set(queue.map((q) => q.id));
    const back = (s.openProposals ?? []).filter((c) => !known.has(c.id));
    if (back.length) {
      enqueue(back, mode === "active");
      // 「後回しにしていた」と言うのは、サービスが「後で」から戻ったと印を付けたカードだけ
      const woke = new Set(s.woke ?? []);
      const announced = back.filter((c) => woke.has(c.id));
      for (const c of announced) addMsg(`後回しにしていた「${c.title}」の時間です。`);
      if (mode === "home" && announced.length) {
        showPeek(`後回しにしていた「${announced[0].title}」の時間です。`);
        mascot.once("notify");
        setTimeout(hidePeek, 7000);
      } else if (mode === "active" && !leaving && !ui.cardSlot.firstChild) {
        // 右上の「後で」で隅へ戻る途中なら、そのまま戻す（カードは隅の数字で知らせる）
        clearTimeout(closeTimer);
        renderCard();
      }
      renderNav();
      updateBadge();
    }
    scheduleWake(s.wakeIn);
  }

  // ---------- 答えの候補 ----------
  function clearReplies() {
    ui.log.querySelectorAll(".agent-replies").forEach((el) => el.remove());
  }
  function showReplies(replies) {
    clearReplies();
    const row = document.createElement("div");
    row.className = "agent-replies";
    for (const text of replies) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "agent-reply";
      b.textContent = text;
      b.addEventListener("click", () => sendUser(text));
      row.append(b);
    }
    grow(() => ui.log.append(row));
  }
  // 利用者の発言を送る（入力欄からも、答えの候補からも）
  function sendUser(text) {
    if (!text || busy) return;
    clearReplies();
    addMsg(text, "user");
    turn({ kind: "user_message", text });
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
    // 前の答えボタンは、ミモが新しく何か言ったときに消す（黙って終わる知らせでは残す）
    let repliesCleared = false;
    const clearOldReplies = () => {
      if (!repliesCleared) clearReplies();
      repliesCleared = true;
    };
    let repliesToShow = null; // 答えボタンは、話し終えてから最後の発言の下に出す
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
    let guideToRun = null; // 届いた案内は、このきっかけが終わってから始める
    let offerToShow = null; // 計画・要望のカードも、話し終えてから出す（途中で通信が切れても、届いた分は出す）

    try {
      const res = await api("/v1/turn", { trigger, view: currentView() });
      if (!res.ok || !res.body) throw new Error(`turn ${res.status}`);
      await readSse(res.body, async (e) => {
        if (e.type === "mode") ui.mode.textContent = e.mode === "live" ? "AI" : "簡易";
        if (e.type === "status" && mode === "active") showTyping(e.text);
        if (e.type === "text") {
          clearOldReplies();
          await ensureOpen();
          hideTyping();
          ui.char.classList.remove("thinking");
          ui.char.classList.add("talking");
          if (!currentMsg) {
            if (trigger.kind === "login") mascot.once("greet");
            else if (mode === "home") mascot.once("notify");
            currentMsg = addMsg("");
          }
          grow(() => (currentMsg.textContent += e.text));
          peekText += e.text;
          if (mode === "home") showPeek(peekText);
        }
        if (e.type === "proposals") {
          clearOldReplies();
          const wasShowing = mode === "active";
          await ensureOpen();
          enqueue(e.proposals, wasShowing);
          if (mode === "home") mascot.once("notify");
          currentMsg = null;
          renderCard();
        }
        if (e.type === "notice" || e.type === "error") addMsg(e.text, "notice");
        if (e.type === "budget") budgetNotice(e.kind, e.upgradeUrl);
        if (e.type === "guide") guideToRun = e.guide;
        if (e.type === "plan" || e.type === "wish") offerToShow = { kind: e.type, card: e[e.type] };
        if (e.type === "replies") {
          clearOldReplies();
          repliesToShow = e.replies;
        }
      });
    } catch {
      addMsg("通信に失敗しました。少し待ってからもう一度お試しください。", "notice");
    } finally {
      hideTyping();
      if (repliesToShow) showReplies(repliesToShow);
      if (offerToShow) setOffer(offerToShow);
      saveLog(); // 流し込んだ文は、流し終えてから残す
      busy = false;
      ui.send.disabled = false;
      ui.char.classList.remove("thinking", "talking");
      updateBadge();
      // 別のタブで開いたときなど、前から出ていたカードはサービスが送り直さないので、ここで先頭を出す
      if (mode === "active" && queue.length && !ui.cardSlot.firstChild) renderCard();
      if (trigger.kind === "action_result" && !queue.length) mascot.once("all_done");
      // 片付いたら隅へ戻る
      if (mode === "active" && !queue.length && trigger.kind !== "user_message") scheduleClose(trigger.kind === "action_result" ? 3500 : 6000);
      if (mode === "home" && peekText) setTimeout(hidePeek, 7000);
      if (guideToRun) runGuide(guideToRun);
    }
  }

  function notifyEvent(text) {
    // 付き添いの途中は割り込まない（終わってから知らせる）
    if (busy || mode === "guide") return void setTimeout(() => notifyEvent(text), 1500);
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
    renderNav();
    clearTimeout(closeTimer);
    snoozedUntil = Date.now() + 2 * 60 * 1000;
    mascot.once("later");
    const n = queue.length;
    addMsg(n ? `では後ほど。残り${n}件は、右下の私を押せばいつでも再開できます。` : "では後ほど。必要なときは右下の私を押してください。");
    closeTimer = setTimeout(goHome, 1300); // この間にキャラクターを押せば取り消される
  }

  // ---------- 画面の案内 ----------
  // 手順ごとに AI は呼ばない。画面を移し、場所を見つけて光らせ、押されたら（または［次へ］で）次へ進む。
  // run は1回の案内。step が変わる・一時停止する・終わるたびに run.seq を進め、待っている途中の古い処理を止める。
  // auto があれば、下の「代わりに操作」。
  let guide = null; // { g, i, seq, els, asked, paused, advancing, done, logged, missed, intro, auto }
  let watchTimer = null;
  const GUIDE_TEXT = {
    missing: "この画面では場所を示せませんでした",
    moved: "画面が移りました。案内を続けますか？",
    done: "できました",
  };

  // サービスの pathCovers と同じ決まり（# で始まる場所は hash と比べる）。場所がなければ画面の名前で比べる。
  function onStepPage(step) {
    const p = step.page;
    if (!p.path) return pageName() === p.name;
    const address = currentView().path;
    const hashAt = address.indexOf("#");
    const target = p.path.startsWith("#") ? (hashAt < 0 ? "" : address.slice(hashAt)) : hashAt < 0 ? address : address.slice(0, hashAt);
    const base = p.path.replace(/\/$/, "");
    return target === base || target.startsWith(base + "/");
  }

  // 画面ごとに読み込み直すアプリでも続くよう、進み具合をこのタブの中に残す（読み込み直したら start が戻す）。
  // moving: ミモが画面の移動を頼んだ・光らせた場所が押された直後（読み込み直した先が違う画面でも、一時停止にしない）。
  const guideKey = () => `mimo:guide:${whoAmI()}`;
  function saveGuide({ moving = false, i } = {}) {
    try {
      const run = guide;
      const at = i ?? run?.i;
      if (!run || run.done || at >= run.g.steps.length) return sessionStorage.removeItem(guideKey());
      const { g, paused, logged, missed, auto } = run;
      sessionStorage.setItem(guideKey(), JSON.stringify({ g, i: at, paused, moving, logged: [...logged], missed: [...missed], auto, at: Date.now() }));
    } catch {
      // 残せなくても案内は続ける
    }
  }
  function restoreGuide() {
    let s = null;
    try {
      s = JSON.parse(sessionStorage.getItem(guideKey()) || "null");
    } catch {
      // 壊れた記録は使わない
    }
    if (s && s.g?.steps?.[s.i] && Date.now() - s.at < 30 * 60 * 1000) runGuide(s.g, s);
    else saveGuide();
  }

  function runGuide(g, from) {
    if (!g || !Array.isArray(g.steps) || !g.steps.length) return;
    endGuide(false);
    clearTimeout(closeTimer);
    leaving = false;
    hidePeek();
    ui.panel.classList.remove("open");
    ui.layer.classList.add("guiding");
    mode = "guide";
    updateBadge();
    const i = from?.i ?? 0;
    guide = {
      g, i, seq: 0, els: [], asked: false, paused: false, advancing: false, done: false,
      logged: new Set(from?.logged ?? []), missed: new Set(from?.missed ?? []), intro: g.lead && i === 0 ? `${g.lead}\n${g.steps[0].say}` : null, auto: from?.auto ?? null,
      loaded: () => true,
    };
    const { auto } = guide;
    if (auto?.pressedLast) return conclude(guide, endText(g)); // 押した直後に読み込み直された。もう一度は押さない
    watchTimer = setInterval(watchPage, 500);
    // 読み込み直した先が手順の画面でなく、ミモが移したのでもなければ、利用者が自分で移った。
    // 代行は、間が空いていたら勝手に動き出さず、続けるかを聞く。
    const away = !!from && !from.moving && !onStepPage(g.steps[guide.i]);
    const stale = !!auto && !!from.at && Date.now() - from.at > 60_000;
    if (from?.paused || away || stale) pauseGuide();
    else if (auto) resumeRun(from.moving);
    else showStep();
  }

  /** 新しく動き始める。返り値は「まだこの続きが生きているか」。 */
  function begin(run) {
    const seq = ++run.seq;
    return () => guide === run && run.seq === seq;
  }
  /** fn が何か返すまで、every ごとに最大 ms 待つ。途中で古くなったら（alive が false）すぐ戻る。 */
  async function until(fn, ms, alive, every = 100) {
    const end = Date.now() + ms;
    for (;;) {
      const r = fn();
      if (r || Date.now() >= end) return r;
      await sleep(every);
      if (!alive()) return undefined;
    }
  }
  function logStep(run) {
    if (run.logged.has(run.i)) return;
    run.logged.add(run.i);
    addMsg(run.g.steps[run.i].say, "guide");
  }
  /** 手順の画面へ（違えばアプリに頼み、最大 5 秒待つ）。pressed: 前の段で押したところなので、アプリが自分で移るのを先に待つ。 */
  async function reachPage(run, step, alive, pressed = false) {
    if (!onStepPage(step)) {
      run.asked = true;
      saveGuide({ moving: true });
      if (pressed && step.do !== "open" && run.g.steps[run.i - 1]?.advance === "click") await until(() => onStepPage(step), 3000, alive);
      if (alive() && !onStepPage(step)) {
        signal("mimo:navigate-request", { page: step.page.id });
        await until(() => onStepPage(step), 5000, alive);
      }
    }
    if (!alive() || !onStepPage(step)) return false;
    run.asked = false;
    return true;
  }
  /** 段の場所。ミモが押す・入れる段は、役割と名前が完全に同じものだけ。 */
  const locateStep = (run, step = run.g.steps[run.i]) => locateTarget(step.target, document, !!run.auto && step.do !== "user");

  async function showStep() {
    const run = guide;
    if (!run) return;
    const alive = begin(run);
    const step = run.g.steps[run.i];
    run.els = [];
    run.advancing = false;
    ui.spot.hidden = true;
    logStep(run);
    saveGuide();
    // 移れなかったら、いまの画面で探さない（似た名前の違うボタンを光らせないため）。見つからなかったとして文だけを出す。
    // 場所を探していないので、見つからなかった知らせは送らない。asked のままにして一時停止にもしない。
    const there = await reachPage(run, step, alive);
    if (!alive()) return;
    if (!there) return notFound(run, step, false);
    // 場所を 200ms ごとに、最大 4 秒探す
    let els = [];
    await until(() => (els = locateStep(run)).length, 4000, alive, 200);
    if (!alive()) return;
    if (!els.length) return notFound(run, step);
    lightUp(run, els);
    const last = run.i === run.g.steps.length - 1;
    say(run.intro ?? step.say, { next: run.g.point || step.advance === "next", close: run.g.point && last, values: run.g.handed ? [step.shown] : [] });
  }
  function lightUp(run, els) {
    run.els = els;
    els[0].scrollIntoView({ block: "center" });
    reflow(true);
    mascot.once("point");
  }

  function notFound(run, step, report = true) {
    run.els = [];
    ui.spot.hidden = true;
    say(`${run.intro ?? step.say}\n${GUIDE_TEXT.missing}`, { next: true, close: run.g.point, values: run.g.handed ? [step.shown] : [] });
    // 送るのは手順の id と番号だけ。指すだけの案内は手順ではないので送らない。quiet は段の番号が登録した手順と違うもの。
    if (report && !run.g.point && !run.g.quiet && !run.missed.has(run.i)) {
      run.missed.add(run.i);
      saveGuide();
      api("/v1/guide-miss", { guide_id: run.g.id, step: run.i }).catch(() => {});
    }
  }

  function nextStep() {
    const run = guide;
    if (!run) return;
    if (run.done) return endGuide(true);
    if (run.auto) return void (run.auto.state === "user" && advance(run));
    if (run.g.point) return endGuide(true);
    if (run.i + 1 >= run.g.steps.length) return finishGuide(run);
    run.i++;
    run.intro = null;
    showStep();
  }

  function finishGuide(run) {
    if (run.g.handed) return conclude(run, RUN_TEXT.check);
    run.done = true;
    saveGuide();
    run.seq++;
    run.els = [];
    ui.spot.hidden = true;
    say(GUIDE_TEXT.done, {});
    mascot.once("success");
    setTimeout(() => guide === run && endGuide(true), 1500);
  }

  function pauseGuide() {
    const run = guide;
    run.paused = true;
    run.advancing = false;
    if (run.auto) run.auto.state = "paused";
    run.seq++;
    run.els = [];
    ui.spot.hidden = true;
    say(run.auto ? RUN_TEXT.stopped : GUIDE_TEXT.moved, { resume: true });
    saveGuide();
  }

  /** Ends the guide. home: go back to the corner (false when something else takes over, such as the panel). */
  function endGuide(home = true) {
    if (!guide) return;
    reportEnd(guide, guide.auto?.pressedLast ? "finished" : "stopped_by_user");
    guide.seq++;
    guide = null;
    saveGuide();
    clearInterval(watchTimer);
    ui.layer.classList.remove("guiding");
    ui.spot.hidden = true;
    ui.guide.hidden = true;
    ui.guideSay.textContent = "";
    ui.guideValues.replaceChildren();
    if (home) goHome();
    else mode = "home";
  }

  // 500ms ごと: ミモが頼んだのでないのに画面が違えば一時停止。場所が描き直されていたら合わせ直す。
  function watchPage() {
    const run = guide;
    if (!run || run.paused || run.asked || run.advancing || run.done) return;
    if (!onStepPage(run.g.steps[run.i])) return pauseGuide();
    if (run.els.some((el) => !el.isConnected)) reflow();
  }

  // 光らせた場所（範囲ならそのどれか）が押されたら 300ms 後に次へ。押す操作はそのままアプリに届く。
  document.addEventListener(
    "click",
    (e) => {
      const run = guide;
      if (!run || run.advancing || run.done) return;
      if (run.auto) return void (e.isTrusted && pressedByUser(run, e.target));
      if (run.paused || !run.els.length) return;
      if (run.g.steps[run.i].advance !== "click" || !run.els.some((el) => el.contains(e.target))) return;
      run.advancing = true;
      const at = run.i;
      saveGuide({ moving: true, i: at + 1 }); // 押した場所が別の画面へのリンクで、読み込み直しても次の手順から
      setTimeout(() => guide === run && run.i === at && !run.paused && nextStep(), 300);
    },
    true,
  );
  // 戻る・進むで前の画面がそのまま出てきたとき、そこで覚えている進み具合は古い。タブの記録に合わせ直す。
  addEventListener("pageshow", (e) => {
    if (!e.persisted || !guide) return;
    guide.auto = null; // 終わりは、もう知らせてあるか、記録から続けた先で知らせる
    try {
      const kept = sessionStorage.getItem(guideKey());
      endGuide(true);
      if (kept) sessionStorage.setItem(guideKey(), kept);
      restoreGuide();
    } catch {
      endGuide(true); // 記録を読めない（残せていない）なら、続きはない
    }
  });

  function say(text, { next = false, close = false, resume = false, stop = true, confirm = false, values = [] }) {
    ui.guideSay.textContent = text;
    ui.guideValues.replaceChildren(...rows(values));
    ui.guideValues.hidden = !ui.guideValues.firstChild;
    ui.guideValues.scrollTop = 0;
    ui.guideNext.textContent = close ? "閉じる" : "次へ";
    ui.guideNext.hidden = !next;
    ui.guideResume.hidden = !resume;
    ui.guideStop.hidden = !stop;
    ui.guidePress.hidden = ui.guideSelf.hidden = !confirm;
    ui.guidePress.disabled = ui.guideSelf.disabled = false;
    ui.guide.hidden = false;
    placeBubble(ui.spot.hidden ? null : spotBox());
  }

  // ---- 代わりに操作 ----
  // 承認された計画を、案内と同じ枠・吹き出し・記録で1段ずつ進める。推測では押さない: 手順の画面で、役割と名前が
  // 完全に同じ場所がちょうど1つあり、押せる状態のときだけ押す・入れる。そうでなければ、同じ段から案内に切り替える。
  // 画面の中身はサービスへ送らない（送るのは run_id・結果の種類・段の番号だけ）。
  //   auto = { run_id, state, restarts, pressedLast, put }
  //   state … going（ミモが操作中）| user（この段は利用者）| confirm（最後のボタンの確認）| paused（止めた）
  //   put … ミモが入れた欄の、段の番号。pressedLast … 最後のボタンを押した（二度と押さない）
  const RUN_TEXT = {
    stopped: "止めました。続けますか？",
    yours: "この欄だけお願いします。",
    differs: "この先は、画面が手順と違うため代わりに操作できません。",
    blocked: "小窓が開いている間はミモのボタンが押せないため、代わりに操作できません。",
    changed: "画面の内容が計画と違うため、押していません。",
    refused: "確認できなかったため、押していません。",
    yourTurn: "ここからはご自分でお願いします。",
    byHand: "画面の様子を確かめてから、ご自分で押してください。",
    check: "画面で結果をご確認ください。",
  };
  const LOADS_MS = 8000;
  /** 終わりの文。うまくいったかは画面にしかないので「できました」とは言わない。 */
  function endText({ steps, download }) {
    const last = steps.at(-1);
    return last.do === "click" ? `［${last.target.locator.name}］を押しました。${download ? "ダウンロードをご確認ください。" : RUN_TEXT.check}` : RUN_TEXT.check;
  }
  /** 終わりを1回だけ知らせる。ページが移る途中でも届くようにする。 */
  function reportEnd(run, outcome) {
    if (!run.auto || run.auto.ended) return;
    run.auto.ended = true;
    api("/v1/run/end", { run_id: run.auto.run_id, outcome, step: run.i }, { keepalive: true }).catch(() => {});
  }
  /** 終わりの文を出し、少ししたら隅へ戻る。 */
  function conclude(run, text) {
    reportEnd(run, "finished");
    run.done = true;
    run.seq++;
    run.els = [];
    saveGuide(); // 値の入った記録を消す
    ui.spot.hidden = true;
    addMsg(text, "guide");
    say(text, { next: true, close: true, stop: false });
    mascot.once("notify");
    setTimeout(() => guide === run && endGuide(true), 8000);
  }

  /** いま操作してよい場所。手順の画面で、完全に同じものがちょうど1つ、押せる状態のときだけ。 */
  function ready(run) {
    const step = run.g.steps[run.i];
    const [el, more] = onStepPage(step) ? locateStep(run, step) : [];
    if (!el || more) return null;
    if (!pressable(el)) el.scrollIntoView({ block: "center" }); // 画面の外へ出ていることがある
    return pressable(el) ? el : null;
  }
  /** ミモのボタンを、いま利用者が押せるか。ブラウザの dialog などが開いていると、その外のものは押せなくなる。 */
  function touchable() {
    const r = ui.guideStop.getBoundingClientRect();
    return !!document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest(".agent-layer");
  }
  /**
   * 学習のときに、この段のあとで読み込みがあった（loads はその数）なら、押す・入れる直前に作り、終わったかを答える関数を返す。
   * 待たずに次を押すと、前の内容のまま書き出してしまうアプリがある。8秒たったら、起きなかったものとして先へ進む。
   */
  function watchLoads({ loads }) {
    if (!loads) return () => true;
    const from = performance.now();
    const past = (t, ms) => performance.now() - t > ms;
    let n = 0;
    let at = 0;
    const eye = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (e.startTime < from || !/^(fetch|xmlhttprequest)$/.test(e.initiatorType) || e.name.startsWith(SERVICE)) continue;
        n++;
        at = performance.now();
      }
    });
    eye.observe({ type: "resource" });
    setTimeout(() => eye.disconnect(), LOADS_MS);
    return () => past(from, LOADS_MS) || (n >= loads && past(at, 500)); // 続けて次の読み込みが始まることがある
  }
  /** いまの段と同じ画面が続いている、最初の段。 */
  function pageStart(run) {
    const { steps } = run.g;
    let k = run.i;
    while (k > 0 && steps[k - 1].page.id === steps[k].page.id) k--;
    return k;
  }
  /**
   * この画面でミモが入れた欄が、すべて見えて計画の値のままなら null。
   * 見えないものがあれば { at: その画面の最初の段, gone: true }、値だけが違えば { at: 違う欄の段, gone: false }。
   */
  function offPlan(run) {
    const { steps } = run.g;
    const from = pageStart(run);
    let off = null;
    for (const k of run.auto.put.filter((x) => x >= from && x < run.i)) {
      const els = locateStep(run, steps[k]);
      if (els.length !== 1) return { at: from, gone: true };
      if (!hasValue(els[0], steps[k].do, steps[k].value)) off ??= { at: k, gone: false };
    }
    return off;
  }

  /** ミモがいまの段をする。resumed: 止まったあと・読み込み直したあとの最初の段。 */
  async function autoStep({ resumed = false } = {}) {
    const run = guide;
    const { auto, i } = run;
    const { steps } = run.g;
    const step = steps[i];
    const alive = begin(run);
    auto.state = "going";
    run.advancing = true; // 前の段で始まった読み込みを待つ。移る途中かもしれないので、画面の見張りは休む
    await until(run.loaded, LOADS_MS, alive);
    if (!alive()) return;
    run.els = [];
    run.advancing = false;
    ui.spot.hidden = true;
    logStep(run);
    say(step.say, {});
    saveGuide();
    const there = await reachPage(run, step, alive, !resumed);
    if (!alive()) return;
    if (!there) return handOver(run, "mismatch", RUN_TEXT.differs);
    if (step.do === "open") return advance(run);

    let els = [];
    await until(() => (els = locateStep(run, step)).length, 4000, alive, 200);
    if (!alive()) return;
    if (!els.length) {
      // 続きから始めたのに場所がない: 前に押して開いたもの（小窓など）が閉じているので、その画面の最初から
      const at = pageStart(run);
      if (resumed && steps.slice(at, i).some((s) => s.advance === "click")) return restart(run, { at, gone: true });
      return handOver(run, "mismatch", RUN_TEXT.differs);
    }
    lightUp(run, els);
    const free = await until(touchable, 2000, alive);
    if (!alive()) return;
    if (!free) return handOver(run, "mismatch", RUN_TEXT.blocked); // 止めることも、最後に確かめることもできない
    if (step.do === "user") return askUser(run, step);
    await sleep(800); // どこを触るかが見えるように
    if (!alive()) return;

    if (step.do === "click" && i === steps.length - 1) {
      const el = await lastPlace(run, alive);
      if (el) step.commit ? askPress(run, step, el) : press(run, el);
      return;
    }
    const el = await until(() => ready(run), 4000, alive); // 描き直しや、読み込み中の膜が消えるのを待つ
    if (!alive()) return;
    if (!el) return handOver(run, "mismatch", RUN_TEXT.differs);
    if (step.do === "click") return press(run, el);

    const had = hasValue(el, step.do, step.value);
    // もう入れた欄。値を入れるたびに画面を読み込み直すアプリで、読み込み直すたびに入れるのを繰り返さない
    if (had && auto.put.includes(i)) return advance(run);
    run.loaded = watchLoads(had ? {} : step); // 同じ値なら、読み込みは起きない
    if (!putValue(el, step.do, step.value)) return askUser(run, step);
    auto.put = [...auto.put.filter((k) => k !== i), i];
    saveGuide();
    await sleep(300);
    await until(() => (els = locateStep(run, step)).length === 1, 4000, alive, 200); // 入れるたびに画面を描き直すアプリでは、欄が戻るのを待つ
    if (!alive()) return;
    if (els.length !== 1) return handOver(run, "mismatch", RUN_TEXT.differs);
    if (!hasValue(els[0], step.do, step.value)) {
      auto.put = auto.put.filter((k) => k !== i);
      return askUser(run, step);
    }
    advance(run);
  }
  function advance(run) {
    if (run.i + 1 >= run.g.steps.length) return conclude(run, endText(run.g));
    run.i++;
    autoStep();
  }
  /** 押す。先に「次の段から」（最後なら「押した」）と残すので、止めても読み込み直しても、同じ場所を二度は押さない。el がなければ、利用者が押したところ。 */
  async function press(run, el) {
    const last = run.i + 1 >= run.g.steps.length;
    run.loaded = watchLoads(run.g.steps[run.i]);
    leaveStep(run, last);
    const alive = begin(run);
    el?.click();
    await sleep(last ? 800 : 300); // 最後は、押した操作でページが読み込み直されるのを待つ（記録が残り、start が終わりを出す）
    if (!alive()) return;
    if (last) conclude(run, endText(run.g));
    else autoStep();
  }
  function leaveStep(run, last) {
    run.advancing = true; // この間のクリックは、ミモが押したもの
    if (last) run.auto.pressedLast = true;
    else run.i++;
    saveGuide({ moving: true });
  }

  /** この段は利用者にお願いする。ミモが入れられなかった欄なら、入れてほしい値も見せる。 */
  function askUser(run, step) {
    run.auto.state = "user";
    saveGuide();
    const mine = step.do !== "user";
    say(mine ? RUN_TEXT.yours : step.say, { next: step.advance === "next", values: mine ? [step.shown] : [] });
  }
  /** 利用者が画面のどこかを押した。お願いした場所なら次へ、最後のボタンなら、そこで終わり（ミモは押さない）。 */
  function pressedByUser(run, at) {
    const { steps } = run.g;
    const step = steps[run.i];
    const last = steps.at(-1);
    const hit = (s) => onStepPage(s) && locateStep(run, s).some((el) => el.contains(at));
    if (run.auto.state === "user" && step.advance === "click" && hit(step)) {
      press(run);
    } else if (last.do === "click" && hit(last)) {
      reportEnd(run, "handed_over");
      conclude(run, RUN_TEXT.check);
    }
  }

  /** 最後のボタンを押してよい場所。入れた欄がすべて計画のままでなければ、押さずに案内へ切り替えて null。 */
  async function lastPlace(run, alive) {
    const began = Date.now();
    let off = null;
    const el = await until(() => {
      off = offPlan(run);
      return off ? Date.now() - began > 1000 && "off" : ready(run);
    }, 4000, alive);
    if (!alive()) return null;
    if (off) handOver(run, "handed_over", RUN_TEXT.changed);
    else if (!el) handOver(run, "mismatch", RUN_TEXT.differs);
    return off ? null : el;
  }
  /** 最後のボタンの前で止まり、内容を見せて聞く。 */
  function askPress(run, step, el) {
    run.auto.state = "confirm";
    run.els = [el];
    saveGuide();
    reflow();
    const values = run.auto.put.map((k) => run.g.steps[k].shown);
    say(`${values.length ? "この内容で" : ""}［${step.target.locator.name}］を押します。`, { confirm: true, values });
  }
  /** ［押す］: 欄を確かめ、サービスに認めてもらい、もう一度確かめてから押す。返事がなければ押さない。 */
  async function pressConfirmed() {
    const run = guide;
    if (run?.auto?.state !== "confirm") return;
    ui.guidePress.disabled = ui.guideSelf.disabled = true;
    const alive = begin(run);
    if (!(await lastPlace(run, alive))) return;
    let allowed = false;
    try {
      const res = await Promise.race([api("/v1/run/commit", { run_id: run.auto.run_id }), sleep(10_000)]);
      allowed = !!res?.ok && (await res.json()).ok === true;
    } catch {
      // 認められたか分からないので、押さない
    }
    if (!alive()) return;
    if (!allowed) return handOver(run, "handed_over", RUN_TEXT.refused, { instead: RUN_TEXT.byHand });
    const el = await lastPlace(run, alive);
    if (el) press(run, el);
  }

  /** 代行をやめ、at の段から案内として続ける（押すのも入れるのも利用者）。why は先に言う理由、instead は段の文の代わり。 */
  function handOver(run, outcome, why, { at = run.i, instead } = {}) {
    reportEnd(run, outcome);
    const { id, title, steps } = run.g;
    const kept = steps.map((_, k) => k).filter((k) => steps[k].do !== "open"); // 「開くだけ」の段は、案内では次の段が兼ねる
    const i = kept.findIndex((k) => k >= at);
    if (i < 0) return conclude(run, why);
    run.auto = null;
    run.g = { id, title, quiet: true, handed: true, steps: kept.map((k) => steps[k]) };
    run.logged = new Set(kept.flatMap((k, n) => (run.logged.has(k) ? [n] : [])));
    run.i = i;
    const lead = instead ? why : `${why}${RUN_TEXT.yourTurn}`; // だれが押すのかを、はっきりさせる
    run.intro = why ? `${lead}\n${instead ?? run.g.steps[i].say}` : null;
    if (why) {
      addMsg(instead ? run.intro : lead, "guide");
      say(run.intro, {});
    }
    showStep();
  }
  /**
   * 続きの始め方（［続ける］・読み込み直し）。ミモが入れた欄が計画のままなら同じ段から。
   * 見えない（小窓が閉じた）ならその画面の最初の段から、値だけが違うならその欄から、1回だけやり直す。
   */
  async function resumeRun(moving = false) {
    const run = guide;
    const step = run.g.steps[run.i];
    const alive = begin(run);
    run.auto.state = "going";
    say(step.say, {});
    const there = await reachPage(run, step, alive, moving);
    if (!alive()) return;
    if (!there) return handOver(run, "mismatch", RUN_TEXT.differs);
    await until(() => !offPlan(run), 2000, alive);
    if (!alive()) return;
    const off = offPlan(run);
    if (off) restart(run, off);
    else autoStep({ resumed: true });
  }
  function restart(run, { at, gone }) {
    // 値だけが違うときは画面がそのままなので、途中に押した段があると、同じ場所を二度押すことになる
    const twice = !gone && run.g.steps.slice(at, run.i).some((s) => s.advance === "click");
    if (run.auto.restarts > 0 || twice) return gone ? handOver(run, "mismatch", RUN_TEXT.differs, { at }) : handOver(run, "handed_over", RUN_TEXT.changed);
    run.auto.restarts++;
    run.auto.put = run.auto.put.filter((k) => k < at);
    run.i = at;
    autoStep();
  }

  // 操作中（going）に利用者が画面に触れたら止まる。ミモの部品の上と、ミモ自身が出した知らせ（isTrusted でない）は数えない。
  const MODIFIERS = ["Shift", "Control", "Alt", "Meta", "CapsLock"];
  for (const type of ["pointerdown", "keydown", "input"]) {
    addEventListener(
      type,
      (e) => {
        const run = guide;
        if (!run?.auto || run.done || !e.isTrusted) return;
        if (e.key === "Escape" && !e.isComposing) {
          // ミモだけを止める（開いている小窓を、アプリに閉じさせない）
          e.preventDefault();
          e.stopImmediatePropagation();
          return endGuide(true);
        }
        if (run.auto.state !== "going" || run.auto.pressedLast || e.target?.closest?.(".agent-layer") || MODIFIERS.includes(e.key)) return;
        pauseGuide();
      },
      true,
    );
  }

  // ---- 位置: 枠・キャラクター・吹き出し ----
  const fits = (r) => r.x >= 8 && r.y >= 8 && r.x + r.w <= innerWidth - 8 && r.y + r.h <= innerHeight - 8;
  const overlaps = (a, b) => !!b && a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  const CONTROLS = "a[href], button, input, select, textarea, [role=button], [role=link]";
  // キャラクターで、画面のボタンや入力欄をふさがない
  const coversControl = (r) =>
    [4, r.w / 2, r.w - 4].some((dx) =>
      [4, r.h / 2, r.h - 4].some((dy) => document.elementsFromPoint(r.x + dx, r.y + dy).some((el) => !el.closest(".agent-layer") && el.closest(CONTROLS))),
    );
  function spotBox() {
    const r = ui.spot.getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  }
  function union(els) {
    const rs = els.map((el) => el.getBoundingClientRect()).filter((r) => r.width || r.height);
    if (!rs.length) return null;
    const x = Math.min(...rs.map((r) => r.left));
    const y = Math.min(...rs.map((r) => r.top));
    return { x, y, w: Math.max(...rs.map((r) => r.right)) - x, h: Math.max(...rs.map((r) => r.bottom)) - y };
  }
  /** Puts the frame on the place, the character beside it and the bubble beside the character. */
  function reflow(move = false) {
    const run = guide;
    if (!run) return;
    if (run.els.some((el) => !el.isConnected)) run.els = locateStep(run); // アプリが描き直した
    const box = run.els.length ? union(run.els) : null;
    if (box) {
      Object.assign(ui.spot.style, { left: `${box.x}px`, top: `${box.y}px`, width: `${box.w}px`, height: `${box.h}px` });
      ui.spot.hidden = false;
      const cy = box.y + box.h / 2 - SIZE / 2;
      const sides = [{ x: box.x + box.w + 12, y: cy }, { x: box.x - 12 - SIZE, y: cy }];
      const ends = [{ x: box.x + box.w - SIZE, y: box.y + box.h + 12 }, { x: box.x + box.w - SIZE, y: box.y - 12 - SIZE }];
      // 横に広い場所（表など）は上下、それ以外は左右に寄りそう
      const spots = (box.w > 300 ? [...ends, ...sides] : [...sides, ...ends]).map((p) => ({ ...p, w: SIZE, h: SIZE }));
      const ok = spots.filter(fits);
      const c = ok.find((r) => !coversControl(r)) ?? ok[0] ?? { x: Math.min(spots[0].x, innerWidth - SIZE - 8), y: Math.max(8, Math.min(cy, innerHeight - SIZE - 8)) };
      place({ x: Math.round(c.x), y: Math.round(c.y) }, move && !reduceMotion);
    } else ui.spot.hidden = true;
    if (!ui.guide.hidden) placeBubble(box);
  }
  function placeBubble(box) {
    const w = ui.guide.offsetWidth;
    const h = ui.guide.offsetHeight;
    const c = { x: pos.x, y: pos.y, w: SIZE, h: SIZE };
    const clampY = (y) => Math.max(8, Math.min(y, innerHeight - h - 8));
    const left = { x: c.x - 10 - w, y: clampY(c.y) };
    const right = { x: c.x + SIZE + 10, y: clampY(c.y) };
    const sides = box && c.x + SIZE / 2 > box.x + box.w / 2 ? [right, left] : [left, right];
    const near = [...sides, { x: c.x + SIZE - w, y: c.y + SIZE + 10 }, { x: c.x + SIZE - w, y: c.y - 10 - h }];
    const byBox = box ? [{ x: box.x + box.w - w, y: box.y + box.h + 12 }, { x: box.x + box.w - w, y: box.y - 12 - h }] : [];
    const all = [...near, ...byBox].map((p) => ({ ...p, w, h }));
    const free = all.filter((r) => fits(r) && !overlaps(r, box) && !overlaps(r, c));
    const b = free.find((r) => !coversControl(r)) ?? free[0] ?? { ...left, x: Math.max(8, left.x) };
    ui.guide.style.left = `${Math.round(b.x)}px`;
    ui.guide.style.top = `${Math.round(b.y)}px`;
  }
  // 9. スクロール・窓の大きさが変わったら、次の描画でまとめて合わせ直す
  let frame = 0;
  addEventListener(
    "scroll",
    () => {
      if (mode !== "guide" || frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        reflow();
      });
    },
    { capture: true, passive: true },
  );

  // ---------- 入力 ----------
  ui.later.addEventListener("click", later);
  ui.prev.addEventListener("click", () => move(-1));
  ui.next.addEventListener("click", () => move(1));
  // トラックパッドの横スワイプ：勢いよく払うとホイールが何十回も来るので、静かになるまでは1枚だけ。縦は邪魔しない。
  const WHEEL_STEP = 40;
  const WHEEL_QUIET = 250;
  const wheel = { sum: 0, moved: false, timer: null };
  ui.cardSlot.addEventListener(
    "wheel",
    (e) => {
      if (Math.abs(e.deltaX) <= Math.abs(e.deltaY)) return;
      e.preventDefault();
      wheel.sum += e.deltaX;
      if (!wheel.moved && Math.abs(wheel.sum) >= WHEEL_STEP) {
        wheel.moved = true;
        move(Math.sign(wheel.sum));
      }
      clearTimeout(wheel.timer);
      wheel.timer = setTimeout(() => {
        wheel.sum = 0;
        wheel.moved = false;
      }, WHEEL_QUIET);
    },
    { passive: false },
  );
  // マウス（や指）でつかんで横に動かす。ボタンの上から始めたときは動かさない（押し間違いを防ぐ）。
  const DRAG_STEP = 50;
  let drag = null; // { card, x, id, dx }
  ui.cardSlot.addEventListener("pointerdown", (e) => {
    const card = e.target.closest(".agent-card");
    if (!card || e.button !== 0 || e.target.closest("button")) return;
    drag = { card, x: e.clientX, id: e.pointerId, dx: 0 };
  });
  const cancelDrag = () => {
    if (!drag) return;
    drag.card.classList.remove("dragging");
    drag.card.style.transform = "";
    drag = null;
  };
  ui.cardSlot.addEventListener("pointermove", (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    // ボタンを離している（外で離した）・カードが描き直された → つかみはおしまい
    if (!(e.buttons & 1) || !drag.card.isConnected) return cancelDrag();
    drag.dx = e.clientX - drag.x;
    if (!drag.card.classList.contains("dragging") && Math.abs(drag.dx) > 6) {
      drag.card.classList.add("dragging");
      drag.card.setPointerCapture?.(e.pointerId);
    }
    if (drag.card.classList.contains("dragging")) drag.card.style.transform = `translateX(${drag.dx * 0.6}px)`;
  });
  const endDrag = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const { card, dx } = drag;
    cancelDrag();
    if (card.isConnected && Math.abs(dx) >= DRAG_STEP) move(dx < 0 ? 1 : -1);
  };
  // パネルの外で離しても終わらせる
  addEventListener("pointerup", endDrag);
  addEventListener("pointercancel", endDrag);
  addEventListener("keydown", (e) => {
    // ← →：パネルの中にいて、文字入力欄でないときだけ（入力欄ではカーソルを動かす）
    if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && ui.panel.contains(document.activeElement) && document.activeElement !== ui.input) {
      if (move(e.key === "ArrowRight" ? 1 : -1)) e.preventDefault();
      return;
    }
    if (e.key === "Escape" && mode === "active") later();
    else if (e.key === "Escape" && mode === "guide") endGuide(true);
  });
  ui.guideNext.addEventListener("click", nextStep);
  ui.guideStop.addEventListener("click", () => endGuide(true));
  ui.guideResume.addEventListener("click", () => {
    if (!guide) return;
    guide.paused = false;
    if (guide.auto) resumeRun();
    else showStep(); // 手順の画面へ戻るところからやり直す
  });
  ui.guidePress.addEventListener("click", pressConfirmed);
  ui.guideSelf.addEventListener("click", () => guide?.auto && handOver(guide, "handed_over"));
  // アプリの小窓には、外を押すと閉じるものがある。案内・代行の間は、ミモの吹き出しを押したことをアプリに伝えず、
  // 入力中の欄からフォーカスも動かさない。
  for (const type of ["pointerdown", "mousedown", "touchstart", "click", "focusin"]) {
    ui.layer.addEventListener(type, (e) => mode === "guide" && e.stopPropagation(), { passive: true });
  }
  ui.guide.addEventListener("mousedown", (e) => e.preventDefault());
  const resume = async () => {
    if (mode === "guide") endGuide(false); // 案内の途中にキャラクターを押したら、案内をやめてパネルを開く
    snoozedUntil = 0;
    mascot.wake();
    if (mode === "active") return void activate(); // 「後で」で戻る途中なら取り消す
    await activate();
    const hello = "何かお手伝いしましょうか？ 使い方やデータのことなど、何でも聞いてください。";
    if (!queue.length && !offer && [...ui.log.querySelectorAll(".agent-msg")].at(-1)?.textContent !== hello) addMsg(hello);
    renderCard();
    ui.input.focus({ preventScroll: true });
  };
  ui.char.addEventListener("click", resume);
  ui.newer.addEventListener("click", toBottom);
  ui.log.addEventListener("scroll", () => {
    if (!atBottom()) return;
    ui.newer.hidden = true;
    if (ui.log.querySelectorAll(".agent-msg").length > LOG_MAX) toBottom();
  }, { passive: true });
  ui.peek.addEventListener("click", resume);
  ui.form.addEventListener("submit", (e) => {
    e.preventDefault();
    const text = ui.input.value.trim();
    if (!text || busy) return;
    ui.input.value = "";
    sendUser(text);
  });

  // ---------- 起動 ----------
  async function start() {
    try {
      // 再読み込みの前に出ていたカードを戻す
      const r = await api("/v1/state");
      if (r.ok) {
        const s = await r.json();
        enqueue(s.openProposals ?? [], false);
        updateBadge();
        scheduleWake(s.wakeIn);
        // 計画・要望のカード。両方あれば、あとから出したほう（番号が大きい）
        const cards = ["plan", "wish"].filter((k) => s[k]).map((kind) => ({ kind, card: s[kind] }));
        const [newest] = cards.sort((a, b) => Number(b.card.id.slice(1)) - Number(a.card.id.slice(1)));
        if (newest) setOffer(newest);
      }
    } catch {
      // 次のきっかけで取り戻す
    }
    restoreLog(); // after /v1/state: the passport is in hand, so the key names this user
    restoreGuide();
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
          <button class="agent-prev" type="button" aria-label="前の提案" hidden>‹</button>
          <span class="agent-progress"></span>
          <button class="agent-next" type="button" aria-label="次の提案" hidden>›</button>
          <button class="agent-later" type="button">後で</button>
        </div>
        <div class="agent-log" aria-live="polite"></div>
        <button class="agent-newer" type="button" hidden>新しい発言 ↓</button>
        <div class="agent-offer" aria-live="polite"></div>
        <div class="agent-card-slot" tabindex="-1"></div>
        <div class="agent-dots" aria-hidden="true"></div>
        <form class="agent-input">
          <input type="text" placeholder="使い方やデータについて質問する" aria-label="アシスタントへの質問" maxlength="2000" />
          <button type="submit">送信</button>
        </form>
      </div>
      <div class="agent-spot" hidden></div>
      <div class="agent-peek" role="status"></div>
      <button class="agent-char" type="button" aria-label="アシスタントを開く">
        <img class="agent-still" alt="" src="${CHAR}/still.png" />
        <span class="agent-anim" aria-hidden="true"></span>
        <span class="agent-badge"></span>
      </button>
      <div class="agent-guide" role="status" hidden>
        <div class="agent-guide-say"></div>
        <div class="agent-guide-values" hidden></div>
        <div class="agent-guide-actions">
          <button class="agent-guide-resume" type="button" hidden>続ける</button>
          <button class="agent-guide-next" type="button" hidden>次へ</button>
          <button class="agent-guide-press" type="button" hidden>押す</button>
          <button class="agent-guide-self" type="button" hidden>自分で押す</button>
          <button class="agent-guide-stop" type="button">やめる</button>
        </div>
      </div>`;
    document.body.append(layer);
    const $ = (s) => layer.querySelector(s);
    return {
      layer, panel: $(".agent-panel"), log: $(".agent-log"), newer: $(".agent-newer"), offer: $(".agent-offer"), cardSlot: $(".agent-card-slot"),
      progress: $(".agent-progress"), prev: $(".agent-prev"), next: $(".agent-next"), dots: $(".agent-dots"), mode: $(".agent-mode"), later: $(".agent-later"),
      form: $(".agent-input"), input: $(".agent-input input"), send: $(".agent-input button"),
      peek: $(".agent-peek"), char: $(".agent-char"), badge: $(".agent-badge"), anim: $(".agent-anim"),
      spot: $(".agent-spot"), guide: $(".agent-guide"), guideSay: $(".agent-guide-say"), guideValues: $(".agent-guide-values"),
      guideNext: $(".agent-guide-next"), guideStop: $(".agent-guide-stop"), guideResume: $(".agent-guide-resume"),
      guidePress: $(".agent-guide-press"), guideSelf: $(".agent-guide-self"),
    };
  }
})();
