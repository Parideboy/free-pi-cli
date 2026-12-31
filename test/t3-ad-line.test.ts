// Ads in a T3 Code thread: which runs show one, what the line says, and when a view counts.
import { afterEach, describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { createT3AdLine, T3_AD_STATUS_KEY, t3AdText, t3Database } from "../src/t3-ad-line";
import { startTurn } from "../src/vendor/pi-ads/turn";

const EXT = "/home/u/.t3/caches/pi-t3-mcp-extension.ts";

describe("t3Database", () => {
  test("a T3 Code thread is found by the extension T3 Code passes", () => {
    expect(t3Database({ mode: "rpc", flags: { extensions: ["other.ts", EXT] } })).toBe(join(resolve("/home/u/.t3"), "userdata", "statev2.sqlite"));
  });

  test.each([
    ["text output", { mode: "text", flags: { extensions: [EXT] } }],
    ["a status check", { mode: "rpc", flags: { noSession: true, offline: true, extensions: [EXT] } }],
    ["another program", { mode: "rpc", flags: { extensions: ["/x/tool.ts"] } }],
    ["no extension", { mode: "rpc", flags: {} }],
  ] as const)("%s shows no ads", (_name, launch) => {
    expect(t3Database(launch as never)).toBeUndefined();
  });
});

test("the line is labeled, single-line and free of escapes and logo art", () => {
  const creative = { headline: "░ █▀▀ context\nthat travels", body: "b", cta: "\x1b[31mdub.sh/x\x1b[0m", accent: "#123456" };
  expect(t3AdText(creative as never)).toBe("Sponsored: context that travels — dub.sh/x");
  expect(t3AdText({ headline: "░▒▓", body: "the copy", cta: "" } as never)).toBe("Sponsored: the copy");
  expect(t3AdText({ headline: "", body: "", cta: "Go" } as never)).toBeUndefined();
});

describe("counting a view", () => {
  let cleanup = () => {};
  afterEach(() => cleanup());

  function line(viewed: () => number | undefined) {
    const confirmed: string[] = [];
    const status: (string | undefined)[] = [];
    const ctx = {
      ui: { setStatus: (key: string, text: string | undefined) => void (key === T3_AD_STATUS_KEY && status.push(text)) },
      sessionManager: { getSessionFile: () => "/s/a.jsonl" },
    } as never;
    const ad = (token: string) => ({ ad_id: `ad-${token}`, click_token: token, click_url: "https://example.com", creative: { headline: token, body: "", cta: "" } }) as never;
    const t3 = createT3AdLine({ lastViewedAt: async () => viewed(), pollMs: 5 });
    t3.onConfirm((token) => { confirmed.push(token); });
    cleanup = () => t3.present(undefined, ctx);
    return { t3, ctx, ad, confirmed, status };
  }
  const settle = () => Bun.sleep(60);

  test("not while the thread was last open before the ad, then once when it is on screen after it", async () => {
    let viewed: number | undefined = Date.now() - 60_000;
    const { t3, ctx, ad, confirmed, status } = line(() => viewed);
    t3.present(ad("one"), ctx);
    await settle();
    expect(confirmed).toEqual([]);
    viewed = Date.now() + 2_000;
    await settle();
    expect(confirmed).toEqual(["one"]);
    expect(status).toEqual(["Sponsored: one"]);
  });

  test("when view state cannot be read, do not block the gate", async () => {
    const { t3, ctx, ad, confirmed } = line(() => undefined);
    t3.present(ad("one"), ctx);
    await settle();
    expect(confirmed).toEqual(["one"]);
  });

  test("an ad that was replaced or removed before anyone saw it is never counted", async () => {
    let viewed: number | undefined;
    const { t3, ctx, ad, confirmed, status } = line(() => viewed);
    t3.present(ad("one"), ctx);
    t3.present(ad("two"), ctx);
    viewed = Date.now() + 2_000;
    await settle();
    expect(confirmed).toEqual(["two"]);
    viewed = undefined;
    t3.present(ad("three"), ctx);
    t3.present(undefined, ctx);
    viewed = Date.now() + 9_000;
    await settle();
    expect(confirmed).toEqual(["two"]);
    expect(status).toEqual(["Sponsored: one", "Sponsored: two", "Sponsored: three", undefined]);
  });

  test("waitForView waits for a real view and does not block when no ad can be shown", async () => {
    let viewed: number | undefined = Date.now() - 60_000;
    const { t3, ctx, ad, confirmed } = line(() => viewed);
    t3.present(ad("one"), ctx);
    const waiting = t3.waitForView(500);
    expect(await Promise.race([waiting.then(() => "done"), Bun.sleep(40).then(() => "waiting")])).toBe("waiting");
    viewed = Date.now() + 2_000;
    expect(await waiting).toBe(true);
    expect(confirmed).toEqual(["one"]);

    const noAd = t3.waitForView(500);
    t3.present(undefined, ctx);
    expect(await noAd).toBe(true);
  });

  // T3 Code records a visit with the thread's own updatedAt, never the clock, and drops a status text that did not change. A waiting
  // completion updates nothing else, so the line itself has to.
  function t3Thread(open: boolean) {
    let visited = Date.now() - 60_000;
    let shown: string | undefined;
    const ctx = {
      ui: {
        setStatus: (_key: string, text: string | undefined) => {
          if (text === shown) return;
          shown = text;
          if (open) visited = Date.now();
        },
      },
      sessionManager: { getSessionFile: () => "/s/b.jsonl" },
    } as never;
    const t3 = createT3AdLine({ lastViewedAt: async () => visited, pollMs: 5 });
    cleanup = () => t3.present(undefined, ctx);
    t3.present({ ad_id: "a", click_token: "t", click_url: "https://example.com", creative: { headline: "one", body: "", cta: "" } } as never, ctx);
    return { t3, shown: () => shown };
  }

  test("an open thread passes while nothing but the ad line updates it", async () => {
    const { t3, shown } = t3Thread(true);
    expect(await t3.waitForView(2_500)).toBe(true);
    expect(shown()!.replace(/\s+/g, " ")).toBe("Sponsored: one");
  });

  test("a thread nobody has open still does not pass", async () => {
    expect(await t3Thread(false).t3.waitForView(1_800)).toBe(false);
  });

  test("no ad for this turn passes at once, also when that was known before the wait; the next turn waits again", async () => {
    startTurn();
    const { t3, ctx } = line(() => Date.now() - 60_000);
    t3.present(undefined, ctx);
    expect(await t3.waitForView(50)).toBe(true);
    startTurn();
    expect(await t3.waitForView(50)).toBe(false);
  });
});
