import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Sealing the agent itself, for a machine that runs other people's requests.
 *
 * On your own computer the agent is trusted with your files and held back by
 * its own permission rules. That is not enough when the request comes from a
 * stranger: a model can be talked into anything its tools can reach. Sealed,
 * the agent runs in a box where the only project is its working copy, the
 * home folder is empty, and there is no network; its one way out is a socket
 * to the key keeper (see relay.ts and keykeeper.ts). Linux only.
 */

/** The port the relay listens on. The box has a network of its own, so it cannot clash with anything. */
export const RELAY_PORT = 4100;

export function sealAvailable(): boolean {
  if (process.platform !== "linux") return false;
  return spawnSync("bwrap", ["--unshare-net", "--unshare-pid", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "true"], { stdio: "ignore", timeout: 10_000 }).status === 0;
}

export interface SealSpec {
  /** The working copy: the only project files in the box. */
  workspace: string;
  /** Folders the agent may write besides the copy (its own settings and scratch). */
  writable: string[];
  /** Files and folders it may read besides the system (its config, its own program). */
  readable: string[];
  /** Folders to empty out wherever they are: ladder's own records, which hold every project and the real key. */
  hidden: string[];
  /** The folder holding the key keeper's socket. */
  socketDir: string;
}

const real = (p: string): string => (existsSync(p) ? realpathSync(p) : p);

/** Pure apart from looking at which folders exist: the arguments that put a command in the box. */
export function sealArgs(spec: SealSpec): string[] {
  const home = real(homedir());
  const args = ["--die-with-parent", "--new-session", "--unshare-net", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp"];
  // The doors to the rest of the machine (session sockets, other disks), and everyone's home folders.
  for (const outside of ["/run", "/mnt", "/media", "/home", "/root", "/srv", "/var/lib", home]) if (existsSync(outside)) args.push("--tmpfs", outside);
  // This program's own folder can hold a .env with the real key, so it is emptied too, wherever it is installed.
  const here = real(dirname(fileURLToPath(import.meta.url)));
  for (const h of [dirname(here), ...spec.hidden.map(real)]) if (existsSync(h) && !inside(home, h)) args.push("--tmpfs", h);
  // Handed back in: Node itself when it lives in the home folder (nvm), and the one folder that holds the relay.
  const nodeRoot = dirname(dirname(real(process.execPath)));
  const built = existsSync(join(here, "relay.js")) ? here : join(dirname(here), "dist");
  for (const r of [nodeRoot, built, ...spec.readable.map(real)]) if (existsSync(r) && r !== "/usr" && r !== "/usr/local") args.push("--ro-bind", r, r);
  for (const w of [...spec.writable, spec.workspace].map(real)) args.push("--bind", w, w);
  args.push("--ro-bind", real(spec.socketDir), real(spec.socketDir));
  return args;
}

/** The whole command: enter the box, start the relay, and have it run `cmd`. */
export function sealed(spec: SealSpec, socket: string, cmd: string, args: string[]): [string, string[]] {
  // Beside this file once built; when running from source (tests), in the build folder.
  const here = dirname(fileURLToPath(import.meta.url));
  const relay = existsSync(join(here, "relay.js")) ? join(here, "relay.js") : join(here, "..", "dist", "relay.js");
  return ["bwrap", [...sealArgs(spec), process.execPath, relay, socket, String(RELAY_PORT), "--", cmd, ...args]];
}

/** True if `path` is inside `dir`. */
export const inside = (dir: string, path: string): boolean => path === dir || path.startsWith(dir + sep);
