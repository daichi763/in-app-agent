import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import worker from "../src/index";

it("the daily clean-up drops wishes older than 180 days and run logs older than 30", async () => {
  const now = Date.now();
  const day = 86_400_000;
  for (const [name, age] of [["old", 181], ["kept", 179]] as const) {
    await env.DB.prepare("INSERT INTO feature_requests (at, app_id, tenant_id, wish, purpose) VALUES (?, 'shiftnote', 'purge', ?, 'p')").bind(now - age * day, name).run();
  }
  for (const [name, age] of [["old", 31], ["kept", 29]] as const) {
    await env.DB.prepare("INSERT INTO run_log (run_id, at, app_id, tenant_id, user_id, guide_id, title, effect) VALUES (?, ?, 'shiftnote', 'purge', 'u', 'g', 't', 'view')").bind(name, now - age * day).run();
  }
  await worker.scheduled({ cron: "17 3 * * *", scheduledTime: now, noRetry() {} } as ScheduledController, env, {} as ExecutionContext);
  expect((await env.DB.prepare("SELECT wish FROM feature_requests").all<any>()).results).toEqual([{ wish: "kept" }]);
  expect((await env.DB.prepare("SELECT run_id FROM run_log").all<any>()).results).toEqual([{ run_id: "kept" }]);
});
