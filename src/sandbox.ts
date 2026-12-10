import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

/** Toolchains and package caches under the home folder that checks legitimately read. */
const HOME_READ_ALLOW = [
  ".nvm", ".npm", ".pnpm-store", ".bun", ".volta", ".asdf", ".rustup", ".cargo/bin", ".cargo/registry", ".pyenv", "go/pkg", ".deno", ".yarn/berry", ".local/share/pnpm", "Library/pnpm",
  // Named one by one. The cache folders as a whole also hold other programs' tokens and browsing data.
  ...["pnpm", "node", "node-gyp", "yarn", "Yarn", "pip", "uv", "go-build", "deno", "typescript", "ms-playwright", "puppeteer", "Cypress", "turbo"].flatMap((tool) => [`.cache/${tool}`, `Library/Caches/${tool}`]),
];

/** Folders inside node_modules where test runners keep their own scratch files. */
export const NODE_MODULES_CACHES: readonly string[] = [".vite", ".vitest", ".vite-temp", ".cache"];

export interface SandboxSpec {
  /** The isolated copy the attempt works in: the only project files readable and writable. */
  workspace: string;
  /** The real project. Only its node_modules are readable, and only tool caches inside them writable. */
  projectPath: string;
  /** Extra absolute paths checks may read, from config. */
  extraRead: string[];
  /** Names of extra environment variables (endpoint keys) that commands must not see. */
  stripEnv?: string[];
  /**
   * The older, looser rules: everything is allowed except what is named.
   * For a project whose checks need something the strict rules refuse.
   */
  relaxed?: boolean;
}

/**
 * Which operating-system sandbox this machine offers. macOS has its own
 * (sandbox-exec). Linux, and Windows through WSL, use bubblewrap, the small
 * tool Flatpak is built on.
 */
type Kind = "seatbelt" | "bwrap";

function kind(): Kind | undefined {
  if (process.platform === "darwin") return "seatbelt";
  if (process.platform === "linux") return "bwrap";
  return undefined;
}

let probed: boolean | undefined;

/**
 * Whether a sandbox can actually be started here. The tool existing is not
 * enough: macOS refuses to start a sandbox from inside another one (the case
 * when ladder's own checks are being run by ladder), and some Linux systems
 * forbid the unprivileged namespaces bubblewrap needs.
 */
export function sandboxAvailable(): boolean {
  if (probed !== undefined) return probed;
  const k = kind();
  try {
    if (k === "seatbelt") execFileSync(SANDBOX_EXEC, ["-p", "(version 1)(allow default)", "/usr/bin/true"], { stdio: "ignore", timeout: 10_000 });
    else if (k === "bwrap") execFileSync("bwrap", ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--unshare-net", "true"], { stdio: "ignore", timeout: 10_000 });
    probed = k !== undefined;
  } catch {
    probed = false;
  }
  return probed;
}

/** What someone should do when no sandbox can be started, for the system they are on. */
export function sandboxHelp(): string {
  if (process.platform === "win32") return "On Windows, ladder runs inside WSL (Windows Subsystem for Linux): install WSL, open your project there, and run ladder from it. In VS Code, use \"Reopen Folder in WSL\".";
  if (process.platform === "linux") return "Install bubblewrap (for example: sudo apt install bubblewrap). If it is installed and still fails, this system forbids unprivileged user namespaces; on Ubuntu 24.04 and newer that is an AppArmor setting.";
  if (process.platform === "darwin") return "The macOS sandbox could not be started. This happens when ladder is itself run inside a sandbox.";
  return `There is no sandbox for this system (${process.platform}).`;
}

/**
 * Settings every sandboxed command gets. The personal git settings file is
 * under the home folder, which the sandbox hides, and git stops dead when it
 * cannot read it; so git is pointed at an empty one and given a stand-in
 * identity. Letting the sandbox read the real file would be wrong: it can
 * hold credentials.
 */
export const SANDBOX_ENV: Readonly<Record<string, string>> = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "ladder",
  GIT_AUTHOR_EMAIL: "ladder@localhost",
  GIT_COMMITTER_NAME: "ladder",
  GIT_COMMITTER_EMAIL: "ladder@localhost",
};

function real(p: string): string {
  return existsSync(p) ? realpathSync(p) : p;
}

/** SBPL string literal. Paths with quotes or newlines are refused rather than escaped wrongly. */
function lit(p: string): string {
  if (/["\n\\]/.test(p)) throw new Error(`path cannot be used in a sandbox profile: ${p}`);
  return `"${p}"`;
}

function rx(p: string): string {
  if (/["\n]/.test(p)) throw new Error(`path cannot be used in a sandbox profile: ${p}`);
  return p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The ports on this computer that something is already listening on. Whatever
 * is there before a run starts belongs to the person (a database, a proxy,
 * another program's control port), not to the run.
 */
export function listeningPorts(): number[] | undefined {
  try {
    const ports = new Set<number>();
    for (const proto of ["tcp", "udp"]) {
      const out = execFileSync("/usr/sbin/netstat", ["-an", "-p", proto], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] });
      for (const line of out.split("\n")) {
        const cols = line.trim().split(/\s+/);
        if (!/^(tcp|udp)(4|6|46)$/.test(cols[0] ?? "")) continue;
        if (proto === "tcp" && cols[cols.length - 1] !== "LISTEN") continue;
        const port = Number((cols[3] ?? "").split(".").pop());
        if (Number.isInteger(port) && port > 0) ports.add(port);
      }
    }
    return [...ports].sort((a, b) => a - b);
  } catch {
    return undefined;
  }
}

/** What the strict profile allows on top of "nothing": enough to run compilers, test runners and git. */
const STRICT_BASE = [
  "(deny default)",
  // Apple's own minimum for any program to start: the shared system libraries, /dev/null and the like.
  '(import "system.sb")',
  "(allow process-fork)",
  "(allow process-exec)",
  // Only programs inside these same rules can be signalled or inspected.
  "(allow signal (target same-sandbox))",
  "(allow process-info* (target same-sandbox))",
  "(allow sysctl-read)",
  "(allow file-read*)",
  "(allow file-ioctl)",
  "(allow pseudo-tty)",
  "(allow ipc-posix-shm*)",
  "(allow ipc-posix-sem*)",
  // System services, by name. Left out on purpose: the launcher of background jobs, the app launcher,
  // the keychain, the clipboard and preferences, each of which reaches something outside these rules.
  `(allow mach-lookup ${["com.apple.system.opendirectoryd.libinfo", "com.apple.system.logger", "com.apple.logd", "com.apple.system.notification_center", "com.apple.FSEvents", "com.apple.trustd", "com.apple.trustd.agent", "com.apple.diagnosticd"].map((n) => `(global-name "${n}")`).join(" ")})`,
];

/** The looser profile: everything allowed, then the known ways out are closed one by one. */
const RELAXED_BASE = [
  "(allow default)",
  // Asking the system to start something on our behalf (open a file with its app, script another
  // app, register a background job) would run it outside these rules.
  "(deny lsopen)",
  "(deny appleevent-send)",
  "(deny job-creation)",
];

/**
 * macOS sandbox profile for running model-written code. Among rules for the
 * same operation the last match wins, so order matters:
 *  - nothing is allowed unless named (unless `relaxed`);
 *  - no network except this computer's own loopback, and there not the ports
 *    something was already listening on when the run began;
 *  - writes only inside the workspace and temp folders, and no new symbolic
 *    links in the workspace (the agent's own file tools would follow one);
 *  - nothing under the home folder is readable except the workspace, the
 *    project's installed dependencies and language toolchains, so other
 *    projects, documents, SSH keys and tokens are out of reach;
 *  - .env files are unreadable everywhere, even inside the workspace.
 */
export function buildProfile(spec: SandboxSpec, taken: number[] | null = listeningPorts() ?? null): string {
  const home = real(homedir());
  const ws = real(spec.workspace);
  const project = real(spec.projectPath);
  const tmp = real(tmpdir());
  const reads = [ws, ...HOME_READ_ALLOW.map((r) => join(home, r)), ...spec.extraRead.map(real)];
  // Covers a toolchain installed somewhere unusual under the home folder.
  const nodeRoot = dirname(dirname(real(process.execPath)));
  if (nodeRoot.startsWith(home + sep)) reads.push(nodeRoot);
  const outsideHome = project !== ws && !project.startsWith(home + sep);

  return [
    "(version 1)",
    ...(spec.relaxed === true ? RELAXED_BASE : STRICT_BASE),
    "(deny network*)",
    '(allow network-outbound (remote ip "localhost:*"))',
    '(allow network-bind (local ip "localhost:*"))',
    '(allow network-inbound (local ip "localhost:*"))',
    // If the list could not be read, loopback is closed altogether rather than left open.
    ...(taken === null ? ['(deny network-outbound (remote ip "localhost:*"))'] : taken.map((port) => `(deny network-outbound (remote ip "localhost:${port}"))`)),
    "(deny file-write*)",
    `(allow file-write* (subpath ${lit(ws)}) (subpath ${lit(tmp)}) (subpath "/private/tmp") (subpath "/private/var/folders") (subpath "/dev"))`,
    `(deny file-write-create (require-all (subpath ${lit(ws)}) (vnode-type SYMLINK)))`,
    `(deny file-read-data (subpath ${lit(home)}))`,
    // A project kept outside the home folder is hidden the same way.
    ...(outsideHome ? [`(deny file-read-data (subpath ${lit(project)}))`] : []),
    `(allow file-read-data ${reads.map((r) => `(subpath ${lit(r)})`).join(" ")})`,
    `(allow file-read-data (regex #"^${rx(project)}(/.*)?/node_modules(/|$)"))`,
    // Must name file-read-data, not file-read*: a rule for a specific operation
    // outranks a wildcard one whatever the order, so a wildcard deny here would
    // lose to the file-read-data allow for the workspace above.
    '(deny file-read-data (regex #"/\\.env(\\.[^/]*)?$"))',
    '(allow file-read-data (regex #"/\\.env\\.(example|sample|template)$"))',
    "",
  ].join("\n");
}

export interface SandboxFiles {
  profilePath: string;
  /** A shell that runs everything inside the sandbox; given to OpenCode as its shell. */
  shellPath: string;
}

/** Shell single-quoting: the only character that needs care inside single quotes is the quote itself. */
const q = (v: string): string => `'${v.replace(/'/g, "'\\''")}'`;

const ENV_FILE = /^\.env(\.(?!example$|sample$|template$).*)?$/;

/** Secret-looking files already inside a folder, so they can be blanked out. node_modules is not searched. */
function envFilesIn(dir: string, depth = 4): string[] {
  const found: string[] = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return found; // Unreadable folders hold nothing the sandbox could expose through this path.
  }
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isFile() && ENV_FILE.test(e.name)) found.push(full);
    else if (e.isDirectory() && depth > 0 && e.name !== "node_modules" && e.name !== ".git") found.push(...envFilesIn(full, depth - 1));
  }
  return found;
}

/**
 * Linux: the arguments that make bubblewrap enforce the same rules as the
 * macOS profile. The whole disk is mounted read-only, then the sensitive
 * parts are replaced with empty folders and only what checks need is put back:
 *  - no network at all except the machine's own loopback;
 *  - the home folder and the real project are empty, apart from toolchains,
 *    package caches and the project's installed dependencies (read-only);
 *  - the workspace is the only place that can be written, plus a private /tmp;
 *  - .env files in the workspace read as empty.
 * Unlike macOS, .env files elsewhere on the disk (outside the home folder
 * and the project) are not hidden.
 */
export function buildBwrapArgs(spec: SandboxSpec, nodeModules: string[] = [join(spec.projectPath, "node_modules")]): string[] {
  const home = real(homedir());
  const ws = real(spec.workspace);
  const project = real(spec.projectPath);
  // Its own process list as well as its own network: otherwise it could read other programs' environments
  // through /proc, or signal them.
  const args = ["--die-with-parent", "--new-session", "--unshare-net", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp"];
  // /run holds the doors to the rest of the session (the desktop bus, the Docker and ssh-agent sockets), any of
  // which would run a command outside. /mnt and /media are other disks; under WSL, the whole of Windows.
  for (const outside of ["/run", "/mnt", "/media"]) if (existsSync(outside) && !home.startsWith(outside + sep) && !ws.startsWith(outside + sep)) args.push("--tmpfs", outside);
  args.push("--tmpfs", home);
  // A project kept outside the home folder is hidden the same way.
  const hideProject = project !== ws && !project.startsWith(home + sep);
  if (hideProject) args.push("--tmpfs", project);
  const reads = [...HOME_READ_ALLOW.map((r) => join(home, r)), ...spec.extraRead.map(real)];
  const nodeRoot = dirname(dirname(real(process.execPath)));
  if (nodeRoot.startsWith(home + sep)) reads.push(nodeRoot);
  for (const r of reads) if (existsSync(r)) args.push("--ro-bind", r, r);
  for (const nm of nodeModules.map(real)) {
    if (!existsSync(nm)) continue;
    args.push("--ro-bind", nm, nm);
  }
  // Made read-only only after everything, the workspace included, is mounted inside them. Without
  // this a write to the home folder would appear to work and then vanish, hiding real failures.
  args.push("--bind", ws, ws);
  args.push("--remount-ro", home);
  if (hideProject) args.push("--remount-ro", project);
  for (const f of envFilesIn(ws)) args.push("--ro-bind", "/dev/null", f);
  return args;
}

/**
 * A kernel filter (seccomp) that refuses to create symbolic links, for the
 * Linux sandbox, which has no rule of its own for that. See outsideLinks in
 * workspace.ts for why links matter. io_uring is refused too, being a second
 * way to make the same request that the filter cannot see into. Programs
 * built for another processor type are refused everything, since their
 * request numbers differ.
 */
export function noSymlinkFilter(arch: string = process.arch): Buffer | undefined {
  const nativeArch = arch === "x64" ? 0xc000003e : arch === "arm64" ? 0xc00000b7 : undefined;
  if (nativeArch === undefined) return undefined;
  // Request numbers: symlink (x64 only), symlinkat, io_uring_setup.
  const refused = arch === "x64" ? [88, 266, 425] : [36, 425];
  const ALLOW = 0x7fff0000;
  const EPERM = 0x00050001;
  type Ins = [code: number, jt: number, jf: number, k: number];
  const checks: Ins[] = [];
  // On x64 a second numbering (x32) starts at 0x40000000 and would slip past the list.
  if (arch === "x64") checks.push([0x35, refused.length + 1, 0, 0x40000000]);
  refused.forEach((nr, i) => checks.push([0x15, refused.length - i, 0, nr]));
  const program: Ins[] = [
    [0x20, 0, 0, 4], // load the processor type
    [0x15, 0, checks.length + 2, nativeArch], // not ours: jump to refuse
    [0x20, 0, 0, 0], // load the request number
    ...checks,
    [0x06, 0, 0, ALLOW],
    [0x06, 0, 0, EPERM],
  ];
  const out = Buffer.alloc(program.length * 8);
  program.forEach(([code, jt, jf, k], i) => {
    out.writeUInt16LE(code, i * 8);
    out.writeUInt8(jt, i * 8 + 2);
    out.writeUInt8(jf, i * 8 + 3);
    out.writeUInt32LE(k >>> 0, i * 8 + 4);
  });
  return out;
}

export function writeSandbox(dir: string, id: string, spec: SandboxSpec, nodeModules?: string[]): SandboxFiles {
  mkdirSync(dir, { recursive: true });
  const shellPath = join(dir, `${id}.sh`);
  let profilePath: string;
  let enter: string;
  if (kind() === "bwrap") {
    // On Linux the "profile" is a small launcher, so callers treat both systems alike.
    profilePath = join(dir, `${id}.bwrap.sh`);
    const filter = spec.relaxed === true ? undefined : noSymlinkFilter();
    const filterPath = join(dir, "no-symlink.bpf");
    if (filter) writeFileSync(filterPath, filter);
    // The filter is handed to bubblewrap as an open file (number 9), which is how it accepts one.
    writeFileSync(profilePath, `#!/bin/sh\nexec bwrap ${[...(filter ? ["--seccomp", "9"] : []), ...buildBwrapArgs(spec, nodeModules)].map(q).join(" ")} "$@"${filter ? ` 9< ${q(filterPath)}` : ""}\n`);
    chmodSync(profilePath, 0o755);
    enter = q(profilePath);
  } else {
    profilePath = join(dir, `${id}.sb`);
    writeFileSync(profilePath, buildProfile(spec));
    enter = `${SANDBOX_EXEC} -f ${q(profilePath)}`;
  }
  // API keys are dropped here too: the agent needs them, commands it runs do not.
  // Only plain variable names reach this line (the config parser enforces it).
  const drop = ["OPENROUTER_API_KEY", ...(spec.stripEnv ?? []).filter((n) => /^[A-Z_][A-Z0-9_]*$/.test(n))].map((n) => `-u ${n}`).join(" ");
  writeFileSync(shellPath, `#!/bin/sh\nexec /usr/bin/env ${drop} ${Object.entries(SANDBOX_ENV).map(([k, v]) => `${k}=${v}`).join(" ")} ${enter} /bin/sh "$@"\n`);
  chmodSync(shellPath, 0o755);
  return { profilePath, shellPath };
}

/** Rewrites a command to run inside the sandbox. */
export function wrap(profilePath: string, cmd: string, args: string[]): [string, string[]] {
  return profilePath.endsWith(".bwrap.sh") ? [profilePath, [cmd, ...args]] : [SANDBOX_EXEC, ["-f", profilePath, cmd, ...args]];
}
