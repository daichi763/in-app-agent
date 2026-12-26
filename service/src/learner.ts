// One Durable Object per app: runs that app's learning, one stage per alarm, so a stage that
// stops (a crash, a deploy) is picked up again by the next alarm.
import { DurableObject } from "cloudflare:workers";
import { loadAiSettings } from "./ai-settings";
import { AppClient } from "./apps";
import type { Env } from "./contract";
import { anthropicDriver, openaiClient, openaiDriver } from "./drivers";
import { playwrightPort } from "./learn-browser";
import { draftWithAi, fakeDraft } from "./learn-draft";
import { learnStep, type LearnDeps } from "./learn-run";
import { anthropicModelClient } from "./model";
import { modelInfo } from "./models";

const NEXT_STAGE_MS = 1000;
// After a failure (a browser that did not start, an error in the stage): wait longer, so a limit on starting browsers can pass.
const RETRY_MS = 30_000;

/** When to run the next stage: null when there is nothing left. */
export function alarmDelay(r: "more" | "retry" | "idle" | "error"): number | null {
  return r === "more" ? NEXT_STAGE_MS : r === "idle" ? null : RETRY_MS;
}

export function learnDeps(env: Env): LearnDeps {
  return {
    port: (app, account, creds) => playwrightPort(env, app, account, creds),
    app: (app, passport) => new AppClient(app, passport),
    now: () => Date.now(),
    async draft(prompt, m, model) {
      if (env.LEARN_FAKE_DRAFT) return fakeDraft(env.LEARN_FAKE_DRAFT, m, prompt.known);
      const provider = modelInfo(model)?.provider ?? (await loadAiSettings(env)).provider;
      const room = m.allow_run === true ? 32_000 : undefined; // runs make the draft about twice as long
      const driver = provider === "openai" ? openaiDriver(openaiClient(env.OPENAI_API_KEY ?? ""), room) : anthropicDriver(anthropicModelClient(env.ANTHROPIC_API_KEY ?? ""), room);
      return draftWithAi(driver, model, prompt, m);
    },
  };
}

export class Learner extends DurableObject<Env> {
  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (req.method !== "POST" || url.pathname !== "/kick") return new Response(null, { status: 404 });
    const body = (await req.json().catch(() => ({}))) as { app_id?: unknown };
    if (typeof body.app_id !== "string" || !body.app_id) return new Response(null, { status: 400 });
    await this.ctx.storage.put("app", body.app_id);
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now());
    return new Response(null, { status: 202 });
  }

  async alarm(): Promise<void> {
    const app = await this.ctx.storage.get<string>("app");
    if (!app) return;
    let r: "more" | "retry" | "idle" | "error";
    try {
      r = await learnStep(this.env, learnDeps(this.env), app);
    } catch (e) {
      // learnStep keeps its own errors; this is D1 or the like. Try again later: the stage was counted as tried.
      console.error(`[mimo] learner ${app}:`, (e as Error).message);
      r = "error";
    }
    const delay = alarmDelay(r);
    if (delay !== null) await this.ctx.storage.setAlarm(Date.now() + delay);
  }
}
