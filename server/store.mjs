// モックの業務データと、そのデータを変える操作。
// 本番ではこのファイルをサービスの API／DB 呼び出しに置き換える。

const TODAY = "2026-12-15";
const TOMORROW = "2026-12-16";

function initialState() {
  return {
    today: TODAY,
    company: "株式会社サンプル商事 渋谷店",
    user: { id: "u0", name: "森", role: "店舗マネージャー" },
    employees: [
      { id: "e1", name: "山田 太郎", role: "正社員", skills: ["レジ", "発注"] },
      { id: "e2", name: "佐藤 花子", role: "正社員", skills: ["レジ", "棚卸し"] },
      { id: "e3", name: "田中 一郎", role: "アルバイト", skills: ["レジ", "品出し"] },
      { id: "e4", name: "鈴木 美咲", role: "アルバイト", skills: ["レジ"] },
      { id: "e5", name: "高橋 健", role: "アルバイト", skills: ["品出し"] },
      { id: "e6", name: "伊藤 さくら", role: "アルバイト", skills: ["レジ", "品出し"] },
      { id: "e7", name: "渡辺 翔", role: "アルバイト", skills: ["品出し"] },
      { id: "e8", name: "中村 優", role: "正社員", skills: ["レジ", "発注", "棚卸し"] },
      { id: "e9", name: "小林 誠", role: "正社員", skills: ["発注"] },
    ],
    timeCorrections: [
      {
        id: "tc1", employeeId: "e1", date: "2026-12-14", kind: "出勤",
        from: "09:00", to: "08:45", diffMinutes: 15,
        reason: "8:45に入店したが打刻を忘れたため", status: "pending",
      },
      {
        id: "tc2", employeeId: "e2", date: "2026-12-14", kind: "退勤",
        from: "18:00", to: "18:30", diffMinutes: 30,
        reason: "棚卸し対応で30分残業したため", status: "pending",
      },
    ],
    shifts: [
      {
        id: "s1", date: TOMORROW, name: "早番", start: "09:00", end: "15:00",
        required: 3, assigned: ["e1", "e4"],
        note: "伊藤さんが体調不良で欠勤連絡（12/15 8:10）",
        candidates: [
          { employeeId: "e3", reason: "12/16は勤務希望日。今週の勤務18時間" },
          { employeeId: "e7", reason: "12/16は勤務可。今週の勤務12時間" },
        ],
        contacted: [],
      },
      {
        id: "s2", date: TOMORROW, name: "遅番", start: "15:00", end: "21:00",
        required: 3, assigned: ["e2", "e5", "e8"], note: "", candidates: [], contacted: [],
      },
    ],
    dailyReports: {
      date: TODAY,
      expected: ["e1", "e2", "e5", "e6", "e7", "e8"],
      submitted: ["e1", "e2", "e8"],
      reminded: [],
    },
    overtime: [
      { employeeId: "e8", monthHours: 38.5, limitHours: 45, remainingShiftsThisMonth: 6 },
      { employeeId: "e2", monthHours: 21.0, limitHours: 45, remainingShiftsThisMonth: 7 },
      { employeeId: "e1", monthHours: 12.5, limitHours: 45, remainingShiftsThisMonth: 7 },
    ],
    paidLeave: [
      { employeeId: "e9", expiringDays: 5, expiresOn: "2026-12-31" },
    ],
    attendance: { rate: 94.1, weeklyHours: [312, 298, 305, 321, 296, 288, 309] },
    notices: [],
    activity: [
      { at: "08:10", text: "伊藤 さくらさんから欠勤連絡（12/16 早番）" },
      { at: "昨日 21:05", text: "佐藤 花子さんが打刻修正を申請" },
      { at: "昨日 19:40", text: "山田 太郎さんが打刻修正を申請" },
    ],
  };
}

let state = initialState();
let seq = 100;

export function resetState() {
  state = initialState();
}

const emp = (id) => state.employees.find((e) => e.id === id);
const empName = (id) => emp(id)?.name ?? id;
const nowLabel = () =>
  new Date().toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Tokyo" });

export function kpis() {
  const pending = state.timeCorrections.filter((t) => t.status === "pending").length;
  const gaps = state.shifts
    .filter((s) => s.date === TOMORROW)
    .reduce((n, s) => n + Math.max(0, s.required - s.assigned.length), 0);
  const missing = state.dailyReports.expected.filter((id) => !state.dailyReports.submitted.includes(id)).length;
  return { pendingCorrections: pending, shiftGaps: gaps, missingReports: missing, attendanceRate: state.attendance.rate };
}

// 画面表示用（ブラウザに返す）
export function viewState() {
  return {
    today: state.today,
    company: state.company,
    user: state.user,
    kpis: kpis(),
    weeklyHours: state.attendance.weeklyHours,
    activity: state.activity.slice(0, 6),
    timeCorrections: state.timeCorrections.map((t) => ({ ...t, employeeName: empName(t.employeeId) })),
    shifts: state.shifts.map((s) => ({
      ...s,
      assignedNames: s.assigned.map(empName),
      candidates: s.candidates.map((c) => ({ ...c, name: empName(c.employeeId) })),
      contactedNames: s.contacted.map(empName),
    })),
    reports: state.dailyReports.expected.map((id) => ({
      employeeId: id,
      name: empName(id),
      submitted: state.dailyReports.submitted.includes(id),
      reminded: state.dailyReports.reminded.includes(id),
    })),
    employees: state.employees,
  };
}

// エージェントに毎回渡す、いまの状況の要約（短く保つ）
export function agentSnapshot() {
  const k = kpis();
  const pending = state.timeCorrections.filter((t) => t.status === "pending");
  const gaps = state.shifts.filter((s) => s.required > s.assigned.length);
  const missing = state.dailyReports.expected.filter((id) => !state.dailyReports.submitted.includes(id));
  return {
    today: state.today,
    user: state.user,
    kpis: k,
    pendingTimeCorrections: pending.map((t) => ({
      id: t.id, employee: empName(t.employeeId), date: t.date, kind: t.kind,
      from: t.from, to: t.to, diffMinutes: t.diffMinutes, reason: t.reason,
    })),
    shiftGaps: gaps.map((s) => ({
      shiftId: s.id, date: s.date, name: s.name, time: `${s.start}-${s.end}`,
      short: s.required - s.assigned.length, note: s.note,
      candidates: s.candidates.map((c) => ({ employeeId: c.employeeId, name: empName(c.employeeId), reason: c.reason })),
      alreadyContacted: s.contacted.map(empName),
    })),
    missingDailyReports: missing.map((id) => ({
      employeeId: id, name: empName(id), reminded: state.dailyReports.reminded.includes(id),
    })),
    overtime: state.overtime.map((o) => ({ ...o, name: empName(o.employeeId) })),
    paidLeave: state.paidLeave.map((p) => ({ ...p, name: empName(p.employeeId) })),
    recentNotices: state.notices.slice(-5),
  };
}

// --- 読み取りツール（エージェントが自分で呼ぶ） ---
export const readers = {
  get_employees: () => state.employees,
  get_time_corrections: ({ status }) =>
    state.timeCorrections
      .filter((t) => !status || status === "all" || t.status === status)
      .map((t) => ({ ...t, employeeName: empName(t.employeeId) })),
  get_shifts: ({ date }) =>
    state.shifts
      .filter((s) => !date || s.date === date)
      .map((s) => ({
        ...s,
        assignedNames: s.assigned.map(empName),
        candidates: s.candidates.map((c) => ({ ...c, name: empName(c.employeeId) })),
      })),
  get_daily_reports: () => ({
    date: state.dailyReports.date,
    rows: state.dailyReports.expected.map((id) => ({
      employeeId: id, name: empName(id),
      submitted: state.dailyReports.submitted.includes(id),
      reminded: state.dailyReports.reminded.includes(id),
    })),
  }),
  get_overtime: () => state.overtime.map((o) => ({ ...o, name: empName(o.employeeId) })),
  get_paid_leave: () => state.paidLeave.map((p) => ({ ...p, name: empName(p.employeeId) })),
};

// --- 変更操作（ユーザーがボタンを押したときだけ実行） ---
// 戻り値の message はそのまま画面に出す報告文。
export function executeAction(a) {
  switch (a.action) {
    case "approve_time_corrections":
    case "reject_time_corrections": {
      const approve = a.action === "approve_time_corrections";
      const targets = state.timeCorrections.filter((t) => a.record_ids.includes(t.id) && t.status === "pending");
      if (!targets.length) return { ok: false, message: "対象の打刻修正はすでに処理済みでした。" };
      for (const t of targets) t.status = approve ? "approved" : "rejected";
      const names = targets.map((t) => `${empName(t.employeeId)}さん`).join("・");
      log(`${names}の打刻修正を${approve ? "承認" : "却下"}`);
      return {
        ok: true,
        message: `${names}の打刻修正${targets.length}件を${approve ? "承認" : "却下"}しました。${approve ? "" : "申請者に却下を通知しました。"}`,
      };
    }
    case "contact_shift_candidates": {
      const s = state.shifts.find((x) => x.id === a.shift_id);
      if (!s) return { ok: false, message: "対象のシフトが見つかりませんでした。" };
      const ids = a.employee_ids.filter((id) => emp(id));
      if (!ids.length) return { ok: false, message: "連絡先の候補者が見つかりませんでした。" };
      for (const id of ids) if (!s.contacted.includes(id)) s.contacted.push(id);
      const names = ids.map((id) => `${empName(id)}さん`).join("・");
      log(`${names}に${s.date.slice(5).replace("-", "/")} ${s.name}の勤務依頼を送信`);
      // デモ用：最初の候補者が数秒後に引き受けたことにする
      setTimeout(() => acceptShift(s.id, ids[0]), 9000);
      return { ok: true, message: `${names}に${s.name}（${s.start}〜${s.end}）の勤務依頼を送りました。返信が来たらお知らせします。` };
    }
    case "send_report_reminders": {
      const ids = a.employee_ids.filter((id) => state.dailyReports.expected.includes(id) && !state.dailyReports.submitted.includes(id));
      if (!ids.length) return { ok: false, message: "リマインドが必要な未提出者はいませんでした。" };
      for (const id of ids) if (!state.dailyReports.reminded.includes(id)) state.dailyReports.reminded.push(id);
      const names = ids.map((id) => `${empName(id)}さん`).join("・");
      log(`${names}に日報のリマインドを送信`);
      // デモ用：しばらくすると何人かが提出する
      setTimeout(() => submitReport(ids[0]), 7000);
      return { ok: true, message: `${names}の${ids.length}名に日報のリマインドを送りました。` };
    }
    case "send_notice": {
      const ids = a.employee_ids.filter((id) => emp(id));
      if (!ids.length) return { ok: false, message: "送信先が見つかりませんでした。" };
      const names = ids.map((id) => `${empName(id)}さん`).join("・");
      state.notices.push({ to: ids.map(empName), message: a.message, at: nowLabel() });
      log(`${names}にお知らせを送信`);
      return { ok: true, message: `${names}にお知らせを送りました：「${a.message}」` };
    }
    default:
      return { ok: false, message: "この操作には対応していません。" };
  }
}

function log(text) {
  state.activity.unshift({ at: nowLabel(), text });
}

// --- 外部で起きる出来事（デモ用のシミュレーション） ---
const listeners = new Set();
export function onExternalEvent(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
function emit(evt) {
  for (const fn of listeners) fn(evt);
}

function acceptShift(shiftId, employeeId) {
  const s = state.shifts.find((x) => x.id === shiftId);
  if (!s || s.assigned.includes(employeeId) || s.assigned.length >= s.required) return;
  s.assigned.push(employeeId);
  const text = `${empName(employeeId)}さんが${s.date.slice(5).replace("-", "/")} ${s.name}の勤務依頼を承諾しました`;
  log(text);
  emit({ kind: "shift_accepted", text });
}

function submitReport(employeeId) {
  if (state.dailyReports.submitted.includes(employeeId)) return;
  state.dailyReports.submitted.push(employeeId);
  const text = `${empName(employeeId)}さんが日報を提出しました`;
  log(text);
  emit({ kind: "report_submitted", text });
}

export function simulate(kind) {
  if (kind === "new_correction") {
    const id = `tc${++seq}`;
    state.timeCorrections.push({
      id, employeeId: "e3", date: TODAY, kind: "休憩", from: "60分", to: "45分", diffMinutes: 15,
      reason: "混雑のため休憩を15分早く切り上げた", status: "pending",
    });
    const text = "田中 一郎さんが本日の休憩時間の修正（60分→45分）を申請しました";
    log(text);
    return { kind, text };
  }
  if (kind === "absence") {
    const s = state.shifts.find((x) => x.id === "s2");
    if (s.assigned.includes("e5")) {
      s.assigned = s.assigned.filter((id) => id !== "e5");
      s.note = "高橋さんが家庭の事情で欠勤連絡（12/15 当日）";
      s.candidates = [
        { employeeId: "e6", reason: "遅番の経験あり。ただし本日体調不良で欠勤連絡あり" },
        { employeeId: "e9", reason: "正社員。12/16は休み希望なし。今月の残業 9時間" },
      ];
    }
    const text = "高橋 健さんから明日の遅番の欠勤連絡がありました";
    log(text);
    return { kind, text };
  }
  if (kind === "overtime") {
    const o = state.overtime.find((x) => x.employeeId === "e8");
    o.monthHours = 43.0;
    const text = "中村 優さんの今月の残業時間が43時間になりました（上限45時間）";
    log(text);
    return { kind, text };
  }
  return null;
}
