// Turns without the AI: no API key, the credits used up, the monthly cap reached, or the API failing.
// Cards come straight from the app's attention list, so the panel keeps working.
import type { AttentionItem, AttentionList, Emit, Manifest, Trigger } from "./contract";
import { EMPTY_GUIDES, guideForAction, matchGuide, toClientGuide, type GuideSet } from "./guides";
import { makeWish, toClientWish } from "./requests";
import { makePlan } from "./runs";
import { jobKey, LIMITS, openProposals, registerProposals, visibleProposals, withoutSetAside, type ProposalInput, type ProposalStore } from "./proposals";

export type RulesReason = "no_ai" | "no_credits" | "cap" | "error";

/** What Mimo says when the credits stop the AI (also at the end of a turn stopped mid-way). */
export const STOPPED_NOTICE = {
  no_credits: "AIのクレジットがなくなりました（込み分は来月1日に戻ります）。",
  cap: "今月のAIの上限に達しました（来月1日に戻ります）。",
} as const;
const STOPPED_ANSWER = {
  no_credits: "AIのクレジットがなくなったため、質問にはお答えできません。",
  cap: "今月のAIの上限に達したため、質問にはお答えできません。",
} as const;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const clip = (s: string, max: number) => ([...s].length <= max ? s : [...s].slice(0, max - 1).join("") + "…");

async function say(emit: Emit, text: string, typingMs: number): Promise<void> {
  if (typingMs <= 0) return void emit({ type: "text", text });
  for (const ch of text) {
    emit({ type: "text", text: ch });
    await sleep(typingMs);
  }
}

const BUILTIN = new Set<string>(["open_page", "dismiss"]);

const job = jobKey;

function toProposal(item: AttentionItem): ProposalInput {
  const options: ProposalInput["options"] = item.suggested_actions.slice(0, LIMITS.options).map((a) =>
    a.action === "open_page"
      ? { label: clip(a.label, LIMITS.label), action: "open_page", page: String(a.params?.page ?? item.page ?? "") }
      : { label: clip(a.label, LIMITS.label), action: a.action, params: a.params ?? {} },
  );
  if (item.page && options.length < LIMITS.options && !options.some((o) => o.action === "open_page")) {
    options.push({ label: "画面を開く", action: "open_page", page: item.page });
  }
  return { kind: item.id, title: clip(item.title, LIMITS.title), summary: clip(item.facts || item.title, LIMITS.summary), priority: item.priority, options };
}

export async function runRulesTurn(ctx: {
  trigger: Trigger;
  userName: string;
  attention: () => Promise<AttentionList>;
  store: ProposalStore;
  emit: Emit;
  reason: RulesReason;
  helpUrl?: string;
  /** Delay per character when "typing". Tests pass 0. */
  typingMs?: number;
  /** Guides this user may be offered, with the manifest they were checked against. */
  guides?: () => Promise<{ set: GuideSet; manifest: Manifest }>;
  /** RUN_FAKE (tests and e2e only). */
  fake?: string;
  now?: () => number;
}): Promise<void> {
  const { trigger, emit, store } = ctx;
  const now = ctx.now ?? Date.now;
  // Read once, when needed; guides that cannot be read only mean no guide this turn.
  let loaded: Promise<{ set: GuideSet; manifest?: Manifest }> | undefined;
  const guides = () =>
    (loaded ??= ctx.guides
      ? ctx.guides().catch((e) => {
          console.error("[rules] guides", e);
          return { set: EMPTY_GUIDES, manifest: undefined };
        })
      : Promise.resolve({ set: EMPTY_GUIDES, manifest: undefined }));
  const typing = ctx.typingMs ?? 18;
  emit({ type: "mode", mode: "rules" });
  if (ctx.reason === "no_credits" || ctx.reason === "cap") emit({ type: "notice", text: STOPPED_NOTICE[ctx.reason] });

  // Items already turned into a card are not shown again: at login only open
  // cards count; during a session done cards count too, so a handled item does not
  // come back on the next event. What the user set aside (後で / 断る) is left out of
  // the list itself: a declined item comes back only once its facts change.
  // A card made by the AI has no kind, so an item also counts as shown when one of its
  // actions (with the same params) is already on a card: no second button for one job.
  const freshItems = async (scope: "open" | "all") => {
    const cards = scope === "open" ? openProposals(store) : [...store.proposals.values()].filter((p) => p.status !== "dismissed");
    const kinds = new Set(cards.map((p) => p.kind));
    const jobs = new Set(cards.flatMap((p) => p.options.filter((o) => !BUILTIN.has(o.action)).map((o) => job(o.action, o.params))));
    const { items } = withoutSetAside(store, await ctx.attention(), now());
    return items
      .filter((i) => !kinds.has(i.id) && !i.suggested_actions.some((a) => !BUILTIN.has(a.action) && jobs.has(job(a.action, a.params))))
      .slice(0, LIMITS.proposals);
  };
  const show = async (items: AttentionItem[]) => {
    const { set } = await guides();
    const { cards } = registerProposals(store, items.map(toProposal), now(), { guideFor: (a) => guideForAction(set, a)?.id });
    if (cards.length) emit({ type: "proposals", proposals: cards });
  };

  switch (trigger.kind) {
    case "login": {
      const items = await freshItems("open");
      // Cards still open from before (a reload) count too; the widget restores them from /v1/state.
      const total = items.length + visibleProposals(store, now()).length;
      if (!total) return say(emit, `おはようございます、${ctx.userName}さん。いま対応が必要なことはありません。`, typing);
      await say(emit, `おはようございます、${ctx.userName}さん。いま対応が必要なことが${total}件あります。急ぎのものから順にお見せします。`, typing);
      if (items.length) await show(items);
      return;
    }
    case "action_result": {
      const remaining = visibleProposals(store, now()).length;
      const head = trigger.ok === false ? "確認しました。" : "反映しました。"; // the result text already says what went wrong
      if (remaining === 0) return say(emit, `${head}対応事項は以上です。お疲れさまでした。`, typing);
      return say(emit, `${head}残り${remaining}件です。`, typing);
    }
    case "external_event": {
      const items = await freshItems("all");
      if (!items.length) return emit({ type: "silent" });
      await say(emit, `${trigger.text.replace(/。$/, "")}。確認をお願いします。`, typing);
      return show(items);
    }
    case "user_message": {
      const { set, manifest } = await guides();
      const asked = ctx.fake ? (JSON.parse(ctx.fake) as Record<string, Record<string, unknown>>)[trigger.text] : undefined;
      if (asked && manifest) {
        // Checked and written like the AI's request: the service makes the card.
        if ("wish" in asked) {
          const w = makeWish(store, asked, now());
          await say(emit, w.ok ? "いまの画面ではできません。ご要望として運営に伝えますか？" : w.error, typing);
          if (w.ok) emit({ type: "wish", wish: toClientWish(w.wish) });
          return;
        }
        const p = makePlan(store, set, manifest, asked, now());
        await say(emit, p.ok ? "次のとおりに操作します。よろしければボタンを押してください。" : p.error, typing);
        if (p.ok) emit({ type: "plan", plan: p.card });
        return;
      }
      const g = manifest ? matchGuide(trigger.text, set) : undefined;
      if (g && manifest) {
        await say(emit, `一緒にやりましょう。「${g.title}」をご案内します。`, typing);
        return emit({ type: "guide", guide: toClientGuide(g, set, manifest, { asked: true }) });
      }
      const help = ctx.helpUrl ? `ヘルプセンター（${ctx.helpUrl}）をご覧ください。` : "ヘルプセンターをご覧ください。";
      if (ctx.reason === "no_credits" || ctx.reason === "cap") return say(emit, `${STOPPED_ANSWER[ctx.reason]}${help}`, typing);
      return say(emit, "いまはAIに接続していないため、自由な質問にはお答えできません。AIに接続すると、ヘルプ記事と画面のデータをもとにお答えします。", typing);
    }
  }
}
