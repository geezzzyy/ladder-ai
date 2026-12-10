// Copies the built ladder engine into the extension so that installing the
// extension is the whole install. The engine has no runtime dependencies, so
// its compiled files, manifest and default config are all it needs.
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..");
const out = join(here, "..", "cli");
const dist = join(repo, "dist");
if (!existsSync(join(dist, "cli.js"))) {
  console.error("The engine is not built. Run `pnpm build` in the repository root first.");
  process.exit(1);
}
rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "dist"), { recursive: true });
for (const f of readdirSync(dist)) {
  // Tests and source maps are not needed to run it.
  if (f.endsWith(".js") && !f.endsWith(".test.js")) cpSync(join(dist, f), join(out, "dist", f));
}
cpSync(join(repo, "package.json"), join(out, "package.json"));
cpSync(join(repo, "ladder.config.json"), join(out, "ladder.config.json"));
cpSync(join(repo, "LICENSE"), join(here, "..", "LICENSE"));
console.log(`Bundled the engine into ${out}`);
