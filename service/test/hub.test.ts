import { SELF, env } from "cloudflare:test";
import { beforeAll, expect, it, vi } from "vitest";
import { signPassport, signRequest } from "../src/auth";
import { M } from "./fixtures";

const SECRET = "test-shiftnote-secret";
beforeAll(async () => {
  // The hub asks the app's manifest which roles are admins.
  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any, init?: any) => {
    const url = typeof input === "string" ? input : input.url;
    if (url === "http://app.test/mimo/manifest") return Response.json(M);
    return real(input, init);
  });
  await env.DB.prepare("INSERT OR REPLACE INTO apps (app_id, base_url, origin, secret_name) VALUES ('shiftnote', 'http://app.test', 'http://localhost:5173', 'APP_SECRET_SHIFTNOTE')").run();
});

const passport = (tenant: string, user: string, role = "manager", ttl = 600) =>
  signPassport({ app_id: "shiftnote", tenant_id: tenant, user_id: user, name: "森", role, exp: Math.floor(Date.now() / 1000) + ttl }, SECRET);

/** Opens /v1/stream and collects the data lines it receives. */
async function listen(tenant: string, user: string, role = "manager", ttl = 600) {
  const res = await SELF.fetch("https://mimo.test/v1/stream", { headers: { Authorization: `Bearer ${await passport(tenant, user, role, ttl)}` } });
  expect(res.status).toBe(200);
  expect(res.headers.get("Content-Type")).toContain("text/event-stream");
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const got: any[] = [];
  const pump = (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const chunk = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (chunk.startsWith("data: ")) got.push(JSON.parse(chunk.slice(6)));
        else got.push({ comment: chunk });
      }
    }
  })().catch(() => {}); // cancelled by close()
  let ended = false;
  void pump.then(() => (ended = true));
  return { got, close: () => reader.cancel().catch(() => {}), pump, ended: () => ended };
}

async function send(body: unknown, opts: { secret?: string; sign?: boolean } = {}) {
  const text = JSON.stringify(body);
  const ts = Math.floor(Date.now() / 1000);
  const headers: Record<string, string> = { "X-Mimo-App": "shiftnote", "Content-Type": "application/json" };
  if (opts.sign !== false) {
    headers["X-Mimo-Timestamp"] = String(ts);
    headers["X-Mimo-Signature"] = await signRequest("POST", "/v1/events", text, opts.secret ?? SECRET, ts);
  }
  return SELF.fetch("https://mimo.test/v1/events", { method: "POST", body: text, headers });
}
const settle = () => new Promise((r) => setTimeout(r, 50));
const event = (tenant: string, extra: object = {}) => ({ app_id: "shiftnote", tenant_id: tenant, type: "absence", text: "伊藤さんから欠勤連絡", occurred_at: new Date().toISOString(), ...extra });

it("requires the app signature", async () => {
  expect((await send(event("h0"), { sign: false })).status).toBe(401);
  expect((await send(event("h0"), { secret: "wrong" })).status).toBe(401);
  expect((await send({ ...event("h0"), app_id: "other" })).status).toBe(400);
});

it("streams require a passport", async () => {
  expect((await SELF.fetch("https://mimo.test/v1/stream")).status).toBe(401);
});

it("delivers to the named users only, or to the tenant's admins (design 6.6)", async () => {
  const a = await listen("h1", "u0");
  const b = await listen("h1", "u1");
  const staff = await listen("h1", "u2", "staff");
  const other = await listen("h2", "u0");
  await settle();
  expect(a.got[0]).toEqual({ comment: ": connected" });

  const r1 = await send(event("h1", { user_ids: ["u1"], text: "高橋さん（090-1234-5678）から欠勤連絡" }));
  expect(r1.status).toBe(202);
  expect(await r1.json()).toEqual({ delivered: 1 });
  await settle();
  expect(a.got.filter((x) => x.type)).toEqual([]);
  expect(b.got.filter((x) => x.type)).toEqual([{ type: "external_event", text: "高橋さん（***）から欠勤連絡" }]);

  const r2 = await send(event("h1"));
  expect(await r2.json()).toEqual({ delivered: 2 });
  await settle();
  expect(a.got.filter((x) => x.type)).toHaveLength(1);
  expect(b.got.filter((x) => x.type)).toHaveLength(2);
  expect(other.got.filter((x) => x.type)).toEqual([]);
  expect(staff.got.filter((x) => x.type)).toEqual([]); // not an admin role in the manifest

  const r4 = await send(event("h1", { user_ids: ["u2"] }));
  expect(await r4.json()).toEqual({ delivered: 1 });
  await settle();
  expect(staff.got.filter((x) => x.type)).toHaveLength(1);
  await staff.close();

  await a.close();
  await settle();
  const r3 = await send(event("h1"));
  expect(await r3.json()).toEqual({ delivered: 1 });
  await b.close();
  await other.close();
});

it("ends a stream when its passport expires (the widget reconnects with a new one)", async () => {
  const s = await listen("h3", "u0", "manager", 2);
  await settle();
  expect(s.ended()).toBe(false);
  await new Promise((r) => setTimeout(r, 2600));
  expect(s.ended()).toBe(true);
  expect(await (await send(event("h3"))).json()).toEqual({ delivered: 0 });
});
