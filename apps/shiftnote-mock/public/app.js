// ダッシュボード側。データの表示だけを担当する。
// ミモ（index.html の mimo.v1.js）とは window のイベント2つでつながる。

const PAGE_TITLES = { dashboard: "ダッシュボード", attendance: "勤怠", shifts: "シフト", reports: "日報", notices: "お知らせ", employees: "従業員" };
const view = document.getElementById("view");
let state = null;
let query = ""; // 従業員の検索欄（画面の中だけで絞る）
let period = null; // 日報の期間と部署 { from, to, dept }。描き直しても残す
let page = location.hash.slice(1) || "dashboard";
if (!PAGE_TITLES[page]) page = "dashboard";

const md = (d) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

// 画面の中の操作ボタン。押す処理はここ1つだけ（描き直しても増やさないよう、render の外で一度だけ付ける）。
view.addEventListener("click", async (e) => {
  const b = e.target.closest("button");
  if (!b || b.disabled) return;
  if ("csv" in b.dataset) return downloadCsv();
  if ("noticeNew" in b.dataset) return openNotice();
  if (b.dataset.noticeDelete && !confirm("このお知らせを削除しますか？")) return;
  b.disabled = true;
  if (b.dataset.noticeDelete) {
    await fetch(`/api/notices/${b.dataset.noticeDelete}/delete`, { method: "POST" });
    return refresh();
  }
  const ids = b.dataset.ids.split(",");
  const params =
    b.dataset.act === "contact_shift_candidates" ? { shift_id: b.dataset.shift, employee_ids: ids }
    : b.dataset.act === "send_report_reminders" ? { employee_ids: ids }
    : { record_ids: ids };
  await fetch("/api/action", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: b.dataset.act, ...params }) });
  await refresh();
});
view.addEventListener("input", (e) => {
  if (e.target.dataset.period) period[e.target.dataset.period] = e.target.value;
  if (e.target.matches('input[type="search"]')) {
    query = e.target.value.trim();
    view.querySelectorAll("tr[data-name]").forEach((tr) => (tr.hidden = !!query && !tr.dataset.name.includes(query)));
  }
});

function render(prevKpis) {
  document.getElementById("page-title").textContent = PAGE_TITLES[page];
  document.body.dataset.mimoPage = PAGE_TITLES[page]; // ミモが「表示中の画面」として読む
  document.getElementById("today").textContent = `${state.today.slice(0, 4)}年${md(state.today).replace("/", "月")}日（火）`;
  document.getElementById("avatar").textContent = state.user.name.slice(0, 1);
  document.getElementById("store-name").textContent = state.company;
  document.querySelectorAll(".sidebar nav a").forEach((a) => a.classList.toggle("active", a.dataset.page === page));
  document.querySelectorAll("[data-kpi]").forEach((el) => (el.textContent = state.kpis[el.dataset.kpi] || ""));
  view.innerHTML = PAGES[page]();
  if (prevKpis) {
    for (const key of Object.keys(state.kpis)) {
      if (prevKpis[key] !== state.kpis[key]) view.querySelector(`[data-kpi-card="${key}"] .kpi-value`)?.classList.add("changed");
    }
  }
}

function downloadCsv() {
  const bad = !period.from ? "from" : !period.to || period.to < period.from ? "to" : "";
  view.querySelectorAll("[data-period]").forEach((el) => el.toggleAttribute("aria-invalid", false));
  if (bad) {
    const field = view.querySelector(`[data-period="${bad}"]`);
    field.setAttribute("aria-invalid", "true");
    return field.focus();
  }
  const a = document.createElement("a");
  a.href = `/api/reports.csv?${new URLSearchParams(period)}`;
  a.download = "";
  a.click();
}

// お知らせを作る小窓。#view の外に置くので、ほかの出来事で一覧を描き直しても、入れかけの文は消えない。
const closeNotice = () => document.querySelector(".modal")?.remove();
function openNotice() {
  closeNotice();
  const modal = document.createElement("div");
  modal.className = "modal";
  modal.innerHTML = `<div class="dialog" role="dialog" aria-modal="true" aria-labelledby="notice-heading">
    <h2 id="notice-heading">お知らせを作る</h2>
    <form novalidate>
      <label for="notice-title">題名</label><input id="notice-title" name="title" type="text" maxlength="100">
      <label for="notice-body">本文</label><textarea id="notice-body" name="body" rows="5"></textarea>
      <label for="notice-scope">公開範囲</label><select id="notice-scope" name="scope"><option>全員</option><option>店長だけ</option></select>
      <p class="dialog-error" role="alert"></p>
      <div class="dialog-buttons"><button class="op ghost" type="button">閉じる</button><button class="op" type="submit">保存する</button></div>
    </form></div>`;
  const form = modal.querySelector("form");
  const save = modal.querySelector("[type=submit]");
  const error = modal.querySelector(".dialog-error");
  modal.querySelector("[type=button]").addEventListener("click", closeNotice);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    save.disabled = true;
    error.textContent = "";
    try {
      const r = await fetch("/api/notices", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(Object.fromEntries(new FormData(form))) });
      const { ok, fields = [] } = await r.json();
      if (ok) {
        closeNotice();
        return await refresh();
      }
      for (const el of form.querySelectorAll("[name]")) {
        if (fields.includes(el.name)) el.setAttribute("aria-invalid", "true");
        else el.removeAttribute("aria-invalid");
      }
      error.textContent = "赤い枠の欄を入れてください。";
    } catch {
      error.textContent = "保存できませんでした。";
    } finally {
      save.disabled = false;
    }
  });
  document.body.append(modal);
  modal.querySelector("input").focus();
}

const PAGES = {
  dashboard() {
    const k = state.kpis;
    const kpi = (key, label, value, unit, note, attn) => `
      <div class="kpi ${attn ? "attn" : ""}" data-kpi-card="${key}">
        <div class="kpi-label">${label}</div>
        <div class="kpi-value">${value}<small>${unit}</small></div>
        <div class="kpi-note">${note}</div>
      </div>`;
    return `
      <div class="kpis">
        ${kpi("pendingCorrections", "打刻修正の承認待ち", k.pendingCorrections, "件", "勤怠 › 承認待ち", k.pendingCorrections > 0)}
        ${kpi("shiftGaps", "明日のシフト欠員", k.shiftGaps, "名", "12/16 の全シフト", k.shiftGaps > 0)}
        ${kpi("missingReports", "日報未提出", k.missingReports, "名", "本日分", false)}
        ${kpi("attendanceRate", "今月の出勤率", k.attendanceRate, "%", "前月比 +0.8pt", false)}
      </div>
      <div class="grid2">
        <div class="card chart"><h2>直近7日間の総労働時間</h2>${barChart(state.weeklyHours)}</div>
        <div class="card"><h2>最近のアクティビティ</h2>
          <ul class="activity">${state.activity.map((a) => `<li><span class="at">${esc(a.at)}</span><span>${esc(a.text)}</span></li>`).join("")}</ul>
        </div>
      </div>`;
  },
  attendance() {
    const label = { pending: "承認待ち", approved: "承認済み", rejected: "却下" };
    return `<p class="page-note">打刻修正の申請</p><div class="card"><table>
      <tr><th>従業員</th><th>日付</th><th>種別</th><th>修正内容</th><th>理由</th><th>状態</th><th>操作</th></tr>
      ${state.timeCorrections.map((t) => `<tr><td>${esc(t.employeeName)}</td><td>${md(t.date)}</td><td>${t.kind}</td>
        <td>${t.from} → ${t.to}（${t.diffMinutes}分）</td><td>${esc(t.reason)}</td>
        <td><span class="tag ${t.status}">${label[t.status]}</span></td>
        <td class="ops">${t.status === "pending"
          ? `<button class="op" data-act="approve_time_corrections" data-ids="${esc(t.id)}">承認</button><button class="op ghost" data-act="reject_time_corrections" data-ids="${esc(t.id)}">却下</button>`
          : ""}</td></tr>`).join("")}
    </table></div>`;
  },
  shifts() {
    return `<p class="page-note">12/16（水）のシフト</p><div class="card"><table>
      <tr><th>枠</th><th>時間</th><th>人数</th><th>担当</th><th>メモ</th><th>操作</th></tr>
      ${state.shifts.map((s) => {
        const short = s.required - s.assigned.length;
        const ids = s.candidates.map((c) => c.employeeId).join(",");
        return `<tr><td>${s.name}</td><td>${s.start}〜${s.end}</td>
          <td><span class="tag ${short > 0 ? "gap" : "done"}">${s.assigned.length} / ${s.required}</span></td>
          <td>${s.assignedNames.map(esc).join("、")}</td>
          <td>${esc(s.note)}${s.contactedNames.length ? `<br><span class="tag">連絡済み: ${s.contactedNames.map(esc).join("、")}</span>` : ""}</td>
          <td class="ops">${short > 0 && ids
            ? `<button class="op" data-act="contact_shift_candidates" data-shift="${esc(s.id)}" data-ids="${esc(ids)}">候補者に連絡</button>`
            : ""}</td></tr>`;
      }).join("")}
    </table></div>`;
  },
  reports() {
    period ??= { from: state.today, to: state.today, dept: "" };
    const dept = (value, label) => `<option value="${value}"${period.dept === value ? " selected" : ""}>${label}</option>`;
    return `<div class="filters">
        <div><label for="report-from">期間のはじめ</label><input id="report-from" type="date" data-period="from" value="${esc(period.from)}"></div>
        <div><label for="report-to">期間のおわり</label><input id="report-to" type="date" data-period="to" value="${esc(period.to)}"></div>
        <div><label for="report-dept">部署</label><select id="report-dept" data-period="dept">${dept("", "すべて")}${dept("フロア", "フロア")}${dept("キッチン", "キッチン")}</select></div>
        <button class="op" type="button" data-csv>CSV を書き出す</button>
      </div>
      <p class="page-note">本日の日報</p><div class="card"><table>
      <tr><th>従業員</th><th>状態</th><th>操作</th></tr>
      ${state.reports.map((r) => `<tr><td>${esc(r.name)}</td><td>${r.submitted ? '<span class="tag done">提出済み</span>' : `<span class="tag pending">未提出</span> ${r.reminded ? '<span class="tag">リマインド済み</span>' : ""}`}</td>
        <td class="ops">${r.submitted ? "" : `<button class="op" data-act="send_report_reminders" data-ids="${esc(r.employeeId)}">リマインド</button>`}</td></tr>`).join("")}
    </table></div>`;
  },
  notices() {
    return `<div class="filters"><button class="op" type="button" data-notice-new>お知らせを作る</button></div>
      <div class="card"><table><tr><th>題名</th><th>公開範囲</th><th>日時</th><th>操作</th></tr>
      ${state.notices.map((n) => `<tr><td>${esc(n.title)}</td><td>${esc(n.scope)}</td><td>${esc(n.at)}</td>
        <td class="ops"><button class="op ghost" type="button" data-notice-delete="${esc(n.id)}">削除</button></td></tr>`).join("")}
    </table></div>`;
  },
  employees() {
    const hit = (e) => !query || e.name.includes(query);
    return `<div class="search"><input type="search" aria-label="従業員を検索" placeholder="名前で絞り込む" value="${esc(query)}"></div>
      <div class="card"><table><tr><th>氏名</th><th>雇用形態</th><th>スキル</th></tr>
      ${state.employees.map((e) => `<tr data-name="${esc(e.name)}"${hit(e) ? "" : " hidden"}><td>${esc(e.name)}</td><td>${e.role}</td><td>${e.skills.join("、")}</td></tr>`).join("")}
    </table></div>`;
  },
};

function barChart(values) {
  const w = 560, h = 220, pad = { l: 36, r: 8, t: 10, b: 26 };
  const max = 400;
  const bw = (w - pad.l - pad.r) / values.length;
  const days = ["12/9", "12/10", "12/11", "12/12", "12/13", "12/14", "12/15"];
  const y = (v) => pad.t + (h - pad.t - pad.b) * (1 - v / max);
  const grid = [0, 100, 200, 300, 400]
    .map((v) => `<line x1="${pad.l}" x2="${w - pad.r}" y1="${y(v)}" y2="${y(v)}"/><text x="${pad.l - 8}" y="${y(v) + 4}" text-anchor="end">${v}</text>`)
    .join("");
  const bars = values
    .map((v, i) => {
      const x = pad.l + i * bw + bw * 0.22;
      return `<rect class="bar ${i === values.length - 1 ? "today" : ""}" x="${x}" y="${y(v)}" width="${bw * 0.56}" height="${y(0) - y(v)}" rx="4"><title>${days[i]}: ${v}時間</title></rect>
        <text x="${x + bw * 0.28}" y="${h - 8}" text-anchor="middle">${days[i]}</text>`;
    })
    .join("");
  return `<svg viewBox="0 0 ${w} ${h}" role="img" aria-label="直近7日間の総労働時間"><g class="grid">${grid}</g>${bars}</svg>`;
}

async function refresh() {
  const prev = state?.kpis;
  const res = await fetch("/api/state");
  state = (await res.json()).state;
  render(prev);
}

function go(p) {
  if (!PAGE_TITLES[p] || p === page) return;
  page = p;
  closeNotice();
  history.replaceState(null, "", `#${p}`);
  render();
  view.firstElementChild?.classList.add("focus-flash");
}

document.querySelectorAll(".sidebar nav a").forEach((a) =>
  a.addEventListener("click", (e) => {
    e.preventDefault();
    go(a.dataset.page);
  }),
);
document.querySelectorAll("[data-sim]").forEach((b) =>
  b.addEventListener("click", () => fetch("/api/simulate", { method: "POST", body: JSON.stringify({ kind: b.dataset.sim }) })),
);
document.querySelector("[data-reset]").addEventListener("click", async () => {
  await fetch("/api/reset", { method: "POST" });
  sessionStorage.clear();
  location.hash = "";
  location.reload();
});

// --- ミモとのつなぎ込み ---
// 「シフト画面を開く」などの画面移動
addEventListener("mimo:navigate-request", (e) => go(e.detail.page));
// ミモの操作でデータが変わった
addEventListener("mimo:state-changed", () => refresh());

// 外部で起きた出来事（勤務依頼の承諾、日報の提出、デモ操作）。ミモへはサーバーからサービスに届く。
new EventSource("/api/events").onmessage = () => refresh();

await refresh();
