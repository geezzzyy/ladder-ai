import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseConfig } from "./config.js";
import { drawingProblem, findDrawings, findPicture, keepPictures, makePhotos, pictureKind, putInProject } from "./pictures.js";

const svg = (inside: string, attrs = 'xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"'): string => `<svg ${attrs}>${inside}</svg>`;
const DOT = '<circle cx="5" cy="5" r="4" fill="#0a0"/>';

describe("drawings", () => {
  it("accepts what a model normally draws", () => {
    for (const ok of [
      svg(DOT),
      svg(`<title>Mama's pot &amp; spoon</title><defs><linearGradient id="g" x1="0" x2="1"><stop offset="0" stop-color="red"/><stop offset="100%" stop-color='blue'></stop></linearGradient><clipPath id="c"><rect width="5" height="5"/></clipPath></defs><g clip-path="url(#c)" transform="translate(1 2)" style="fill: url(#g); stroke: none"><path d="M0 0L5 5z"/></g><text x="1" y="9" font-family="Georgia, serif">₦500</text><use href="#g"/><use xlink:href="#c"/>`, 'xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 10 10"'),
      svg(`${DOT}<animate attributeName="r" values="1;2" dur="1s"/>`),
    ]) expect(drawingProblem(ok), ok).toBeUndefined();
  });

  it("refuses anything that could do something", () => {
    for (const bad of [
      svg(`<script>alert(1)</script>${DOT}`),
      svg(`${DOT}<circle r="1" onload="alert(1)"/>`),
      svg(DOT, 'xmlns="http://www.w3.org/2000/svg" ONLOAD="x()"'),
      svg(`<foreignObject><p>x</p></foreignObject>${DOT}`),
      svg(`<image href="https://x.test/a.png"/>${DOT}`),
      svg(`<style>@import url(https://x.test)</style>${DOT}`),
      svg(`<a href="https://x.test">${DOT}</a>`),
      svg(`<use href="https://x.test/a.svg#b"/>${DOT}`),
      svg(`<use xlink:href="data:image/svg+xml,x"/>${DOT}`),
      svg('<rect width="1" height="1" fill="url(https://x.test/a)"/>'),
      svg('<rect width="1" height="1" style="fill:u&#114;l(//x.test/a)"/>'),
      svg('<rect width="1" height="1" style="background:&#117;rl( \'http://x\')"/>'),
      svg('<rect width="1" height="1" style="fill:\\75rl(x)"/>'),
      svg(`${DOT}<animate attributeName="href" values="javas&#x09;cript:x"/>`),
      svg(`${DOT}<animate attributeName="x" values="javascript:x"/>`),
      svg(DOT, 'xmlns="http://www.w3.org/1999/xhtml"'),
      svg(`<!DOCTYPE x>${DOT}`), svg(`<![CDATA[<script>]]>${DOT}`), svg(`<?xml x?>${DOT}`),
    ]) expect(drawingProblem(bad), bad).toBeDefined();
  });

  it("refuses what a browser would not show", () => {
    for (const bad of [svg(""), svg(`<g>${DOT}`), svg(`<g>${DOT}</G>`), svg("<circle r=5 />"), svg('<circle r="1" r="2"/>'), svg(`<g><text>x</g></text>`), `${svg(DOT)}${svg(DOT)}`, `hello ${svg(DOT)}`, svg(`<path d="${"M0 0".repeat(20_000)}"/>`)]) expect(drawingProblem(bad), bad.slice(0, 80)).toBeDefined();
  });

  it("finds the drawings in a reply, puts small slips right and drops the rest", () => {
    const reply = `Here:\n\`\`\`svg\n<svg viewBox="0 0 1 1"><!-- pot --><text>Rice & beans</text></svg>\n\`\`\`\n\`\`\`svg\n${svg("<script/>")}\n\`\`\`\n${svg(DOT)}\n${svg(DOT)}\n<svg viewBox="0 0 1 1"><circle`;
    const { drawings, problems } = findDrawings(reply);
    expect(drawings).toEqual(['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><text>Rice &amp; beans</text></svg>', svg(DOT)]);
    expect(problems).toEqual(["it uses <script>, which is not allowed", "it is cut short"]);
    expect(findDrawings(Array.from({ length: 6 }, (_, i) => svg(`<circle r="${i}"/>`)).join("\n")).drawings).toHaveLength(3);
    expect(findDrawings("I cannot draw.").drawings).toEqual([]);
  });

  it("is not stalled by a reply made to be slow to read", () => {
    const started = Date.now();
    for (const r of ["<svg ".repeat(50_000), `<svg ${"a ".repeat(50_000)}></svg>`, `<svg>${"<!--".repeat(50_000)}</svg>`, `<svg ${'a="1" '.repeat(9000)}></svg>`, `<svg ${" ".repeat(50_000)}x></svg>`, `<svg x${" ".repeat(50_000)}></svg>`]) findDrawings(r);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe("photos", () => {
  const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPxxxx")]);
  let server: Server;
  let baseUrl: string;
  let status = 200;
  let answer: unknown;
  let asked: { path: string; auth: string; body: Record<string, unknown> } | undefined;
  beforeEach(async () => {
    server = createServer((req, res) => {
      let text = "";
      req.on("data", (c) => { text += String(c); });
      req.on("end", () => { asked = { path: req.url ?? "", auth: req.headers.authorization ?? "", body: JSON.parse(text) as Record<string, unknown> }; res.writeHead(status); res.end(typeof answer === "string" ? answer : JSON.stringify(answer)); });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    status = 200;
    answer = { data: [{ b64_json: WEBP.toString("base64") }], usage: { cost: 0.0123 } };
  });
  afterEach(() => { server.closeAllConnections(); server.close(); });
  const make = (signal?: AbortSignal): ReturnType<typeof makePhotos> => makePhotos({ baseUrl, key: "k", model: "a/b", prompt: "a pot", count: 3, usdEach: 0.01, ...(signal ? { signal } : {}) });

  it("asks for small files and reports what they really cost", async () => {
    expect(await make()).toEqual({ photos: [{ ext: "webp", data: WEBP }], costUsd: 0.0123 });
    expect(asked).toEqual({ path: "/api/v1/images", auth: "Bearer k", body: { model: "a/b", prompt: "a pot", n: 3, output_format: "webp" } });
  });

  it("assumes the usual price when it is not told one, so the budget still counts it", async () => {
    for (const usage of [undefined, { cost: "free" }, { cost: -1 }]) { answer = { data: [{ b64_json: WEBP.toString("base64") }], usage }; expect((await make()).costUsd).toBe(0.01); }
  });

  it("keeps only what really is a picture", async () => {
    answer = { data: [{ b64_json: Buffer.from("<svg onload=x>").toString("base64"), media_type: "image/png" }, { url: "https://x.test/a.png" }, {}, { b64_json: 5 }] };
    expect((await make()).photos).toEqual([]);
    expect(pictureKind(Buffer.from("<html>"))).toBeUndefined();
    expect(pictureKind(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("jpg");
  });

  it("says what went wrong in words that help", async () => {
    for (const [code, words] of [[402, /credit/], [401, /ladder login/], [429, /busy/], [400, /said no: bad words/]] as const) {
      status = code;
      answer = { error: { message: "bad words" } };
      await expect(make()).rejects.toThrow(words);
    }
    status = 500;
    answer = "<html>";
    await expect(make()).rejects.toThrow(/error 500/);
    await expect(make(AbortSignal.abort())).rejects.toThrow("Stopped.");
  });

  it("takes its model from the config, when there is one", () => {
    const base = { budget: { perTaskUsd: 1, perDayUsd: 2 }, openRouterFreeDailyRequests: 1, attemptTimeoutMinutes: 1, verifyTimeoutMinutes: 1, roundsPerModel: 1, ladder: [{ name: "a", models: ["x"] }] };
    expect(parseConfig(base).photos).toBeUndefined();
    expect(parseConfig({ ...base, photos: { model: "a/b", usdEach: 0.02 } }).photos).toEqual({ model: "a/b", usdEach: 0.02 });
    expect(() => parseConfig({ ...base, photos: { model: "a/b" } })).toThrow(/usdEach/);
    expect(() => parseConfig({ ...base, photos: { usdEach: 1 } })).toThrow(/model/);
  });
});

describe("keeping and choosing", () => {
  let root: string;
  let project: string;
  beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), "ladder-pics-"))); project = join(root, "site"); mkdirSync(project); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const dir = (): string => join(root, "pictures");
  const keep = (at = "2026-12-10T10:00:00Z"): string => keepPictures(dir(), "shop", "A logo for Mama's Kitchen, with a pot", [{ ext: "svg", data: Buffer.from(svg(DOT)) }, { ext: "webp", data: Buffer.from("w") }], new Date(at)).id;

  it("saves the chosen one into the project under a name that says what it is, never over another", () => {
    const id = keep();
    const first = findPicture(dir(), "shop", id, 1);
    if (!first) throw new Error("expected a picture");
    expect(putInProject(project, first)).toBe("pictures/a-logo-for-mama-s.svg");
    expect(putInProject(project, first)).toBe("pictures/a-logo-for-mama-s-2.svg");
    expect(readFileSync(join(project, "pictures", "a-logo-for-mama-s.svg"), "utf8")).toBe(svg(DOT));
    expect(findPicture(dir(), "shop", id, 2)?.ext).toBe("webp");
  });

  it("finds nothing but pictures", () => {
    const id = keep();
    writeFileSync(join(root, "secret.svg"), "x");
    for (const [p, i, n] of [["shop", id, 0], ["shop", id, 3], ["shop", id, NaN], ["shop", id, 1.5], ["shop", "../../x", 1], ["../shop", id, 1], ["other", id, 1]] as const) expect(findPicture(dir(), p, i, n), `${p} ${i} ${n}`).toBeUndefined();
    writeFileSync(join(dir(), "shop", id, "set.json"), JSON.stringify({ files: ["../../../secret.svg"], request: "x" }));
    expect(findPicture(dir(), "shop", id, 1)).toBeUndefined();
  });

  it("does not write through a link that leads out of the project", () => {
    const pic = findPicture(dir(), "shop", keep(), 1);
    if (!pic) throw new Error("expected a picture");
    mkdirSync(join(root, "elsewhere"));
    symlinkSync(join(root, "elsewhere"), join(project, "pictures"));
    expect(() => putInProject(project, pic)).toThrow(/somewhere else/);
    expect(readdirSync(join(root, "elsewhere"))).toEqual([]);
  });

  it("lets old sets make way for new ones", () => {
    const first = keep("2026-12-09T10:00:00Z");
    for (let i = 0; i < 30; i++) keep(`2026-12-10T10:00:${String(i).padStart(2, "0")}Z`);
    expect(existsSync(join(dir(), "shop", first))).toBe(false);
    expect(readdirSync(join(dir(), "shop"))).toHaveLength(30);
  });

  it("can be followed by a save point", () => {
    execFileSync("git", ["-C", project, "init", "-q"]);
    const pic = findPicture(dir(), "shop", keep(), 1);
    if (pic) putInProject(project, pic);
    expect(execFileSync("git", ["-C", project, "status", "--porcelain", "-uall"], { encoding: "utf8" })).toBe("?? pictures/a-logo-for-mama-s.svg\n");
  });
});
