// ミモの通行証（HS256 の JWT）を作る・確かめる。サービスの src/auth.ts と同じ形。
import { createHmac, timingSafeEqual } from "node:crypto";

const b64url = (buf) => Buffer.from(buf).toString("base64url");
const mac = (secret, data) => createHmac("sha256", secret).update(data).digest();

export function signPassport(payload, secret) {
  const head = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64url(JSON.stringify(payload));
  return `${head}.${body}.${b64url(mac(secret, `${head}.${body}`))}`;
}

export class PassportError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

/** Returns the payload, or throws PassportError("passport_invalid" | "passport_expired"). */
export function verifyPassport(token, secret, now = Math.floor(Date.now() / 1000)) {
  const parts = String(token ?? "").split(".");
  if (parts.length !== 3 || !parts.every((p) => /^[A-Za-z0-9_-]+$/.test(p))) throw new PassportError("passport_invalid");
  let header, payload;
  try {
    header = JSON.parse(Buffer.from(parts[0], "base64url").toString());
    payload = JSON.parse(Buffer.from(parts[1], "base64url").toString());
  } catch {
    throw new PassportError("passport_invalid");
  }
  if (header?.alg !== "HS256") throw new PassportError("passport_invalid");
  // Compare the text, not decoded bytes: a lenient decoder accepts several spellings of one signature.
  const expected = Buffer.from(b64url(mac(secret, `${parts[0]}.${parts[1]}`)));
  const given = Buffer.from(parts[2]);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new PassportError("passport_invalid");
  if (typeof payload?.exp !== "number") throw new PassportError("passport_invalid");
  if (payload.exp <= now) throw new PassportError("passport_expired");
  return payload;
}

/** Headers for an app-to-service request: hex(HMAC(secret, ts + "." + METHOD + "." + path + "." + body)). */
export function signedHeaders(appId, method, path, body, secret, ts = Math.floor(Date.now() / 1000)) {
  return {
    "X-Mimo-App": appId,
    "X-Mimo-Timestamp": String(ts),
    "X-Mimo-Signature": createHmac("sha256", secret).update(`${ts}.${method.toUpperCase()}.${path}.${body}`).digest("hex"),
  };
}
