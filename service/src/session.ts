// One conversation room per (app, tenant, user): history, proposal cards and the
// queue of triggers. The Worker checks the passport and passes it in; the room
// never takes identity from the request body.
import { DurableObject } from "cloudflare:workers";
import { runLiveWithFallback } from "./agent-live";
import { runRulesTurn } from "./agent-rules";
import { AppClient, AppError, cachedManifest, type AppRecord } from "./apps";
import { accountStatus, round1 } from "./credits";
import { loadGuideSet, toClientGuide, type ClientGuide } from "./guides";
import type { AgentEvent, Env, Manifest, Passport, Proposal, Trigger, View } from "./contract";
import { loadAiSettings } from "./ai-settings";
import { anthropicDriver, openaiClient, openaiDriver } from "./drivers";
import { anthropicModelClient } from "./model";
import type { Provider } from "./models";
import {
  declineProposal, itemForCard, KEEP_DECLINED, nextWake, paramsFit, snoozeProposal, SNOOZE_MS, toClient, visibleProposals,
  type Declined, type ProposalStore,
} from "./proposals";
import { redact } from "./redact";
import { saveRequest, toClientWish, wishEnds, type Wish } from "./requests";
import { logCommit, logEnd, logStart, type RunOutcome } from "./run-log";
import { planEnds, stillAsShown, toClientRun, toSelfGuide, type RunDef, type RunPlan } from "./runs";

export const RETENTION_MS = 30 * 86_400_000;

type Room = { messages: unknown[]; messagesSince?: number; notes: string[]; store: ProposalStore; lastActive: number; provider?: Provider };
type Stored = { messages: unknown[]; messagesSince?: number; notes: string[]; seq: number; proposals: [string, Proposal][]; lastActive: number; provider?: Provider; logins?: number; declined?: Declined[]; plan?: RunPlan; wish?: Wish };

const KEEP_CLOSED = 50; // closed cards kept so rules do not show the same item again
const KEEP_NOTES = 20;

/** What the Worker hands to the room after checking the passport. */
export type Caller = { passport: Passport; token: string; app: AppRecord };
export const CALLER_HEADER = "X-Mimo-Caller";

/** Durable Object names: a JSON array, so ids that contain ":" cannot collide. */
export const roomName = (appId: string, tenantId: string, userId: string) => JSON.stringify(["room", appId, tenantId, userId]);
export const hubName = (appId: string, tenantId: string) => JSON.stringify(["hub", appId, tenantId]);

/** When the next 「後で」 card comes back: wakeIn (ms from now) is what the widget waits on, since its clock may be off. */
const wakeFields = (wakeAt: number | undefined, now: number) => (wakeAt === undefined ? {} : { wakeAt, wakeIn: wakeAt - now });

/** A plan card or a wish whose time is up goes, with its values. */
function dropExpired(x: { plan?: RunPlan; wish?: Wish }, now: number): void {
  if (x.plan && planEnds(x.plan) <= now) x.plan = undefined;
  if (x.wish && wishEnds(x.wish) <= now) x.wish = undefined;
}
/** When the room next has something to forget: a card's values, or everything 30 days after the last activity. */
const nextAlarm = (lastActive: number, x: { plan?: RunPlan; wish?: Wish }): number =>
  Math.min(lastActive + RETENTION_MS, x.plan ? planEnds(x.plan) : Infinity, x.wish ? wishEnds(x.wish) : Infinity);

const HANDLED = "この提案はすでに処理済みです。";
const NOT_FOUND = "この提案は見つかりませんでした。";
const TOO_LATE = "時間がたったため、もう一度頼んでください。";
const TRY_AGAIN = "処理できませんでした。少し待ってからもう一度お試しください。";

const emptyRoom = (): Room => ({ messages: [], notes: [], store: { seq: 0, proposals: new Map() }, lastActive: 0 });
const json = (body: unknown, status = 200) => Response.json(body, { status });

export class MimoSession extends DurableObject<Env> {
  room: Room = emptyRoom();
  private queue: Promise<unknown> = Promise.resolve();
  private inFlight = new Set<string>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      const s = await ctx.storage.get<Stored>("state");
      if (s) this.room = { messages: s.messages, messagesSince: s.messagesSince, notes: s.notes, store: { seq: s.seq, proposals: new Map(s.proposals), logins: s.logins, declined: s.declined, plan: s.plan, wish: s.wish }, lastActive: s.lastActive, provider: s.provider };
    });
  }

  /** Nothing in the room outlives 30 days, even for a user who is active every day (design 9). */
  private prune(now: number): void {
    const r = this.room;
    const cutoff = now - RETENTION_MS;
    if (!r.messages.length) r.messagesSince = undefined;
    else r.messagesSince ??= now;
    if (r.messagesSince !== undefined && r.messagesSince < cutoff) {
      r.messages = [];
      r.messagesSince = undefined;
    }
    r.notes = r.notes.slice(-KEEP_NOTES);
    dropExpired(r.store, now);
    const cards = [...r.store.proposals.values()].filter((p) => p.createdAt >= cutoff);
    const closed = cards.filter((p) => p.status !== "open").sort((a, b) => b.createdAt - a.createdAt).slice(0, KEEP_CLOSED);
    const keep = new Set([...cards.filter((p) => p.status === "open"), ...closed].map((p) => p.id));
    for (const id of r.store.proposals.keys()) if (!keep.has(id)) r.store.proposals.delete(id);
    if (r.store.declined) r.store.declined = r.store.declined.filter((d) => d.at >= cutoff).sort((a, b) => a.at - b.at).slice(-KEEP_DECLINED);
  }

  private async save(): Promise<void> {
    const r = this.room;
    r.lastActive = Date.now();
    this.prune(r.lastActive);
    const s: Stored = { messages: r.messages, messagesSince: r.messagesSince, notes: r.notes, seq: r.store.seq, proposals: [...r.store.proposals], lastActive: r.lastActive, provider: r.provider, logins: r.store.logins, declined: r.store.declined, plan: r.store.plan, wish: r.store.wish };
    await this.ctx.storage.put("state", s);
    await this.ctx.storage.setAlarm(nextAlarm(r.lastActive, r.store));
  }

  /** Runs one task at a time, in arrival order. */
  private serial<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task, task);
    this.queue = next.catch(() => {});
    return next;
  }

  async fetch(req: Request): Promise<Response> {
    const raw = req.headers.get(CALLER_HEADER);
    const caller = raw ? (JSON.parse(decodeURIComponent(raw)) as Caller) : null;
    if (!caller) return json({ error: "forbidden" }, 403);
    const path = new URL(req.url).pathname;
    if (path === "/v1/turn") return this.turn(caller, await req.json());
    if (path === "/v1/choose") return this.choose(caller, await req.json());
    if (path === "/v1/run/commit") return this.commitRun(caller, await req.json());
    if (path === "/v1/run/end") return this.endRun(await req.json());
    if (path === "/v1/defer") return this.defer(caller, await req.json());
    if (path === "/v1/state") return this.state(caller);
    return json({ error: "not_found" }, 404);
  }

  private turn(caller: Caller, body: { trigger: Trigger; view?: View }): Response {
    const { readable, writable } = new TransformStream<Uint8Array>();
    const writer = writable.getWriter();
    const enc = new TextEncoder();
    const emit = (e: AgentEvent) => void writer.write(enc.encode(`data: ${JSON.stringify(e)}\n\n`)).catch(() => {}); // the browser may have gone
    this.ctx.waitUntil(
      this.serial(async () => {
        try {
          // A login starts a new round: items closed before it may be shown again.
          if (body.trigger.kind === "login") this.room.store.logins = (this.room.store.logins ?? 0) + 1;
          await this.runTurn(caller, body.trigger, emit, body.view);
        } catch (e) {
          console.error("[turn]", e);
          emit({ type: "error", text: "うまく処理できませんでした。少し待ってからもう一度お試しください。" });
        } finally {
          await this.save().catch((e) => console.error("[save]", e)); // the stream must still end
          emit({ type: "done" });
          await writer.close().catch(() => {});
        }
      }),
    );
    return new Response(readable, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
  }

  private async runTurn(caller: Caller, trigger: Trigger, emit: (e: AgentEvent) => void, view?: View): Promise<void> {
    const { passport, token, app } = caller;
    const client = new AppClient(app, token);
    const typingMs = this.env.TYPING_MS === undefined ? undefined : Number(this.env.TYPING_MS);
    const guides = async () => {
      const manifest = await cachedManifest(this.env, client, passport);
      return { set: await loadGuideSet(this.env, passport.app_id, manifest), manifest };
    };
    const rules = (reason: "no_ai" | "error") =>
      runRulesTurn({ trigger, userName: passport.name, attention: () => client.attention(), store: this.room.store, emit, reason, typingMs, guides, fake: this.env.RUN_FAKE });
    // The admin screen picks the provider; without that provider's key, the rules answer.
    const ai = await loadAiSettings(this.env);
    const key = ai.provider === "openai" ? this.env.OPENAI_API_KEY : this.env.ANTHROPIC_API_KEY;
    const mode = this.env.AGENT_MODE ?? (key ? "live" : "rules");
    if (mode !== "live" || !key) return rules("no_ai");
    const driver = ai.provider === "openai" ? openaiDriver(openaiClient(key)) : anthropicDriver(anthropicModelClient(key));
    await runLiveWithFallback({
      trigger, passport, manifest: () => cachedManifest(this.env, client, passport), app: client, driver, routes: JSON.stringify(ai.routes),
      env: this.env, session: this.room, emit, now: () => Date.now(), typingMs, view, rules: () => rules("error"),
      guides: (m) => loadGuideSet(this.env, passport.app_id, m),
    });
  }

  private async choose(caller: Caller, body: { proposalId?: unknown; optionId?: unknown }): Promise<Response> {
    const id = String(body.proposalId);
    const { plan, wish } = this.room.store;
    if (plan?.id === id) return this.choosePlan(caller, plan, String(body.optionId));
    if (wish?.id === id) return this.chooseWish(caller, wish, String(body.optionId));
    // A plan or wish card that was replaced, answered or forgotten in the meantime.
    if (/^[rq]\d+$/.test(id)) return json({ ok: false, message: TOO_LATE }, 409);
    const p = this.room.store.proposals.get(id);
    const o = p?.options.find((x) => x.id === String(body.optionId));
    if (!p || !o) return json({ ok: false, message: NOT_FOUND }, 404);
    if (p.status !== "open" || this.inFlight.has(p.id)) return json({ ok: false, message: HANDLED }, 409);

    const reply = (r: { ok: boolean; message?: string; kind: "executed" | "navigate" | "guide"; page?: string; guide?: ClientGuide }) =>
      json({
        ...r,
        proposalTitle: p.title,
        optionLabel: o.label,
        remaining: visibleProposals(this.room.store, Date.now()).length,
        // still open: the widget keeps the card and its buttons, and reports nothing to the AI
        open: p.status === "open",
      });
    if (o.action === "open_page") return reply({ ok: true, kind: "navigate", page: o.page });
    // 「自分で操作する」: starts the guide in the widget. No app call, no log, the card stays.
    if (o.action === "guide") {
      let guide: ClientGuide | undefined;
      try {
        // Read the manifest now: after an app update the guide may no longer fit its screens.
        const manifest = await cachedManifest(this.env, new AppClient(caller.app, caller.token), caller.passport, { fresh: true });
        const set = await loadGuideSet(this.env, caller.passport.app_id, manifest);
        const g = set.guides.find((x) => x.id === o.guide);
        if (g) guide = toClientGuide(g, set, manifest);
      } catch (e) {
        if (!(e instanceof AppError)) throw e;
        console.error("[choose] guide", e.status, e.message);
      }
      return guide ? reply({ ok: true, kind: "guide", guide }) : reply({ ok: false, kind: "guide", message: "この案内は今は使えません。" });
    }

    this.inFlight.add(p.id);
    try {
      let result: { ok: boolean; message: string };
      let close = true;
      if (o.action === "dismiss") {
        result = { ok: true, message: `「${p.title}」は今回は見送りました。` };
      } else {
        const client = new AppClient(caller.app, caller.token);
        try {
          // Read the manifest now: an action removed since the card was made must not run.
          const manifest = await cachedManifest(this.env, client, caller.passport, { fresh: true });
          // Gone, or its params no longer fit: it can never succeed, so the card is closed.
          if (!paramsFit(manifest, o.action, o.params)) {
            result = { ok: false, message: "この操作は今は使えません。" };
          } else {
            result = await client.action(o.action, o.params ?? {}, `${p.id}:${o.id}`);
          }
        } catch (e) {
          if (!(e instanceof AppError)) throw e;
          console.error("[choose]", e.status, e.message);
          if (e.status >= 400 && e.status < 500 && ![401, 408, 429].includes(e.status)) {
            // The app refused (permission, stale params): pressing again would fail again.
            result = { ok: false, message: "この操作は実行できませんでした。権限や内容をアプリの画面で確かめてください。" };
          } else {
            result = { ok: false, message: TRY_AGAIN };
            close = false; // 5xx, timeout, unreachable: the button can be pressed again
          }
        }
      }
      if (close && o.action === "dismiss") {
        const found = await this.itemOf(caller, p);
        declineProposal(this.room.store, p, found.facts, Date.now(), found.kind);
      } else if (close) {
        p.status = "done";
        p.closedAtLogin = this.room.store.logins ?? 0;
      }
      await this.log(caller.passport, p, o.label, o.action, result);
      await this.save();
      return reply({ ...result, kind: "executed" });
    } finally {
      this.inFlight.delete(p.id);
    }
  }

  /** The plan's run as the app and the operator have it now, or null when it is not the one the card was made from. */
  private async runNow(caller: Caller, plan: RunPlan): Promise<{ run: RunDef; manifest: Manifest } | null> {
    const manifest = await cachedManifest(this.env, new AppClient(caller.app, caller.token), caller.passport, { fresh: true });
    const run = (await loadGuideSet(this.env, caller.passport.app_id, manifest)).runs?.get(plan.guide_id);
    return run && run.verified_version === plan.version && run.effect === plan.effect ? { run, manifest } : null;
  }

  /** The plan card: 「代わりに操作する」「自分で操作する」「やめる」. Only here a run starts. */
  private async choosePlan(caller: Caller, plan: RunPlan, option: string): Promise<Response> {
    const { store } = this.room;
    if (option !== "run" && option !== "self" && option !== "stop") return json({ ok: false, message: NOT_FOUND }, 404);
    if (plan.status !== "open" || this.inFlight.has(plan.id)) return json({ ok: false, message: HANDLED }, 409);
    const close = async (body: Record<string, unknown>, status = 200) => {
      store.plan = undefined;
      await this.save();
      return json(body, status);
    };
    if (planEnds(plan) <= Date.now()) return close({ ok: false, message: TOO_LATE }, 409);
    if (option === "stop") return close({ ok: true, kind: "closed" });

    this.inFlight.add(plan.id);
    try {
      const now = await this.runNow(caller, plan);
      if (store.plan !== plan) return json({ ok: false, message: TOO_LATE }, 409); // replaced or out of time meanwhile
      if (!now || !stillAsShown(plan, now.run, now.manifest)) return await close({ ok: false, message: "この手順は今は使えません。" }, 409);
      if (option === "self") return await close({ ok: true, kind: "guide", guide: toSelfGuide(plan, now.run, now.manifest) });
      // Log first: without a record nothing starts, and the button can be pressed again.
      const at = Date.now();
      await logStart(this.env, caller.passport, plan, at);
      plan.status = "running";
      plan.startedAt = at;
      await this.save();
      return json({ ok: true, kind: "run", run: toClientRun(plan, now.run, now.manifest) });
    } catch (e) {
      console.error("[run] start", e);
      return json({ ok: false, message: TRY_AGAIN }, 502);
    } finally {
      this.inFlight.delete(plan.id);
    }
  }

  /** The wish card: 「伝える」「伝えない」. */
  private async chooseWish(caller: Caller, wish: Wish, option: string): Promise<Response> {
    const { store } = this.room;
    if (option !== "send" && option !== "no") return json({ ok: false, message: NOT_FOUND }, 404);
    if (this.inFlight.has(wish.id)) return json({ ok: false, message: HANDLED }, 409);
    const late = wishEnds(wish) <= Date.now();
    this.inFlight.add(wish.id);
    try {
      if (!late && option === "send") await saveRequest(this.env, caller.passport, wish, Date.now());
      if (store.wish === wish) store.wish = undefined;
      await this.save();
      if (late) return json({ ok: false, message: TOO_LATE }, 409);
      return json({ ok: true, kind: "closed", ...(option === "send" ? { message: "お伝えしました。実現や時期のお約束はできません。" } : {}) });
    } catch (e) {
      console.error("[wish]", e);
      return json({ ok: false, message: TRY_AGAIN }, 502);
    } finally {
      this.inFlight.delete(wish.id);
    }
  }

  /** The last press of a run that may change data: allowed once, and only with a record of it. */
  private async commitRun(caller: Caller, body: { run_id?: unknown }): Promise<Response> {
    const refused = () => json({ ok: false, message: "確認できなかったため、押していません。" }, 409);
    const { plan } = this.room.store;
    if (!plan || plan.run_id !== body.run_id || plan.status !== "running" || planEnds(plan) <= Date.now()) return refused();
    if (plan.effect !== "change" && plan.effect !== "unknown") return refused();
    plan.status = "committed"; // before any wait: a second press at the same time finds it taken
    let allowed = false;
    try {
      const same = await this.runNow(caller, plan);
      // Ended, replaced or out of time while the app was asked: no longer to be pressed.
      allowed = same !== null && this.room.store.plan === plan && (await logCommit(this.env, plan.run_id, Date.now()));
    } catch (e) {
      console.error("[run] commit", e);
    }
    if (!allowed) {
      plan.status = "running"; // not pressed: the user may try again
      return refused();
    }
    await this.save();
    return json({ ok: true });
  }

  /** The widget says how a run ended. Not known (or told before): nothing to do. */
  private async endRun(body: { run_id: string; outcome: RunOutcome; step: number }): Promise<Response> {
    const { plan } = this.room.store;
    if (plan && plan.run_id === body.run_id && plan.status !== "open") {
      this.room.store.plan = undefined; // the values go first, whatever happens to the log
      this.room.notes.push(body.outcome === "finished" ? `『${plan.title}』を代わりに操作し、最後まで押した（結果は確かめていない）` : `『${plan.title}』の代わりの操作は途中で止まった`);
      await logEnd(this.env, plan.run_id, body.outcome, body.step, Date.now()).catch((e) => console.error("[run] end", e));
      await this.save();
    }
    return json({ ok: true }, 202);
  }

  /** 「後で」「断る」: changes only Mimo's own state (no app action), and asks no AI. */
  private async defer(caller: Caller, body: { proposalId?: unknown; how?: unknown }): Promise<Response> {
    const p = this.room.store.proposals.get(String(body.proposalId));
    if (!p) return json({ ok: false, message: NOT_FOUND }, 404);
    const now = Date.now();
    const snoozed = p.snoozedUntil !== undefined && p.snoozedUntil > now;
    if (p.status !== "open" || snoozed || this.inFlight.has(p.id)) return json({ ok: false, message: HANDLED }, 409);
    this.inFlight.add(p.id);
    try {
      // Log first: if the log cannot be written, nothing has changed and the button can be pressed again.
      if (body.how === "later") {
        const message = `「${p.title}」は3時間後にもう一度お知らせします。`;
        await this.log(caller.passport, p, "後で", "later", { ok: true, message });
        const ms = Number(this.env.SNOOZE_MS);
        snoozeProposal(p, now, ms > 0 ? ms : SNOOZE_MS);
        return await this.deferred(p, message);
      }
      const found = await this.itemOf(caller, p);
      const message = p.kind === undefined ? `「${p.title}」はもう出しません。` : `「${p.title}」はもう出しません。内容が変わったらお知らせします。`;
      await this.log(caller.passport, p, "断る", "dismiss", { ok: true, message });
      declineProposal(this.room.store, p, found.facts, Date.now(), found.kind);
      return await this.deferred(p, message);
    } finally {
      this.inFlight.delete(p.id);
    }
  }

  private async deferred(p: Proposal, message: string): Promise<Response> {
    await this.save();
    const t = Date.now();
    const wakeAt = nextWake(this.room.store, t);
    return json({ ok: true, message, proposalTitle: p.title, remaining: visibleProposals(this.room.store, t).length, ...wakeFields(wakeAt, t) });
  }

  /**
   * The item a card stands for, and its text now, to tell later whether it changed.
   * Gone from a list that could be read: nothing to keep back. List unreadable: the card's kind, text unknown.
   */
  private async itemOf(caller: Caller, p: Proposal): Promise<{ kind: string | null; facts?: string }> {
    try {
      const { items } = await new AppClient(caller.app, caller.token).attention();
      const item = itemForCard(p, items);
      return item ? { kind: item.id, facts: item.facts } : { kind: null };
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
      console.error("[defer] attention", e.status, e.message);
      return { kind: p.kind ?? null };
    }
  }

  private async log(pp: Passport, p: Proposal, label: string, action: string, r: { ok: boolean; message: string }): Promise<void> {
    await this.env.DB.prepare(
      `INSERT INTO proposal_log (at, app_id, tenant_id, user_id, proposal_id, title, summary, option_label, action, result_ok, result_message)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(Date.now(), pp.app_id, pp.tenant_id, pp.user_id, p.id, redact(p.title), redact(p.summary), redact(label), action, r.ok ? 1 : 0, redact(r.message))
      .run();
  }

  private async state(caller: Caller): Promise<Response> {
    const { app_id, tenant_id } = caller.passport;
    const c = await accountStatus(this.env, app_id, tenant_id, Date.now());
    const now = Date.now();
    const wakeAt = nextWake(this.room.store, now);
    const visible = visibleProposals(this.room.store, now);
    // Cards back from 「後で」: the widget announces only these as 「後回しにしていた…」.
    const woke = visible.filter((p) => p.snoozedUntil !== undefined).map((p) => p.id);
    // The cards that can still be answered, for a page that was loaded again.
    const { plan, wish } = this.room.store;
    const cards = {
      ...(plan?.status === "open" && planEnds(plan) > now ? { plan: plan.card } : {}),
      ...(wish && wishEnds(wish) > now ? { wish: toClientWish(wish) } : {}),
    };
    return json({ openProposals: visible.map(toClient), ...cards, woke, ...wakeFields(wakeAt, now), credits: { used: round1(c.used), cap: round1(c.cap), state: c.state } });
  }

  /** 30 days after the last activity the room forgets everything; a plan's values go as soon as its time is up. */
  async alarm(): Promise<void> {
    const s = await this.ctx.storage.get<Stored>("state");
    const now = Date.now();
    if (s && now < s.lastActive + RETENTION_MS) {
      // Only what is stored is rewritten: a turn may be running, and its half-made history is not to be kept.
      dropExpired(this.room.store, now);
      dropExpired(s, now);
      await this.ctx.storage.put("state", s);
      await this.ctx.storage.setAlarm(nextAlarm(s.lastActive, s));
      return;
    }
    await this.ctx.storage.deleteAll();
    this.room = emptyRoom();
  }
}
