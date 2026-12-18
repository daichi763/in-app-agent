// The services' API for their companies' credits (/v1/accounts*). Signed by the service (X-Mimo-App);
// a service only ever sees and changes its own companies. Design 7.
import { verifyAppRequest } from "./apps";
import type { Env } from "./contract";
import { accountHistory, accountStatus, addEntry, listAccounts, round1, updateAccount, type AccountPatch, type AccountStatus } from "./credits";
import { redact } from "./redact";

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const PAGE = 100;
export const LIMITS = { credits: 10_000_000, name: 100, note: 200, ref: 200 } as const;

/** The numbers a service sees: no app_id, credits to one decimal. */
export function view(s: AccountStatus) {
  const { app_id: _, ...rest } = s;
  return {
    ...rest,
    allowance: round1(s.allowance),
    used: round1(s.used),
    from_allowance: round1(s.from_allowance),
    from_purchase: round1(s.from_purchase),
    purchased: round1(s.purchased),
    cap: round1(s.cap),
    cap_max: round1(s.cap_max),
  };
}

export const isCount = (v: unknown, min: number, max = LIMITS.credits): v is number => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
export const isText = (v: unknown, max: number): v is string => typeof v === "string" && v.trim().length > 0 && v.length <= max;

function parse(body: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(body);
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/** name / allowance / cap (and cap_max for the operator). null = back to the service's value. */
export function parsePatch(x: Record<string, unknown>, allowCapMax: boolean): AccountPatch | null {
  const out: AccountPatch = {};
  for (const [k, v] of Object.entries(x)) {
    if (k === "name") {
      if (v !== null && !isText(v, LIMITS.name)) return null;
      out.name = v === null ? null : (v as string).trim();
    } else if (k === "allowance" || k === "cap" || (k === "cap_max" && allowCapMax)) {
      if (v !== null && !isCount(v, 0)) return null;
      out[k] = v as number | null;
    } else {
      return null;
    }
  }
  return Object.keys(out).length ? out : null;
}

/** Answers /v1/accounts*; null for any other path. */
export async function handleAccounts(req: Request, env: Env, now: number): Promise<Response | null> {
  const url = new URL(req.url);
  const m = url.pathname.match(/^\/v1\/accounts(?:\/([^/]+)(?:\/(history|credits))?)?$/);
  if (!m) return null;
  const signed = await verifyAppRequest(req, env);
  if (!signed) return json({ error: "signature_invalid" }, 401);
  const app = signed.app_id;
  const tenant = m[1] === undefined ? undefined : decodeURIComponent(m[1]);
  const sub = m[2];

  if (tenant === undefined) {
    if (req.method !== "GET") return json({ error: "not_found" }, 404);
    const cursor = url.searchParams.get("cursor");
    const all = (await listAccounts(env, app, now)).filter((s) => cursor === null || s.tenant_id > cursor);
    const page = all.slice(0, PAGE);
    return json({ accounts: page.map(view), next: all.length > PAGE ? page[page.length - 1].tenant_id : null });
  }

  if (sub === undefined && req.method === "GET") return json(view(await accountStatus(env, app, tenant, now)));
  if (sub === "history" && req.method === "GET") {
    const h = await accountHistory(env, app, tenant, now);
    return json({ months: h.months.map((x) => ({ ...x, used: round1(x.used), from_purchase: round1(x.from_purchase) })), entries: h.entries });
  }

  if (sub === undefined && req.method === "PATCH") {
    const body = parse(signed.body);
    const patch = body && parsePatch(body, false);
    if (!patch) return json({ error: "bad_request" }, 400);
    const r = await updateAccount(env, app, tenant, patch, now);
    return "error" in r ? json(r, 400) : json(view(r));
  }

  if (sub === "credits" && req.method === "POST") {
    const b = parse(signed.body);
    if (!b || (b.kind !== "purchase" && b.kind !== "refund") || !isCount(b.credits, 1) || !isText(b.ref_id, LIMITS.ref)) return json({ error: "bad_request" }, 400);
    if (b.kind === "refund" && !isText(b.refund_of, LIMITS.ref)) return json({ error: "bad_request" }, 400);
    if (b.note !== undefined && b.note !== null && !isText(b.note, LIMITS.note)) return json({ error: "bad_request" }, 400);
    const r = await addEntry(
      env,
      app,
      tenant,
      {
        kind: b.kind,
        credits: b.credits,
        ref_id: b.ref_id,
        ...(b.kind === "refund" ? { refund_of: b.refund_of as string } : {}),
        ...(typeof b.note === "string" ? { note: redact(b.note.trim()) } : {}),
        actor: "service",
      },
      now,
    );
    if ("error" in r) return json(r, r.error === "unknown_purchase" ? 404 : 409);
    return json({ entry: r.entry, account: view(r.status), ...(r.replayed ? { replayed: true } : {}) }, r.replayed ? 200 : 201);
  }
  return json({ error: "not_found" }, 404);
}
