// The learning browser: Cloudflare Browser Run driven by @cloudflare/playwright.
// It only logs in (the one button it presses) and opens pages by address; it never presses other buttons.
import type { AppRecord } from "./apps";
import type { Env } from "./contract";
import type { Target } from "./guides";
import { LearnError, LearnRetry } from "./learn-draft";
import type { Box } from "./learn-merge";
import { LEARN_TEXT, type LearnPort } from "./learn-run";
import type { LearnAccount } from "./learn-store";
import { scanPage } from "./scan-page.js";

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

let locateCache: string | null = null;
/** The widget's own locateTarget (between the <mimo-locate> markers of mimo.v1.js), so learning and use find places the same way. */
export async function locateSource(env: Env): Promise<string> {
  if (locateCache) return locateCache;
  const text = await (await env.ASSETS.fetch("https://assets/mimo.v1.js")).text();
  const m = text.match(/\/\/ <mimo-locate>\n([\s\S]*?)\/\/ <\/mimo-locate>/);
  if (!m) throw new Error("mimo.v1.js has no <mimo-locate> block");
  locateCache = m[1];
  return locateCache;
}

type Page = import("@cloudflare/playwright").Page;
type Browser = import("@cloudflare/playwright").Browser;

export function playwrightPort(env: Env, app: AppRecord, account: LearnAccount, creds: { id: string; password: string }): LearnPort {
  let browser: Browser | null = null;
  let page: Page | null = null;
  // The screens live where the widget runs (origin), which may differ from the server address the service calls (base_url).
  const base = app.origin.replace(/\/$/, "");
  const docOf = (u: URL) => u.origin + u.pathname + u.search;
  const open = async (path: string) => {
    const to = new URL(path, base + "/");
    const from = page!.url();
    await page!.goto(to.toString(), { waitUntil: "load", timeout: PAGE_WAIT_MS });
    // Moving only the #part keeps the same document, and an app that reads its page from the address only on load
    // would still show the old screen: load it again.
    if (URL.canParse(from) && docOf(new URL(from)) === docOf(to)) await page!.reload({ waitUntil: "load", timeout: PAGE_WAIT_MS });
    await page!.waitForLoadState("networkidle", { timeout: IDLE_WAIT_MS }).catch(() => {});
  };
  return {
    async open() {
      if (!env.BROWSER) throw new LearnError("no_browser", LEARN_TEXT.noBrowser);
      try {
        const { launch } = await import("@cloudflare/playwright");
        browser = await launch(env.BROWSER as never);
        page = await browser.newPage({ viewport: VIEW });
        await page.route(WIDGET_SCRIPT, (r) => r.abort());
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
      // The bundler may wrap inner functions in __name(...) (keepNames); the page has no such helper, so give it a no-op one.
      const scan = (await page!.evaluate(`(() => { const __name = (f) => f; return (${scanPage.toString()})(); })()`)) as Awaited<ReturnType<LearnPort["scan"]>>["scan"];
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
    async close() {
      const b = browser;
      browser = null;
      page = null;
      if (b) await b.close().catch(() => {});
    },
  };
}
