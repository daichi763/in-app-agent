// Doing it for the user, seen from the outside: the plan card, its start, the last press, the end and the records.
import * as cfTest from "cloudflare:test";
import { SELF, env } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { signPassport } from "../src/auth";
import { forgetManifest } from "../src/apps";
import type { AgentEvent, Manifest } from "../src/contract";
import type { ClientPlan, ClientRun } from "../src/runs";
import { RETENTION_MS, roomName } from "../src/session";
import { M_RUN, seedRuns } from "./fixtures";

// The typed generic recurses too deeply for tsc on this Env; tests only need `any`.
const runInDurableObject = (cfTest as any).runInDurableObject as (stub: unknown, fn: (obj: any, ctx: DurableObjectState) => Promise<void>) => Promise<void>;

const MIN = 60_000;
const TOO_LATE = "時間がたったため、もう一度頼んでください。";
const REFUSED = { ok: false, message: "確認できなかったため、押していません。" };
const LATER = { ok: false, message: "処理できませんでした。少し待ってからもう一度お試しください。" };
/** What the AI would ask for, by the user's words. */
const FAKE = {
  "先月の日報をCSVで": { guide_id: "export_reports", values: { from: "2026-11-01", to: "2026-11-30" } },
  "お知らせを作って": { guide_id: "create_notice", values: { title: "年末年始の休業について", body: "12月29日から休みます。" } },
  "本文は自分で": { guide_id: "create_notice", values: { title: "年末年始の休業について" }, user_fills: ["body"] },
  "会計ソフトとつなぎたい": { wish: "会計ソフトとつなぎたい", purpose: "経理（03-1234-5678）の入力を減らしたい" },
};

let manifest: Manifest;
/** Set to hold the app's next manifest back. */
let gate: Promise<void> | undefined;
let tenant: string;
let n = 0;

beforeEach(async () => {
  tenant = `run${++n}`;
  manifest = { ...M_RUN, version: `r${n}` };
  gate = undefined;
  await env.DB.prepare("INSERT OR REPLACE INTO apps (app_id, base_url, origin, secret_name) VALUES ('shiftnote', 'http://app.test', 'http://localhost:5173', 'APP_SECRET_SHIFTNOTE')").run();
  await seedRuns(env.DB, manifest.version);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(new Request(input as RequestInfo, init).url).pathname;
    if (path === "/mimo/manifest") {
      await gate;
      return Response.json(manifest);
    }
    if (path === "/mimo/attention") return Response.json({ items: [], total: 0 });
    return new Response("not found", { status: 404 });
  });
});
afterEach(() => vi.restoreAllMocks());

const quiet = () => vi.spyOn(console, "error").mockImplementation(() => {});
const passport = (user = "u0") => signPassport({ app_id: "shiftnote", tenant_id: tenant, user_id: user, name: "森", role: "manager", exp: Math.floor(Date.now() / 1000) + 600 }, "test-shiftnote-secret");
async function post(path: string, body: unknown, token: string) {
  const r = await SELF.fetch(`https://mimo.test${path}`, { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` } });
  return { status: r.status, text: await r.text() };
}
const call = async (path: string, body: unknown, token: string) => {
  const r = await post(path, body, token);
  return { status: r.status, body: JSON.parse(r.text) };
};
const press = (token: string, proposalId: string, optionId: string) => call("/v1/choose", { proposalId, optionId }, token);
const commit = (token: string, run_id: string) => call("/v1/run/commit", { run_id }, token);
const end = (token: string, run_id: string, outcome = "finished", step = 3) => call("/v1/run/end", { run_id, outcome, step }, token);
const state = async (token: string) => (await SELF.fetch("https://mimo.test/v1/state", { headers: { Authorization: `Bearer ${token}` } })).json<any>();
const room = (fn: (obj: any, ctx: DurableObjectState) => Promise<void>, user = "u0") =>
  runInDurableObject(env.MIMO_SESSION.get(env.MIMO_SESSION.idFromName(roomName("shiftnote", tenant, user))), fn);
const logs = async () => (await env.DB.prepare("SELECT * FROM run_log WHERE tenant_id = ?").bind(tenant).all<any>()).results;
const wishes = async () => (await env.DB.prepare("SELECT * FROM feature_requests WHERE tenant_id = ?").bind(tenant).all<any>()).results;

/** One question to Mimo; the cards it showed. */
async function ask(text: keyof typeof FAKE, user = "u0") {
  const token = await passport(user);
  await room(async (obj) => void (obj.env = { ...obj.env, RUN_FAKE: JSON.stringify(FAKE) }), user);
  const r = await post("/v1/turn", { trigger: { kind: "user_message", text } }, token);
  const events: AgentEvent[] = r.text.split("\n\n").filter((c) => c.startsWith("data: ")).map((c) => JSON.parse(c.slice(6)));
  const plan = events.find((e) => e.type === "plan") as { plan: ClientPlan } | undefined;
  const wish = events.find((e) => e.type === "wish") as { wish: { id: string; wish: string; purpose: string } } | undefined;
  return { token, plan: plan?.plan as ClientPlan, wish: wish?.wish as { id: string; wish: string; purpose: string } };
}
/** A started run. */
async function started(text: keyof typeof FAKE = "お知らせを作って", user = "u0") {
  const { token, plan } = await ask(text, user);
  const r = await press(token, plan.id, "run");
  expect(r.status).toBe(200);
  return { token, plan, run: r.body.run as ClientRun };
}

it("starting a run returns its steps, logs it, and cannot be done twice", async () => {
  const { token, plan } = await ask("先月の日報をCSVで");
  expect(plan).toMatchObject({ id: "r1", title: "日報を CSV で書き出す", effect: "データは変わりません。" });
  const r = await press(token, plan.id, "run");
  expect(r.status).toBe(200);
  expect(r.body).toMatchObject({ ok: true, kind: "run", run: { id: "export_reports", title: "日報を CSV で書き出す", download: true } });
  const run: ClientRun = r.body.run;
  expect(run.run_id).toMatch(/^[0-9a-f-]{36}$/);
  expect(run.steps.map((s) => [s.do, s.target.id, s.value ?? null, s.commit ?? false])).toEqual([
    ["fill", "reports.from", "2026-11-01", false],
    ["fill", "reports.to", "2026-11-30", false],
    ["click", "reports.csv", null, false],
  ]);
  expect(await press(token, plan.id, "run")).toEqual({ status: 409, body: { ok: false, message: "この提案はすでに処理済みです。" } });
  const rows = await logs();
  expect(rows).toHaveLength(1);
  const { at, ...rest } = rows[0];
  expect(at).toBeGreaterThan(Date.now() - MIN);
  expect(rest).toEqual({ run_id: run.run_id, app_id: "shiftnote", tenant_id: tenant, user_id: "u0", guide_id: "export_reports", title: "日報を CSV で書き出す", effect: "view", committed_at: null, outcome: null, step: null, ended_at: null });
  expect(JSON.stringify(rows)).not.toMatch(/2026-11|11月/); // never the values
});

it("two presses at once start one run", async () => {
  const { token, plan } = await ask("先月の日報をCSVで");
  const both = await Promise.all([press(token, plan.id, "run"), press(token, plan.id, "run")]);
  expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(await logs()).toHaveLength(1);
});

it("a card older than ten minutes is refused and its values are gone", async () => {
  const { token, plan } = await ask("お知らせを作って");
  await room(async (obj) => void (obj.room.store.plan.createdAt -= 10 * MIN));
  expect((await state(token)).plan).toBeUndefined();
  expect(await press(token, plan.id, "run")).toEqual({ status: 409, body: { ok: false, message: TOO_LATE } });
  await room(async (obj, ctx) => {
    expect(obj.room.store.plan).toBeUndefined();
    expect(JSON.stringify(await ctx.storage.get("state"))).not.toContain("年末年始");
  });
  expect(await logs()).toEqual([]);
  // The card is gone by now; pressing it once more says the same.
  expect(await press(token, plan.id, "stop")).toEqual({ status: 409, body: { ok: false, message: TOO_LATE } });
});

it("a card just under ten minutes old still starts", async () => {
  const { token, plan } = await ask("お知らせを作って");
  await room(async (obj) => void (obj.room.store.plan.createdAt -= 10 * MIN - 5000));
  expect((await press(token, plan.id, "run")).status).toBe(200);
});

it("a run withdrawn or changed after the card is not started", async () => {
  const sql = (q: string, ...v: unknown[]) => async () => void (await env.DB.prepare(q).bind(...v).run());
  const changes: Record<string, () => Promise<void>> = {
    "no longer allowed": sql("UPDATE guide_runs SET allowed = 0 WHERE guide_id = 'export_reports'"),
    "the card said nothing changes": sql("UPDATE guide_runs SET effect = 'change' WHERE guide_id = 'export_reports'"),
    "one more required condition": sql("UPDATE guide_runs SET params = replace(params, '\"required\":false', '\"required\":true') WHERE guide_id = 'export_reports'"),
    "it presses something the card did not say": sql("UPDATE guide_runs SET targets = replace(targets, 'CSV を書き出す\"', '全部消す\"') WHERE guide_id = 'export_reports'"),
    "the guide went out of use": sql("UPDATE guides SET status = 'disabled' WHERE id = 'export_reports'"),
    "the app was updated": async () => void (manifest = { ...manifest, version: "newer" }),
    "learned again on an updated app": async () => (manifest = { ...manifest, version: `${manifest.version}-b` }, seedRuns(env.DB, manifest.version)),
    "the app no longer agrees": async () => void (manifest = { ...manifest, allow_run: false }),
  };
  for (const [why, change] of Object.entries(changes)) {
    tenant = `run${++n}`;
    manifest = { ...M_RUN, version: `r${n}` };
    await seedRuns(env.DB, manifest.version);
    const { token, plan } = await ask("先月の日報をCSVで");
    await change();
    expect(await press(token, plan.id, "run"), why).toEqual({ status: 409, body: { ok: false, message: "この手順は今は使えません。" } });
    expect(await logs(), why).toEqual([]);
    expect((await state(token)).plan, why).toBeUndefined();
  }
});

it("a card replaced or closed while it was being started is not started", async () => {
  const { token, plan } = await ask("先月の日報をCSVで");
  let open!: () => void;
  gate = new Promise((r) => (open = r));
  forgetManifest("shiftnote");
  const pressed = press(token, plan.id, "run");
  await vi.waitFor(() => room(async (obj) => expect(obj.inFlight.has(plan.id)).toBe(true)));
  await room(async (obj) => void (obj.room.store.plan = undefined));
  open();
  expect(await pressed).toEqual({ status: 409, body: { ok: false, message: TOO_LATE } });
  expect(await logs()).toEqual([]);
});

it("when the start cannot be logged, or the app cannot be reached, nothing starts and the card can be pressed again", async () => {
  const err = quiet();
  const { token, plan } = await ask("お知らせを作って");
  await env.DB.exec("ALTER TABLE run_log RENAME TO run_log_off");
  try {
    expect(await press(token, plan.id, "run")).toEqual({ status: 502, body: LATER });
  } finally {
    await env.DB.exec("ALTER TABLE run_log_off RENAME TO run_log");
  }
  const works = (globalThis.fetch as any).getMockImplementation();
  (globalThis.fetch as any).mockImplementation(async () => new Response("down", { status: 503 }));
  expect(await press(token, plan.id, "self")).toEqual({ status: 502, body: LATER });
  (globalThis.fetch as any).mockImplementation(works);
  expect(err).toHaveBeenCalled();
  expect((await state(token)).plan).toEqual(plan);
  expect((await press(token, plan.id, "run")).status).toBe(200);
});

it("the by-hand button starts the guide and closes the card", async () => {
  const { token, plan } = await ask("本文は自分で");
  const r = await press(token, plan.id, "self");
  expect(r.status).toBe(200);
  expect(r.body).toMatchObject({ ok: true, kind: "guide", guide: { id: "create_notice", title: "お知らせを作る", quiet: true } });
  expect(r.body.guide.steps.map((s: any) => s.say)).toEqual(["［お知らせを作る］を押します", "題名を入れます（年末年始の休業について）", "この欄だけお願いします。", "［保存する］を押します"]);
  await room(async (obj) => expect(obj.room.store.plan).toBeUndefined());
  expect(await logs()).toEqual([]);
});

it("the stop button closes the card and its values go", async () => {
  const { token, plan } = await ask("お知らせを作って");
  expect((await press(token, plan.id, "other")).status).toBe(404);
  expect(await press(token, plan.id, "stop")).toEqual({ status: 200, body: { ok: true, kind: "closed" } });
  await room(async (_obj, ctx) => expect(JSON.stringify(await ctx.storage.get("state"))).not.toContain("年末年始"));
  expect(await logs()).toEqual([]);
});

it("a reload brings an open card back, and never a started one", async () => {
  const { token, plan } = await ask("お知らせを作って");
  const s = await state(token);
  expect(s.plan).toEqual(plan);
  expect(s.openProposals).toEqual([]); // not a proposal: not counted
  await press(token, plan.id, "run");
  expect((await state(token)).plan).toBeUndefined();
});

it("commit is allowed once", async () => {
  const { token, run } = await started();
  expect(run.steps.at(-1)).toMatchObject({ do: "click", commit: true });
  expect(await commit(token, run.run_id)).toEqual({ status: 200, body: { ok: true } });
  const [row] = await logs();
  expect(row.committed_at).toBeGreaterThan(Date.now() - MIN);
  expect(await commit(token, run.run_id)).toEqual({ status: 409, body: REFUSED });
});

it("two commits at once: only one is allowed", async () => {
  const { token, run } = await started();
  const both = await Promise.all([commit(token, run.run_id), commit(token, run.run_id)]);
  expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
});

it("a room that forgot the allowed press still refuses the second one", async () => {
  const { token, run } = await started();
  await commit(token, run.run_id);
  await room(async (obj) => void (obj.room.store.plan.status = "running")); // as if the save after the press was lost
  expect(await commit(token, run.run_id)).toEqual({ status: 409, body: REFUSED });
});

it("a start whose save was lost can be pressed again", async () => {
  const { token, plan, run } = await started();
  await room(async (obj) => void (obj.room.store.plan.status = "open"));
  const again = await press(token, plan.id, "run");
  expect(again).toMatchObject({ status: 200, body: { run: { run_id: run.run_id } } });
  expect(await logs()).toHaveLength(1);
});

it("a run that ended while its last press was being checked is not pressed", async () => {
  const { token, run } = await started();
  let open!: () => void;
  gate = new Promise((r) => (open = r));
  const pressed = commit(token, run.run_id);
  await vi.waitFor(() => room(async (obj) => expect(obj.room.store.plan.status).toBe("committed")));
  await end(token, run.run_id, "stopped_by_user", 2);
  open();
  expect(await pressed).toEqual({ status: 409, body: REFUSED });
  expect((await logs())[0]).toMatchObject({ committed_at: null, outcome: "stopped_by_user", step: 2 });
});

it("commit is refused when the log cannot be written, and may be pressed again", async () => {
  const err = quiet();
  const { token, run } = await started();
  await env.DB.exec("ALTER TABLE run_log RENAME TO run_log_off");
  try {
    expect(await commit(token, run.run_id)).toEqual({ status: 409, body: REFUSED });
  } finally {
    await env.DB.exec("ALTER TABLE run_log_off RENAME TO run_log");
  }
  expect(err).toHaveBeenCalled();
  expect((await commit(token, run.run_id)).status).toBe(200);
});

it("commit is refused when the run changed", async () => {
  const { token, run } = await started();
  for (const effect of ["none", "view", "unknown"]) {
    await env.DB.prepare("UPDATE guide_runs SET effect = ? WHERE guide_id = 'create_notice'").bind(effect).run();
    expect(await commit(token, run.run_id), effect).toEqual({ status: 409, body: REFUSED });
  }
  await env.DB.prepare("UPDATE guide_runs SET effect = 'change', allowed = 0 WHERE guide_id = 'create_notice'").run();
  expect((await commit(token, run.run_id)).status).toBe(409);
  await env.DB.prepare("UPDATE guide_runs SET allowed = 1 WHERE guide_id = 'create_notice'").run();
  const before = manifest;
  manifest = { ...manifest, version: "newer" };
  expect((await commit(token, run.run_id)).status).toBe(409);
  expect((await logs())[0].committed_at).toBeNull();
  manifest = before;
  expect((await commit(token, run.run_id)).status).toBe(200);
});

it("commit is refused for a view run, an open card, and another user's run", async () => {
  const view = await started("先月の日報をCSVで", "viewer");
  expect(await commit(view.token, view.run.run_id)).toEqual({ status: 409, body: REFUSED });
  const card = await ask("お知らせを作って", "opener");
  let id = "";
  await room(async (obj) => void (id = obj.room.store.plan.run_id), "opener");
  expect((await commit(card.token, id)).status).toBe(409);
  expect((await press(card.token, card.plan.id, "stop")).status).toBe(200); // the card is as it was
  const mine = await started();
  expect((await commit(await passport("other"), mine.run.run_id)).status).toBe(409);
  expect((await logs()).every((r) => r.committed_at === null)).toBe(true);
  expect((await commit(mine.token, mine.run.run_id)).status).toBe(200);
});

it("a run started thirty minutes ago may no longer press", async () => {
  const { token, run } = await started();
  await room(async (obj) => void (obj.room.store.plan.startedAt -= 30 * MIN));
  expect((await commit(token, run.run_id)).status).toBe(409);
});

it("the end is logged and noted for the next talk, and the values go", async () => {
  const { token, run } = await started();
  await commit(token, run.run_id);
  expect(await end(token, run.run_id)).toEqual({ status: 202, body: { ok: true } });
  const [row] = await logs();
  expect(row).toMatchObject({ outcome: "finished", step: 3 });
  expect(row.ended_at).toBeGreaterThan(Date.now() - MIN);
  await room(async (obj, ctx) => {
    expect(obj.room.notes).toEqual(["『お知らせを作る』を代わりに操作し、最後まで押した（結果は確かめていない）"]);
    expect(obj.room.store.plan).toBeUndefined();
    expect(JSON.stringify(await ctx.storage.get("state"))).not.toContain("年末年始");
  });
  // Told again (another tab), or about a run nobody knows: nothing changes.
  expect((await end(token, run.run_id, "mismatch", 1)).status).toBe(202);
  expect((await end(token, "nobody", "mismatch", 1)).status).toBe(202);
  expect(await logs()).toEqual([row]);
  await room(async (obj) => expect(obj.room.notes).toHaveLength(1));
});

it("a run that stopped is noted as stopped, and the values go even when the log cannot be written", async () => {
  const err = quiet();
  const { token, run } = await started();
  await env.DB.exec("ALTER TABLE run_log RENAME TO run_log_off");
  try {
    expect((await end(token, run.run_id, "mismatch", 1)).status).toBe(202);
  } finally {
    await env.DB.exec("ALTER TABLE run_log_off RENAME TO run_log");
  }
  expect(err).toHaveBeenCalled();
  await room(async (obj) => {
    expect(obj.room.notes).toEqual(["『お知らせを作る』の代わりの操作は途中で止まった"]);
    expect(obj.room.store.plan).toBeUndefined();
  });
});

it("another user cannot end a run, and an open card has no end", async () => {
  const { run } = await started();
  await end(await passport("other"), run.run_id);
  expect((await logs())[0].outcome).toBeNull();
  const card = await ask("お知らせを作って", "opener");
  let id = "";
  await room(async (obj) => void (id = obj.room.store.plan.run_id), "opener");
  await end(card.token, id);
  expect((await state(card.token)).plan).toEqual(card.plan);
});

it("the alarm clears an expired plan and keeps the conversation", async () => {
  await ask("お知らせを作って");
  await room(async (obj, ctx) => {
    obj.room.messages = [{ role: "user", content: "会話" }];
    await obj.save();
    const { createdAt } = obj.room.store.plan;
    expect(await ctx.storage.getAlarm()).toBe(createdAt + 10 * MIN);
    // Woken early: nothing goes, and it wakes again on time.
    await obj.alarm();
    expect(obj.room.store.plan).toBeDefined();
    expect(await ctx.storage.getAlarm()).toBe(createdAt + 10 * MIN);

    const s: any = await ctx.storage.get("state");
    s.plan.createdAt -= 10 * MIN;
    await ctx.storage.put("state", s);
    obj.room.store.plan.createdAt -= 10 * MIN;
    // A turn is running: what it has not finished must not be stored by the alarm.
    obj.room.messages.push({ role: "assistant", content: "書きかけ" });
    await obj.alarm();
    const after: any = await ctx.storage.get("state");
    expect(obj.room.store.plan).toBeUndefined();
    expect(JSON.stringify(after)).not.toContain("年末年始");
    expect(after.messages).toEqual([{ role: "user", content: "会話" }]);
    expect(after.lastActive).toBe(s.lastActive); // not an activity: the 30 days do not start over
    expect(await ctx.storage.getAlarm()).toBe(s.lastActive + RETENTION_MS);
  });
});

it("a started run's values go thirty minutes after its start", async () => {
  await started();
  await room(async (obj, ctx) => expect(await ctx.storage.getAlarm()).toBe(obj.room.store.plan.startedAt + 30 * MIN));
});

it("a wish is stored without the user, once", async () => {
  const { token, wish } = await ask("会計ソフトとつなぎたい");
  expect(wish).toEqual({ id: "q1", wish: "会計ソフトとつなぎたい", purpose: "経理（***）の入力を減らしたい" });
  expect((await state(token)).wish).toEqual(wish);
  const both = await Promise.all([press(token, wish.id, "send"), press(token, wish.id, "send")]);
  expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(both.find((r) => r.status === 200)!.body).toEqual({ ok: true, kind: "closed", message: "お伝えしました。実現や時期のお約束はできません。" });
  const rows = await wishes();
  expect(rows).toHaveLength(1);
  const { id, at, ...rest } = rows[0];
  expect(rest).toEqual({ app_id: "shiftnote", tenant_id: tenant, wish: "会計ソフトとつなぎたい", purpose: "経理（***）の入力を減らしたい", done: 0 });
  expect((await state(token)).wish).toBeUndefined();
});

it("a wish not to be told is dropped, and an old card is refused", async () => {
  const first = await ask("会計ソフトとつなぎたい");
  expect(await press(first.token, first.wish.id, "no")).toEqual({ status: 200, body: { ok: true, kind: "closed" } });
  const second = await ask("会計ソフトとつなぎたい");
  expect((await press(second.token, second.wish.id, "run")).status).toBe(404);
  await room(async (obj) => void (obj.room.store.wish.createdAt -= 10 * MIN));
  expect(await press(second.token, second.wish.id, "send")).toEqual({ status: 409, body: { ok: false, message: TOO_LATE } });
  expect(await wishes()).toEqual([]);
});

it("a wish that cannot be stored says so and keeps the card", async () => {
  const err = quiet();
  const { token, wish } = await ask("会計ソフトとつなぎたい");
  await env.DB.exec("ALTER TABLE feature_requests RENAME TO feature_requests_off");
  try {
    expect(await press(token, wish.id, "send")).toEqual({ status: 502, body: LATER });
  } finally {
    await env.DB.exec("ALTER TABLE feature_requests_off RENAME TO feature_requests");
  }
  expect(err).toHaveBeenCalled();
  expect((await press(token, wish.id, "send")).status).toBe(200);
  expect(await wishes()).toHaveLength(1);
});
