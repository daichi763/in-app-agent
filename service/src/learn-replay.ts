// Pressing in the learning browser once writes are stopped (write-trap.ts): one button and what it brings up, or a
// whole run, step by step, the way the widget goes through it for a user (autoStep in mimo.v1.js).
import type { Target } from "./guides";
import type { ScanItem, ScanPageResult } from "./learn-draft";
import type { ReplayStep } from "./learn-press";
import type { LearnPort } from "./learn-run";
import { pathCovers } from "./prompt";
import { replayPage } from "./replay-page.js";
import type { ReplayTrace, StepSeen } from "./run-effect";
import { scanPage } from "./scan-page.js";
import { sleep, type Caught, type WriteTrap } from "./write-trap";

type Page = import("@cloudflare/playwright").Page;
type Put = { target: Target; how: string; value: string | boolean };
type Acted = { heading: string; long: boolean; how?: string; value?: string | boolean; put?: boolean };

/** After a press: this long, then until the app has nothing on its way, at most QUIET_MS more. */
const SETTLE_MS = 1500;
const QUIET_MS = 2000;
/** What a page sends by itself is what it sends in this time, untouched. */
const IDLE_MS = 5000;
/** The widget's own patience: for a place to be there, for it to be ready, for the app to change pages by itself. */
const FIND_MS = 4000;
const MOVE_MS = 3000;
/** An autosave may wait for typing to stop: only after this long does a write belong to the last press. */
const TYPED_MS = 4000;
/** A press may bring up something behind a full page of places, so look further than a scan does. */
const ALL_PLACES = 1000;

/** In-page code goes as text (this Worker is not compiled with the DOM types); the bundler may have wrapped its functions in __name(...). */
const inPageText = (fn: { toString(): string }, args: string, before = "") => `(() => { const __name = (f) => f; ${before} return (${fn.toString()})(${args}); })()`;

export async function scanIn(page: Page, max?: number): Promise<ScanPageResult> {
  return (await page.evaluate(inPageText(scanPage, max ? String(max) : ""))) as ScanPageResult;
}

/** open: opens one of the app's screens anew. parts: the widget's own code for finding and pressing places. */
export function pressing(page: Page, trap: WriteTrap, base: string, open: (path: string) => Promise<void>, parts: string): Pick<LearnPort, "press" | "replay"> {
  const ask = async <T>(call: string, tries = 1): Promise<T> => {
    for (;;) {
      try {
        return (await page.evaluate(`${inPageText(replayPage, "{ locateTarget, pressable, hasValue, putValue }", parts)}.${call}`)) as T;
      } catch (e) {
        if (--tries <= 0) throw e; // the page may be changing right now
        await sleep(500);
      }
    }
  };
  const go = async (path: string) => {
    await open(path);
    await trap.quiet(QUIET_MS);
    await ask("opened()", 4);
  };
  const settle = async () => {
    await sleep(SETTLE_MS);
    await trap.quiet(QUIET_MS);
  };
  const address = () => page.url().replace(/#$/, "");
  /** The widget's onStepPage. */
  const there = (path: string) => {
    const u = URL.canParse(page.url()) ? new URL(page.url()) : null;
    return !!u && u.origin === base && pathCovers(path, (u.pathname + u.hash).replace(/\?[^#]*/g, ""));
  };
  const until = async (ok: () => boolean | Promise<boolean>, ms: number, every = 200) => {
    const end = Date.now() + ms;
    for (;;) {
      if (await ok()) return true;
      if (Date.now() >= end) return false;
      await sleep(every);
    }
  };
  /** The fields that were filled in: why they are not as they should be, or null. */
  const off = async (puts: Put[], ms = 0): Promise<string | null> => {
    let why: "gone" | "changed" | null = null;
    // An app may draw its page anew for every value: the field is away for a moment.
    await until(async () => (why = await ask<typeof why>(`off(${JSON.stringify(puts)})`, 4)) !== "gone", ms);
    return why && { gone: "入れた欄が見えなくなりました", changed: "入れた値が残りませんでした" }[why];
  };
  /** Waits for a step's place as long as the widget does. The reason when it does not come. */
  const reach = async (target: Target, user: boolean): Promise<string | null> => {
    let at = { n: 0, modal: false, ready: false };
    const look = async () => (at = await ask<typeof at>(`find(${JSON.stringify(target)}, ${user})`, 4));
    if (await until(async () => (await look()).n > 0, FIND_MS)) await until(async () => (await look()).ready, FIND_MS);
    if (at.ready) return null;
    if (at.n && at.modal) return "この小窓が開いている間は、ミモのボタンが押せません";
    return !at.n ? "場所が見つかりません" : at.n > 1 && !user ? "場所が1つに絞れません" : "押せる状態になりませんでした";
  };

  return {
    async press(path, item) {
      await go(path);
      const key = (x: ScanItem) => JSON.stringify([x.role, x.name, x.near]);
      const had = new Set((await scanIn(page, ALL_PLACES)).items.map(key));
      const from = address();
      const { role, name, near, mark } = item;
      const target = { id: "", page: "", label: "", description: "", kind: "scope", locator: { role, name, ...(near && { near }), ...(mark && { mark }) } };
      if (!(await until(() => ask<boolean>(`hit(${JSON.stringify(target)})`), 1000))) return null;
      await settle();
      const moved = address() !== from;
      await trap.closePopups();
      await trap.take(page);
      const items = moved ? [] : (await scanIn(page, ALL_PLACES)).items.filter((x) => !had.has(key(x)));
      const size = page.viewportSize() ?? { width: 0, height: 0 };
      return { items, moved, jpeg: items.length ? new Uint8Array(await page.screenshot({ type: "jpeg", quality: 60 })) : null, ...size };
    },

    async replay(steps: ReplayStep[], look) {
      const out: ReplayTrace & { steps: StepSeen[] } = { steps: [], found: [], long: [] };
      const byItself = new Set<string>();
      const onOpening = new Set<string>();
      const paths = [...new Set(steps.map((s) => s.path))];
      for (const path of paths) {
        await trap.take(page);
        await go(path);
        const first = await trap.take(page);
        for (const x of [...first.writes, ...first.elsewhere]) onOpening.add(x);
        await sleep(IDLE_MS);
        const own = await trap.take(page);
        for (const x of [...own.writes, ...own.elsewhere, ...own.reads]) byItself.add(x);
      }
      if (paths.length > 1) await go(paths[0]);

      /** opened: another page may have come up meanwhile, so some of the writes may be what it sends on opening. */
      const pressed = (c: Caught, opened: boolean): Pick<StepSeen, "writes" | "unsure_writes" | "reads"> => {
        const sure = c.writes.filter((w) => !byItself.has(w) && !(opened && onOpening.has(w))).length;
        // Another place may hold the app's data too. Most of what goes there only counts views, in a shape the page sends anyway.
        const other = c.elsewhere.filter((w) => !byItself.has(w) && !onOpening.has(w)).length;
        return { writes: sure, unsure_writes: c.writes.length - sure + other, reads: c.reads.filter((r) => !byItself.has(r)).length };
      };
      /** What comes after a step was over still belongs to that step. */
      const late = async () => {
        const c = await trap.take(page);
        const s = out.steps.at(-1);
        if (!s) return;
        const { writes, unsure_writes } = pressed(c, true);
        s.writes += writes;
        s.unsure_writes += unsure_writes;
        s.asked ||= c.asked;
      };
      let missing = look;
      const lookAround = async (path: string) => {
        const here = missing.filter((x) => x.path === path);
        if (!here.length) return;
        const seen = await ask<boolean[]>(`sees(${JSON.stringify(here.map((x) => x.target))})`, 4);
        const found = here.filter((_, i) => seen[i]);
        out.found.push(...found.map((x) => x.target));
        missing = missing.filter((x) => !found.includes(x));
      };

      let puts: Put[] = [];
      let typed = 0;
      for (const [i, s] of steps.entries()) {
        const fail = (reason: string): ReplayTrace => ({ ...out, failed: { step: i, reason } });
        const before = steps[i - 1];
        const user = s.do === "user";
        const last = i === steps.length - 1;
        if (before && before.path !== s.path) {
          puts = [];
          if (s.do !== "open" && (before.do === "click" || before.do === "user")) await until(() => there(s.path), MOVE_MS);
          if (there(s.path)) {
            await trap.quiet(QUIET_MS);
            await ask("opened()", 4);
          }
        }
        if (!there(s.path)) await go(s.path);
        if (!there(s.path)) return fail("画面を開けませんでした");
        await lookAround(s.path);
        if (s.do === "open") {
          await late();
          out.steps.push({ writes: 0, unsure_writes: 0, reads: 0, download: false, moved: false, popup: false, asked: false, invalid: false, covered: false, heading: "" });
          continue;
        }
        if (last && typed) await sleep(Math.max(0, typed + TYPED_MS - Date.now()));
        const why = s.target ? await reach(s.target, user) : "場所が見つかりません";
        if (why || !s.target) return fail(why ?? "");
        if (last && !user) {
          const bad = await off(puts);
          if (bad) return fail(bad);
        }
        await late();

        const from = address();
        const did = await ask<Acted>(`act(${[s.target, user, s.do, s.value].map((x) => JSON.stringify(x) ?? "undefined").join(", ")})`);
        if (did.how) typed = Date.now();
        if (did.how && !user) {
          if (!did.put) return fail("値を入れられませんでした");
          const put: Put = { target: s.target, how: did.how, value: did.value! };
          await sleep(300);
          const bad = await off([put], FIND_MS);
          if (bad) return fail(bad);
          puts.push(put);
        }
        await settle();
        const c = await trap.take(page);
        const moved = address() !== from;
        const { covered, invalid } = await ask<Pick<StepSeen, "covered" | "invalid">>("after()", 4);
        out.steps.push({ ...pressed(c, moved), download: c.download, moved, popup: c.popup, asked: c.asked, invalid, covered, heading: did.heading });
        out.found.push(s.target);
        if (did.long && s.param) out.long.push(s.param);
        await trap.closePopups();
      }
      const end = steps.at(-1);
      if (end && URL.canParse(page.url()) && new URL(page.url()).origin !== base) {
        await go(end.path); // what a page tried to send on its way to another site can only be read here
        await late();
      } else if (end && there(end.path)) await lookAround(end.path);
      return out;
    },
  };
}
