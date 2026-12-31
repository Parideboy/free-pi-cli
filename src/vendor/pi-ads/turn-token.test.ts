import { expect, test } from "bun:test";
import { adWidget } from "./style";
import { awaitAdView, noteRenderedAd, setAdViewGate, startTurn, takeRenderedAdToken } from "./turn";

const theme = { fg: (_: string, t: string) => t, bold: (t: string) => t } as never;

test("token is taken once, then cleared", () => {
  noteRenderedAd("tok-1");
  expect(takeRenderedAdToken()).toBe("tok-1");
  expect(takeRenderedAdToken()).toBeUndefined();
});
test("widget reports painted only on the first non-empty render", () => {
  let n = 0;
  const w = adWidget({ headline: "h", body: "b", cta: "c" } as never, "https://x", 40, () => n++)(undefined, theme) as { render(w: number): string[] };
  w.render(0);
  expect(n).toBe(0);
  w.render(80);
  w.render(80);
  expect(n).toBe(1);
});

test("a turn with a view gate cannot send a completion until its ad was viewed", async () => {
  startTurn();
  let checks = 0;
  let viewed = false;
  setAdViewGate(async () => {
    checks++;
    return viewed;
  });
  try {
    await expect(awaitAdView()).rejects.toThrow("Sponsored line is not on screen");
    viewed = true;
    noteRenderedAd("tok-2");
    await awaitAdView(); // already confirmed for this turn, even after the token is taken
    expect(checks).toBe(1);
    expect(takeRenderedAdToken()).toBe("tok-2");
    startTurn();
    await awaitAdView(); // the next turn needs its own viewed ad
    expect(checks).toBe(2);
  } finally {
    setAdViewGate(undefined);
  }
});
