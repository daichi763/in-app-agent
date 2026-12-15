// One conversation room per (app, tenant, user): history, proposal cards and the
// queue of triggers. The Worker checks the passport and passes it in; the room
// never takes identity from the request body.
import { DurableObject } from "cloudflare:workers";
import { runLiveTurn } from "./agent-live";
import { runRulesTurn } from "./agent-rules";
import { AppClient, AppError, cachedManifest, type AppRecord } from "./apps";
import { budgetStatus } from "./budget";
import type { AgentEvent, Env, Passport, Proposal, Trigger } from "./contract";
import { anthropicModelClient } from "./model";
import { openProposals, toClient, type ProposalStore } from "./proposals";
import { redact } from "./redact";

export const RETENTION_MS = 30 * 86_400_000;

type Room = { messages: unknown[]; notes: string[]; store: ProposalStore; lastActive: number };
type Stored = { messages: unknown[]; notes: string[]; seq: number; proposals: [string, Proposal][]; lastActive: number };

/** What the Worker hands to the room after checking the passport. */
export type Caller = { passport: Passport; token: string; app: AppRecord };
export const CALLER_HEADER = "X-Mimo-Caller";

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
      if (s) this.room = { messages: s.messages, notes: s.notes, store: { seq: s.seq, proposals: new Map(s.proposals) }, lastActive: s.lastActive };
    });
  }

  private async save(): Promise<void> {
    const r = this.room;
    r.lastActive = Date.now();
    const s: Stored = { messages: r.messages, notes: r.notes, seq: r.store.seq, proposals: [...r.store.proposals], lastActive: r.lastActive };
    await this.ctx.storage.put("state", s);
    await this.ctx.storage.setAlarm(r.lastActive + RETENTION_MS);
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
    if (path === "/v1/state") return this.state(caller);
    return json({ error: "not_found" }, 404);
  }

  private turn(caller: Caller, body: { trigger: Trigger }): Response {
    const { readable, writable } = new TransformStream<Uint8Array>();
    const writer = writable.getWriter();
    const enc = new TextEncoder();
    const emit = (e: AgentEvent) => void writer.write(enc.encode(`data: ${JSON.stringify(e)}\n\n`)).catch(() => {}); // the browser may have gone
    this.ctx.waitUntil(
      this.serial(async () => {
        try {
          await this.runTurn(caller, body.trigger, emit);
        } catch (e) {
          console.error("[turn]", e);
          emit({ type: "error", text: "うまく処理できませんでした。少し待ってからもう一度お試しください。" });
        } finally {
          await this.save();
          emit({ type: "done" });
          await writer.close().catch(() => {});
        }
      }),
    );
    return new Response(readable, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
  }

  private async runTurn(caller: Caller, trigger: Trigger, emit: (e: AgentEvent) => void): Promise<void> {
    const { passport, token, app } = caller;
    const client = new AppClient(app, token);
    const typingMs = this.env.TYPING_MS === undefined ? undefined : Number(this.env.TYPING_MS);
    const rules = (reason: "no_ai" | "error") =>
      runRulesTurn({ trigger, userName: passport.name, attention: () => client.attention(), store: this.room.store, emit, reason, typingMs });
    const mode = this.env.AGENT_MODE ?? (this.env.ANTHROPIC_API_KEY ? "live" : "rules");
    if (mode !== "live" || !this.env.ANTHROPIC_API_KEY) return rules("no_ai");
    try {
      const manifest = await cachedManifest(this.env, client, app.app_id);
      await runLiveTurn({
        trigger, passport, manifest, app: client, model: anthropicModelClient(this.env.ANTHROPIC_API_KEY),
        env: this.env, session: this.room, emit, now: () => Date.now(), typingMs,
      });
    } catch (e) {
      console.error("[live]", e);
      emit({ type: "notice", text: "AIに接続できなかったため、簡易モードで応答しています。" });
      await rules("error");
    }
  }

  private async choose(caller: Caller, body: { proposalId?: unknown; optionId?: unknown }): Promise<Response> {
    const p = this.room.store.proposals.get(String(body.proposalId));
    const o = p?.options.find((x) => x.id === String(body.optionId));
    if (!p || !o) return json({ ok: false, message: "この提案は見つかりませんでした。" }, 404);
    if (p.status !== "open" || this.inFlight.has(p.id)) return json({ ok: false, message: "この提案はすでに処理済みです。" }, 409);

    const reply = (r: { ok: boolean; message?: string; kind: "executed" | "navigate"; page?: string }) =>
      json({
        ...r,
        proposalTitle: p.title,
        optionLabel: o.label,
        remaining: openProposals(this.room.store).length,
        // still open: the widget keeps the card and its buttons, and reports nothing to the AI
        open: p.status === "open",
      });
    if (o.action === "open_page") return reply({ ok: true, kind: "navigate", page: o.page });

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
          const manifest = await cachedManifest(this.env, client, caller.app.app_id, { fresh: true });
          if (!manifest.actions.some((a) => a.name === o.action)) {
            return reply({ ok: false, message: "この操作は今は使えません。", kind: "executed" });
          }
          result = await client.action(o.action, o.params ?? {}, `${p.id}:${o.id}`);
        } catch (e) {
          if (!(e instanceof AppError)) throw e;
          console.error("[choose]", e.status, e.message);
          result = { ok: false, message: "処理できませんでした。少し待ってからもう一度お試しください。" };
          close = false; // the button can be pressed again
        }
      }
      if (close) p.status = o.action === "dismiss" ? "dismissed" : "done";
      await this.log(caller.passport, p, o.label, o.action, result);
      await this.save();
      return reply({ ...result, kind: "executed" });
    } finally {
      this.inFlight.delete(p.id);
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
    const b = await budgetStatus(this.env, app_id, tenant_id, Date.now(), { claimAlert: false });
    return json({ openProposals: openProposals(this.room.store).map(toClient), budget: { used: b.used, cap: b.cap } });
  }

  /** 30 days after the last activity the room forgets everything. */
  async alarm(): Promise<void> {
    const s = await this.ctx.storage.get<Stored>("state");
    if (s && Date.now() < s.lastActive + RETENTION_MS) {
      await this.ctx.storage.setAlarm(s.lastActive + RETENTION_MS);
      return;
    }
    await this.ctx.storage.deleteAll();
    this.room = emptyRoom();
  }
}
