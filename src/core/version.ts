import { readFileSync } from "node:fs";

/** Version of the installed package (`dist/core` and `src/core` both sit two folders below `package.json`). */
export function packageVersion(): string {
  try {
    const raw: unknown = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
    const version = (raw as { version?: unknown }).version;
    return typeof version === "string" ? version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}
