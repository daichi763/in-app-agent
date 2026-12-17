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

export function learnDeps(env: Env): LearnDeps {
  return {
    port: (app, account, creds) => playwrightPort(env, app, account, creds),
    app: (app, passport) => new AppClient(app, passport),
    now: () => Date.now(),
    async draft(prompt, m, model) {
      if (env.LEARN_FAKE_DRAFT) return fakeDraft(env.LEARN_FAKE_DRAFT, m);
      const provider = modelInfo(model)?.provider ?? (await loadAiSettings(env)).provider;
      const driver = provider === "openai" ? openaiDriver(openaiClient(env.OPENAI_API_KEY ?? "")) : anthropicDriver(anthropicModelClient(env.ANTHROPIC_API_KEY ?? ""));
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
    const r = await learnStep(this.env, learnDeps(this.env), app);
    if (r === "more") await this.ctx.storage.setAlarm(Date.now() + NEXT_STAGE_MS);
  }
}
