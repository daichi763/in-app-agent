import { expect, it } from "vitest";
import { appSecret, signRequest, signPassport, verifyPassport, verifySignedRequest } from "../src/auth";
import type { Env } from "../src/contract";

const P = { app_id: "shiftnote", tenant_id: "t1", user_id: "u0", name: "森", role: "manager", exp: 2_000_000_000 };
const sf = (id: string) => (id === "shiftnote" ? "s3cret" : undefined);
const b64url = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s))).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
const noneToken = (p: object) => `${b64url('{"alg":"none","typ":"JWT"}')}.${b64url(JSON.stringify(p))}.`;

it("accepts a valid passport", async () => {
  expect(await verifyPassport(await signPassport(P, "s3cret"), sf, 1_900_000_000)).toEqual(P);
});
it("rejects an expired passport", async () => {
  await expect(verifyPassport(await signPassport({ ...P, exp: 100 }, "s3cret"), sf, 200)).rejects.toMatchObject({ code: "passport_expired", status: 401 });
});
it("rejects a wrong signature", async () => {
  await expect(verifyPassport(await signPassport(P, "other"), sf)).rejects.toMatchObject({ code: "passport_invalid" });
});
it("rejects a signature written in a different but equivalent encoding", async () => {
  // The last of 43 base64url characters carries 4 bits; the other 2 are ignored by a lenient decoder.
  // Turning "w" into "x" keeps the decoded bytes but must not pass.
  let t = "";
  for (let i = 0; !t.endsWith("w"); i++) t = await signPassport({ ...P, user_id: `u${i}` }, "s3cret");
  await expect(verifyPassport(t.slice(0, -1) + "x", sf, 1_900_000_000)).rejects.toMatchObject({ code: "passport_invalid" });
});
it("rejects an unknown app", async () => {
  await expect(verifyPassport(await signPassport({ ...P, app_id: "x" }, "s3cret"), sf)).rejects.toMatchObject({ code: "passport_invalid" });
});
it("rejects alg none and garbage", async () => {
  await expect(verifyPassport(noneToken(P), sf)).rejects.toMatchObject({ code: "passport_invalid" });
  await expect(verifyPassport("not-a-token", sf)).rejects.toMatchObject({ code: "passport_invalid" });
});
it("verifies a signed request and rejects tampering and stale timestamps", async () => {
  const body = '{"a":1}';
  const ts = 1_900_000_000;
  const req = (b: string, t: number, sig: string) =>
    new Request("https://x/v1/events", { method: "POST", body: b, headers: { "X-Mimo-Timestamp": String(t), "X-Mimo-Signature": sig } });
  const sig = await signRequest("POST", "/v1/events", body, "s3cret", ts);
  expect(await verifySignedRequest(req(body, ts, sig), "s3cret", ts)).toBe(body);
  await expect(verifySignedRequest(req('{"a":2}', ts, sig), "s3cret", ts)).rejects.toThrow();
  await expect(verifySignedRequest(req(body, ts, sig), "s3cret", ts + 301)).rejects.toThrow();
  await expect(verifySignedRequest(new Request("https://x", { method: "POST", body }), "s3cret", ts)).rejects.toThrow();
  // the same signature does not hold for another path or method
  const at = (url: string, method: string) => new Request(url, { method, body, headers: { "X-Mimo-Timestamp": String(ts), "X-Mimo-Signature": sig } });
  await expect(verifySignedRequest(at("https://x/v1/other", "POST"), "s3cret", ts)).rejects.toThrow();
  await expect(verifySignedRequest(at("https://x/v1/events", "PUT"), "s3cret", ts)).rejects.toThrow();
});
it("appSecret reads the named secret", () => {
  expect(appSecret({ APP_SECRET_SHIFTNOTE: "k" } as unknown as Env, "APP_SECRET_SHIFTNOTE")).toBe("k");
  expect(appSecret({} as unknown as Env, "APP_SECRET_SHIFTNOTE")).toBeUndefined();
});
