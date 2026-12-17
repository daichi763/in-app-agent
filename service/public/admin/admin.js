// ミモの管理画面。サービスの /v1/admin/ai と /v1/admin/guides を、管理用のトークンで読み書きする。
(() => {
  const $ = (s) => document.querySelector(s);
  const TOKEN_KEY = "mimo-admin-token";
  let data = null; // サーバーから読んだもの（設定・モデル・おすすめ・キー・利用額）

  const say = (text, kind = "") => {
    $("#message").textContent = text;
    $("#message").className = kind;
  };

  async function api(method, body, path = "/v1/admin/ai") {
    const token = sessionStorage.getItem(TOKEN_KEY) || "";
    // トークンは英数字と記号だけ。日本語などが混じるとブラウザが送れないので、送らずに違うと伝える。
    if (!/^[\x21-\x7e]+$/.test(token)) throw new Error("トークンが違います。");
    const res = await fetch(path, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401) throw new Error("トークンが違います。");
    if (res.status === 404) throw new Error("管理画面が有効になっていません（サービスに ADMIN_TOKEN を設定してください）。");
    if (res.status === 400) throw new Error((await res.json().catch(() => null))?.error || "保存できない組み合わせです。");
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

  // ---------- 画面の案内 ----------
  const STATUS = { draft: "下書き", approved: "使用中", broken: "要確認", disabled: "使わない" };
  let guides = null; // 一覧（アプリ・版・手順）
  let detail = null; // 開いている手順

  const cell = (text, cls) => {
    const td = document.createElement("td");
    if (cls) {
      const span = document.createElement("span");
      span.className = cls;
      span.textContent = text;
      td.append(span);
    } else td.textContent = text;
    return td;
  };
  const statusOf = (g) =>
    g.status === "approved" && g.verified_version !== guides.current_version
      ? { text: "使用中（版が変わったため停止中）", cls: "status stale" }
      : { text: STATUS[g.status] || g.status, cls: `status ${g.status}` };

  async function loadGuides(app) {
    guides = await api("GET", undefined, `/v1/admin/guides${app ? `?app=${encodeURIComponent(app)}` : ""}`);
    const sel = $("#guide-app");
    sel.replaceChildren(
      ...guides.apps.map((a) => {
        const o = document.createElement("option");
        o.value = a.app_id;
        o.textContent = a.manifest_version ? `${a.app_id}（版 ${a.manifest_version}）` : a.app_id;
        return o;
      }),
    );
    if (guides.app) sel.value = guides.app;
    $("#guide-stale").textContent = guides.stale ? `アプリの版が変わったため止まっている手順: ${guides.stale}件（学び直すと再開します）` : "";
    $("#guide-list").replaceChildren(
      ...(guides.guides.length ? guides.guides : [null]).map((g) => {
        const tr = document.createElement("tr");
        if (!g) {
          tr.append(cell("手順はまだありません"));
          return tr;
        }
        const open = document.createElement("button");
        open.type = "button";
        open.className = "link";
        open.textContent = g.title;
        open.addEventListener("click", () => openGuide(g.id).catch((e) => say(e.message, "error")));
        const first = document.createElement("td");
        first.append(open);
        const st = statusOf(g);
        tr.append(first, cell(st.text, st.cls), cell(`${g.steps}`), cell(g.verified_version || "—"), cell(`${g.misses} 回`));
        return tr;
      }),
    );
    if (detail && !guides.guides.some((g) => g.id === detail.id)) closeGuide();
  }

  function closeGuide() {
    detail = null;
    $("#guide-detail").hidden = true;
  }

  function renderGuide() {
    const st = statusOf(detail);
    $("#guide-detail-title").textContent = `${detail.title}（${st.text}）`;
    $("#guide-title").value = detail.title;
    $("#guide-phrases").value = detail.phrases.join("\n");
    $("#guide-steps").replaceChildren(
      ...detail.steps.map((s) => {
        const li = document.createElement("li");
        const where = document.createElement("div");
        where.className = "where";
        where.textContent = `画面: ${s.page}　場所: ${s.target ? s.target.label : "（場所がありません）"}　${s.advance === "click" ? "押すと次へ" : "［次へ］で進む"}${s.misses ? `　見つからなかった: ${s.misses} 回` : ""}`;
        const input = document.createElement("input");
        input.type = "text";
        input.className = "guide-say";
        input.maxLength = 60;
        input.value = s.say;
        input.setAttribute("aria-label", "吹き出しの一言");
        li.append(where, input);
        return li;
      }),
    );
    $("#guide-use").disabled = detail.status === "approved";
    $("#guide-off").disabled = detail.status === "disabled";
    $("#guide-detail").hidden = false;
  }

  const guidePath = () => `/v1/admin/guides/${encodeURIComponent(guides.app)}/${encodeURIComponent(detail.id)}`;

  async function openGuide(id) {
    detail = await api("GET", undefined, `/v1/admin/guides/${encodeURIComponent(guides.app)}/${encodeURIComponent(id)}`);
    renderGuide();
  }

  async function patchGuide(body, done) {
    const buttons = ["#guide-use", "#guide-off", "#guide-save"].map((s) => $(s));
    for (const b of buttons) b.disabled = true;
    try {
      detail = await api("PATCH", body, guidePath());
      await loadGuides(guides.app);
      renderGuide();
      say(done, "ok");
    } catch (e) {
      say(e.message, "error");
      renderGuide();
    }
  }

  $("#guide-app").addEventListener("change", () => {
    closeGuide();
    loadGuides($("#guide-app").value).catch((e) => say(e.message, "error"));
  });
  $("#guide-save").addEventListener("click", () =>
    patchGuide(
      {
        title: $("#guide-title").value,
        phrases: $("#guide-phrases").value.split("\n").map((x) => x.trim()).filter(Boolean),
        says: [...document.querySelectorAll("#guide-steps .guide-say")].map((i) => i.value),
      },
      "保存しました。",
    ),
  );
  $("#guide-use").addEventListener("click", () => patchGuide({ status: "approved" }, "使うにしました。アプリの版で確かめた手順だけが利用者に出ます。"));
  $("#guide-off").addEventListener("click", () => patchGuide({ status: "disabled" }, "使わないにしました。"));

  async function load() {
    try {
      data = await api("GET");
      say("");
      render();
      await loadGuides(guides?.app);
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
