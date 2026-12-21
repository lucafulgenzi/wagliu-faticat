import { isSea } from "node:sea";
import { resolve } from "node:path";

export const APP_VERSION = "0.4.4";

/** Execute this CLI either as an npm script or as a bundled Node SEA executable. */
export function invocation(cli: string, ...args: string[]): [string, ...string[]] {
  return isSea() ? [process.execPath, ...args] : [process.execPath, resolve(cli), ...args];
}
