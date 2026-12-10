import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const PREFIX = "reserve-";

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0); // Signal 0 only asks whether the process exists.
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Notes that this process may spend up to `usd`. Returns the function that withdraws the note. */
export function reserve(dir: string, usd: number): () => void {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${PREFIX}${process.pid}-${randomBytes(3).toString("hex")}.json`);
  writeFileSync(file, JSON.stringify({ pid: process.pid, usd }));
  return () => rmSync(file, { force: true });
}

/**
 * Total set aside by runs in other processes that are still going. A note
 * whose process has died (crash, power loss) is deleted, so it cannot hold
 * budget back for ever.
 */
export function reservedByOthers(dir: string): number {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return 0; // No folder yet means no runs yet.
  }
  let total = 0;
  for (const name of names) {
    if (!name.startsWith(PREFIX)) continue;
    const file = join(dir, name);
    try {
      const note = JSON.parse(readFileSync(file, "utf8")) as { pid?: unknown; usd?: unknown };
      if (typeof note.pid !== "number" || typeof note.usd !== "number" || !Number.isFinite(note.usd)) { rmSync(file, { force: true }); continue; }
      if (note.pid === process.pid) continue;
      if (!alive(note.pid)) { rmSync(file, { force: true }); continue; }
      total += Math.max(0, note.usd);
    } catch {
      // Being written or removed by another run at this instant; it counts next time.
    }
  }
  return total;
}
