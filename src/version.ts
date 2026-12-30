// The CLI's own version, read from package.json — bun inlines JSON
// imports at bundle time, so this is a build-time constant with no runtime
// fallback needed (package.json is always present in this workspace/bundle).
import pkg from "../package.json";

export const CLI_VERSION: string = pkg.version;
/** The pi SDK this build runs on (pinned to an exact version in package.json). */
export const PI_VERSION: string = pkg.dependencies["@earendil-works/pi-coding-agent"];
