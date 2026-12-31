// One ad request per user message. A fresh random id names each user message (its "turn"); the same id rides on that turn's
// /ads/next call and on every completion request the turn makes (tool-call follow-ups, subagents), as x-turn-id.
// Module state, not per-extension: subagent sessions run in this process and must report their parent's current turn.
import { isFreePiRequest } from "./byo";
import { AD_CONTEXT_HEADER, AD_CONTEXT_OPT_OUT, AD_TOKEN_HEADER } from "@freepi/shared";
import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";

export const TURN_HEADER = "x-turn-id";
let current: string | undefined;
/** The current run started on the user's own key. Its free-pi requests (subagents, a mid-run switch) carry x-ad-context: none. */
let byoRun = false;

/** click_token of the ad just rendered, not yet sent on a completion (#1931). Sent once, then cleared. */
let renderedAdToken: string | undefined;
/** Whether a viewed ad has already earned this turn its token, even after takeRenderedAdToken() consumed it. */
let adViewConfirmedThisTurn = false;
/** Set when a host UI (T3 Code's status line) can only count a view after the thread is on screen. */
let adViewGate: (() => Promise<boolean>) | undefined;
export function setAdViewGate(fn?: () => Promise<boolean>): void {
  adViewGate = fn;
}
export const noteRenderedAd = (clickToken: string): void => {
  renderedAdToken = clickToken;
  adViewConfirmedThisTurn = true;
};
/** Marks the current ad as on screen for the completion gate without earning an impression token. */
export const noteAdOnScreen = (): void => {
  adViewConfirmedThisTurn = true;
};

/**
 * Before the first completion of a turn, wait for the host UI to confirm the ad was actually viewed (like Freepi's
 * official DeepSeek Harness ad bar, which refuses messages while covered or in the background). No tokenless request
 * is sent to Freepi's completion endpoint.
 */
export async function awaitAdView(): Promise<void> {
  if (!adViewGate || adViewConfirmedThisTurn) return;
  const ok = await adViewGate();
  if (!ok) {
    throw new Error("Refused: Freepi's Sponsored line is not on screen in this T3 Code thread. Open the thread so the ad is visible, then send your message again. Nothing was sent.");
  }
}

/** The token to send on this request, once; both the main and subagent header hooks call this. */
export function takeRenderedAdToken(): string | undefined {
  const t = renderedAdToken;
  renderedAdToken = undefined;
  return t;
}

export function startTurn(): string {
  current = crypto.randomUUID();
  adViewConfirmedThisTurn = false;
  return current;
}
export const currentTurnId = (): string | undefined => current;
export const setByoRun = (on: boolean): void => void (byoRun = on);
export const isByoRun = (): boolean => byoRun;

/** Adds x-turn-id to every free-pi model request of the session it is registered in. Register it in subagent sessions too. */
export function createTurnHeaderExtension(): InlineExtension {
  return {
    name: "free-pi-turn-header",
    factory(pi: ExtensionAPI) {
      pi.on("before_provider_headers", (event) => {
        if (!isFreePiRequest()) return;
        if (current) event.headers[TURN_HEADER] = current;
        const adToken = takeRenderedAdToken();
        if (adToken) event.headers[AD_TOKEN_HEADER] = adToken;
        // A subagent's task is written by a lead that may be on the user's own key: the server keeps nothing of it for ads.
        if (byoRun) event.headers[AD_CONTEXT_HEADER] = AD_CONTEXT_OPT_OUT;
      });
    },
  };
}
