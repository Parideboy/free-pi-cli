// shellPath in ~/.free-pi/agent/settings.json reaches the session (Git Bash installed outside Program Files).
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSettingsManager, type LaunchOptions } from "../src/pi-launch";
import { userShellPath } from "../src/tool-aliases";

const dir = mkdtempSync(join(tmpdir(), "freepi-shell-"));
const shell = join(dir, "my bash.exe");
writeFileSync(shell, "");
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const save = (text: string) => writeFileSync(join(dir, "settings.json"), text);
const models = [{ id: "m", name: "M" }] as never;
const sessionShell = () => buildSettingsManager({ baseUrl: "http://x", jwt: "j", agentDir: dir } as LaunchOptions, models, false).getShellPath();

test("a saved shellPath is used by the session", () => {
  save(JSON.stringify({ shellPath: shell, packages: ["npm:not-loaded"] }));
  expect(userShellPath(dir)).toBe(shell);
  expect(sessionShell()).toBe(shell);
});

test("a missing path, a wrong type, broken JSON or no file leaves the default detection", () => {
  for (const text of [JSON.stringify({ shellPath: join(dir, "gone.exe") }), '{"shellPath":5}', "null", "{"]) {
    save(text);
    expect(userShellPath(dir)).toBeUndefined();
    expect(sessionShell()).toBeUndefined();
  }
  expect(userShellPath(join(dir, "nowhere"))).toBeUndefined();
  expect(userShellPath(undefined)).toBeUndefined();
});
