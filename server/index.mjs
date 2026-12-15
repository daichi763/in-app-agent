// 画面とエージェントを中継する小さなサーバー。APIキーはこのサーバーだけが持つ。
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as store from "./store.mjs";
import { createSession, openProposals, toClient } from "./proposals.mjs";
import { runDemoTurn } from "./agent-demo.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.resolve(here, "../public");
const PORT = Number(process.env.PORT || 5173);

// AGENT_MODE=live|demo。未指定なら、APIキーか `ant auth login` の認証があれば live。
const MODE = process.env.AGENT_MODE || (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN ? "live" : "demo");
const live = MODE === "live" ? await import("./agent-live.mjs") : null;

const sessions = new Map();
const getSession = (id) => {
  if (!sessions.has(id)) sessions.set(id, createSession());
  return sessions.get(id);
};

// --- 外部の出来事をブラウザへ流す（SSE） ---
const eventClients = new Set();
store.onExternalEvent((evt) => {
  for (const res of eventClients) res.write(`data: ${JSON.stringify(evt)}\n\n`);
});

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };

async function readJson(req) {
  let body = "";
  for await (const chunk of req) body += chunk;
  return body ? JSON.parse(body) : {};
}
function sendJson(res, code, data) {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

async function handleAgent(req, res) {
  const { sessionId, trigger } = await readJson(req);
  const session = getSession(sessionId);
  res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive" });
  const emit = (e) => res.write(`data: ${JSON.stringify(e)}\n\n`);

  // 同じセッションのターンは順番に処理する
  const prev = session.chain ?? Promise.resolve();
  session.chain = prev.then(async () => {
    const snap = store.agentSnapshot();
    const open = openProposals(session);
    emit({ type: "mode", mode: MODE });
    try {
      if (live) await live.runLiveTurn(session, trigger, snap, open, emit);
      else await runDemoTurn(session, trigger, snap, open, emit);
    } catch (err) {
      console.error("[agent] error:", err?.status ?? "", err?.message ?? err);
      emit({ type: "notice", text: "AIに接続できなかったため、簡易モードで応答しています。" });
      try {
        await runDemoTurn(session, trigger, snap, openProposals(session), emit);
      } catch (e2) {
        emit({ type: "error", text: "応答できませんでした。少し待ってからもう一度お試しください。" });
      }
    }
    emit({ type: "done" });
    res.end();
  });
}

async function handleAction(req, res) {
  const { sessionId, proposalId, optionId } = await readJson(req);
  const session = getSession(sessionId);
  const p = session.proposals.get(proposalId);
  const o = p?.options.find((x) => x.id === optionId);
  if (!p || !o) return sendJson(res, 404, { ok: false, message: "この提案は見つかりませんでした。" });
  if (p.status !== "open") return sendJson(res, 409, { ok: false, message: "この提案はすでに処理済みです。" });

  if (o.action === "open_page") {
    return sendJson(res, 200, { ok: true, kind: "navigate", page: o.page });
  }
  let result;
  if (o.action === "dismiss") {
    p.status = "dismissed";
    result = { ok: true, message: `「${p.title}」は今回は見送りました。` };
  } else {
    result = store.executeAction(o);
    // 処理済み（対象がすでに無い場合も含む）なら提案を閉じる
    p.status = "done";
  }
  sendJson(res, 200, {
    ...result,
    kind: "executed",
    proposalTitle: p.title,
    optionLabel: o.label,
    remaining: openProposals(session).length,
    state: store.viewState(),
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://x");
    if (req.method === "GET" && url.pathname === "/api/state") {
      const s = url.searchParams.get("session");
      const open = s ? openProposals(getSession(s)).map(toClient) : [];
      return sendJson(res, 200, { mode: MODE, state: store.viewState(), openProposals: open });
    }
    if (req.method === "GET" && url.pathname === "/api/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      res.write(": connected\n\n");
      eventClients.add(res);
      req.on("close", () => eventClients.delete(res));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/agent") return handleAgent(req, res);
    if (req.method === "POST" && url.pathname === "/api/action") return handleAction(req, res);
    if (req.method === "POST" && url.pathname === "/api/simulate") {
      const { kind } = await readJson(req);
      const evt = store.simulate(kind);
      if (!evt) return sendJson(res, 400, { ok: false });
      for (const c of eventClients) c.write(`data: ${JSON.stringify(evt)}\n\n`);
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === "POST" && url.pathname === "/api/reset") {
      store.resetState();
      sessions.clear();
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === "GET") {
      const rel = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname).replace(/^\/+/, "");
      const file = path.resolve(PUBLIC, rel);
      if (!file.startsWith(PUBLIC + path.sep)) return sendJson(res, 403, {});
      const data = await fs.readFile(file).catch(() => null);
      if (!data) return sendJson(res, 404, {});
      res.writeHead(200, { "content-type": (TYPES[path.extname(file)] ?? "application/octet-stream") + "; charset=utf-8" });
      return res.end(data);
    }
    sendJson(res, 404, {});
  } catch (err) {
    console.error(err);
    if (!res.headersSent) sendJson(res, 500, { ok: false });
  }
});

server.listen(PORT, () => {
  console.log(`画面内エージェント: http://localhost:${PORT}  (mode: ${MODE})`);
});
