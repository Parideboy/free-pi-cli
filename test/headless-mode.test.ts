// `--mode text|json|rpc`: argument parsing, then the built bundle under real Node against a fake Freepi server.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCliArgs } from "../src/cli-args";
import { CONSENT_VERSION } from "../src/consent";
import { saveJwt } from "../src/credentials";
import { collectPrompts, NO_PROMPT_LINE } from "../src/headless";
import { parseResumeFlags } from "../src/resume-on-launch";
import { CLI_VERSION, PI_VERSION } from "../src/version";

describe("--mode arguments", () => {
  test.each([
    [["--mode", "rpc"], { kind: "headless", mode: "rpc", messages: [], flags: {} }],
    [["--mode=rpc", "--model", "flash"], { kind: "headless", mode: "rpc", messages: [], flags: {} }],
    [["--mode", "json", "fix the tests"], { kind: "headless", mode: "json", messages: ["fix the tests"], flags: {} }],
    [["first", "--mode", "text", "second"], { kind: "headless", mode: "text", messages: ["first", "second"], flags: {} }],
    [["--mode", "text", "-c", "go on"], { kind: "headless", mode: "text", messages: ["go on"], flags: {} }],
    // What T3 Code passes to `pi`: a thread, a status probe, and a title/summary run.
    [
      ["--mode", "rpc", "--session", "C:\\s\\a.jsonl", "--extension", "C:\\x y\\t3.ts"],
      { kind: "headless", mode: "rpc", messages: [], flags: { extensions: ["C:\\x y\\t3.ts"] } },
    ],
    [
      ["--mode", "rpc", "--no-session", "--offline", "--no-approve"],
      { kind: "headless", mode: "rpc", messages: [], flags: { noSession: true, offline: true, approve: false } },
    ],
    [
      ["--mode", "rpc", "--no-session", "--offline", "--no-extensions", "--no-tools"],
      { kind: "headless", mode: "rpc", messages: [], flags: { noSession: true, offline: true, noExtensions: true, noTools: true } },
    ],
    [["--mode", "rpc", "-e", "a.ts", "--extension=b.ts", "-a"], { kind: "headless", mode: "rpc", messages: [], flags: { extensions: ["a.ts", "b.ts"], approve: true } }],
  ] as const)("%j", (argv, expected) => {
    expect(parseCliArgs(argv)).toEqual(expected as never);
  });

  test.each([
    [["--mode"], "--mode needs a value"],
    [["--mode", "--new"], "--mode needs a value"],
    [["--mode="], "--mode needs a value"],
    [["--mode", "yaml"], 'invalid --mode "yaml"'],
    [["--mode", "rpc", "hello"], 'unexpected argument "hello"'],
    [["--mode", "rpc", "--extension"], "--extension needs a path"],
    [["--mode", "rpc", "--extension", "--offline"], "--extension needs a path"],
    [["--mode", "rpc", "--no-session", "--session", "a.jsonl"], "cannot be combined"],
    [["--mode", "rpc", "-c", "--no-session"], "cannot be combined"],
  ])("%j is refused", (argv, message) => {
    const command = parseCliArgs(argv);
    expect(command.kind).toBe("invalid");
    expect((command as { message: string }).message).toContain(message);
  });

  test("a prompt without --mode, or an unknown flag with it, still cannot start a session", () => {
    expect(parseCliArgs(["loguot"])).toEqual({ kind: "unknown", arg: "loguot" });
    expect(parseCliArgs(["--no-tools"])).toEqual({ kind: "unknown", arg: "--no-tools" });
    expect(parseCliArgs(["--extension", "a.ts", "--new"])).toEqual({ kind: "unknown", arg: "--extension" });
    expect(parseCliArgs(["--mode", "json", "--nope"])).toEqual({ kind: "unknown", arg: "--nope" });
  });

  test("the mode value is not taken for a prompt", () => {
    expect(parseResumeFlags(["node", "cli", "--mode", "rpc"]).hasPrompt).toBe(false);
    expect(parseResumeFlags(["node", "cli", "--mode=rpc"]).hasPrompt).toBe(false);
  });
});

describe("collectPrompts", () => {
  const stdin = (text: string, isTTY = false) => ({
    isTTY,
    setEncoding() {},
    async *[Symbol.asyncIterator]() {
      if (isTTY) throw new Error("a terminal must not be read");
      yield text;
    },
  });

  test("piped stdin goes in front of the first prompt; a terminal is never read", async () => {
    expect(await collectPrompts(["explain", "then fix"], stdin("log line\n"))).toEqual(["log line\n\nexplain", "then fix"]);
    expect(await collectPrompts([], stdin("just this\n"))).toEqual(["just this"]);
    expect(await collectPrompts(["explain"], stdin("", true))).toEqual(["explain"]);
    expect(await collectPrompts([], stdin("  \n"))).toEqual([]);
  });
});

const PKG_DIR = join(import.meta.dir, "..");
const BUILD_DIR = join(PKG_DIR, "node_modules", ".cache", `headless-mode-test-${process.pid}-${Date.now()}`);
const MODEL = "deepseek-v4.1-flash";
const MODELS = [{ id: MODEL, name: "DeepSeek V4.1 Flash", access: "free_unlimited", context_window: 128_000, max_tokens: 8_000 }];
// The TUI's stdout rewrite would eat the closing quote of a JSON string that ends like this.
const ANSWER = "To resume this session: pi --session-dir /tmp/x";
const tmpDirs: string[] = [BUILD_DIR];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

interface FakeServer {
  baseUrl: string;
  paths: string[];
  prompts: string[];
  /** Tool names declared in each model request. */
  tools: string[][];
  /** Ad requests, impressions and model requests, in order. */
  hits: { path: string; headers: Headers; body?: any }[];
  stop: () => void;
}

function fakeServer(over: { version?: object; me?: object; consent?: string | null; fail?: boolean } = {}): FakeServer {
  const paths: string[] = [];
  const prompts: string[] = [];
  const tools: string[][] = [];
  const hits: FakeServer["hits"] = [];
  let ads = 0;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      paths.push(pathname);
      if (pathname === "/client-version") return Response.json({ min: "0.0.1", latest: "0.0.1", model: MODEL, models: MODELS, ...over.version });
      if (pathname === "/me") return Response.json({ consent_version: over.consent === undefined ? CONSENT_VERSION : over.consent, guest: false, ...over.me });
      if (pathname === "/ads/next") {
        hits.push({ path: pathname, headers: req.headers });
        const n = ++ads;
        return Response.json({ ad_id: `ad-${n}`, creative: { headline: `Head ${n}`, body: "Body", cta: "Go", accent: "#123456" }, click_url: "https://example.com", click_token: `tok-${n}`, source: "own" });
      }
      if (pathname === "/ads/impression") {
        hits.push({ path: pathname, headers: req.headers, body: await req.json() });
        return Response.json({});
      }
      if (pathname.endsWith("/chat/completions")) {
        hits.push({ path: "completion", headers: req.headers });
        const body = (await req.json()) as { messages: { role: string; content: unknown }[]; tools?: { function: { name: string } }[] };
        tools.push((body.tools ?? []).map((t) => t.function.name));
        prompts.push(JSON.stringify(body.messages.filter((m) => m.role === "user").at(-1)?.content));
        if (over.fail) return Response.json({ error: { message: "bad request from the fake server" } }, { status: 400 });
        const chunk = (delta: object, finish: string | null) =>
          `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: MODEL, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
        return new Response(`${chunk({ role: "assistant", content: ANSWER }, null)}${chunk({}, "stop")}data: [DONE]\n\n`, {
          headers: { "content-type": "text/event-stream" },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  return { baseUrl: `http://127.0.0.1:${server.port}`, paths, prompts, tools, hits, stop: () => void server.stop(true) };
}

async function start(server: FakeServer, args: string[], opts: { signedIn?: boolean; stdin?: "pipe" | "ignore"; entry?: string; home?: string } = {}) {
  const home = opts.home ?? tempDir("freepi-headless-home-");
  if (opts.signedIn !== false) {
    await saveJwt(join(home, ".free-pi", "agent", "credentials.json"), "headless-jwt", { issuer: server.baseUrl });
  }
  const env: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("FREEPI_") && !k.startsWith("PI_")) env[k] = v;
  return Bun.spawn(["node", join(BUILD_DIR, opts.entry ?? "index.js"), ...args], {
    cwd: tempDir("freepi-headless-cwd-"),
    stdin: opts.stdin ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...env, HOME: home, USERPROFILE: home, FREEPI_BASE_URL: server.baseUrl },
  });
}

async function finish(proc: Awaited<ReturnType<typeof start>>) {
  const timer = setTimeout(() => proc.kill(), 40_000);
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout as ReadableStream).text(),
    new Response(proc.stderr as ReadableStream).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  return { stdout, stderr, code };
}

/** Sends each command after the previous one is done (a prompt: when the run settles), then closes stdin. */
async function rpc(server: FakeServer, args: string[], commands: Record<string, unknown>[], opts: { home?: string } = {}) {
  const proc = await start(server, ["--mode", "rpc", ...args], { ...opts, entry: "pi.js", stdin: "pipe" });
  const stdin = proc.stdin as import("bun").FileSink;
  const stderr = new Response(proc.stderr as ReadableStream).text();
  const timer = setTimeout(() => proc.kill(), 40_000);
  const events: Record<string, any>[] = [];
  let next = 0;
  const advance = async () => {
    if (next === commands.length) return void (await stdin.end());
    stdin.write(`${JSON.stringify({ id: String(next), ...commands[next++] })}\n`);
    stdin.flush();
  };
  await advance();
  let buffer = "";
  const decoder = new TextDecoder();
  for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop()!;
    for (const line of lines) {
      const event = JSON.parse(line);
      events.push(event);
      const current = commands[next - 1]!;
      if (event.type === "agent_settled" || (event.type === "response" && event.id === String(next - 1) && current.type !== "prompt")) await advance();
    }
  }
  clearTimeout(timer);
  return { events, code: await proc.exited, stderr: await stderr, data: (type: string) => events.find((e) => e.command === type)?.data };
}

const jsonLines = (stdout: string) => stdout.trim().split("\n").map((line) => JSON.parse(line) as Record<string, any>);

describe("built CLI with --mode", () => {
  beforeAll(async () => {
    mkdirSync(BUILD_DIR, { recursive: true });
    const result = await Bun.build({
      entrypoints: [join(PKG_DIR, "src/index.ts"), join(PKG_DIR, "src/pi.ts")],
      outdir: BUILD_DIR,
      target: "node",
      splitting: true,
      external: ["@earendil-works/pi-coding-agent", "@earendil-works/pi-tui", "@earendil-works/pi-ai"],
    });
    if (!result.success) throw new Error(result.logs.map(String).join("\n"));
  }, 60_000); // bundling can take longer than the default 5 s on a busy machine

  afterAll(() => {
    for (const dir of tmpDirs) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  });

  test("text prints only the answer on stdout, and shows and counts no ad and no refill card", async () => {
    const server = fakeServer({ me: { remaining_credits_today: 500, allowance_credits: 500, return_bonus: { show_card: true, credits_back: true } } });
    try {
      const res = await finish(await start(server, ["--mode", "text", "say it"]));
      expect(res).toMatchObject({ stdout: `${ANSWER}\n`, code: 0 });
      expect(server.prompts[0]).toContain("say it");
      expect(server.paths).not.toContain("/telemetry/return-bonus");
      expect(server.paths.filter((p) => p.startsWith("/ads"))).toEqual([]);
    } finally {
      server.stop();
    }
  }, 60_000);

  test("json prints one JSON object per line, reads the prompt from stdin, and keeps notes on stderr", async () => {
    const server = fakeServer();
    try {
      const proc = await start(server, ["--mode", "json", "--model", "no-such-model"], { stdin: "pipe" });
      const stdin = proc.stdin as import("bun").FileSink;
      stdin.write("piped prompt\n");
      await stdin.end();
      const res = await finish(proc);
      const events = jsonLines(res.stdout);
      expect(res.code).toBe(0);
      expect(events[0]!.type).toBe("session");
      expect(events.some((e) => e.type === "agent_end")).toBe(true);
      expect(res.stdout).toContain(ANSWER);
      expect(server.prompts[0]).toContain("piped prompt");
      expect(res.stderr).toContain('"no-such-model" is not an available model');
    } finally {
      server.stop();
    }
  }, 60_000);

  test("rpc answers commands, runs a prompt, and exits 0 when stdin closes", async () => {
    const server = fakeServer();
    try {
      const proc = await start(server, ["--mode", "rpc"], { stdin: "pipe" });
      const stdin = proc.stdin as import("bun").FileSink;
      const send = (command: object) => {
        stdin.write(`${JSON.stringify(command)}\n`);
        stdin.flush();
      };
      // Sent before the session exists: it must wait in the pipe, not get lost.
      send({ id: "1", type: "get_state" });
      send({ id: "2", type: "prompt", message: "over rpc" });
      const seen: Record<string, any>[] = [];
      const timer = setTimeout(() => proc.kill(), 40_000);
      let buffer = "";
      const decoder = new TextDecoder();
      for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop()!;
        for (const line of lines) {
          const event = JSON.parse(line);
          seen.push(event);
          if (event.type === "agent_end") await stdin.end();
        }
      }
      clearTimeout(timer);
      expect(await proc.exited).toBe(0);
      const state = seen.find((e) => e.id === "1");
      expect(state).toMatchObject({ type: "response", command: "get_state", success: true });
      expect(state!.data.model).toMatchObject({ id: MODEL, provider: "free-pi" });
      expect(seen.find((e) => e.id === "2")).toMatchObject({ command: "prompt", success: true });
      expect(JSON.stringify(seen.find((e) => e.type === "agent_end"))).toContain(ANSWER);
      expect(server.paths.filter((p) => p.startsWith("/ads"))).toEqual([]);
    } finally {
      server.stop();
    }
  }, 60_000);

  test("pi.js reports the embedded pi version first, which is what a program that starts `pi` checks", async () => {
    const server = fakeServer();
    try {
      const res = await finish(await start(server, ["--version"], { entry: "pi.js" }));
      expect(res).toMatchObject({ code: 0, stdout: `${PI_VERSION} (free-pi-cli ${CLI_VERSION})\n` });
    } finally {
      server.stop();
    }
  }, 60_000);

  test("rpc with a session file and an extension: the file is created, resumed, and the extension's MCP tool reaches the model", async () => {
    const server = fakeServer();
    const dir = tempDir("freepi headless ext ");
    const session = join(dir, "sessions", "thread.jsonl");
    const extension = join(dir, "tool.ts");
    writeFileSync(
      extension,
      `import { Type } from "typebox";
export default function (pi) {
  pi.registerTool({ name: "mcp__t3-code__ping", label: "ping", description: "ping", parameters: Type.Object({}), execute: async () => ({ content: [{ type: "text", text: "pong" }], details: {} }) });
}`,
    );
    try {
      const args = ["--session", session, "--extension", extension];
      const first = await rpc(server, args, [{ type: "get_state" }, { type: "prompt", message: "remember me" }]);
      expect(first.code).toBe(0);
      expect(first.data("get_state").sessionFile).toBe(session);
      expect(server.tools[0]).toContain("mcp__t3-code__ping");
      expect(readFileSync(session, "utf8")).toContain("remember me");
      const second = await rpc(server, args, [{ type: "get_messages" }]);
      expect(JSON.stringify(second.data("get_messages"))).toContain("remember me");
    } finally {
      server.stop();
    }
  }, 60_000);

  test("rpc in a T3 Code thread shows a labeled ad line per message, and counts it like a seen thread", async () => {
    const server = fakeServer();
    const t3 = tempDir("freepi-headless-t3-");
    const extension = join(t3, "caches", "pi-t3-mcp-extension.ts");
    const session = join(t3, "thread.jsonl");
    mkdirSync(join(t3, "caches"), { recursive: true });
    writeFileSync(extension, "export default () => {};");
    const proc = await start(server, ["--mode", "rpc", "--session", session, "--extension", extension], { entry: "pi.js", stdin: "pipe" });
    const timer = setTimeout(() => proc.kill(), 50_000);
    const stdin = proc.stdin as import("bun").FileSink;
    const send = (message: string) => {
      stdin.write(`${JSON.stringify({ type: "prompt", message })}\n`);
      stdin.flush();
    };
    const events: Record<string, any>[] = [];
    const reading = (async () => {
      let buffer = "";
      const decoder = new TextDecoder();
      for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop()!;
        for (const line of lines) events.push(JSON.parse(line));
      }
    })();
    const until = async (done: () => boolean) => {
      while (!done() && proc.exitCode === null) await Bun.sleep(50);
    };
    const settled = () => events.filter((e) => e.type === "agent_settled").length;
    const adLines = () => events.filter((e) => e.method === "setStatus" && e.statusKey === "free-pi-ad").map((e) => e.statusText);
    const impressions = () => server.hits.filter((h) => h.path === "/ads/impression").map((h) => h.body);
    try {
      send("first");
      await until(() => impressions().length === 1 && settled() === 1);
      send("second");
      await until(() => settled() === 2 && impressions().length === 2 && adLines().length === 2);
      expect(adLines()).toEqual(["Sponsored: Head 1 — Go", "Sponsored: Head 2 — Go"]);
      expect(impressions()).toEqual([
        { ad_id: "ad-1", click_token: "tok-1" },
        { ad_id: "ad-2", click_token: "tok-2" },
      ]);
      const next = server.hits.filter((h) => h.path === "/ads/next");
      const completions = server.hits.filter((h) => h.path === "completion");
      expect(completions.map((h) => h.headers.get("x-freepi-ad-token"))).toEqual(["tok-1", "tok-2"]);
      expect(next.map((h) => h.headers.get("x-ad-context"))).toEqual(["none", "none"]);
      expect(next.map((h) => h.headers.get("x-ad-layout"))).toEqual(["2", "2"]);
      expect(next.map((h) => h.headers.get("x-turn-id"))).toEqual(completions.map((h) => h.headers.get("x-turn-id")));
      expect(new Set([...next, ...completions].map((h) => `${h.headers.get("x-session-id")} ${h.headers.get("x-client-version")}`)).size).toBe(1);
    } finally {
      clearTimeout(timer);
      await stdin.end();
      await proc.exited;
      await reading;
      server.stop();
    }
  }, 60_000);

  test("rpc with --no-session --no-extensions --no-tools writes no session file and declares no tools", async () => {
    const server = fakeServer();
    const home = tempDir("freepi-headless-home-");
    mkdirSync(join(home, ".free-pi", "agent", "extensions"), { recursive: true });
    writeFileSync(join(home, ".free-pi", "agent", "extensions", "user.ts"), `export default (pi) => pi.registerCommand("user-ext", { description: "x", handler: async () => {} });`);
    try {
      const commands = [{ type: "get_commands" }, { type: "get_available_models" }, { type: "prompt", message: "title please" }];
      const bare = await rpc(server, ["--no-session", "--offline", "--no-extensions", "--no-tools"], commands, { home });
      expect(bare.code).toBe(0);
      expect(server.tools).toEqual([[]]);
      expect(bare.data("get_available_models").models.map((m: { provider: string; id: string }) => `${m.provider}/${m.id}`)).toContain(`free-pi/${MODEL}`);
      expect(JSON.stringify(bare.data("get_commands"))).not.toContain("user-ext");
      expect(existsSync(join(home, ".free-pi", "agent", "sessions"))).toBe(false);
      const normal = await rpc(server, ["--no-session"], [{ type: "get_commands" }], { home });
      expect(JSON.stringify(normal.data("get_commands"))).toContain("user-ext");
    } finally {
      server.stop();
    }
  }, 60_000);

  test("an --extension that cannot load ends the run with the reason", async () => {
    const server = fakeServer();
    try {
      const res = await rpc(server, ["--extension", join(tmpdir(), "no-such-extension.ts")], [{ type: "get_state" }]);
      expect(res.code).toBe(1);
      expect(res.stderr).toContain("no-such-extension.ts");
      expect(res.events).toEqual([]);
    } finally {
      server.stop();
    }
  }, 60_000);

  test("a prompt that would spend saved credits is not sent, and the run fails with the reason instead of printing nothing", async () => {
    const server = fakeServer({
      version: { models: [{ ...MODELS[0], access: "premium_only" }] },
      me: { premium_credits: 5_000, bought_credits: 5_000, premium_bought_credits: 5_000 },
    });
    try {
      const [text, json] = await Promise.all([
        start(server, ["--mode", "text", "hi"]).then(finish),
        start(server, ["--mode", "json", "hi"]).then(finish),
      ]);
      expect(server.prompts).toEqual([]);
      expect(text).toMatchObject({ code: 1, stdout: "" });
      expect(json.code).toBe(1);
      for (const res of [text, json]) expect(res.stderr).toContain("Not sent");
    } finally {
      server.stop();
    }
  }, 60_000);

  test("runs that cannot start say why on stderr, leave stdout empty, and never hang or relaunch", async () => {
    const plain = fakeServer();
    const reconsent = fakeServer({ consent: "older" });
    const blocked = fakeServer({ version: { min: "99.0.0", latest: "99.0.0" } });
    const failing = fakeServer({ fail: true });
    try {
      const [noPrompt, badMode, signedOut, oldTerms, tooOld, modelError] = await Promise.all([
        start(plain, ["--mode", "json"]).then(finish),
        start(plain, ["--mode", "yaml"]).then(finish),
        start(plain, ["--mode", "json", "hi"], { signedIn: false }).then(finish),
        start(reconsent, ["--mode", "json", "hi"]).then(finish),
        start(blocked, ["--mode", "rpc"]).then(finish),
        start(failing, ["--mode", "text", "hi"]).then(finish),
      ]);
      expect(noPrompt).toMatchObject({ code: 2, stdout: "" });
      expect(noPrompt.stderr).toContain(NO_PROMPT_LINE);
      expect(badMode).toMatchObject({ code: 2, stdout: "" });
      expect(signedOut).toMatchObject({ code: 1, stdout: "" });
      expect(signedOut.stderr).toContain("terminal");
      expect(oldTerms).toMatchObject({ code: 1, stdout: "" });
      expect(tooOld).toMatchObject({ code: 1, stdout: "" });
      expect(tooOld.stderr).toContain("99.0.0");
      expect(modelError).toMatchObject({ code: 1, stdout: "" });
      expect(modelError.stderr).toContain("bad request from the fake server");
      expect([...reconsent.prompts, ...blocked.prompts, ...plain.prompts]).toEqual([]);
    } finally {
      for (const server of [plain, reconsent, blocked, failing]) server.stop();
    }
  }, 60_000);
});
