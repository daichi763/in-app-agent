// 学習用ブラウザの中で動かす: 画面の押せる・入力できる場所の一覧を作る。
// 外の変数を使わない1つの関数（page.evaluate にそのまま渡す）。役割と名前の決め方は
// mimo.v1.js の locateTarget と同じ（e2e/scan.cjs が、両方が同じ答えになることを確かめる）。
// 読まないもの: 入力欄の値、表のセルの文字、表のセルの中のリンク（行のデータ）、ミモ自身の部品。

/**
 * @param {number} [max] 一覧に載せる数
 * @returns {{ title: string, items: { role: "button"|"link"|"textbox"|"checkbox"|"combobox"|"date", name: string, near: string, mark: string|null, count: number, long?: true, box: { x: number, y: number, w: number, h: number } }[] }}
 */
export function scanPage(max = 150) {
  const doc = document;
  const view = window;
  const squash = (s) => String(s == null ? "" : s).replace(/\s+/g, " ").trim();
  const cut = (s, n) => [...s].slice(0, n).join("");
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
  const visible = (el) => {
    if (el.closest(".agent-layer")) return false;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return false;
    const st = view.getComputedStyle(el);
    return st.display !== "none" && st.visibility !== "hidden";
  };
  const isField = (el) => /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName);
  const labelText = (lab) => {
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
      const t = [...(el.labels || [])].map(labelText).filter(Boolean).join(" ");
      if (t) return t;
      if (el.placeholder) return squash(el.placeholder);
      if (el.tagName === "INPUT" && /^(button|submit)$/i.test(el.type)) return squash(el.value);
      return "";
    }
    return squash(el.textContent);
  };
  // 近くの手がかり: 表のセルにあればその列の見出し、なければ前にある一番近い章の見出し（6段上まで）。
  const nearOf = (el) => {
    const cell = el.closest("td, th");
    const table = cell && cell.closest("table");
    if (table) {
      const head = [...table.rows].find((r) => r.querySelector("th"));
      const th = head && head.cells[cell.cellIndex];
      if (th && th !== cell) return squash(th.textContent);
    }
    let node = el;
    for (let up = 0; up <= 6 && node && node !== doc.body; up++, node = node.parentElement) {
      for (let sib = node.previousElementSibling; sib; sib = sib.previousElementSibling) {
        const heads = sib.matches(SECTION_HEADS) ? [sib] : [...sib.querySelectorAll(SECTION_HEADS)];
        if (heads.length) return squash(heads[heads.length - 1].textContent);
      }
    }
    return "";
  };

  const seen = new Set();
  const byKey = new Map();
  const items = [];
  const all = [];
  for (const [role, sel] of Object.entries(ROLES)) for (const el of doc.querySelectorAll(sel)) all.push([el, role]);
  // 文書の順に並べる。1つの要素は最初の役割だけ。
  all.sort((a, b) => (a[0] === b[0] ? 0 : a[0].compareDocumentPosition(b[0]) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
  for (const [el, role] of all) {
    if (seen.has(el)) continue;
    seen.add(el);
    if (!visible(el)) continue;
    if (role === "link" && el.closest("td")) continue; // a row's own link holds the row's data
    const name = cut(nameOf(el), 60);
    if (!name) continue;
    const near = cut(nearOf(el), 40);
    const key = `${role}\u0000${name}\u0000${near}`;
    const hit = byKey.get(key);
    if (hit) {
      hit.count++;
      continue;
    }
    if (items.length >= max) continue;
    const r = el.getBoundingClientRect();
    const box = { x: Math.round(r.left + view.scrollX), y: Math.round(r.top + view.scrollY), w: Math.round(r.width), h: Math.round(r.height) };
    const item = { role, name, near, mark: el.getAttribute("data-mimo-target"), count: 1, ...(el.tagName === "TEXTAREA" ? { long: true } : {}), box };
    byKey.set(key, item);
    items.push(item);
  }
  return { title: cut(squash(doc.title), 60), items };
}
