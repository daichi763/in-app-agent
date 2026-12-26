// The app registry and the client for an app's /mimo/* endpoints.
import { AuthError, appSecret, verifySignedRequest } from "./auth";
import type { ActionResult, AttentionList, Env, HelpArticle, Manifest, ReadResult } from "./contract";
import { recordManifestVersion } from "./guides";
import { onVersionChange } from "./learn-store";

export type AppRecord = { app_id: string; base_url: string; origin: string; secret_name: string };

export class AppError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const TIMEOUT_MS = 10_000;
const NAME = /^[a-z][a-z0-9_]{0,63}$/;
const RESERVED_ACTIONS = new Set(["open_page", "dismiss"]);

export async function getApp(env: Env, appId: string): Promise<AppRecord | null> {
  return env.DB.prepare("SELECT app_id, base_url, origin, secret_name FROM apps WHERE app_id = ?").bind(appId).first<AppRecord>();
}

export async function isRegisteredOrigin(env: Env, origin: string): Promise<boolean> {
  return !!(await env.DB.prepare("SELECT 1 AS x FROM apps WHERE origin = ? LIMIT 1").bind(origin).first());
}

export class AppClient {
  constructor(
    readonly app: AppRecord,
    private readonly passport: string,
    private readonly fetcher: typeof fetch = (input, init) => fetch(input, init),
  ) {}

  private async call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const ctrl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        ctrl.abort();
        reject(new AppError(504, "app timed out"));
      }, TIMEOUT_MS);
    });
    try {
      const res = await Promise.race([
        this.fetcher(this.app.base_url.replace(/\/$/, "") + path, {
          method,
          headers: { Authorization: `Bearer ${this.passport}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: ctrl.signal,
        }),
        timeout,
      ]);
      if (!res.ok) throw new AppError(res.status, `app returned ${res.status}`);
      return (await res.json()) as T;
    } catch (e) {
      if (e instanceof AppError) throw e;
      throw new AppError(502, `app unreachable: ${(e as Error).message}`);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  manifest(): Promise<Manifest> {
    return this.call<unknown>("GET", "/mimo/manifest").then(validateManifest);
  }
  attention(): Promise<AttentionList> {
    return this.call("GET", "/mimo/attention");
  }
  read(name: string, params: unknown): Promise<ReadResult> {
    return this.call("POST", `/mimo/read/${encodeURIComponent(name)}`, { params });
  }
  action(name: string, params: unknown, idempotencyKey: string): Promise<ActionResult> {
    return this.call("POST", `/mimo/actions/${encodeURIComponent(name)}`, { params, idempotency_key: idempotencyKey });
  }
  helpSearch(q: string): Promise<HelpArticle[]> {
    return this.call("GET", `/mimo/help/search?${new URLSearchParams({ q })}`);
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";

export function validateManifest(m: unknown): Manifest {
  const bad = (why: string): never => {
    throw new AppError(502, `bad manifest: ${why}`);
  };
  if (!isObj(m)) return bad("not an object");
  for (const k of ["app_id", "name", "version", "description"]) if (!isStr(m[k])) bad(k);
  for (const k of ["pages", "glossary", "reads", "actions", "admin_roles"]) if (!Array.isArray(m[k])) bad(k);
  for (const p of m.pages as unknown[]) if (!isObj(p) || !isStr(p.id) || !isStr(p.name) || !isStr(p.description)) bad("page");
  for (const g of m.glossary as unknown[]) if (!isObj(g) || !isStr(g.term) || !isStr(g.meaning)) bad("glossary");
  const seen = new Set<string>();
  for (const r of m.reads as unknown[]) {
    if (!isObj(r) || !isStr(r.name) || !NAME.test(r.name) || !isStr(r.description) || !isObj(r.params) || typeof r.max_rows !== "number") bad("read");
    seen.has((r as any).name) ? bad("duplicate name") : seen.add((r as any).name);
  }
  for (const a of m.actions as unknown[]) {
    if (!isObj(a) || !isStr(a.name) || !NAME.test(a.name) || RESERVED_ACTIONS.has(a.name) || !isStr(a.description) || !isObj(a.params)) bad("action");
    seen.has((a as any).name) ? bad("duplicate name") : seen.add((a as any).name);
  }
  if (!(m.admin_roles as unknown[]).every(isStr)) bad("admin_roles");
  if (m.budget_upgrade_url !== undefined && !isStr(m.budget_upgrade_url)) bad("budget_upgrade_url");
  if (m.help_url !== undefined && !isStr(m.help_url)) bad("help_url");
  if (m.restricted_topics !== undefined && !(Array.isArray(m.restricted_topics) && m.restricted_topics.every(isStr))) bad("restricted_topics");
  if (m.allow_run !== undefined && typeof m.allow_run !== "boolean") bad("allow_run");
  return m as unknown as Manifest;
}

const MANIFEST_TTL_MS = 5 * 60_000;
const manifestCache = new Map<string, { at: number; manifest: Manifest }>();

/** Whose view of the manifest: the app may answer differently per tenant (options) or role. */
export type ManifestViewer = { app_id: string; tenant_id: string; role: string };
const cacheKey = (v: ManifestViewer) => JSON.stringify([v.app_id, v.tenant_id, v.role]);

/** Manifest per app, tenant and role, kept in isolate memory for five minutes. `fresh` reads it again now. */
export async function cachedManifest(env: Env, client: AppClient, who: ManifestViewer, opts: { fresh?: boolean } = {}): Promise<Manifest> {
  const key = cacheKey(who);
  const hit = manifestCache.get(key);
  if (!opts.fresh && hit && Date.now() - hit.at < MANIFEST_TTL_MS) return hit.manifest;
  const manifest = await client.manifest();
  manifestCache.set(key, { at: Date.now(), manifest });
  // The admin screen compares guides against this; losing it must not lose the manifest.
  const changed = await recordManifestVersion(env, who.app_id, manifest.version, Date.now()).catch((e) => {
    console.error("[mimo] manifest version not saved:", (e as Error).message);
    return false;
  });
  if (changed) await onVersionChange(env, who.app_id, manifest.version).catch((e) => console.error("[mimo] relearn not queued:", (e as Error).message));
  return manifest;
}

/** Drops the app's cached manifests, so the next call reads them again. */
export function forgetManifest(appId: string): void {
  for (const key of manifestCache.keys()) if ((JSON.parse(key) as string[])[0] === appId) manifestCache.delete(key);
}

/** App-to-service call: X-Mimo-App names the app, its key signs the method, path and body. */
export async function verifyAppRequest(req: Request, env: Env): Promise<{ app_id: string; body: string } | null> {
  const appId = req.headers.get("X-Mimo-App") ?? "";
  const app = await getApp(env, appId);
  const secret = app && appSecret(env, app.secret_name);
  if (!secret) return null;
  try {
    return { app_id: appId, body: await verifySignedRequest(req, secret) };
  } catch (e) {
    if (e instanceof AuthError) return null;
    throw e;
  }
}
