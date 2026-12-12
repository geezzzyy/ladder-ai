import { execFileSync } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Some tests run the program as people do, from dist. It is built here, once,
 * before any test starts. When each of those tests built it for itself they
 * ran side by side, and now and then one ran a file another was half-way
 * through writing: the command printed nothing and the test failed for no
 * reason of its own.
 */
export default function setup() {
  execFileSync("npx", ["tsc", "-p", "tsconfig.build.json"], { cwd: dirname(fileURLToPath(import.meta.url)), stdio: "inherit" });
}
