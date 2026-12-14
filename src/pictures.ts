import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { slug } from "./starter.js";

/**
 * Pictures for a project: a few to choose from, and the chosen one saved
 * into it. Two kinds. A drawing is written as SVG by the same models that
 * write code, so it can cost nothing. A photo comes from an image model.
 */

export const HOW_MANY = 3;
const MAX_SVG = 60_000;
const MAX_PHOTO = 12 * 1024 * 1024;
const KEEP_SETS = 30;

export interface Picture {
  /** File ending, which is also what kind of file it is. */
  ext: "svg" | "webp" | "png" | "jpg";
  data: Buffer;
}

export const PICTURE_TYPES: Record<Picture["ext"], string> = { svg: "image/svg+xml", webp: "image/webp", png: "image/png", jpg: "image/jpeg" };

// ---------- drawings ----------

export function buildDrawPrompt(request: string): string {
  return [
    `Draw this as an SVG picture for a web page: ${request}`,
    "",
    `Give ${HOW_MANY} clearly different versions, so the person can choose: different ideas, not one idea in different colours.`,
    "You may read this project's files (style.css, for instance) to match its name and colours. You cannot change files or run commands.",
    "",
    `Reply with exactly ${HOW_MANY} SVGs, each in its own \`\`\`svg block, and nothing else. For each one:`,
    '- Start with <svg xmlns="http://www.w3.org/2000/svg" viewBox="..."> and give no width or height.',
    "- Use only shapes, paths, gradients and text in common font families. No scripts, links, embedded images, style sheets or foreignObject.",
    "- Put every attribute value in quotes and close every element.",
    "- Make it look finished: considered colours, aligned shapes, nothing cut off at the edges, clear when small.",
    "- Keep it under 8 KB, and simple: a few well-placed shapes beat many.",
    "",
    "Draw straight away, without long deliberation. The person is waiting, and can ask for changes.",
  ].join("\n");
}

const ELEMENTS = new Set(("svg g defs symbol use title desc path rect circle ellipse line polyline polygon text tspan textPath marker pattern mask clipPath linearGradient radialGradient stop filter " +
  "feBlend feColorMatrix feComponentTransfer feComposite feDropShadow feFlood feFuncA feFuncB feFuncG feFuncR feGaussianBlur feMerge feMergeNode feMorphology feOffset feTurbulence " +
  "animate animateTransform animateMotion mpath").split(" "));
const NAMESPACES = new Set(["http://www.w3.org/2000/svg", "http://www.w3.org/1999/xlink"]);

/**
 * Pure: reads a drawing strictly, piece by piece, and says what is wrong
 * with it, if anything. Anything not known to be harmless is refused rather
 * than cleaned up: a model wrote this, and it is about to become part of
 * someone's site. Being strict also catches drawings a browser would not show.
 */
export function drawingProblem(svg: string): string | undefined {
  if (svg.length > MAX_SVG) return "it is too large";
  const tag = /<(\/?)([A-Za-z][A-Za-z0-9]*)((?:\s+[A-Za-z_:][\w:.-]*\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>/y;
  const open: string[] = [];
  let at = 0;
  let shapes = 0;
  while (at < svg.length) {
    if (svg[at] !== "<") {
      const next = svg.indexOf("<", at);
      const text = svg.slice(at, next === -1 ? svg.length : next);
      if (open.length === 0 && text.trim().length > 0) return "there is text outside the drawing";
      at += text.length;
      continue;
    }
    tag.lastIndex = at;
    const m = tag.exec(svg);
    if (!m) return `it is not well formed near "${svg.slice(at, at + 30)}"`;
    at = tag.lastIndex;
    const [, closing, name = "", attributes = "", selfClosing] = m;
    if (!ELEMENTS.has(name)) return `it uses <${name}>, which is not allowed`;
    if (closing) {
      if (open.pop() !== name) return `<${name}> is closed in the wrong place`;
      continue;
    }
    if (open.length === 0 && (name !== "svg" || shapes > 0)) return "it is not a single drawing";
    if (/^(path|rect|circle|ellipse|line|polyline|polygon|text|use)$/.test(name)) shapes++;
    const seen = new Set<string>();
    for (const a of attributes.matchAll(/([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
      const key = (a[1] ?? "").toLowerCase();
      // Spelled-out characters are read as the browser will read them, so that nothing can hide behind them.
      const value = decode(a[2] ?? a[3] ?? "").replace(/[\s\u0000-\u001f]+/g, " ").trim().toLowerCase();
      if (seen.has(key)) return `it gives ${key} twice`;
      seen.add(key);
      if (key.startsWith("on")) return "it contains a script";
      if (key.startsWith("xmlns")) { if (!NAMESPACES.has(value)) return "it uses an unknown kind of content"; continue; }
      if (/^(xlink:)?href$/.test(key) && !value.startsWith("#")) return "it links to something outside itself";
      if (key === "attributename" && /href|^on/.test(value)) return "it contains a script";
      if (/javascript:|data:|@import|expression\(|\\/.test(value)) return "it contains a script";
      if (/url\(\s*(?!['"]?#)/.test(value)) return "it links to something outside itself";
    }
    if (!selfClosing) open.push(name);
  }
  if (open.length > 0) return "it is cut short";
  return shapes > 0 ? undefined : "it is empty";
}

function decode(v: string): string {
  return v.replace(/&#x([0-9a-f]{1,6});?/gi, (_, h: string) => char(parseInt(h, 16))).replace(/&#(\d{1,7});?/g, (_, d: string) => char(Number(d)))
    .replace(/&(amp|lt|gt|quot|apos|colon|tab|newline|lpar);/gi, (_, n: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", colon: ":", tab: "\t", newline: "\n", lpar: "(" })[n.toLowerCase()] ?? "");
}
const char = (n: number): string => (n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "");

/** Pure: puts right the small slips models make that would stop a browser showing the drawing. */
function tidy(svg: string): string {
  const s = svg
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/&(?!(?:amp|lt|gt|quot|apos|#\d{1,7}|#x[0-9a-f]{1,6});)/gi, "&amp;");
  return /^<svg[^>]*\sxmlns\s*=/.test(s) ? s : s.replace(/^<svg/, '<svg xmlns="http://www.w3.org/2000/svg"');
}

/** Pure: the usable drawings in a model's reply, and why any others were left out. */
export function findDrawings(reply: string): { drawings: string[]; problems: string[] } {
  const drawings: string[] = [];
  const problems: string[] = [];
  let at = 0;
  for (let n = 0; n < 12; n++) {
    const start = reply.indexOf("<svg", at);
    if (start === -1) break;
    const end = reply.indexOf("</svg>", start);
    if (end === -1) { problems.push("it is cut short"); break; }
    at = end + "</svg>".length;
    if (at - start > MAX_SVG) { problems.push("it is too large"); continue; }
    const svg = tidy(reply.slice(start, at));
    const bad = drawingProblem(svg);
    if (bad !== undefined) problems.push(bad);
    else if (!drawings.includes(svg)) drawings.push(svg);
  }
  return { drawings: drawings.slice(0, HOW_MANY), problems };
}

// ---------- photos ----------

export interface PhotoRequest {
  baseUrl: string;
  key: string;
  model: string;
  prompt: string;
  count: number;
  /** What one picture should cost, for when the provider does not say. */
  usdEach: number;
  signal?: AbortSignal;
}

/** What kind of picture these bytes really are, whatever the sender called them. */
export function pictureKind(data: Buffer): Picture["ext"] | undefined {
  if (data.subarray(0, 4).toString("latin1") === "RIFF" && data.subarray(8, 12).toString("latin1") === "WEBP") return "webp";
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "jpg";
  return undefined;
}

/** The largest photo a person may add, in bytes and along a side. The web app shrinks a photo well under both before sending it. */
export const MAX_OWN_PHOTO = 600 * 1024;
const MAX_SIDE = 6000;

/**
 * Pure: a person's own JPEG photo, made safe to put on a public page, or
 * undefined if it is not a JPEG that can be read. A phone writes where and
 * when a photo was taken into the file, and often a small copy of the
 * original; all of that is left out, because the person is about to publish
 * it. Colour information is kept. The picture itself is not touched.
 */
export function cleanPhoto(data: Buffer): { data: Buffer; width: number; height: number } | undefined {
  if (data.length > MAX_OWN_PHOTO || data[0] !== 0xff || data[1] !== 0xd8) return undefined;
  const kept: Buffer[] = [data.subarray(0, 2)];
  let width = 0;
  let height = 0;
  let at = 2;
  while (at + 4 <= data.length) {
    if (data[at] !== 0xff) return undefined;
    const marker = data[at + 1] ?? 0;
    // The picture data starts here and runs to the end.
    if (marker === 0xda) {
      if (width === 0) return undefined;
      kept.push(data.subarray(at));
      return { data: Buffer.concat(kept), width, height };
    }
    const size = data.readUInt16BE(at + 2);
    const end = at + 2 + size;
    if (size < 2 || end > data.length) return undefined;
    const segment = data.subarray(at, end);
    const startOfFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (startOfFrame) {
      if (size < 8) return undefined;
      height = data.readUInt16BE(at + 5);
      width = data.readUInt16BE(at + 7);
      if (width === 0 || height === 0 || width > MAX_SIDE || height > MAX_SIDE) return undefined;
    }
    const colour = (marker === 0xe2 && segment.subarray(4, 16).toString("latin1") === "ICC_PROFILE\0") || marker === 0xee;
    const notes = (marker >= 0xe1 && marker <= 0xef) || marker === 0xfe;
    if (!notes || colour) kept.push(segment);
    at = end;
  }
  return undefined;
}

/** Why there are no photos, in words for the person who asked. */
export class PhotoError extends Error {}

export async function makePhotos(r: PhotoRequest): Promise<{ photos: Picture[]; costUsd: number }> {
  const limit = AbortSignal.timeout(180_000);
  let res: Response;
  try {
    res = await fetch(`${r.baseUrl}/api/v1/images`, {
      method: "POST",
      headers: { Authorization: `Bearer ${r.key}`, "Content-Type": "application/json" },
      // WebP is far smaller than the usual PNG, and it is the visitor's data that pays for the difference.
      body: JSON.stringify({ model: r.model, prompt: r.prompt, n: r.count, output_format: "webp" }),
      signal: r.signal ? AbortSignal.any([r.signal, limit]) : limit,
    });
  } catch (err) {
    if (r.signal?.aborted) throw new PhotoError("Stopped.");
    throw new PhotoError(limit.aborted ? "The picture service took too long." : `The picture service could not be reached: ${err instanceof Error ? err.message : String(err)}`);
  }
  const body = (await res.json().catch(() => undefined)) as { data?: unknown; usage?: { cost?: unknown }; error?: { message?: unknown } } | undefined;
  if (!res.ok) {
    if (res.status === 402) throw new PhotoError("Photos need OpenRouter credit. Add some at openrouter.ai/credits, or ask for a drawing, which can be free.");
    if (res.status === 401) throw new PhotoError("OpenRouter did not accept the key. Connect again with: ladder login");
    if (res.status === 429) throw new PhotoError("The picture service is busy. Try again in a minute.");
    const why = typeof body?.error?.message === "string" ? body.error.message.slice(0, 200) : `error ${res.status}`;
    throw new PhotoError(`The picture service said no: ${why}`);
  }
  const photos: Picture[] = [];
  for (const item of Array.isArray(body?.data) ? (body.data as { b64_json?: unknown }[]) : []) {
    if (typeof item.b64_json !== "string" || item.b64_json.length > MAX_PHOTO * 1.4) continue;
    const data = Buffer.from(item.b64_json, "base64");
    const ext = pictureKind(data);
    if (ext !== undefined) photos.push({ ext, data });
  }
  const told = body?.usage?.cost;
  const costUsd = typeof told === "number" && Number.isFinite(told) && told >= 0 ? told : photos.length * r.usdEach;
  return { photos: photos.slice(0, r.count), costUsd };
}

// ---------- keeping and choosing ----------

/** A set of pictures made from one request, waiting to be chosen from. */
export interface PictureSet {
  id: string;
  request: string;
  files: string[];
}

const ID = /^[0-9]{14}-[0-9a-f]{6}$/;

/** Saves a set of pictures outside the project. The oldest sets make way for new ones. */
export function keepPictures(dir: string, project: string, request: string, pictures: Picture[], now: Date): PictureSet {
  const id = `${now.toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${randomBytes(3).toString("hex")}`;
  const home = join(dir, project);
  const set: PictureSet = { id, request, files: pictures.map((p, i) => `${i + 1}.${p.ext}`) };
  mkdirSync(join(home, id), { recursive: true });
  pictures.forEach((p, i) => writeFileSync(join(home, id, set.files[i] ?? ""), p.data));
  writeFileSync(join(home, id, "set.json"), JSON.stringify(set, null, 2));
  const all = readdirSync(home).filter((f) => ID.test(f)).sort();
  for (const old of all.slice(0, Math.max(0, all.length - KEEP_SETS))) rmSync(join(home, old), { recursive: true, force: true });
  return set;
}

/** One picture of a set, or undefined if there is no such thing. Both numbers come from outside. */
export function findPicture(dir: string, project: string, id: string, n: number): { path: string; ext: Picture["ext"]; request: string } | undefined {
  if (!ID.test(id) || !/^[A-Za-z0-9_-]{1,64}$/.test(project)) return undefined;
  try {
    const set = JSON.parse(readFileSync(join(dir, project, id, "set.json"), "utf8")) as PictureSet;
    const file = set.files[n - 1];
    const ext = file?.split(".").pop() as Picture["ext"] | undefined;
    if (file === undefined || ext === undefined || !(ext in PICTURE_TYPES) || !/^\d+\.[a-z]+$/.test(file)) return undefined;
    const path = join(dir, project, id, file);
    return existsSync(path) ? { path, ext, request: set.request } : undefined;
  } catch {
    return undefined;
  }
}

/** Copies a picture into the project, in a folder called "pictures". Returns its path there. */
export function putInProject(projectPath: string, picture: { path: string; ext: string; request: string }): string {
  const folder = join(projectPath, "pictures");
  mkdirSync(folder, { recursive: true });
  // A "pictures" that is really a link somewhere else would have this write outside the project.
  if (!realpathSync(folder).startsWith(realpathSync(projectPath) + sep)) throw new Error(`"pictures" in this project leads somewhere else, so nothing was saved`);
  const base = slug(picture.request).split("-").slice(0, 5).join("-");
  let name = `${base}.${picture.ext}`;
  for (let i = 2; existsSync(join(folder, name)); i++) name = `${base}-${i}.${picture.ext}`;
  writeFileSync(join(folder, name), readFileSync(picture.path), { flag: "wx" });
  return `pictures/${name}`;
}
