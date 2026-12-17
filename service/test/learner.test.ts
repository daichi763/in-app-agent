import { env, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { locateSource, SHOT_LIMITS, WIDGET_SCRIPT } from "../src/learn-browser";
import { alarmDelay, type Learner } from "../src/learner";

it("kick sets an alarm once and remembers the app", async () => {
  const stub = env.LEARNER!.get(env.LEARNER!.idFromName("shiftnote"));
  const kick = () => stub.fetch("https://learner/kick", { method: "POST", body: JSON.stringify({ app_id: "shiftnote" }) });
  expect((await kick()).status).toBe(202);
  const first = await runInDurableObject(stub, async (_o: Learner, state) => [await state.storage.get("app"), await state.storage.getAlarm()] as const);
  expect(first[0]).toBe("shiftnote");
  expect(typeof first[1]).toBe("number");
  await kick();
  const again = await runInDurableObject(stub, async (_o: Learner, state) => state.storage.getAlarm());
  expect(again).toBe(first[1]);
  await runInDurableObject(stub, async (_o: Learner, state) => state.storage.deleteAlarm());
});

it("kick needs an app id", async () => {
  const stub = env.LEARNER!.get(env.LEARNER!.idFromName("x"));
  expect((await stub.fetch("https://learner/kick", { method: "POST", body: "{}" })).status).toBe(400);
});

it("locateSource returns the widget's locate function", async () => {
  const src = await locateSource(env);
  expect(src).toMatch(/^\s*\/\/[^\n]*\n[\s\S]*function locateTarget\(/);
  expect(src).not.toContain("<mimo-locate>");
  expect(src).not.toContain("</mimo-locate>");
});

it("the next alarm: soon for the next stage, later after a failure, none when idle", () => {
  expect(alarmDelay("more")).toBe(1000);
  expect(alarmDelay("retry")).toBe(30_000);
  expect(alarmDelay("error")).toBe(30_000);
  expect(alarmDelay("idle")).toBeNull();
});

it("screenshots stay within 2000 px, the largest the AI takes when a request has more than 20 images", () => {
  expect(SHOT_LIMITS.maxHeight).toBeLessThanOrEqual(2000);
  expect(SHOT_LIMITS.width).toBeLessThanOrEqual(2000);
});

it("the learning browser blocks the Mimo widget script and nothing else", () => {
  expect(WIDGET_SCRIPT.test("https://mimo-service.example.workers.dev/mimo.v1.js")).toBe(true);
  expect(WIDGET_SCRIPT.test("http://localhost:8787/mimo.v2.js?x=1")).toBe(true);
  expect(WIDGET_SCRIPT.test("http://localhost:5173/app.js")).toBe(false);
  expect(WIDGET_SCRIPT.test("http://localhost:5173/mimo.v1.json")).toBe(false);
});
