// シフトノートのモック。画面と自前の API（/api/*）に加えて、ミモの窓口（/mimo/*）を出す。
// ミモ本体は別のサービス（service/）で動き、このサーバーには通行証付きで問い合わせてくる。
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as store from "./store.mjs";
import { signPassport, signedHeaders } from "./passport.mjs";
import { APP_ID, LEARN, MANIFEST, TENANT_ID, act, attention, authenticate, helpSearch, read, resetActions } from "./mimo-api.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(here, "public");
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };

async function readJson(req) {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 64 * 1024) throw Object.assign(new Error("too large"), { status: 413 });
  }
  if (!body) return {};
  try {
    return JSON.parse(body);
  } catch {
    throw Object.assign(new Error("bad json"), { status: 400 });
  }
}
const isLearner = (req) => /(?:^|;\s*)sn_user=learner(?:;|$)/.test(req.headers.cookie ?? "");
function sendJson(res, code, data) {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

/**
 * @param {{ secret: string, serviceUrl: string | null, ttlSeconds?: number }} opts
 *   serviceUrl: where events are posted (null = don't post; tests).
 */
export function createApp({ secret, serviceUrl, ttlSeconds = 600 }) {
  // A reset starts a fresh conversation room by giving the demo user a new id.
  let generation = 0;
  const userId = () => (generation ? `u0-r${generation}` : "u0");

  const browsers = new Set();
  const changed = () => {
    for (const b of browsers) b.write(`data: ${JSON.stringify({ kind: "changed" })}\n\n`);
  };
  async function publish(evt) {
    for (const res of browsers) res.write(`data: ${JSON.stringify(evt)}\n\n`);
    if (!serviceUrl) return;
    const body = JSON.stringify({ app_id: APP_ID, tenant_id: TENANT_ID, text: evt.text });
    try {
      const r = await fetch(`${serviceUrl}/v1/events`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...signedHeaders(APP_ID, "POST", "/v1/events", body, secret) },
        body,
      });
      if (!r.ok) console.error("[mimo] event rejected:", r.status);
    } catch (e) {
      console.error("[mimo] event not delivered:", e.message);
    }
  }
  const unsubscribe = store.onExternalEvent(publish);

  async function mimo(req, res, url) {
    if (req.method === "POST" && url.pathname === "/mimo/token") {
      // 学習用アカウントでログインしていればその人、そうでなければデモの利用者（森）。
      const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
      const who = isLearner(req)
        ? { tenant_id: LEARN.tenant_id, user_id: LEARN.user_id, name: LEARN.name }
        : { tenant_id: TENANT_ID, user_id: userId(), name: "森" };
      const token = signPassport({ app_id: APP_ID, ...who, role: "manager", exp }, secret);
      return sendJson(res, 200, { token, exp });
    }
    const who = authenticate(req, secret);
    if (Array.isArray(who)) return sendJson(res, who[0], who[1]);

    if (req.method === "GET" && url.pathname === "/mimo/manifest") return sendJson(res, 200, MANIFEST);
    if (req.method === "GET" && url.pathname === "/mimo/attention") return sendJson(res, 200, attention());
    if (req.method === "GET" && url.pathname === "/mimo/help/search") return sendJson(res, 200, helpSearch(url.searchParams.get("q")));
    const r = url.pathname.match(/^\/mimo\/read\/([a-z_]+)$/);
    if (req.method === "POST" && r) {
      const { params } = await readJson(req);
      const out = read(r[1], params);
      return out ? sendJson(res, 200, out) : sendJson(res, 404, { error: "not_found" });
    }
    const a = url.pathname.match(/^\/mimo\/actions\/([a-z_]+)$/);
    if (req.method === "POST" && a) {
      const { params, idempotency_key } = await readJson(req);
      if (!MANIFEST.actions.some((x) => x.name === a[1])) return sendJson(res, 404, { error: "not_found" });
      const out = act(a[1], params, idempotency_key);
      if (!out) return sendJson(res, 400, { error: "bad_params" });
      if (out.ok) changed();
      return sendJson(res, 200, out);
    }
    return sendJson(res, 404, { error: "not_found" });
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://x");
      if (url.pathname.startsWith("/mimo/")) return await mimo(req, res, url);
      if (req.method === "GET" && url.pathname === "/api/state") return sendJson(res, 200, { state: store.viewState() });
      if (req.method === "GET" && url.pathname === "/api/events") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
        res.write(": connected\n\n");
        browsers.add(res);
        req.on("close", () => browsers.delete(res));
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/action") {
        // 画面の中のボタン。ミモを通さない、利用者自身の操作。
        const { action, ...params } = await readJson(req);
        const out = MANIFEST.actions.some((x) => x.name === action) ? act(action, params) : null;
        if (!out) return sendJson(res, 400, { ok: false, message: "この操作はできません。" });
        if (out.ok) changed();
        return sendJson(res, 200, out);
      }
      if (req.method === "GET" && url.pathname === "/api/reports.csv") {
        const [from, to, dept] = ["from", "to", "dept"].map((k) => url.searchParams.get(k));
        const csv = store.reportsCsv({ from, to, dept });
        if (csv === null) return sendJson(res, 400, { ok: false, message: "期間か部署が正しくありません。" });
        res.writeHead(200, { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="reports-${from}_${to}.csv"` });
        return res.end(csv);
      }
      if (req.method === "POST" && url.pathname === "/api/notices") {
        const out = store.createNotice(await readJson(req));
        if (out.ok) changed();
        return sendJson(res, out.ok ? 200 : 400, out);
      }
      const gone = url.pathname.match(/^\/api\/notices\/([a-z0-9]+)\/delete$/);
      if (req.method === "POST" && gone) {
        const ok = store.deleteNotice(gone[1]);
        if (ok) changed();
        return sendJson(res, ok ? 200 : 404, { ok });
      }
      if (req.method === "POST" && url.pathname === "/api/login") {
        const { id, password } = await readJson(req);
        if (id !== LEARN.login_id || password !== LEARN.password) return sendJson(res, 401, { ok: false, message: "ID かパスワードが違います。" });
        res.setHeader("Set-Cookie", "sn_user=learner; HttpOnly; SameSite=Lax; Path=/");
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === "POST" && url.pathname === "/api/simulate") {
        const { kind } = await readJson(req);
        const evt = store.simulate(kind);
        if (!evt) return sendJson(res, 400, { ok: false });
        await publish(evt);
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === "POST" && url.pathname === "/api/reset") {
        store.resetState();
        resetActions();
        generation++;
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === "GET") {
        const rel = url.pathname === "/" ? "index.html" : url.pathname === "/login" ? "login.html" : decodeURIComponent(url.pathname).replace(/^\/+/, "");
        const file = path.resolve(PUBLIC, rel);
        if (!file.startsWith(PUBLIC + path.sep)) return sendJson(res, 403, {});
        const data = await fs.readFile(file).catch(() => null);
        if (!data) return sendJson(res, 404, {});
        res.writeHead(200, { "content-type": (TYPES[path.extname(file)] ?? "application/octet-stream") + "; charset=utf-8" });
        return res.end(data);
      }
      sendJson(res, 404, {});
    } catch (err) {
      if (err?.status) return sendJson(res, err.status, { error: err.message });
      console.error("[mock] error:", err);
      if (!res.headersSent) sendJson(res, 500, { error: "internal" });
    }
  });
  server.on("close", unsubscribe);
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 5173);
  const serviceUrl = process.env.MIMO_SERVICE_URL || "http://localhost:8787";
  const server = createApp({
    secret: process.env.APP_SECRET || "dev-shiftnote-secret",
    serviceUrl,
    ttlSeconds: Number(process.env.PASSPORT_TTL_SECONDS || 600),
  });
  // 通しの確認（e2e/learn.cjs）用: 届いた書き込みを1行ずつ出す。
  if (process.env.LOG_WRITES) server.on("request", (req) => req.method !== "GET" && console.log(`${req.method} ${req.url}`));
  server.listen(port, () => console.log(`シフトノート（モック）: http://localhost:${port}  ミモのサービス: ${serviceUrl}`));
}
