// Stops everything the learning browser would write, and tells what a press set off. It goes on a browser context
// before the first page opens, so nothing of the app ever runs without it; the login still goes through, until lock().
//
// Two lines of defence. In every page and worker, write-guard.js stops what scripts would send before it is sent.
// Everything else (forms, pings) and whatever got past it is refused on the network (route, routeWebSocket).
// The network alone would not do: requests made as a page is left or a worker ends may get through before the answer
// to them comes. e2e/press.cjs tries every way of sending.
import { fingerprint, isRead } from "./run-effect";
import { writeGuard } from "./write-guard.js";

type Context = import("@cloudflare/playwright").BrowserContext;
type Page = import("@cloudflare/playwright").Page;
type Request = import("@cloudflare/playwright").Request;
type Route = import("@cloudflare/playwright").Route;
type Sent = { id?: string; method: string; url: string; body: string | null };

/** What went on since the last look, requests by their shapes (run-effect.ts). elsewhere: writes to other places than the app. */
export type Caught = { writes: string[]; elsewhere: string[]; reads: string[]; download: boolean; popup: boolean; asked: boolean };
export interface WriteTrap {
  /** Stops every write from here on. True only when both lines of defence were seen to hold in a page opened after that. */
  lock(page: Page): Promise<boolean>;
  /** Whether the last lock held. */
  holds(): boolean;
  /** What was caught since the last take, and starts again. */
  take(page: Page): Promise<Caught>;
  /** Waits until the app has nothing on its way (a live connection does not count), at most this long. */
  quiet(ms: number): Promise<void>;
  closePopups(): Promise<void>;
}

const CHECK = "/__mimo_write_check";
const TOLD = "/__mimo_write_told";
const KEPT = "__mimo_write.";
/** Ends the address of a worker's script, so that the trap knows it. */
const WORKER = "__mimo_worker";
const WORKER_END = new RegExp(`[?&]${WORKER}$`);
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const nothing = (): Caught => ({ writes: [], elsewhere: [], reads: [], download: false, popup: false, asked: false });

/** app: the addresses that are the app's own (its screens, then its server). token: the one write that stays allowed. */
export async function trapWrites(context: Context, app: [string, string], token: URL): Promise<WriteTrap> {
  const { origin } = new URL(app[0]);
  const hosts = new Set(app.map((x) => new URL(x).host));
  const ours = (u: URL) => hosts.has(u.host);
  const tell = `${origin}/__mimo_write`;
  let locked = false;
  let held = false;
  let caught = nothing();
  let main: Page | null = null;
  const popups: Page[] = [];
  const proof = new Set<string>();
  /** The guard tells of a write in two ways: these came by one of them. */
  const told = new Set<string>();
  const busy = new Set<Request>();

  // In-page code goes as text; the bundler may have wrapped its functions in __name(...).
  const guard = () => `{ const __name = (f) => f; (${writeGuard.toString()})(${JSON.stringify({ tell, free: [token.origin + token.pathname, origin + CHECK], kept: KEPT, worker: WORKER, locked })}); }\n`;
  const wrote = (r: Sent) => {
    if (r.id && told.has(r.id)) return;
    if (r.id) told.add(r.id);
    (ours(new URL(r.url)) ? caught.writes : caught.elsewhere).push(fingerprint(r));
  };
  /** The script a worker asked for, with the guard in front. The page fetches it, as the app would have. */
  const workerScript = async (route: Route) => {
    const r = route.request();
    const got = (await r
      .frame()
      .evaluate(`fetch(${JSON.stringify(r.url())}).then(async (x) => (x.ok ? { body: await x.text(), headers: Object.fromEntries(x.headers) } : null))`)
      .catch(() => null)) as { body: string; headers: Record<string, string> } | null;
    if (!got) return route.abort();
    const { "content-encoding": _, "content-length": __, ...headers } = got.headers; // of the text as it was sent
    return route.fulfill({ headers, body: guard() + got.body });
  };
  const answer = async (route: Route) => {
    const r = route.request();
    const url = new URL(r.url());
    // "aborted", not "failed": a form that is stopped leaves its page as it was, instead of an error page.
    const stop = () => route.abort("aborted");
    if (r.url().startsWith(`${tell}?`)) {
      const r = JSON.parse(decodeURIComponent(url.search.slice(1))) as Sent;
      if (r.url === origin + TOLD) proof.add("told");
      wrote(r);
      return stop();
    }
    if (WORKER_END.test(url.search)) {
      if (r.resourceType() !== "fetch") return workerScript(route);
      url.search = url.search.replace(WORKER_END, "");
      return route.continue({ url: url.href });
    }
    const sent = { method: r.method(), url: r.url(), body: r.postData() };
    if (isRead(sent.method)) {
      if (ours(url) && sent.method === "GET" && /^(fetch|xhr)$/.test(r.resourceType())) caught.reads.push(fingerprint(sent));
      return route.continue();
    }
    if (!locked || url.origin + url.pathname === token.origin + token.pathname) return route.continue();
    if (url.pathname === CHECK) proof.add("stopped");
    else wrote(sent);
    return stop();
  };

  await context.addInitScript(guard());
  await context.route("**/*", (route) => answer(route).catch(() => {})); // the page may be gone by now
  await context.routeWebSocket(/.*/, (ws) => {
    if (new URL(ws.url()).pathname === CHECK) return void proof.add("socket");
    const server = ws.connectToServer(); // what the server sends goes on to the page
    ws.onMessage((body) => (locked ? wrote({ method: "WS", url: ws.url(), body: typeof body === "string" ? body : null }) : server.send(body)));
  });

  context.on("page", (p) => {
    p.on("download", (d) => {
      caught.download = true;
      d.cancel().catch(() => {});
    });
    if (!main) return void (main = p);
    caught.popup = true;
    popups.push(p);
  });
  context.on("dialog", (d) => {
    // Leaving a page is what learning does all the time; every other question is answered with "cancel".
    if (d.type() === "beforeunload") return void d.accept().catch(() => {});
    caught.asked = true;
    d.dismiss().catch(() => {});
  });
  context.on("request", (r) => {
    if (/^(document|fetch|xhr)$/.test(r.resourceType()) && URL.canParse(r.url()) && ours(new URL(r.url()))) busy.add(r);
  });
  context.on("requestfinished", (r) => busy.delete(r));
  context.on("requestfailed", (r) => busy.delete(r));

  return {
    async lock(page) {
      locked = true;
      held = false;
      proof.clear();
      await context.addInitScript("self.__mimoLocked = true"); // for every page opened from here on
      const at = page.url();
      await page.goto("about:blank");
      await page.goto(at, { waitUntil: "load" });
      const refused = await page
        .evaluate(
          `(() => {
            navigator.sendBeacon("${TOLD}");
            new WebSocket(location.origin.replace(/^http/, "ws") + "${CHECK}");
            return fetch("${CHECK}", { method: "POST" }).then(() => false, () => true);
          })()`,
        )
        .catch(() => false);
      const all = ["told", "stopped", "socket"];
      for (let i = 0; i < 20 && !all.every((x) => proof.has(x)); i++) await sleep(100);
      held = refused === true && all.every((x) => proof.has(x));
      return held;
    },
    holds: () => held,
    async take(page) {
      const kept = await page
        .evaluate(`Object.keys(localStorage).filter((k) => k.startsWith("${KEPT}")).map((k) => { const v = localStorage.getItem(k); localStorage.removeItem(k); return v; })`)
        .catch(() => []);
      for (const r of kept as string[]) wrote(JSON.parse(r) as Sent);
      const out = caught;
      caught = nothing();
      return out;
    },
    async quiet(ms) {
      const until = Date.now() + ms;
      // One request often follows another: only half a second with none counts.
      for (let still = 0; still < 5 && Date.now() < until; still = busy.size ? 0 : still + 1) await sleep(100);
    },
    async closePopups() {
      for (const p of popups.splice(0)) await p.close().catch(() => {});
    },
  };
}
