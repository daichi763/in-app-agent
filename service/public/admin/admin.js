// ミモの管理画面。サービスの /v1/admin/* を、管理用のトークンで読み書きする。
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
    if (res.status === 400 || res.status === 409) throw new Error((await res.json().catch(() => null))?.error || "保存できない組み合わせです。");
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
  const RUN = { allowed: { text: "許可済み", cls: "status approved" }, waiting: { text: "許可待ち", cls: "status stale" }, none: { text: "案内だけ", cls: "status" } };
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
        const learned = g.learned_version ? `${g.learned_version}${g.learned_at ? `（${new Date(g.learned_at).toLocaleDateString("ja-JP")}）` : ""}` : "—";
        const run = RUN[g.run] || { text: "—" };
        tr.append(first, cell(st.text, st.cls), cell(run.text, run.cls), cell(`${g.steps}`), cell(learned), cell(g.verified_version || "—"), cell(`${g.misses} 回`));
        return tr;
      }),
    );
    if (detail && !guides.guides.some((g) => g.id === detail.id)) closeGuide();
  }

  function closeGuide() {
    detail = null;
    $("#guide-detail").hidden = true;
  }

  function renderTie() {
    $("#guide-tie").hidden = !detail.related_action;
    $("#guide-tie-name").textContent = `結び付いたミモのボタン: ${detail.related_label || detail.related_action}`;
  }

  function renderGuide() {
    const st = statusOf(detail);
    $("#guide-detail-title").textContent = `${detail.title}（${st.text}）`;
    $("#guide-note").textContent = detail.note || "";
    $("#guide-note").hidden = !detail.note;
    $("#guide-title").value = detail.title;
    $("#guide-phrases").value = detail.phrases.join("\n");
    renderTie();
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
        if (s.shot) li.append(shotFigure(s));
        return li;
      }),
    );
    $("#guide-use").disabled = detail.status === "approved";
    $("#guide-off").disabled = detail.status === "disabled";
    renderRun();
    $("#guide-detail").hidden = false;
  }

  // ---------- 代わりに操作 ----------
  const PARAM_KIND = { text: "文字", date: "日付", month: "月", choice: "選択", bool: "はい・いいえ" };

  /** 学習で見たことを文にする。区分はここでは変えられない。 */
  function effectText(run) {
    const last = run.lines[run.lines.length - 1];
    const press = last && last.do === "click" ? `: ［${last.label}］` : "";
    if (run.effect === "view") return "データは変わりません";
    if (run.effect === "change") return `最後に変わります${press}`;
    if (run.effect === "unknown") return `変わることがあります${press}`;
    return `案内だけ${run.reason ? `（${run.reason}）` : ""}`;
  }
  function lineText(l, run) {
    const p = run.params.find((x) => x.name === l.param);
    const what = p ? `「${p.label}」` : "決まった値";
    if (l.do === "open") return `${l.label} の画面を開く`;
    if (l.do === "click") return `［${l.label}］を押す`;
    if (l.do === "fill") return `${l.label}に${what}を入れる`;
    if (l.do === "select") return `${l.label}で${what}を選ぶ`;
    if (l.do === "check") return `${l.label}の印を${what}のとおりにする`;
    return `${l.label}は、利用者が自分で操作する`;
  }
  function paramRow(p) {
    const row = document.createElement("div");
    row.className = "param";
    row.dataset.name = p.name;
    const ask = document.createElement("label");
    ask.textContent = `${p.label}（${PARAM_KIND[p.kind] || p.kind}${p.choices ? `: ${p.choices.join("・")}` : ""}）の聞き方`;
    const input = document.createElement("input");
    input.type = "text";
    input.maxLength = 60;
    input.value = p.ask;
    ask.append(input);
    const must = document.createElement("label");
    must.className = "check";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = p.required;
    must.append(box, " 必ず聞く");
    row.append(ask, must);
    return row;
  }
  function renderRun() {
    const run = detail.run;
    $("#run").hidden = !run;
    if (!run) return;
    $("#run-effect").textContent = effectText(run);
    const reason = run.effect === "none" ? "" : run.reason || "";
    $("#run-reason").textContent = reason;
    $("#run-reason").hidden = !reason;
    const stopped = run.allowed && run.verified_version !== guides.current_version ? "（版が変わったため停止中）" : "";
    $("#run-facts").textContent = [
      `許可: ${run.allowed ? `しています${stopped}` : "していません"}`,
      `確かめた版: ${run.verified_version || "—"}`,
      ...(run.download ? ["終わりにダウンロードがあります"] : []),
      `画面が違って止まった（30日）: ${run.mismatches} 回`,
    ].join("　");
    $("#run-lines").replaceChildren(
      ...run.lines.map((l) => {
        const li = document.createElement("li");
        li.textContent = lineText(l, run);
        return li;
      }),
    );
    $("#run-params").replaceChildren(...run.params.map(paramRow));
    $("#run-params-box").hidden = !run.params.length;
    $("#run-ack").checked = false;
    $("#run-warned").hidden = !run.warned || run.allowed || run.effect === "none";
    $("#run-allow").hidden = run.allowed;
    $("#run-allow").disabled = run.effect === "none";
    $("#run-stop").hidden = !run.allowed;
  }
  async function patchRun(body, done) {
    const buttons = ["#run-allow", "#run-stop", "#run-params-save"].map((s) => $(s));
    for (const b of buttons) b.disabled = true;
    try {
      detail = { ...detail, run: (await api("PATCH", body, guidePath("runs"))).run };
      await loadGuides(guides.app);
      renderRun();
      say(done, "ok");
    } catch (e) {
      say(e.message, "error");
    } finally {
      for (const b of buttons) b.disabled = false;
      $("#run-allow").disabled = detail?.run?.effect === "none";
    }
  }
  const paramsOnScreen = () =>
    [...document.querySelectorAll("#run-params .param")].map((row) => ({
      name: row.dataset.name,
      ask: row.querySelector('input[type="text"]').value,
      required: row.querySelector('input[type="checkbox"]').checked,
    }));
  // 許すのは、いま画面に出ている内容（直した聞き方も一緒に保存する）。
  $("#run-allow").addEventListener("click", () =>
    patchRun({ allowed: true, ack: $("#run-ack").checked, params: paramsOnScreen() }, "代わりに操作することを許しました。利用者が承認したときだけ動きます。"),
  );
  $("#run-stop").addEventListener("click", () => patchRun({ allowed: false }, "代わりに操作するのをやめました。案内はそのまま使えます。"));
  $("#run-params-save").addEventListener("click", () => patchRun({ params: paramsOnScreen() }, "聞くことを保存しました。"));

  // ---------- できなかった要望 ----------
  async function loadRequests() {
    if (!guides || !guides.app) return;
    const { requests } = await api("GET", undefined, `/v1/admin/requests?app=${encodeURIComponent(guides.app)}`);
    $("#requests-app").textContent = `アプリ: ${guides.app}（上の「画面の案内」で選んだアプリ）`;
    $("#request-list").replaceChildren(
      ...(requests.length ? requests : [null]).map((r) => {
        const tr = document.createElement("tr");
        if (!r) {
          tr.append(cell("要望はまだありません"));
          return tr;
        }
        const last = document.createElement("td");
        const b = document.createElement("button");
        b.type = "button";
        b.className = r.done ? "link" : "secondary";
        b.textContent = r.done ? "対応済み（戻す）" : "対応済みにする";
        b.addEventListener("click", async () => {
          b.disabled = true;
          try {
            await api("PATCH", { done: !r.done }, `/v1/admin/requests/${r.id}`);
            await loadRequests();
          } catch (e) {
            b.disabled = false;
            say(e.message, "error");
          }
        });
        last.append(b);
        if (r.done) tr.className = "done";
        tr.append(cell(new Date(r.at).toLocaleString("ja-JP")), cell(r.tenant_id), cell(r.wish), cell(r.purpose), last);
        return tr;
      }),
    );
  }

  // 学習のときの画面写真に、その段の場所の枠を重ねる。写真はトークン付きで読む。
  const shots = new Map(); // page → object URL
  async function shotUrl(page) {
    const key = `${guides.app}/${page}`;
    if (!shots.has(key)) {
      shots.set(
        key,
        (async () => {
          const token = sessionStorage.getItem(TOKEN_KEY) || "";
          const res = await fetch(`/v1/admin/learn/${encodeURIComponent(guides.app)}/shots/${encodeURIComponent(page)}`, { headers: { Authorization: `Bearer ${token}` } });
          if (!res.ok) throw new Error(`shot ${res.status}`);
          return URL.createObjectURL(await res.blob());
        })(),
      );
    }
    return shots.get(key);
  }
  function shotFigure(s) {
    const fig = document.createElement("div");
    fig.className = "shot";
    const img = document.createElement("img");
    img.alt = `${s.page} の画面（学習用アカウント）`;
    img.width = s.shot.width;
    img.height = s.shot.height;
    fig.append(img);
    const b = s.target && s.target.box;
    if (b) {
      const box = document.createElement("div");
      box.className = "guide-box";
      const pct = (v, of) => `${(v / of) * 100}%`;
      Object.assign(box.style, { left: pct(b.x, s.shot.width), top: pct(b.y, s.shot.height), width: pct(b.w, s.shot.width), height: pct(b.h, s.shot.height) });
      fig.append(box);
    }
    shotUrl(s.page).then((u) => (img.src = u), () => fig.remove());
    return fig;
  }

  const guidePath = (what = "guides") => `/v1/admin/${what}/${encodeURIComponent(guides.app)}/${encodeURIComponent(detail.id)}`;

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
    loadGuides($("#guide-app").value)
      .then(() => Promise.all([loadLearn(), loadRequests()]))
      .catch((e) => say(e.message, "error"));
  });

  // ---------- 使い方の学習 ----------
  const STAGE = { scan: "画面を見ています", explore: "押すと出る場所を見ています", draft: "下書きを作っています", check: "画面で確かめています", save: "保存しています" };
  const TRIGGER = { manual: "手動", version: "版の変化" };
  let learn = null;
  let poll = null;

  function resultOf(r) {
    if (r.status === "queued") return "待っています";
    if (r.status === "running") return `学習中（${STAGE[r.stage] || "準備中"}）`;
    if (r.status === "failed") return `失敗: ${r.error || ""}`;
    let s = null;
    try {
      s = JSON.parse(r.summary || "null");
    } catch {}
    if (!s) return "完了";
    const parts = [];
    if (s.kept) parts.push(`使い続け ${s.kept}`);
    if (s.updated_places) parts.push(`場所を更新 ${s.updated_places}`);
    if (s.broken) parts.push(`要確認 ${s.broken}`);
    if (s.drafts) parts.push(`下書き ${s.drafts}`);
    if (s.unverified) parts.push(`確かめられなかった下書き ${s.unverified}`);
    if (s.runs) parts.push(`代わりに操作できる手順 ${s.runs}`);
    if (s.runs_none) parts.push(`案内だけの手順 ${s.runs_none}`);
    if (s.runs_lost) parts.push(`許可が外れた手順 ${s.runs_lost}`);
    if (s.runs_skipped) parts.push("書き込みを止められなかったため、代わりに操作は確かめていません");
    return `完了${parts.length ? `（${parts.join("・")}）` : ""}`;
  }

  function renderLearn() {
    const a = learn.account || {};
    const f = a.login_fields || {};
    $("#learn-app").textContent = `アプリ: ${learn.app}（下の「画面の案内」で選んだアプリ）`;
    $("#learn-login-url").value = a.login_url || "";
    $("#learn-tenant").value = a.tenant_id || "";
    $("#learn-user").value = a.user_id || "";
    $("#learn-cap").value = a.cap_yen ?? 3000;
    $("#learn-token-path").value = a.token_path && a.token_path !== "/mimo/token" ? a.token_path : "";
    $("#learn-field-user").value = f.user || "";
    $("#learn-field-password").value = f.password || "";
    $("#learn-field-submit").value = f.submit || "";
    const label = (id) => learn.models.find((m) => m.id === id)?.label || id;
    const sel = $("#learn-model");
    const rec = document.createElement("option");
    rec.value = "";
    rec.textContent = `おすすめ（${label(learn.default_model)}）`;
    sel.replaceChildren(
      rec,
      ...learn.models.map((m) => {
        const o = document.createElement("option");
        o.value = m.id;
        o.textContent = m.label;
        return o;
      }),
    );
    sel.value = a.model || "";
    const creds = $("#learn-creds");
    creds.textContent = learn.credentials_set ? "設定済み" : `未設定（wrangler secret put ${learn.secret_name} で設定します）`;
    creds.className = `key ${learn.credentials_set ? "set" : "unset"}`;
    const active = learn.runs.find((r) => r.status === "queued" || r.status === "running");
    $("#learn-start").disabled = Boolean(active);
    $("#learn-status").textContent = active ? resultOf(active) : learn.stale ? `アプリの版が変わったため止まっている手順: ${learn.stale}件` : "";
    $("#learn-month").textContent = `今月の学習の費用: ${Math.round(learn.month_cost_yen).toLocaleString()} 円（上限 ${(a.cap_yen ?? 3000).toLocaleString()} 円。上限に達すると自動の学び直しは止まります）`;
    $("#learn-runs").replaceChildren(
      ...(learn.runs.length ? learn.runs : [null]).map((r) => {
        const tr = document.createElement("tr");
        if (!r) {
          tr.append(cell("まだ学習していません"));
          return tr;
        }
        const res = cell(resultOf(r));
        if (r.status === "failed") res.className = "failed";
        tr.append(cell(new Date(r.created_at).toLocaleString("ja-JP")), cell(r.version || "—"), cell(TRIGGER[r.trigger] || r.trigger), res, cell(`${Math.round(r.cost_yen).toLocaleString()} 円`));
        return tr;
      }),
    );
    clearTimeout(poll);
    if (active) poll = setTimeout(() => loadLearn(true).catch((e) => say(e.message, "error")), 3000);
  }

  async function loadLearn(polling = false) {
    if (!guides || !guides.app) return;
    const wasActive = learn && learn.runs.some((r) => r.status === "queued" || r.status === "running");
    learn = await api("GET", undefined, `/v1/admin/learn?app=${encodeURIComponent(guides.app)}`);
    renderLearn();
    const nowActive = learn.runs.some((r) => r.status === "queued" || r.status === "running");
    if (polling && wasActive && !nowActive) {
      shots.clear();
      await loadGuides(guides.app);
      if (detail) await openGuide(detail.id);
    }
  }

  $("#learn-save").addEventListener("click", async () => {
    const fields = { user: $("#learn-field-user").value.trim(), password: $("#learn-field-password").value.trim(), submit: $("#learn-field-submit").value.trim() };
    const body = {
      login_url: $("#learn-login-url").value.trim(),
      tenant_id: $("#learn-tenant").value.trim(),
      user_id: $("#learn-user").value.trim(),
      token_path: $("#learn-token-path").value.trim() || null,
      login_fields: fields.user || fields.password || fields.submit ? fields : null,
      model: $("#learn-model").value || null,
      cap_yen: $("#learn-cap").value.trim() === "" ? null : Number($("#learn-cap").value),
    };
    $("#learn-save").disabled = true;
    try {
      await api("PUT", body, `/v1/admin/learn/${encodeURIComponent(guides.app)}/account`);
      await loadLearn();
      say("保存しました。", "ok");
    } catch (e) {
      say(e.message, "error");
    } finally {
      $("#learn-save").disabled = false;
    }
  });
  $("#learn-start").addEventListener("click", async () => {
    $("#learn-start").disabled = true;
    try {
      await api("POST", undefined, `/v1/admin/learn/${encodeURIComponent(guides.app)}/start`);
      say("学習を始めました。数分かかります。", "ok");
      await loadLearn();
    } catch (e) {
      say(e.message, "error");
      $("#learn-start").disabled = false;
    }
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
  // 結び付きだけを変える。書きかけの題名や一言は、そのまま残す。
  $("#guide-untie").addEventListener("click", async () => {
    const b = $("#guide-untie");
    b.disabled = true;
    try {
      const { related_action, related_label } = await api("PATCH", { related_action: null }, guidePath());
      detail = { ...detail, related_action, related_label };
      renderTie();
      say("結び付きを外しました。", "ok");
    } catch (e) {
      say(e.message, "error");
    } finally {
      b.disabled = false;
    }
  });

  // ---------- アカウント（クレジット） ----------
  const STATE = { ok: "利用中", on_purchase: "購入分を利用中", stopped_no_credits: "クレジット切れ", stopped_cap: "上限に到達" };
  const KIND = { purchase: "購入", refund: "返金", grant: "付与", adjust: "調整" };
  const num = (n) => (Math.round(n * 10) / 10).toLocaleString("ja-JP");
  const day = (ms) => (ms ? new Date(ms).toLocaleDateString("ja-JP") : "—");
  const enc = encodeURIComponent;
  let accounts = null; // 一覧（apps・accounts）
  let account = null; // 開いている会社 { app, tenant, account, history, usage }
  let grantRef = null; // 付与・調整の番号（二度押しで二重に記録しないため。会社を開くたびに新しくする）
  const tr = (...cells) => {
    const r = document.createElement("tr");
    r.append(...cells.map((c) => (c instanceof Node ? c : cell(String(c)))));
    return r;
  };
  const rows = (sel, items, make, empty) => $(sel).replaceChildren(...(items.length ? items.map(make) : [tr(empty)]));

  async function loadAccounts() {
    const app = $("#accounts-app").value || "";
    const sort = $("#accounts-sort").value;
    accounts = await api("GET", undefined, `/v1/admin/accounts?sort=${sort}${app ? `&app=${enc(app)}` : ""}`);
    const sel = $("#accounts-app");
    sel.replaceChildren(
      ...[["", "すべて"], ...accounts.apps.map((a) => [a, a])].map(([v, t]) => {
        const o = document.createElement("option");
        o.value = v;
        o.textContent = t;
        return o;
      }),
    );
    sel.value = app;
    rows("#accounts-list tbody", accounts.accounts, (a) => {
      const open = document.createElement("button");
      open.type = "button";
      open.className = "link";
      open.textContent = a.name || a.tenant_id;
      open.addEventListener("click", () => openAccount(a.app_id, a.tenant_id).catch((e) => say(e.message, "error")));
      const name = document.createElement("td");
      name.append(open);
      return tr(a.app_id, name, num(a.used), num(a.allowance), num(a.purchased), num(a.cap), day(a.last_used_at), cell(STATE[a.state] || a.state, `status ${a.state}`));
    }, "アカウントはまだありません");
    const m = await api("GET", undefined, "/v1/admin/credit-months");
    $("#credit-month").textContent = m.month;
    rows("#credit-months tbody", m.months, (x) => tr(x.app_id, num(x.cost_yen), num(x.credits_used), num(x.credits_purchased), num(x.credits_refunded), num(x.credits_granted), num(x.learn_cost_yen)), "今月の記録はまだありません");
    const form = $("#credit-settings");
    form.hidden = !app;
    if (app) {
      const s = await api("GET", undefined, `/v1/admin/credit-settings/${enc(app)}`);
      for (const k of ["allowance", "cap", "cap_max", "multiplier"]) form.elements[k].value = s[k];
      $("#credit-settings-saved").textContent = s.saved ? "" : "（未保存：初期値を表示しています）";
    }
  }

  async function openAccount(app, tenant) {
    const d = await api("GET", undefined, `/v1/admin/accounts/${enc(app)}/${enc(tenant)}`);
    account = { app, tenant, ...d };
    grantRef = crypto.randomUUID();
    renderAccount();
  }

  function renderAccount() {
    const a = account.account;
    $("#account-detail").hidden = false;
    $("#account-title").textContent = `${a.name || a.tenant_id}（${a.app_id} / ${a.tenant_id}）`;
    const st = document.createElement("span");
    st.className = `status ${a.state}`;
    st.textContent = STATE[a.state] || a.state;
    $("#account-numbers").replaceChildren(
      `${a.month}：使用 ${num(a.used)}（込み分から ${num(a.from_allowance)}・購入分から ${num(a.from_purchase)}）／込み分 ${num(a.allowance)}／購入残高 ${num(a.purchased)}／上限 ${num(a.cap)}（天井 ${num(a.cap_max)}） `,
      st,
    );
    rows("#account-months tbody", account.history.months, (m) => tr(m.month, num(m.allowance), num(m.used), num(m.from_purchase), m.closed ? "締め済み" : "今月"), "—");
    rows("#account-by-trigger tbody", account.usage.by_trigger, (x) => tr(x.trigger, x.calls, num(x.credits)), "今月の利用はありません");
    rows("#account-by-user tbody", account.usage.by_user, (x) => tr(x.user_id, x.calls, num(x.credits)), "今月の利用はありません");
    rows("#account-entries tbody", account.history.entries, (e) => tr(new Date(e.at).toLocaleString("ja-JP"), KIND[e.kind] || e.kind, num(e.credits), e.ref_id, e.note || (e.refund_of ? `元の購入：${e.refund_of}` : "")), "記録はまだありません");
    const f = $("#account-limits");
    f.elements.name.value = a.name || "";
    // 会社ごとの値があれば欄に入れる。空の欄はサービスの値（いまの値を薄く表示）。
    for (const k of LIMIT_KEYS) {
      f.elements[k].value = account.own[k] ?? "";
      f.elements[k].placeholder = num(a[k]);
    }
  }

  /** フォームの送信をまとめる：ボタンを止め、結果を知らせ、一覧と詳細を読み直す。 */
  function onSubmit(sel, send) {
    $(sel).addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const btn = $(sel).querySelector("button[type=submit]");
      btn.disabled = true;
      try {
        const done = await send($(sel).elements);
        await loadAccounts();
        if (account) await openAccount(account.app, account.tenant);
        say(done, "ok");
      } catch (e) {
        say(e.message, "error");
      } finally {
        btn.disabled = false;
      }
    });
  }
  const intOrNull = (v) => (v.trim() === "" ? null : Number(v));
  const LIMIT_KEYS = ["allowance", "cap", "cap_max"];

  onSubmit("#account-grant", async (f) => {
    await api("POST", { kind: f.kind.value, credits: Number(f.credits.value), note: f.note.value, ref_id: grantRef }, `/v1/admin/accounts/${enc(account.app)}/${enc(account.tenant)}/credits`);
    f.credits.value = "";
    f.note.value = "";
    return "記録しました。";
  });
  onSubmit("#account-limits", async (f) => {
    // 変えた欄だけ送る（ほかの会社ごとの値を消さないため）。
    const body = {};
    const name = f.name.value.trim() || null;
    if (name !== (account.account.name || null)) body.name = name;
    for (const k of LIMIT_KEYS) if (intOrNull(f[k].value) !== account.own[k]) body[k] = intOrNull(f[k].value);
    if (!Object.keys(body).length) return "変更はありません。";
    await api("PATCH", body, `/v1/admin/accounts/${enc(account.app)}/${enc(account.tenant)}`);
    return "保存しました。";
  });
  onSubmit("#credit-settings", async (f) => {
    const body = { allowance: Number(f.allowance.value), cap: Number(f.cap.value), cap_max: Number(f.cap_max.value), multiplier: Number(f.multiplier.value) };
    await api("PUT", body, `/v1/admin/credit-settings/${enc($("#accounts-app").value)}`);
    return "設定を保存しました。今月の込み分も変わります（会社ごとの値がある会社は除く）。";
  });
  for (const id of ["#accounts-app", "#accounts-sort"]) $(id).addEventListener("change", () => loadAccounts().catch((e) => say(e.message, "error")));

  async function load() {
    try {
      data = await api("GET");
      say("");
      render();
      await loadGuides(guides?.app);
      await loadLearn();
      await loadRequests();
      await loadAccounts();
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
