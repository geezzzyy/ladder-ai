import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join, posix } from "node:path";
import { Script } from "node:vm";
import { findBrowser, lookAt } from "./browser.js";
import type { JobLimits } from "./limits.js";
import { resolvePreview, sendPreview } from "./preview.js";

/**
 * The check for a project that has no tests of its own: do its pages open?
 * Written in a project's list of checks like any other command. It is a
 * name no shell has, so an older ladder that does not know it fails that
 * one project instead of refusing to read the list at all.
 */
export const OPENS_CHECK = "ladder:opens";

/** How a check is named to people. */
export const checkName = (check: string): string => (check === OPENS_CHECK ? "opening its pages" : check);

/** A project's checks that are ordinary commands. */
export const commandsIn = (checks: string[]): string[] => checks.filter((c) => c !== OPENS_CHECK);

/** What a model is told about a project whose check is that its pages open. */
export const PAGE_RULES = [
  "This is a plain website: HTML, CSS and JavaScript files that a browser opens directly. The front page is index.html. There is no build step and there are no packages.",
  "Load nothing from other sites: no CDN links, web fonts or remote images. The people using this pay for every megabyte. Use the picture files already in the project if there are any that fit; otherwise make pictures with SVG or CSS.",
  "Start with the smallest version that does what was asked, and do it well: a few files, usually under 15 KB altogether. More can be added in the next message.",
  "It must look good and work on a phone screen, and every button and link you add must do something.",
  "Do not make up facts about a real person or business: phone numbers, addresses, dates, reviews, qualifications. Where one is needed and was not given, write a placeholder in square brackets, such as [your phone number], and list the placeholders in your last message. Example items and prices are fine if they are asked for.",
  "Finish with two or three plain sentences for the person, who is not a programmer: what you made and what to try first. No file names and no code.",
  "When you finish, every page will be opened in a real browser, and must open without errors.",
].join("\n");

export interface PageProblem {
  /** Says which problem this is, without line numbers, so the same one can be recognised after an edit. */
  key: string;
  text: string;
}

export interface PageReport {
  problems: PageProblem[];
  /** "browser" if the pages were really opened; "files" if there was no browser and only the files were read. */
  how: "browser" | "files";
  picture?: Buffer;
}

const NO_PAGE = "no page";
const MAX_PAGES = 50;
const MAX_OPENED = 4;

/** Every page in the project, the front page first. */
export function findPages(dir: string): string[] {
  const found: string[] = [];
  const walk = (rel: string, depth: number): void => {
    for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
      if (found.length >= MAX_PAGES) return;
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      const child = rel === "" ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory() && depth < 6) walk(child, depth + 1);
      else if (e.isFile() && /\.html?$/i.test(e.name)) found.push(child);
    }
  };
  walk("", 0);
  return found.sort((a, b) => Number(b === "index.html") - Number(a === "index.html") || a.split("/").length - b.split("/").length || a.localeCompare(b));
}

const problem = (text: string, key = text): PageProblem => ({ key, text });

/** Compiles a script without running it. Returns what is wrong with it, if anything. */
export function scriptProblem(source: string, isModule: boolean): string | undefined {
  if (!isModule) {
    try {
      new Script(source);
      return undefined;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }
  const res = spawnSync(process.execPath, ["--input-type=module", "--check", "-"], { input: source, encoding: "utf8", timeout: 10_000 });
  if (res.status === 0 || res.error) return undefined;
  return /^(\w*Error: .*)$/m.exec(res.stderr)?.[1] ?? "it is not valid JavaScript";
}

const attribute = (tag: string, name: string): string | undefined => {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag);
  return m?.[1] ?? m?.[2] ?? m?.[3];
};

/** Reads a page's source for things that cannot work: files that are not there, scripts that do not parse. */
export function readPage(dir: string, page: string): { problems: PageProblem[]; usesInternet: boolean } {
  const problems: PageProblem[] = [];
  let usesInternet = false;
  const raw = readFileSync(join(dir, page), "utf8");
  // Far beyond any real page: looking through it could take for ever, and the browser will judge it anyway.
  if (raw.length > 1_000_000 || (raw.match(/<(script|style|!--)/gi)?.length ?? 0) > 500) return { problems, usesInternet };
  const html = raw.replace(/<!--[\s\S]*?-->/g, "");
  const local = (ref: string): string | undefined => {
    const bare = ref.trim().split(/[?#]/)[0] ?? "";
    if (bare.length === 0 || /^([a-z][a-z0-9+.-]*:|\/\/)/i.test(bare) || /[{}$]/.test(bare)) return undefined;
    return bare.startsWith("/") ? bare.slice(1) : posix.join(dirname(page).split("\\").join("/"), bare);
  };
  const there = (rel: string): boolean => rel === "" || rel === "." || resolvePreview({ root: dir }, rel) !== undefined;

  // Inline scripts first, then taken out, so tags written inside them are not mistaken for the page's own.
  for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    const open = ` ${m[1] ?? ""}`;
    const src = attribute(open, "src");
    const type = (attribute(open, "type") ?? "").toLowerCase();
    if (type !== "" && type !== "module" && !type.includes("javascript")) continue; // Data, templates: not run as a script.
    if (src !== undefined) {
      if (/^(https?:)?\/\//i.test(src.trim())) { usesInternet = true; continue; }
      const rel = local(src);
      if (rel === undefined) continue;
      if (!there(rel)) { problems.push(problem(`${page} loads the script "${src}", which does not exist`)); continue; }
      const bad = scriptProblem(readFileSync(join(dir, rel), "utf8"), type === "module");
      if (bad !== undefined) problems.push(problem(`${rel} has a mistake that stops it running: ${bad}`));
    } else {
      const bad = scriptProblem(m[2] ?? "", type === "module");
      if (bad !== undefined) problems.push(problem(`a script inside ${page} has a mistake that stops it running: ${bad}`));
    }
  }
  const tags = html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");
  for (const m of tags.matchAll(/<(link|img|source|audio|video|iframe|a)\b[^>]*>/gi)) {
    const name = (m[1] ?? "").toLowerCase();
    const ref = attribute(m[0], name === "link" || name === "a" ? "href" : "src");
    if (ref === undefined) continue;
    const rel = local(ref);
    if (rel === undefined || there(rel)) continue;
    // A link may lead to something that is not a page, such as a download; only missing pages are certain mistakes.
    if (name === "a" && /\.[a-z0-9]+$/i.test(rel) && !/\.html?$/i.test(rel)) { if (existsSync(join(dir, rel))) continue; }
    problems.push(problem(name === "a" ? `${page} links to "${ref}", which does not exist` : `${page} uses "${ref}", which does not exist`));
  }
  return { problems, usesInternet };
}

/** Pure: the details a page is still waiting for, as its author marked them: "[your phone number]" gives "phone number". */
export function blanksIn(text: string): string[] {
  const found = [...text.matchAll(/\[your ([^\][\n<>]{2,40})\]/gi)].map((m) => (m[1] ?? "").trim().toLowerCase());
  return [...new Set(found)].slice(0, 8);
}

/** The details still left blank in these files of a project. */
export function findBlanks(dir: string, files: string[]): string[] {
  const all: string[] = [];
  for (const f of files) {
    if (!/\.(html?|js|css|json|txt|md)$/i.test(f)) continue;
    try {
      const text = readFileSync(join(dir, f), "utf8");
      if (text.length < 500_000) all.push(...blanksIn(text));
    } catch {
      // Removed by the change, or not readable: nothing to find in it.
    }
  }
  return [...new Set(all)].slice(0, 8);
}

/** What was already wrong before a model started, so it is not blamed for it. Having no page at all is never excused. */
export async function knownProblems(dir: string, limits?: JobLimits): Promise<Set<string>> {
  return new Set((await checkPages(dir, [], limits)).problems.map((p) => p.key).filter((k) => k !== NO_PAGE));
}

/** Checks that a project's pages open. `preferred` are pages just worked on, opened before the others. With `limits`, the browser is held to them. */
export async function checkPages(dir: string, preferred: string[] = [], limits?: JobLimits): Promise<PageReport> {
  const pages = findPages(dir);
  if (pages.length === 0) return { problems: [problem('There is no page to open. The project needs a file called "index.html".', NO_PAGE)], how: "files" };
  const problems: PageProblem[] = [];
  const online = new Set<string>();
  for (const page of pages) {
    const read = readPage(dir, page);
    problems.push(...read.problems);
    if (read.usesInternet) online.add(page);
  }

  const browser = findBrowser();
  const opened = [...new Set([...pages.slice(0, 1), ...preferred.filter((p) => pages.includes(p)), ...pages])].slice(0, MAX_OPENED);
  const looks = browser !== undefined ? await withPreview(dir, (base) => lookAt(browser, opened.map((p) => base + p.split("/").map(encodeURIComponent).join("/")), limits)) : undefined;
  if (!looks) return { problems: unique(problems), how: "files" };
  looks.forEach((look, i) => {
    const page = opened[i] ?? "";
    // A page that needs something from the internet cannot get it here, so its errors prove nothing.
    if (!online.has(page)) for (const e of look.errors) problems.push(problem(`${page}: ${e}`, `${page}: ${e.replace(/ \([^()]*, line \d+\)$/, "")}`));
    if (look.overMemory === true) problems.push(problem(`${page} takes more memory than is allowed while it opens${limits !== undefined ? ` (${limits.memoryMb} MB)` : ""}. Look for a loop that keeps making or keeping things.`));
    else if (look.hung) problems.push(problem(`${page} never finishes opening. Look for a loop that does not end.`));
    else if (look.blank && !online.has(page)) problems.push(problem(`${page} opens but shows nothing.`));
  });
  const picture = looks[0]?.picture;
  return { problems: unique(problems), how: "browser", ...(picture ? { picture } : {}) };
}

function unique(list: PageProblem[]): PageProblem[] {
  const seen = new Set<string>();
  return list.filter((p) => !seen.has(p.key) && seen.add(p.key) !== undefined);
}

/** Serves the folder on this machine only, for as long as `use` takes. */
async function withPreview<T>(dir: string, use: (base: string) => Promise<T>): Promise<T> {
  const token = randomBytes(16).toString("hex");
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    if (!path.startsWith(`/${token}/`)) { res.writeHead(404); res.end(); return; }
    sendPreview(req, res, { root: dir }, path.slice(token.length + 2), `${origin}/${token}/`, origin);
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  try {
    return await use(`http://127.0.0.1:${(server.address() as AddressInfo).port}/${token}/`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}
