import { readFileSync } from "node:fs";

// The published runtime lives under dist/src in both source builds and npm installs.
const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
export const VERSION = version;
