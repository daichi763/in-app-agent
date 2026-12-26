import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/contract";
import { recordManifestVersion } from "../src/guides";
import {
  getLearnAccount, getShot, learnCredentials, learnSecretName, listRuns, monthLearnCost, onVersionChange, queueRun, saveLearnAccount, saveShot,
  type LearnAccount,
} from "../src/learn-store";

const NOW = Date.UTC(2026, 11, 17, 3);
const ACCOUNT: LearnAccount = {
  app_id: "shiftnote", login_url: "http://app.test/login", tenant_id: "learn", user_id: "learner",
  token_path: "/mimo/token", login_fields: null, model: null, cap_yen: 3000,
};

async function finish(r: unknown) {
  await env.DB.prepare("UPDATE learn_runs SET status = 'done' WHERE id = ?").bind((r as { id: number }).id).run();
}
async function insertDoneRun(x: { cost_yen: number; created_at: number }) {
  await env.DB.prepare("INSERT INTO learn_runs (app_id, trigger, status, cost_yen, created_at) VALUES ('shiftnote', 'manual', 'done', ?, ?)")
    .bind(x.cost_yen, x.created_at)
    .run();
}

beforeEach(async () => {
  for (const t of ["learn_accounts", "learn_runs", "learn_shots"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
  await env.DB.prepare("INSERT OR REPLACE INTO apps (app_id, base_url, origin, secret_name, manifest_version) VALUES ('shiftnote', 'http://app.test', 'http://app.test', 'APP_SECRET_SHIFTNOTE', NULL)").run();
});

it("learnSecretName makes a secret name from the app id", () => {
  expect(learnSecretName("shiftnote")).toBe("LEARN_LOGIN_SHIFTNOTE");
  expect(learnSecretName("my-app")).toBe("LEARN_LOGIN_MY_APP");
});

it("learnCredentials reads only a well-formed LEARN_LOGIN_ secret", () => {
  expect(learnCredentials({ ...env, LEARN_LOGIN_SHIFTNOTE: '{"id":"a@b","password":"p"}' } as Env, "shiftnote")).toEqual({ id: "a@b", password: "p" });
  expect(learnCredentials({ ...env, LEARN_LOGIN_SHIFTNOTE: "{bad" } as Env, "shiftnote")).toBeNull();
  expect(learnCredentials({ ...env, LEARN_LOGIN_SHIFTNOTE: '{"id":"","password":"p"}' } as Env, "shiftnote")).toBeNull();
  expect(learnCredentials(env, "shiftnote")).toBeNull();
});

it("saves and reads the learning account", async () => {
  expect(await getLearnAccount(env, "shiftnote")).toBeNull();
  await saveLearnAccount(env, { ...ACCOUNT, login_fields: { user: "#u" } }, NOW);
  expect(await getLearnAccount(env, "shiftnote")).toEqual({ ...ACCOUNT, login_fields: { user: "#u" } });
  await saveLearnAccount(env, { ...ACCOUNT, cap_yen: 10 }, NOW);
  expect((await getLearnAccount(env, "shiftnote"))!.cap_yen).toBe(10);
});

it("queueRun needs an account, runs one at a time, and queues a version once", async () => {
  expect(await queueRun(env, "shiftnote", "manual", null, NOW)).toEqual({ error: "no_account" });
  await saveLearnAccount(env, ACCOUNT, NOW);
  const first = await queueRun(env, "shiftnote", "version", "v2", NOW);
  expect(first).toHaveProperty("id");
  expect(await queueRun(env, "shiftnote", "manual", null, NOW)).toEqual({ error: "busy" });
  await finish(first);
  expect(await queueRun(env, "shiftnote", "version", "v2", NOW)).toEqual({ error: "same_version" });
  expect(await queueRun(env, "shiftnote", "version", "v3", NOW)).toHaveProperty("id");
});

it("an automatic run is not queued over the month's cap, a manual one is", async () => {
  await saveLearnAccount(env, { ...ACCOUNT, cap_yen: 100 }, NOW);
  await insertDoneRun({ cost_yen: 120, created_at: NOW });
  await insertDoneRun({ cost_yen: 999, created_at: NOW - 40 * 86_400_000 }); // last month
  expect(await monthLearnCost(env, "shiftnote", NOW)).toBe(120);
  expect(await queueRun(env, "shiftnote", "version", "v9", NOW)).toEqual({ error: "over_cap" });
  // The admin sees why the automatic relearn did not run (once per version).
  expect((await listRuns(env, "shiftnote"))[0]).toMatchObject({ trigger: "version", version: "v9", status: "failed", error: "今月の学習の上限に達しました。", finished_at: NOW });
  expect(await queueRun(env, "shiftnote", "version", "v9", NOW)).toEqual({ error: "same_version" });
  expect(await queueRun(env, "shiftnote", "manual", null, NOW)).toHaveProperty("id");
});

it("a changed manifest version queues one relearn", async () => {
  await saveLearnAccount(env, ACCOUNT, NOW);
  expect(await recordManifestVersion(env, "shiftnote", "v5", NOW)).toBe(true);
  expect(await recordManifestVersion(env, "shiftnote", "v5", NOW)).toBe(false);
  await onVersionChange(env, "shiftnote", "v5");
  await onVersionChange(env, "shiftnote", "v5");
  const runs = await listRuns(env, "shiftnote");
  expect(runs.filter((r) => r.trigger === "version" && r.version === "v5")).toHaveLength(1);
  expect(runs[0]).toMatchObject({ app_id: "shiftnote", status: "queued", attempts: 0, cost_yen: 0 });
});

/** A run asked for by hand: it finds out the version itself. */
async function byHand(version: string, status = "done") {
  await env.DB.prepare("INSERT INTO learn_runs (app_id, trigger, version, status, created_at) VALUES ('shiftnote', 'manual', ?, ?, ?)").bind(version, status, NOW).run();
}

it("what was just learned by hand is not learned again when the first user opens the app", async () => {
  await saveLearnAccount(env, ACCOUNT, NOW);
  await byHand("v5");
  expect(await recordManifestVersion(env, "shiftnote", "v5", NOW)).toBe(true); // nobody had opened the app before
  await onVersionChange(env, "shiftnote", "v5");
  expect((await listRuns(env, "shiftnote")).map((r) => r.trigger)).toEqual(["manual"]);
  expect(await queueRun(env, "shiftnote", "version", "v5", NOW)).toEqual({ error: "same_version" });
  // The next version is learned by itself, as always.
  await onVersionChange(env, "shiftnote", "v6");
  expect((await listRuns(env, "shiftnote"))[0]).toMatchObject({ trigger: "version", version: "v6", status: "queued" });
});

it("a run by hand that failed does not count as learned", async () => {
  await saveLearnAccount(env, ACCOUNT, NOW);
  await byHand("v5", "failed");
  expect(await queueRun(env, "shiftnote", "version", "v5", NOW)).toHaveProperty("id");
});

it("an app put back to a version learned earlier by hand is learned again: its guides were checked on another version since", async () => {
  await saveLearnAccount(env, ACCOUNT, NOW);
  await byHand("v5");
  await byHand("v6");
  expect(await queueRun(env, "shiftnote", "version", "v5", NOW)).toHaveProperty("id");
});

it("an app without a learning account never queues on a version change", async () => {
  await onVersionChange(env, "shiftnote", "v5");
  expect(await listRuns(env, "shiftnote")).toEqual([]);
});

describe("shots", () => {
  it("saveShot keeps only the latest shot of a page", async () => {
    await saveShot(env, "shiftnote", "reports", "v1", new Uint8Array([1, 2, 3]), 1280, 800, NOW);
    await saveShot(env, "shiftnote", "reports", "v2", new Uint8Array([4, 5]), 1280, 900, NOW + 1);
    const s = await getShot(env, "shiftnote", "reports");
    expect(s).toMatchObject({ version: "v2", width: 1280, height: 900, at: NOW + 1 });
    expect([...new Uint8Array(s!.image)]).toEqual([4, 5]);
    expect(await getShot(env, "shiftnote", "nope")).toBeNull();
  });
});
