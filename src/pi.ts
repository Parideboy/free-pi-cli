// `dist/pi.js`: the same CLI for programs that start `pi` themselves (T3 Code's Pi provider, for example).
// They run `--version` first and refuse anything older than the pi release they need, so this entry reports the
// version of the pi SDK inside this build (cli-text.ts versionLine). Everything else is index.ts.
process.env.FREEPI_AS_PI = "1";
await import("./index");

export {};
