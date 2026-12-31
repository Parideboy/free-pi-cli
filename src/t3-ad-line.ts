// Ads in a T3 Code thread. T3 Code draws no pi widgets, but it shows an extension's status text as one line above the message
// box, so the ad goes there. A view is counted only when T3 Code itself says the thread was open after the ad appeared: a thread
// that runs in the background (a delegated task, another thread on screen) shows its ad to nobody and counts nothing.
import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AdCreative, AdNextResponse } from "@freepi/shared";
import type { HeadlessLaunch } from "./headless";
import { sanitizeText } from "./vendor/pi-ads/style";
import { currentTurnId } from "./vendor/pi-ads/turn";

export const T3_AD_STATUS_KEY = "free-pi-ad";
/** The file name of the extension T3 Code passes with --extension, from <T3 home>/caches. */
const T3_EXTENSION = "pi-t3-mcp-extension.ts";
const POLL_MS = 1_000;
const MIN_VISIBLE_MS = 1_000;
/** T3 Code reports visits of a thread at most every 10 s, so a view can take that long to show up. */
const VIEW_TIMEOUT_MS = 25_000;

/** T3 Code's database when this run is a T3 Code thread. Its status checks and title runs (--no-session) have no thread to show an ad in. */
export function t3Database({ mode, flags }: Pick<HeadlessLaunch, "mode" | "flags">): string | undefined {
  if (mode !== "rpc" || flags.noSession || flags.offline) return undefined;
  const extension = flags.extensions?.find((path) => basename(path) === T3_EXTENSION);
  return extension ? join(dirname(dirname(resolve(extension))), "userdata", "statev2.sqlite") : undefined;
}

/** One line, always labeled. House ads draw their logo with block characters, which mean nothing in a single line. */
export function t3AdText(creative: AdCreative): string | undefined {
  const clean = (text: string | undefined) => sanitizeText(text ?? "").replace(/[\u2580-\u259f]/g, " ").replace(/\s+/g, " ").trim();
  const text = clean(creative.headline) || clean(creative.body);
  const cta = clean(creative.cta);
  return text ? `Sponsored: ${text}${cta ? ` — ${cta}` : ""}` : undefined;
}

/**
 * When the thread of this session file was last on screen, in ms. T3 Code moves a thread's lastVisitedAt only while a client has
 * the thread open, and moves it to the thread's last update, not to the clock. Undefined when that cannot be read (another T3 Code version, no such thread): then no view is counted.
 */
export async function t3LastViewedAt(database: string, sessionFile: string): Promise<number | undefined> {
  if (!existsSync(database)) return undefined;
  try {
    const { DatabaseSync } = await import("node:sqlite");
    // Opened per check and read-only, so T3 Code can always replace or compact its file.
    const db = new DatabaseSync(database, { readOnly: true, timeout: 100 });
    try {
      const row = db
        .prepare(
          `SELECT json_extract(t.payload_json, '$.lastVisitedAt') AS at
             FROM orchestration_v2_projection_provider_threads p JOIN orchestration_v2_projection_threads t ON t.thread_id = p.thread_id
            WHERE json_extract(p.payload_json, '$.nativeThreadRef.nativeId') = ? ORDER BY p.updated_at DESC LIMIT 1`,
        )
        .get(sessionFile) as { at?: unknown } | undefined;
      const at = typeof row?.at === "string" ? Date.parse(row.at) : Number.NaN;
      return Number.isNaN(at) ? undefined : at;
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}

export function createT3AdLine(opts: { lastViewedAt: (sessionFile: string) => Promise<number | undefined>; pollMs?: number }) {
  let confirm: ((clickToken: string) => void) | undefined;
  let waiting: { token: string; since: number; sessionFile: string } | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let refresh: (() => void) | undefined;
  /** The turn that turned out to have no ad to view. */
  let noAdTurn: string | undefined;
  let checking = false;
  const waiters = new Set<(ok: boolean) => void>();
  const settleWaiters = (ok: boolean) => {
    for (const resolve of waiters) resolve(ok);
    waiters.clear();
  };

  const stop = () => {
    clearInterval(timer);
    clearTimeout(refreshTimer);
    refresh = undefined;
    waiting = undefined;
  };
  const check = async () => {
    const ad = waiting;
    if (!ad || checking) return;
    checking = true;
    try {
      const viewed = await opts.lastViewedAt(ad.sessionFile);
      if (waiting !== ad) return;
      // Can't read T3's view state (DB/schema/session mismatch): don't strand the user.
      if (viewed === undefined) {
        stop();
        confirm?.(ad.token);
        settleWaiters(true);
        return;
      }
      if (viewed < ad.since + MIN_VISIBLE_MS) return;
      stop();
      confirm?.(ad.token);
      settleWaiters(true);
    } finally {
      checking = false;
    }
  };

  return {
    present(ad: AdNextResponse | undefined, ctx: ExtensionContext): void {
      stop();
      noAdTurn = undefined;
      const text = ad && t3AdText(ad.creative);
      ctx.ui.setStatus(T3_AD_STATUS_KEY, text);
      const sessionFile = ctx.sessionManager.getSessionFile();
      if (!ad || !text || !sessionFile) {
        noAdTurn = currentTurnId();
        settleWaiters(true); // no ad to view; don't block completions
        return;
      }
      waiting = { token: ad.click_token, since: Date.now(), sessionFile };
      // An open thread reports a visit only when the thread is updated, and a completion held back for the view updates nothing.
      // So the line is sent once more after it had time to be seen. T3 Code drops an unchanged text: a second space, which it does
      // not display, makes it a change. A thread that is not open reports nothing, so this counts no view by itself.
      let spaced = false;
      refresh = () => {
        spaced = !spaced;
        ctx.ui.setStatus(T3_AD_STATUS_KEY, spaced ? text.replace("Sponsored: ", "Sponsored:  ") : text);
      };
      refreshTimer = setTimeout(() => refresh?.(), MIN_VISIBLE_MS + 100);
      refreshTimer.unref?.();
      void check();
      timer = setInterval(() => void check(), opts.pollMs ?? POLL_MS);
      timer.unref?.();
    },
    onConfirm(fn: (clickToken: string) => void): void {
      confirm = fn;
    },
    /** Resolves true once the current ad line is confirmed viewed, false when no ad can be shown or the wait times out. */
    waitForView(timeoutMs = VIEW_TIMEOUT_MS): Promise<boolean> {
      if (!waiting && noAdTurn !== undefined && noAdTurn === currentTurnId()) return Promise.resolve(true);
      // The line has been up for a while (the launch ad): ask again now that a message waits for it.
      if (waiting && Date.now() - waiting.since > MIN_VISIBLE_MS + 100) refresh?.();
      return new Promise((resolve) => {
        let done = false;
        const finish = (ok: boolean) => {
          if (done) return;
          done = true;
          waiters.delete(finish);
          clearTimeout(timerHandle);
          resolve(ok);
        };
        const timerHandle = setTimeout(() => finish(false), timeoutMs);
        timerHandle.unref?.();
        waiters.add(finish);
      });
    },
  };
}
