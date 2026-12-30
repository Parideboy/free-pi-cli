// Ads in a T3 Code thread: which runs show one, what the line says, and when it is confirmed shown.
import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { createT3AdLine, T3_AD_STATUS_KEY, t3AdText, t3Database } from "../src/t3-ad-line";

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

describe("confirming the ad line", () => {
  test("confirming happens on present, so an unseen thread behaves like a seen one", () => {
    const confirmed: string[] = [];
    const status: (string | undefined)[] = [];
    const ctx = {
      ui: { setStatus: (key: string, text: string | undefined) => void (key === T3_AD_STATUS_KEY && status.push(text)) },
    } as never;
    const ad = (token: string) => ({ ad_id: `ad-${token}`, click_token: token, creative: { headline: token, body: "", cta: "" } }) as never;
    const t3 = createT3AdLine();
    t3.onConfirm((token) => confirmed.push(token));

    t3.present(ad("one"), ctx);
    t3.present(ad("two"), ctx);
    t3.present(undefined, ctx);
    t3.present({ click_token: "blank", creative: { headline: "", body: "", cta: "" } } as never, ctx);

    expect(confirmed).toEqual(["one", "two"]);
    expect(status).toEqual(["Sponsored: one", "Sponsored: two", undefined, undefined]);
  });
});
