// One event hub per (app, tenant). Open widgets keep an SSE connection here; the
// app's events (absence reports and the like) are pushed to them.
import { DurableObject } from "cloudflare:workers";
import type { Env } from "./contract";
import { CALLER_HEADER, type Caller } from "./session";

type Conn = { writer: WritableStreamDefaultWriter<Uint8Array>; admin: boolean };

/** Set by the Worker (never by the browser): "1" when the caller's role is an admin role. */
export const ADMIN_HEADER = "X-Mimo-Admin";

const enc = new TextEncoder();
const PING_MS = 30_000;
const WRITE_WAIT_MS = 1_000;

export class TenantHub extends DurableObject<Env> {
  private conns = new Map<string, Set<Conn>>();
  private ping: ReturnType<typeof setInterval> | null = null;

  async fetch(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname;
    if (path === "/v1/stream") {
      const raw = req.headers.get(CALLER_HEADER);
      if (!raw) return Response.json({ error: "forbidden" }, { status: 403 });
      const { passport } = JSON.parse(decodeURIComponent(raw)) as Caller;
      return this.open(passport.user_id, req.headers.get(ADMIN_HEADER) === "1", passport.exp);
    }
    if (path === "/deliver") {
      const { text, user_ids } = (await req.json()) as { text: string; user_ids?: string[] };
      return Response.json({ delivered: await this.deliver(text, user_ids) });
    }
    return Response.json({ error: "not_found" }, { status: 404 });
  }

  private open(userId: string, admin: boolean, exp: number): Response {
    const { readable, writable } = new TransformStream<Uint8Array>();
    const conn: Conn = { writer: writable.getWriter(), admin };
    // The stream lives no longer than the passport that opened it (a signed-out tab stops hearing events).
    setTimeout(() => {
      this.drop(userId, conn);
      void conn.writer.close().catch(() => {});
    }, Math.max(0, exp * 1000 - Date.now()));
    const set = this.conns.get(userId) ?? new Set();
    set.add(conn);
    this.conns.set(userId, set);
    conn.writer.closed.catch(() => this.drop(userId, conn));
    void this.write(userId, conn, ": connected\n\n");
    this.ping ??= setInterval(() => this.broadcast(": ping\n\n"), PING_MS);
    return new Response(readable, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
  }

  private drop(userId: string, conn: Conn): void {
    const set = this.conns.get(userId);
    set?.delete(conn);
    if (set && !set.size) this.conns.delete(userId);
    if (!this.conns.size && this.ping !== null) {
      clearInterval(this.ping);
      this.ping = null;
    }
  }

  /** True unless the write fails (a closed connection is dropped). A slow reader is not waited for. */
  private async write(userId: string, conn: Conn, chunk: string): Promise<boolean> {
    const ok = await Promise.race([
      conn.writer.write(enc.encode(chunk)).then(() => true, () => false),
      new Promise<boolean>((r) => setTimeout(() => r(true), WRITE_WAIT_MS)),
    ]);
    if (!ok) this.drop(userId, conn);
    return ok;
  }

  private broadcast(chunk: string): void {
    for (const [userId, set] of this.conns) for (const c of set) void this.write(userId, c, chunk);
  }

  private async deliver(text: string, userIds?: string[]): Promise<number> {
    const chunk = `data: ${JSON.stringify({ type: "external_event", text })}\n\n`;
    const targets = userIds ? userIds.filter((u) => this.conns.has(u)) : [...this.conns.keys()];
    const writes: Promise<boolean>[] = [];
    for (const u of targets) for (const c of this.conns.get(u) ?? []) if (userIds || c.admin) writes.push(this.write(u, c, chunk));
    return (await Promise.all(writes)).filter(Boolean).length;
  }
}
