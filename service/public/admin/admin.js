// ミモの管理画面。サービスの /v1/admin/ai を、管理用のトークンで読み書きする。
(() => {
  const $ = (s) => document.querySelector(s);
  const TOKEN_KEY = "mimo-admin-token";
  let data = null; // サーバーから読んだもの（設定・モデル・おすすめ・キー・利用額）

  const say = (text, kind = "") => {
    $("#message").textContent = text;
    $("#message").className = kind;
  };

  async function api(method, body) {
    const token = sessionStorage.getItem(TOKEN_KEY) || "";
    // トークンは英数字と記号だけ。日本語などが混じるとブラウザが送れないので、送らずに違うと伝える。
    if (!/^[\x21-\x7e]+$/.test(token)) throw new Error("トークンが違います。");
    const res = await fetch("/v1/admin/ai", {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401) throw new Error("トークンが違います。");
    if (res.status === 404) throw new Error("管理画面が有効になっていません（サービスに ADMIN_TOKEN を設定してください）。");
    if (res.status === 400) throw new Error("保存できない組み合わせです。");
    if (!res.ok) throw new Error(`読み込めませんでした（${res.status}）。`);
    return res.json();
  }

  const provider = () => document.querySelector('input[name="provider"]:checked')?.value;
  const price = (m) => `$${m.input} / $${m.output}`;

  /** 提供元のモデルだけを選択肢にし、値を入れる（無ければおすすめ）。 */
  function fillSelects(p, routes) {
    for (const sel of document.querySelectorAll("select[data-trigger]")) {
      sel.replaceChildren(
        ...data.models.filter((m) => m.provider === p).map((m) => {
          const o = document.createElement("option");
          o.value = m.id;
          o.textContent = `${m.label}${m.short ? "（小）" : ""}　${price(m)}`;
          return o;
        }),
      );
      const want = routes?.[sel.dataset.trigger];
      sel.value = data.models.some((m) => m.id === want && m.provider === p) ? want : data.presets[p][sel.dataset.trigger];
    }
  }

  function render() {
    const s = data.settings;
    document.querySelector(`input[name="provider"][value="${s.provider}"]`).checked = true;
    fillSelects(s.provider, s.routes);
    for (const p of ["anthropic", "openai"]) {
      const el = $(`#key-${p}`);
      el.textContent = data.keys[p] ? "キー設定済み" : "キー未設定";
      el.className = `key ${data.keys[p] ? "set" : "unset"}`;
    }
    $("#updated").textContent = s.updated_at ? `最後の保存: ${new Date(s.updated_at).toLocaleString("ja-JP")}` : "まだ保存していません（サービスの既定の設定で動いています）。";
    const label = (id) => data.models.find((m) => m.id === id)?.label || id;
    $("#usage").replaceChildren(
      ...(data.usage.length ? data.usage : [null]).map((u) => {
        const tr = document.createElement("tr");
        const cells = u ? [label(u.model), `${u.calls.toLocaleString()} 回`, `${Math.round(u.yen).toLocaleString()} 円`] : ["今月はまだ使っていません", "", ""];
        for (const c of cells) {
          const td = document.createElement("td");
          td.textContent = c;
          tr.append(td);
        }
        return tr;
      }),
    );
    $("#settings").hidden = false;
    $("#login").hidden = true;
  }

  async function load() {
    try {
      data = await api("GET");
      say("");
      render();
    } catch (e) {
      sessionStorage.removeItem(TOKEN_KEY);
      $("#settings").hidden = true;
      $("#login").hidden = false;
      say(e.message, "error");
    }
  }

  $("#open").addEventListener("click", () => {
    sessionStorage.setItem(TOKEN_KEY, $("#token").value.trim());
    load();
  });
  $("#token").addEventListener("keydown", (e) => e.key === "Enter" && $("#open").click());
  for (const r of document.querySelectorAll('input[name="provider"]')) r.addEventListener("change", () => fillSelects(provider(), null));
  $("#preset").addEventListener("click", () => fillSelects(provider(), null));
  $("#save").addEventListener("click", async () => {
    const routes = {};
    for (const sel of document.querySelectorAll("select[data-trigger]")) routes[sel.dataset.trigger] = sel.value;
    $("#save").disabled = true;
    try {
      data = await api("PUT", { provider: provider(), routes });
      render();
      say("保存しました。次に話しかけたときから切り替わります。", "ok");
    } catch (e) {
      say(e.message, "error");
    } finally {
      $("#save").disabled = false;
    }
  });

  if (sessionStorage.getItem(TOKEN_KEY)) load();
})();
