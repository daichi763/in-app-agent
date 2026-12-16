// Passport (HS256 JWT signed by the app) and signed app-to-service requests.
import type { Env, Passport } from "./contract";

export class AuthError extends Error {
  readonly status = 401 as const;
  constructor(readonly code: "passport_invalid" | "passport_expired" | "signature_invalid", message = code) {
    super(message);
  }
}

const enc = new TextEncoder();
const MAX_SKEW_SECONDS = 300;

function b64urlEncode(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function b64urlDecode(s: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new AuthError("passport_invalid");
  const pad = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  const bin = atob(pad);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function hmac(secret: string, data: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
}

/** Constant-time comparison; lengths are compared without an early exit. */
export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

export async function signPassport(p: Passport, secret: string): Promise<string> {
  const head = b64urlEncode(enc.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const body = b64urlEncode(enc.encode(JSON.stringify(p)));
  return `${head}.${body}.${b64urlEncode(await hmac(secret, `${head}.${body}`))}`;
}

const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 200;

export async function verifyPassport(
  token: string,
  secretFor: (appId: string) => string | undefined,
  now = Math.floor(Date.now() / 1000),
): Promise<Passport> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new AuthError("passport_invalid");
  let header: any, payload: any;
  try {
    header = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[0])));
    payload = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));
  } catch {
    throw new AuthError("passport_invalid");
  }
  if (header?.alg !== "HS256") throw new AuthError("passport_invalid");
  const { app_id, tenant_id, user_id, name, role, exp } = payload ?? {};
  if (![app_id, tenant_id, user_id, name, role].every(isStr) || typeof exp !== "number") throw new AuthError("passport_invalid");
  const secret = secretFor(app_id);
  if (!secret) throw new AuthError("passport_invalid");
  const expected = await hmac(secret, `${parts[0]}.${parts[1]}`);
  // Compare the text, not decoded bytes: a lenient decoder accepts several spellings of one signature.
  if (!sameBytes(enc.encode(b64urlEncode(expected)), enc.encode(parts[2]))) throw new AuthError("passport_invalid");
  if (exp <= now) throw new AuthError("passport_expired");
  return { app_id, tenant_id, user_id, name, role, exp };
}

/** hex(HMAC(secret, ts + "." + METHOD + "." + path + "." + body)): a signature holds for one request only. */
export async function signRequest(method: string, path: string, body: string, secret: string, ts: number): Promise<string> {
  return hex(await hmac(secret, `${ts}.${method.toUpperCase()}.${path}.${body}`));
}

/** Checks X-Mimo-Timestamp / X-Mimo-Signature (over time, method, path and body) and returns the body text. */
export async function verifySignedRequest(req: Request, secret: string, now = Math.floor(Date.now() / 1000)): Promise<string> {
  const ts = Number(req.headers.get("X-Mimo-Timestamp"));
  const sig = req.headers.get("X-Mimo-Signature") ?? "";
  if (!Number.isFinite(ts) || !/^[0-9a-f]{64}$/.test(sig)) throw new AuthError("signature_invalid");
  if (Math.abs(now - ts) > MAX_SKEW_SECONDS) throw new AuthError("signature_invalid");
  const body = await req.text();
  const expected = enc.encode(await signRequest(req.method, new URL(req.url).pathname, body, secret, ts));
  if (!sameBytes(expected, enc.encode(sig))) throw new AuthError("signature_invalid");
  return body;
}

/** Only APP_SECRET_* names are readable, so a bad registry row cannot reach other secrets. */
export function appSecret(env: Env, secretName: string): string | undefined {
  if (!secretName.startsWith("APP_SECRET_")) return undefined;
  return (env as unknown as Record<string, string | undefined>)[secretName];
}
