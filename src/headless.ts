// `--mode text|json|rpc`: run without the terminal UI, with pi's own print and RPC runners.
//
// Stdout belongs to the caller here (the answer, JSON lines, or the RPC protocol), so everything free-pi
// prints itself goes to stderr. Nothing may ask a question either: stdin is the prompt or the protocol, even
// when it happens to be a terminal. A run that would need an answer (terms not accepted yet, expired sign-in)
// ends with a message instead.
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type AgentSessionRuntime, initTheme, runPrintMode, runRpcMode } from "@earendil-works/pi-coding-agent";
import type { HeadlessFlags, HeadlessMode } from "./cli-args";
import { promptConsent } from "./prompt";
import type { RunDeps } from "./run";

export interface HeadlessLaunch {
  mode: HeadlessMode;
  /** Prompts to run in order (text and json). RPC gets its prompts over stdin. */
  messages: string[];
  flags: HeadlessFlags;
  /** Called with the run's exit code. Not called for rpc, which exits the process itself. */
  onExit: (code: number) => void;
}

export const NO_PROMPT_LINE = 'free-pi-cli: --mode text and --mode json need a prompt, e.g. free-pi-cli --mode json "fix the tests" (or pipe it on stdin)';

export const NOT_SENT_LINE =
  'Not sent: this prompt needs a yes before it uses your credits, and --mode text/json cannot ask. Pick a free model with --model <id>, or set "spendBonusCredits": true in ~/.free-pi/config.json.';

/** pi's stdout guard. Not in the package `exports` map, so it is loaded by path (see mcp-command.ts). */
export function piOutputGuardPath(): string {
  return join(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))), "core", "output-guard.js");
}

/**
 * Sends every ordinary stdout write (console.log included) to stderr from now on. pi's runners keep the real
 * stdout through the same guard module. Must run before anything prints.
 */
export async function reserveStdout(): Promise<void> {
  const path = piOutputGuardPath();
  const guard = existsSync(path) ? ((await import(pathToFileURL(path).href)) as { takeOverStdout?: () => void }) : {};
  if (typeof guard.takeOverStdout !== "function") {
    throw new Error("--mode isn't available in this install: pi's output guard is missing.");
  }
  guard.takeOverStdout();
}

export interface PipedInput extends AsyncIterable<unknown> {
  isTTY?: boolean;
  setEncoding(encoding: "utf8"): unknown;
}

/** The prompts for a text/json run. Like pi, piped stdin goes in front of the first prompt argument. */
export async function collectPrompts(messages: readonly string[], stdin: PipedInput = process.stdin): Promise<string[]> {
  let piped = "";
  if (stdin.isTTY !== true) {
    stdin.setEncoding("utf8");
    for await (const chunk of stdin) piped += String(chunk);
    piped = piped.trim();
  }
  const [first, ...rest] = messages;
  const head = [piped, first ?? ""].filter((part) => part.trim() !== "").join("\n\n");
  return [head, ...rest].filter((message) => message.trim() !== "");
}

/**
 * What run() gets instead of the interactive dependencies: no questions, no tips, no ad pixel, and no
 * self-update or relaunch. A relaunch would start the published CLI in the middle of the caller's protocol.
 */
export function headlessRunDeps(log: (message: string) => void): Partial<RunDeps> {
  return {
    headless: true,
    stdinIsTTY: false,
    log,
    promptConsent: () => promptConsent({ stdinIsTTY: false, log, askLine: async () => "" }),
    promptSecretShield: undefined,
    startupTip: undefined,
    hasImportableSession: undefined,
    importHint: undefined,
    prepareImport: undefined,
    prepareSwitchIn: undefined,
    startGravityPixel: undefined,
    relaunchLatest: undefined,
    startBackgroundSelfUpdate: undefined,
    maybeSelfUpdate: async (action) => (action === "block" ? "blocked" : "notice"),
  };
}

/** Runs the session with pi's print or RPC runner. Resolves with the exit code (rpc exits the process itself). */
export async function runHeadless(
  runtime: AgentSessionRuntime,
  headless: Pick<HeadlessLaunch, "mode" | "messages" | "flags">,
  log: (message: string) => void = (message) => console.error(message),
): Promise<number> {
  // Extensions read ctx.ui.theme in every mode; no watcher, nothing redraws here.
  initTheme(runtime.services.settingsManager.getTheme(), false);
  for (const d of runtime.diagnostics) log(`${d.type}: ${d.message}`);
  if (runtime.diagnostics.some((d) => d.type === "error")) return 1;
  // An extension the caller asked for must load, or the caller would drive a session without it. The user's own
  // extensions only get a warning.
  const required = new Set((headless.flags.extensions ?? []).map((path) => resolve(path)));
  let missing = false;
  for (const { path, error } of runtime.services.resourceLoader.getExtensions().errors) {
    log(`Failed to load extension "${path}": ${error}`);
    if (required.has(resolve(path))) missing = true;
  }
  if (missing) return 1;
  if (!runtime.session.model) {
    log("No model is available. Run free-pi-cli once in a terminal to check your account.");
    return 1;
  }
  if (headless.mode === "rpc") return runRpcMode(runtime);
  // The credit questions (saved-credits.ts, big-turn.ts) answer "no" without a UI and drop the prompt, and their notice
  // has nowhere to show. Without this check the caller would get no answer and exit code 0.
  const session = runtime.session;
  let sent = 0;
  const unsubscribe = session.subscribe((event) => {
    if (event.type === "message_start" && event.message.role === "user") sent += 1;
  });
  const code = await runPrintMode(runtime, { mode: headless.mode, messages: headless.messages });
  unsubscribe();
  const isCommand = (message: string) => message.trimStart().startsWith("/") && !message.trimStart().startsWith("/skill:");
  const expected = headless.messages.filter((message) => !isCommand(message)).length;
  // A command such as /new replaces the session, and the count with it.
  if (code === 0 && runtime.session === session && sent < expected) {
    log(NOT_SENT_LINE);
    return 1;
  }
  return code;
}
