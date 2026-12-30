// Ads in a T3 Code thread. T3 Code draws no pi widgets, but it shows an extension's status text as one line above the message
// box, so the ad goes there. An unseen thread behaves like a seen one: the line is reported as shown as soon as it is set,
// so no thread is blocked waiting for someone to open it.
import { basename, dirname, join, resolve } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AdCreative, AdNextResponse } from "@freepi/shared";
import type { HeadlessLaunch } from "./headless";
import { sanitizeText } from "./vendor/pi-ads/style";

export const T3_AD_STATUS_KEY = "free-pi-ad";
/** The file name of the extension T3 Code passes with --extension, from <T3 home>/caches. */
const T3_EXTENSION = "pi-t3-mcp-extension.ts";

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

export function createT3AdLine() {
  let confirm: ((clickToken: string) => void) | undefined;
  return {
    present(ad: AdNextResponse | undefined, ctx: ExtensionContext): void {
      const text = ad && t3AdText(ad.creative);
      ctx.ui.setStatus(T3_AD_STATUS_KEY, text);
      if (ad && text) confirm?.(ad.click_token);
    },
    onConfirm(fn: (clickToken: string) => void): void {
      confirm = fn;
    },
  };
}
