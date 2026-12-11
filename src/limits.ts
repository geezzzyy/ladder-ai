import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/**
 * Limits on what one job may use, for a machine that runs other people's requests.
 *
 * The seal (seal.ts) decides what a job can reach; this decides how much of the
 * machine it can take. Without it one request that loops for ever, or fills
 * memory or the disk, stops the service for everybody. Memory, processor and
 * process count are held by the Linux kernel (control groups, version 2), so
 * nothing the job does can lift them. Disk is watched from outside and the job
 * is stopped when it goes over, with a kernel cap on the size of any one file.
 * Linux only, and ladder must have been given a control group of its own:
 * under systemd that is `Delegate=yes` on its service.
 */

export interface JobLimits {
  /** Memory for the whole job, scratch files in /tmp included. Over it, the job is stopped. */
  memoryMb: number;
  /** Processor cores' worth of time. Over it, the job only runs slower. */
  cpus: number;
  /** Processes and threads together. Over it, starting another one fails. */
  processes: number;
  /** Size of the working copy and the agent's own files. Over it, the job is stopped. */
  diskMb: number;
}

/** Roomy for building a website or a small app; a rented 4 GB machine can run two at once. */
export const DEFAULT_LIMITS: JobLimits = { memoryMb: 1536, cpus: 1, processes: 512, diskMb: 500 };

export type LimitHit = "memory" | "disk" | "processes";

export function limitText(hit: LimitHit, limits: JobLimits): string {
  if (hit === "memory") return `stopped: it used more than the ${limits.memoryMb} MB of memory a job is allowed`;
  if (hit === "disk") return `stopped: its files grew past the ${limits.diskMb} MB a job is allowed`;
  return `it tried to run more than the ${limits.processes} processes a job is allowed`;
}

const ROOT = "/sys/fs/cgroup";
/** Ladder itself sits here: the kernel does not let a group hold both processes and limited sub-groups. */
const SELF = "ladder-self";
const DISK_CHECK_MS = Number(process.env.LADDER_DISK_CHECK_MS) || 1500;

interface Ready { base: string; cpu: boolean }
let ready: Ready | string | undefined;

function prepare(): Ready | string {
  if (process.platform !== "linux") return "job limits need Linux";
  if (!existsSync(join(ROOT, "cgroup.controllers"))) return "job limits need control groups version 2, which this machine does not have mounted";
  const own = /^0::(.*)$/m.exec(readFileSync("/proc/self/cgroup", "utf8"))?.[1];
  if (own === undefined) return "job limits need control groups version 2";
  // A second ladder process on the same service (or a test worker) finds the move already made.
  const base = join(ROOT, basename(own) === SELF ? dirname(own) : own);
  try {
    mkdirSync(join(base, SELF), { recursive: true });
    // Every process in the group has to move, not only this one, or the kernel refuses to hand limits down.
    for (let round = 0; round < 5; round += 1) {
      const pids = readFileSync(join(base, "cgroup.procs"), "utf8").split("\n").filter((p) => p.length > 0);
      if (pids.length === 0) break;
      for (const pid of pids) {
        try { writeFileSync(join(base, SELF, "cgroup.procs"), pid); } catch { /* it exited between the listing and the move */ }
      }
    }
    writeFileSync(join(base, "cgroup.subtree_control"), "+memory +pids");
  } catch {
    return `job limits need a control group ladder may manage, and ${base} is not one. Run ladder as a systemd service with Delegate=yes (see the README)`;
  }
  let cpu = true;
  // The processor limit is about fairness, not safety (time is capped anyway), so its absence is not fatal.
  try { writeFileSync(join(base, "cgroup.subtree_control"), "+cpu"); } catch { cpu = false; }
  return { base, cpu };
}

/** Why limits cannot be enforced here, or undefined when they can. The first call moves ladder into its own group. */
export function limitsUnavailable(): string | undefined {
  ready ??= prepare();
  return typeof ready === "string" ? ready : undefined;
}

/** False when the processor limit alone cannot be applied (the others still are). */
export function cpuLimited(): boolean {
  ready ??= prepare();
  return typeof ready !== "string" && ready.cpu;
}

export interface Cage {
  /** The command that puts itself in the cage and then becomes `cmd`. */
  wrap(cmd: string, args: string[]): [string, string[]];
  /** Calls `over` once if the folders together pass the disk limit. */
  watch(folders: string[], over: () => void): void;
  /** Stops everything in the cage. */
  kill(): void;
  /** Stops everything, removes the cage, and says which limit the job ran into, if any. */
  close(): LimitHit | undefined;
}

let serial = 0;

const count = (file: string, key: string): number => {
  try { return Number(new RegExp(`^${key} (\\d+)$`, "m").exec(readFileSync(file, "utf8"))?.[1] ?? 0); } catch { return 0; }
};

/** Makes a cage with these limits. Throws where limits cannot be enforced: a job that was promised limits never runs without them. */
export function openCage(limits: JobLimits): Cage {
  const why = limitsUnavailable();
  if (why !== undefined || typeof ready !== "object") throw new Error(why ?? "job limits are not available");
  serial += 1;
  const dir = join(ready.base, `ladder-job-${process.pid}-${serial}`);
  mkdirSync(dir);
  const set = (file: string, value: string): void => writeFileSync(join(dir, file), value);
  set("memory.max", String(Math.floor(limits.memoryMb * 1024 * 1024)));
  // Without this the kernel stops one process and leaves the rest of the job limping on.
  set("memory.oom.group", "1");
  // Swap would let a job slow the whole machine instead of being stopped; the file is absent where swap is not counted.
  if (existsSync(join(dir, "memory.swap.max"))) set("memory.swap.max", "0");
  set("pids.max", String(Math.floor(limits.processes)));
  if (ready.cpu) set("cpu.max", `${Math.floor(limits.cpus * 100_000)} 100000`);

  let timer: NodeJS.Timeout | undefined;
  let overDisk = false;
  let closed: { hit: LimitHit | undefined } | undefined;
  const kill = (): void => {
    try { writeFileSync(join(dir, "cgroup.kill"), "1"); } catch { /* already removed */ }
  };
  return {
    wrap(cmd, args) {
      // The shell joins the cage before it becomes the command, so nothing the command starts can be outside it.
      // `ulimit -f` counts 512-byte blocks: no one file may be larger than the whole disk allowance.
      const script = 'echo $$ > "$0/cgroup.procs" || exit 125; ulimit -f "$1" || exit 125; shift; exec "$@"';
      return ["/bin/sh", ["-c", script, dir, String(Math.floor(limits.diskMb * 2048)), cmd, ...args]];
    },
    watch(folders, over) {
      let busy = false;
      timer = setInterval(() => {
        if (busy || overDisk) return;
        busy = true;
        // -x: a folder mounted from elsewhere is not this job's to answer for. Symlinks (shared node_modules) are not followed.
        execFile("du", ["-skx", "--", ...folders.filter((f) => existsSync(f))], { timeout: 60_000 }, (_err, stdout) => {
          busy = false;
          // A file that vanishes mid-count makes du exit non-zero with the totals still printed, so the error is not the answer.
          const kb = stdout.split("\n").reduce((sum, line) => sum + (Number(/^(\d+)\s/.exec(line)?.[1]) || 0), 0);
          if (kb > limits.diskMb * 1024 && !overDisk && timer !== undefined) { overDisk = true; over(); }
        });
      }, DISK_CHECK_MS);
      timer.unref();
    },
    kill,
    close() {
      if (closed !== undefined) return closed.hit;
      clearInterval(timer);
      timer = undefined;
      const hit: LimitHit | undefined = overDisk ? "disk"
        : count(join(dir, "memory.events"), "oom_kill") > 0 ? "memory"
        : count(join(dir, "pids.events"), "max") > 0 ? "processes" : undefined;
      kill();
      // The kernel refuses to remove a group until its last process is gone, which takes a moment after the kill.
      let tries = 0;
      const remove = (): void => {
        try { rmdirSync(dir); } catch { if ((tries += 1) < 40) setTimeout(remove, 250).unref(); }
      };
      remove();
      closed = { hit };
      return hit;
    },
  };
}
