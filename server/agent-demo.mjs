// AI に接続できないときのデモ用エージェント。
// 現在のデータからルールで提案を組み立てる。Claude 版と同じイベント形式で返すので、
// 画面側はどちらが動いているかを意識しなくてよい。
import { registerProposals } from "./proposals.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const md = (d) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;

async function say(emit, text) {
  for (const ch of text) {
    emit({ type: "text", text: ch });
    await sleep(18);
  }
}

function buildProposals(snap, session) {
  // 一度出した提案（処理済みを含む）は、状況が変わらない限り出し直さない
  const openTitles = new Set([...session.proposals.values()].map((p) => p.kind));
  const list = [];
  const gaps = snap.shiftGaps.filter((g) => !g.alreadyContacted.length);
  for (const g of gaps) {
    if (openTitles.has(`gap:${g.shiftId}:${g.note}`)) continue;
    const c = g.candidates;
    list.push({
      kind: `gap:${g.shiftId}:${g.note}`,
      title: `${md(g.date)} ${g.name}に欠員 ${g.short}名`,
      summary: `${md(g.date)} ${g.name}（${g.time}）が${g.short}名不足しています。${g.note}。候補：${c.map((x) => `${x.name}さん`).join("・")}`,
      priority: "high",
      options: [
        { label: "候補者に連絡する", action: "contact_shift_candidates", shift_id: g.shiftId, employee_ids: c.map((x) => x.employeeId) },
        { label: "シフト画面を開く", action: "open_page", page: "shifts" },
      ],
    });
  }
  const tc = snap.pendingTimeCorrections;
  const tcKey = `tc:${tc.map((t) => t.id).join(",")}`;
  if (tc.length && !openTitles.has(tcKey)) {
    list.push({
      kind: tcKey,
      title: `打刻修正の承認待ち ${tc.length}件`,
      summary: tc
        .map((t) => `${t.employee}さん ${md(t.date)} ${t.kind} ${t.from}→${t.to}（${t.diffMinutes}分）`)
        .join("、"),
      priority: "normal",
      options: [
        { label: "承認する", action: "approve_time_corrections", record_ids: tc.map((t) => t.id) },
        { label: "却下する", action: "reject_time_corrections", record_ids: tc.map((t) => t.id) },
        { label: "詳細を見る", action: "open_page", page: "attendance" },
      ],
    });
  }
  const ot = snap.overtime.filter((o) => o.monthHours >= 38);
  for (const o of ot) {
    const otKey = `ot:${o.employeeId}:${o.monthHours >= 42 ? "high" : "normal"}`;
    if (openTitles.has(otKey)) continue;
    list.push({
      kind: otKey,
      title: `${o.name}さんの残業が上限に接近`,
      summary: `今月の残業が${o.monthHours}時間です（上限${o.limitHours}時間）。残りのシフトは${o.remainingShiftsThisMonth}回あります。`,
      priority: o.monthHours >= 42 ? "high" : "normal",
      options: [
        { label: "本人に連絡する", action: "send_notice", employee_ids: [o.employeeId], message: "今月の残業時間が上限に近づいています。月末までは定時での退勤をお願いします。" },
        { label: "勤怠画面を開く", action: "open_page", page: "attendance" },
      ],
    });
  }
  const missing = snap.missingDailyReports.filter((m) => !m.reminded);
  const repKey = `rep:${missing.map((m) => m.employeeId).join(",")}`;
  if (missing.length && !openTitles.has(repKey)) {
    list.push({
      kind: repKey,
      title: `日報未提出 ${missing.length}名`,
      summary: `${missing.map((m) => `${m.name}さん`).join("・")}の本日の日報が未提出です。`,
      priority: "low",
      options: [
        { label: "リマインドを送る", action: "send_report_reminders", employee_ids: missing.map((m) => m.employeeId) },
        { label: "一覧を見る", action: "open_page", page: "reports" },
      ],
    });
  }
  return list;
}

function emitProposals(session, emit, list) {
  const cards = registerProposals(session, list.map(({ kind, ...p }) => p));
  // demo 用に重複判定のキーを残す
  cards.forEach((c, i) => (session.proposals.get(c.id).kind = list[i].kind));
  emit({ type: "proposals", proposals: cards });
}

export async function runDemoTurn(session, trigger, snap, open, emit) {
  await sleep(500);
  const name = snap.user.name;
  if (trigger.kind === "login") {
    const list = buildProposals(snap, session);
    if (!list.length) return say(emit, `おはようございます、${name}さん。いま対応が必要なことはありません。`);
    await say(emit, `おはようございます、${name}さん。いま対応が必要なことが${list.length}件あります。急ぎのものから順にお見せします。`);
    return emitProposals(session, emit, list);
  }
  if (trigger.kind === "action_result") {
    const remaining = open.length;
    if (remaining === 0) return say(emit, "反映しました。対応事項は以上です。お疲れさまでした。");
    return say(emit, `反映しました。残り${remaining}件です。`);
  }
  if (trigger.kind === "external_event") {
    const list = buildProposals(snap, session);
    if (!list.length) {
      if (/承諾|提出/.test(trigger.text)) return say(emit, `${trigger.text}。`);
      return emit({ type: "silent" });
    }
    await say(emit, `${trigger.text}。確認をお願いします。`);
    return emitProposals(session, emit, list);
  }
  if (trigger.kind === "page_view") return emit({ type: "silent" });
  if (trigger.kind === "user_message") {
    return say(
      emit,
      "いまはAIに接続していないため、自由な質問にはお答えできません。AIに接続すると、ヘルプ記事と画面のデータをもとにお答えします。",
    );
  }
}
