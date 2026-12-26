// The learning browser: Cloudflare Browser Run driven by @cloudflare/playwright.
// It logs in and opens pages by address. It presses other buttons only when opened for that (an app that agreed),
// and only once every write is known to be stopped (write-trap.ts, learn-replay.ts).
import type { AppRecord } from "./apps";
import type { Env } from "./contract";
import type { Target } from "./guides";
import { LearnError, LearnRetry } from "./learn-draft";
import type { Box } from "./learn-merge";
import { pressing as hands, scanIn } from "./learn-replay";
import { LEARN_TEXT, type LearnPort } from "./learn-run";
import type { LearnAccount } from "./learn-store";
import { trapWrites, type WriteTrap } from "./write-trap";

const VIEW = { width: 1280, height: 800 };
// The AI takes images up to 2000 px a side when a request carries more than 20 of them (an app with many screens).
export const SHOT_LIMITS = { width: VIEW.width, maxHeight: 2000 } as const;
/** The Mimo widget's script: the learning browser does not load it (it would greet with an AI call and show up in the shots). */
export const WIDGET_SCRIPT = /\/mimo\.v\d+\.js(\?|$)/;
const LOGIN_WAIT_MS = 15_000;
const PAGE_WAIT_MS = 10_000;
// A page with a live connection (the widget, a chat) never goes network-idle: wait only a little for it.
const IDLE_WAIT_MS = 2_000;
// The defaults look only inside the form that holds the password field, so a search box elsewhere on the page is never filled or pressed.
const LOGIN_FORM = "form:has(input[type=password])";
const USER_FIELD = `${LOGIN_FORM} :is(input[type=email], input[autocomplete=username], input[name*=id i], input[name*=user i], input[name*=login i], input[type=text])`;
const SUBMIT = `${LOGIN_FORM} :is(button[type=submit], button:not([type]), input[type=submit])`;

const partCache = new Map<string, string>();
/** One of the widget's own parts (between its markers in mimo.v1.js), so learning and use do the same thing. */
async function widgetPart(env: Env, name: string): Promise<string> {
  const had = partCache.get(name);
  if (had) return had;
  const text = await (await env.ASSETS.fetch("https://assets/mimo.v1.js")).text();
  const m = text.match(new RegExp(`// <${name}>\\n([\\s\\S]*?)// </${name}>`));
  if (!m) throw new Error(`mimo.v1.js has no <${name}> block`);
  partCache.set(name, m[1]);
  return m[1];
}
/** How the widget finds a place. */
export const locateSource = (env: Env) => widgetPart(env, "mimo-locate");
/** How the widget presses and fills one in. */
export const actSource = (env: Env) => widgetPart(env, "mimo-act");

type Page = import("@cloudflare/playwright").Page;
type Browser = import("@cloudflare/playwright").Browser;

export function playwrightPort(env: Env, app: AppRecord, account: LearnAccount, creds: { id: string; password: string }): LearnPort {
  let browser: Browser | null = null;
  let page: Page | null = null;
  let trap: WriteTrap | null = null;
  // The screens live where the widget runs (origin), which may differ from the server address the service calls (base_url).
  const base = app.origin.replace(/\/$/, "");
  const docOf = (u: URL) => u.origin + u.pathname + u.search;
  const open = async (path: string, idle = true) => {
    const to = new URL(path, base + "/");
    const from = page!.url();
    await page!.goto(to.toString(), { waitUntil: "load", timeout: PAGE_WAIT_MS });
    // Moving only the #part keeps the same document, and an app that reads its page from the address only on load
    // would still show the old screen: load it again.
    if (URL.canParse(from) && docOf(new URL(from)) === docOf(to)) await page!.reload({ waitUntil: "load", timeout: PAGE_WAIT_MS });
    if (idle) await page!.waitForLoadState("networkidle", { timeout: IDLE_WAIT_MS }).catch(() => {});
  };
  /** For pressing, writes must be known to be stopped: the last thing that keeps a mistake elsewhere from writing. */
  const pressIn = async () => {
    if (!page || !trap?.holds()) throw new Error("writes are not stopped");
    return hands(page, trap, new URL(base).origin, (path) => open(path, false), `${await locateSource(env)}\n${await actSource(env)}`);
  };
  return {
    async open(pressing = false) {
      if (!env.BROWSER) throw new LearnError("no_browser", LEARN_TEXT.noBrowser);
      try {
        const { launch } = await import("@cloudflare/playwright");
        browser = await launch(env.BROWSER as never);
        if (pressing) {
          // bypassCSP: the guard in the page must reach the trap whatever the app's own rules allow.
          const context = await browser.newContext({ viewport: VIEW, serviceWorkers: "block", acceptDownloads: true, bypassCSP: true });
          trap = await trapWrites(context, [app.origin, app.base_url], new URL(account.token_path, base + "/"));
          await context.route(WIDGET_SCRIPT, (r) => r.abort());
          page = await context.newPage();
        } else {
          page = await browser.newPage({ viewport: VIEW });
          await page.route(WIDGET_SCRIPT, (r) => r.abort());
        }
      } catch (e) {
        // Often a limit on how often a browser may start: try again later.
        throw new LearnRetry(LEARN_TEXT.noBrowser, `browser: ${(e as Error).message}`);
      }
      const f = account.login_fields ?? {};
      try {
        await page.goto(account.login_url, { waitUntil: "load", timeout: LOGIN_WAIT_MS });
        await page.locator(f.user || USER_FIELD).locator("visible=true").first().fill(creds.id, { timeout: LOGIN_WAIT_MS });
        await page.locator(f.password || "input[type=password]").locator("visible=true").first().fill(creds.password, { timeout: LOGIN_WAIT_MS });
        const moved = page.waitForURL((u) => u.toString() !== account.login_url, { timeout: LOGIN_WAIT_MS }).catch(() => {});
        await page.locator(f.submit || SUBMIT).locator("visible=true").first().click({ timeout: LOGIN_WAIT_MS });
        await moved;
        await page.waitForLoadState("networkidle", { timeout: IDLE_WAIT_MS }).catch(() => {});
      } catch (e) {
        console.error("[mimo] login:", (e as Error).message);
        throw new LearnError("login_failed", LEARN_TEXT.loginFailed);
      }
      if (await page.locator("input[type=password]").locator("visible=true").count()) throw new LearnError("login_failed", LEARN_TEXT.loginFailed);
    },
    async passport() {
      // In-page code goes as text: this Worker is not compiled with the DOM types.
      const r = await page!.evaluate(
        `(async (p) => { const res = await fetch(p, { method: "POST", credentials: "same-origin" }); return res.ok ? (await res.json()).token : null; })(${JSON.stringify(account.token_path)})`,
      );
      return typeof r === "string" ? r : "";
    },
    async scan(path) {
      await open(path);
      const scan = await scanIn(page!);
      const full = Number(await page!.evaluate("document.documentElement.scrollHeight")) || VIEW.height;
      const height = Math.max(1, Math.min(full, SHOT_LIMITS.maxHeight));
      const jpeg = await page!.screenshot({ type: "jpeg", quality: 60, fullPage: true, clip: { x: 0, y: 0, width: VIEW.width, height } });
      return { scan, jpeg: new Uint8Array(jpeg), width: VIEW.width, height };
    },
    async check(path, targets: Target[]) {
      if (path) await open(path);
      const src = await locateSource(env);
      const out = await page!.evaluate(
        `(() => {
          ${src}
          return ${JSON.stringify(targets)}.map((t) => {
            const found = locateTarget(t);
            const r = found[0] && found[0].getBoundingClientRect();
            const box = r ? { x: Math.round(r.left + scrollX), y: Math.round(r.top + scrollY), w: Math.round(r.width), h: Math.round(r.height) } : null;
            return { n: found.length, box };
          });
        })()`,
      );
      return out as { n: number; box: Box | null }[];
    },
    lock: async () => (page && trap ? trap.lock(page) : false),
    press: async (path, item) => (await pressIn()).press(path, item),
    replay: async (steps, look) => (await pressIn()).replay(steps, look),
    async close() {
      const b = browser;
      browser = null;
      page = null;
      trap = null;
      if (b) await b.close().catch(() => {});
    },
  };
}
