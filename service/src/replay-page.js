// 学習用ブラウザの中で動かす: 段の場所を探す、押す・入れる、そのあとの画面の様子を見る。
// 外の変数を使わない1つの関数（scan-page.js と同じ）。場所の見つけ方と押し方は、使うときと同じ部品
// （mimo.v1.js の <mimo-locate> と <mimo-act>）を受け取って使う。
// 画面から持ち出すのは、数・はい/いいえ・小窓の見出しだけ。

/** @param {any} parts locateTarget, pressable, hasValue, putValue */
export function replayPage({ locateTarget, pressable, hasValue, putValue }) {
  const DIALOG = "[role=dialog], [role=alertdialog], [aria-modal=true], dialog[open]";
  const squash = (s) => String(s == null ? "" : s).replace(/\s+/g, " ").trim();
  // base: 画面を開いたときからあった小窓と層。null は、押して移った先で、開いたときの様子が分からない。
  const state = (window.__mimoReplay ??= { base: null, pressed: null, invalid: false, listening: false });
  if (!state.listening) {
    state.listening = true;
    addEventListener("invalid", () => (state.invalid = true), true);
  }
  const shown = (el) => {
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && st.display !== "none" && st.visibility !== "hidden";
  };
  /** 画面をほとんど覆う層。役割の印のない小窓は、うしろの幕で見分ける。 */
  const layerOf = (el) => {
    for (let x = el; x && x !== document.body && x !== document.documentElement; x = x.parentElement) {
      const r = x.getBoundingClientRect();
      if (/^(fixed|absolute)$/.test(getComputedStyle(x).position) && r.width >= innerWidth * 0.9 && r.height >= innerHeight * 0.9) return x;
    }
    return null;
  };
  const dialogs = () => [...document.querySelectorAll(DIALOG)].filter(shown);
  const topLayer = () => layerOf(document.elementFromPoint(innerWidth / 2, innerHeight / 2));

  /** 段の場所。ミモの段は完全に同じものを数え、利用者の段は案内と同じ見つけ方。 */
  const places = (target, user) => (user ? locateTarget(target) : locateTarget({ ...target, kind: "scope" }, document, true));
  /** 場所がある小窓の見出しと名前。どちらもなければ中の文の初め。 */
  const headingOf = (el) => {
    const layer = layerOf(el);
    const box = el.closest(DIALOG) ?? (layer && state.base && !state.base.has(layer) ? layer : null);
    if (!box) return "";
    const by = (box.getAttribute("aria-labelledby") ?? "").split(/\s+/).filter(Boolean).map((id) => document.getElementById(id)?.textContent);
    const heads = [box.getAttribute("aria-label"), by.join(" "), box.querySelector("h1, h2, h3, h4, h5, h6, legend")?.textContent].map(squash).filter(Boolean);
    return [...([...new Set(heads)].join(" ") || squash(box.textContent))].slice(0, 80).join("");
  };
  /** 利用者の段の場所を、どう扱うか。 */
  const kindOf = (el) => {
    if (el.matches("select, [role=combobox]")) return "select";
    if (el.matches("input[type=checkbox], [role=checkbox]")) return "check";
    if (el.matches("textarea, input:not([type=button], [type=submit], [type=reset], [type=image], [type=file]), [role=textbox], [role=searchbox]")) return "fill";
    return "click";
  };
  /** 欄に入る形にした試しの値。候補を決めていなければ、画面の2番目（1つだけならそれ）。 */
  const trial = (el, how, value, user) => {
    if (how === "select" && value === undefined) {
      const options = [...(el.options ?? [])].filter((o) => !o.matches(":disabled"));
      return (options[1] ?? options[0])?.label;
    }
    if (how !== "fill" || typeof value !== "string") return value;
    if (el.type === "number" || /^(numeric|decimal)$/.test(el.inputMode)) return el.min || "1";
    if (user && el.type === "month") return value.slice(0, 7);
    return el.maxLength >= 0 ? value.slice(0, el.maxLength) : value;
  };
  const press = (el) => {
    state.pressed = el;
    state.invalid = false;
    setTimeout(() => el.click(), 0); // the answer must be back before the page goes away
  };

  return {
    /** 画面を開いたところ。いまある小窓は、押して出たものと数えない。 */
    opened() {
      state.base = new Set([...dialogs(), topLayer()].filter(Boolean));
    },
    /**
     * いくつあるか。ミモが1つに絞れて、いま押してよいか（利用者の段は最初の1つ）。
     * modal: 開いている間は外のものを一切押せない小窓（ブラウザの dialog）がある。使うときに、ミモの［押す］［やめる］が押せない。
     */
    find(target, user) {
      const els = places(target, user);
      if (els[0] && !pressable(els[0])) els[0].scrollIntoView({ block: "center" });
      const modal = !!document.querySelector("dialog:modal");
      return { n: els.length, modal, ready: !modal && (user ? els.length > 0 : els.length === 1) && pressable(els[0]) };
    },
    /** 押す・入れる。put は入れられたか（押したときはない）。 */
    act(target, user, how, value) {
      const el = places(target, user)[0];
      const kind = user ? kindOf(el) : how;
      const out = { heading: headingOf(el), long: el.tagName === "TEXTAREA" };
      if (kind === "click") {
        press(el);
        return out;
      }
      state.pressed = null;
      state.invalid = false;
      const v = trial(el, kind, value, user);
      return { ...out, how: kind, value: v, put: v !== undefined && putValue(el, kind, v) };
    },
    /** 入れた欄が、すべて見えて入れた値のままなら null。見えなければ "gone"、値が違えば "changed"。 */
    off(puts) {
      let why = null;
      for (const { target, how, value } of puts) {
        const els = places(target, false);
        if (els.length !== 1) return "gone";
        if (!hasValue(els[0], how, value)) why = "changed";
      }
      return why;
    },
    /** 押した・入れたあとの様子。 */
    after() {
      const el = state.pressed;
      const r = el && el.isConnected && [...el.getClientRects()].find((x) => x.width && x.height);
      const top = r && document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      const over = !!top && !el.contains(top) && !top.contains(el);
      // 押して移った先では、役割の印のある小窓だけを数える（層は、もともとの作りかもしれない）。
      const now = state.base ? [...dialogs(), topLayer()] : dialogs();
      const covered = over || now.some((x) => x && !state.base?.has(x));
      return { covered, invalid: state.invalid || [...document.querySelectorAll('[aria-invalid="true"]')].some(shown) };
    },
    /** 案内の見つけ方で、いま見えるか。 */
    sees: (targets) => targets.map((t) => locateTarget(t).length > 0),
    /** 一覧の1件（名前が長いと切られている）の、最初の1つを押す。 */
    hit(target) {
      const el = locateTarget(target, document, true)[0] ?? locateTarget(target)[0];
      if (el && !pressable(el)) el.scrollIntoView({ block: "center" });
      if (!el || !pressable(el)) return false;
      press(el);
      return true;
    },
  };
}
