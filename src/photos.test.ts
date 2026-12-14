import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OPENS_CHECK } from "./pagecheck.js";
import { cleanPhoto, MAX_OWN_PHOTO } from "./pictures.js";
import { createLadderServer } from "./serve.js";

const segment = (marker: number, body: Buffer): Buffer => { const head = Buffer.from([0xff, marker, 0, 0]); head.writeUInt16BE(body.length + 2, 2); return Buffer.concat([head, body]); };
const frame = (width: number, height: number): Buffer => { const b = Buffer.from([8, 0, 0, 0, 0, 3, 1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1]); b.writeUInt16BE(height, 1); b.writeUInt16BE(width, 3); return segment(0xc0, b); };
const SOI = Buffer.from([0xff, 0xd8]);
const JFIF = segment(0xe0, Buffer.from("JFIF\0\x01\x01\0\0\x01\0\x01\0\0", "latin1"));
const EXIF = segment(0xe1, Buffer.from("Exif\0\0GPS 6.5244N 3.3792E taken 2026:11:02", "latin1"));
const ICC = segment(0xe2, Buffer.from("ICC_PROFILE\0\x01\x01colour", "latin1"));
const NOTE = segment(0xfe, Buffer.from("made on Ada's phone", "latin1"));
const SCAN = Buffer.concat([segment(0xda, Buffer.from([3, 1, 0, 2, 0x11, 3, 0x11, 0, 0x3f, 0])), Buffer.from([0x12, 0x34, 0xff, 0x00, 0x56, 0xff, 0xd9])]);
/** A JPEG as a phone writes one: the picture, and a good deal about where and when it was taken. */
const fromPhone = (width = 1600, height = 1200): Buffer => Buffer.concat([SOI, JFIF, EXIF, ICC, NOTE, frame(width, height), SCAN]);

describe("a person's own photo", () => {
  it("loses what the camera wrote about the person, and keeps the picture", () => {
    const clean = cleanPhoto(fromPhone());
    expect(clean?.width).toBe(1600);
    expect(clean?.height).toBe(1200);
    const text = clean?.data.toString("latin1") ?? "";
    expect(text).not.toContain("Exif");
    expect(text).not.toContain("GPS");
    expect(text).not.toContain("Ada's phone");
    expect(text).toContain("JFIF");
    expect(text).toContain("ICC_PROFILE");
    expect(clean?.data.equals(Buffer.concat([SOI, JFIF, ICC, frame(1600, 1200), SCAN]))).toBe(true);
  });

  it("is refused when it is not a JPEG that can be read", () => {
    expect(cleanPhoto(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBeUndefined();
    expect(cleanPhoto(Buffer.from("<svg onload=alert(1)>"))).toBeUndefined();
    expect(cleanPhoto(fromPhone().subarray(0, 40))).toBeUndefined();
    expect(cleanPhoto(Buffer.concat([SOI, JFIF, SCAN]))).toBeUndefined();
    expect(cleanPhoto(fromPhone(20000, 100))).toBeUndefined();
    expect(cleanPhoto(Buffer.concat([fromPhone(), Buffer.alloc(MAX_OWN_PHOTO)]))).toBeUndefined();
    // A segment that claims to run past the end of the file.
    expect(cleanPhoto(Buffer.concat([SOI, Buffer.from([0xff, 0xe1, 0xff, 0xff, 1, 2])]))).toBeUndefined();
  });
});

/** Stands in for the ladder command line: saves a chosen picture the way the real one does, and records what a run was asked. */
const FAKE_CLI = `
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const say = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const dir = process.env.TEST_DIR;
if (args[0] === "status") say({ type: "status", pending: [], keySet: true });
else if (args[0] === "use-picture") {
  mkdirSync(join(dir, "page", "pictures"), { recursive: true });
  copyFileSync(join(dir, "waiting", "page", args[args.indexOf("--id") + 1], "1.jpg"), join(dir, "page", "pictures", "a-plate-of-jollof-rice.jpg"));
  say({ type: "picture_used", path: "pictures/a-plate-of-jollof-rice.jpg" });
} else if (args[0] === "run") { writeFileSync(join(dir, "asked.json"), JSON.stringify(args)); say({ type: "result", passed: false, spentUsd: 0 }); }
else say({ type: "error", message: "unknown" });
`;

describe("adding a photo through the web app", () => {
  let dir: string;
  let server: Server;
  let base: string;
  let cookie: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "ladder-photos-"));
    writeFileSync(join(dir, "cli.mjs"), FAKE_CLI);
    writeFileSync(join(dir, "index.html"), "<!doctype html><title>app</title>");
    mkdirSync(join(dir, "page"));
    mkdirSync(join(dir, "code"));
    const codes: string[] = [];
    process.env.TEST_DIR = dir;
    server = createLadderServer({
      host: "127.0.0.1",
      cli: { cmd: process.execPath, pre: [join(dir, "cli.mjs")] },
      webRoot: dir,
      projects: () => ({ page: { path: join(dir, "page"), verify: [OPENS_CHECK], allowFree: true, managed: true }, code: { path: join(dir, "code"), verify: ["npm test"], allowFree: false } }),
      results: () => [],
      picturesDir: join(dir, "waiting"),
      sessionFile: join(dir, "sessions.json"),
      feedsDir: join(dir, "feeds"),
      onCode: (c) => codes.push(c),
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => { base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; done(); }));
    const paired = await fetch(`${base}/api/pair`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: codes[codes.length - 1] }) });
    cookie = (paired.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    delete process.env.TEST_DIR;
    rmSync(dir, { recursive: true, force: true });
  });

  const add = (query: string, bytes: Buffer, headers: Record<string, string> = { Cookie: cookie }): Promise<Response> =>
    fetch(`${base}/api/add-photo?${query}`, { method: "POST", headers: { "Content-Type": "image/jpeg", ...headers }, body: new Uint8Array(bytes) });
  interface Turn { mode: string; task: string; status: string; own?: boolean; attached?: string[]; pictures?: { id: string; used: Record<string, string> } }
  const turns = async (): Promise<Turn[]> => ((await (await fetch(`${base}/api/feed?project=page`, { headers: { Cookie: cookie } })).json()) as { turns: Turn[] }).turns;

  it("saves it in the project without the camera's notes, and shows it in the conversation", async () => {
    const res = await add("project=page&shows=A%20plate%20of%20jollof%20rice", fromPhone());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ path: "pictures/a-plate-of-jollof-rice.jpg", shows: "A plate of jollof rice", width: 1600, height: 1200 });
    const saved = readFileSync(join(dir, "page", "pictures", "a-plate-of-jollof-rice.jpg")).toString("latin1");
    expect(saved).not.toContain("Exif");
    expect(saved).not.toContain("GPS");
    const [turn] = await turns();
    expect(turn).toMatchObject({ mode: "picture", task: "A plate of jollof rice", status: "done", own: true, pictures: { used: { "1": "pictures/a-plate-of-jollof-rice.jpg" } } });
    const shown = await fetch(`${base}/api/option?project=page&id=${turn?.pictures?.id}&n=1`, { headers: { Cookie: cookie } });
    expect(shown.headers.get("content-type")).toBe("image/jpeg");
  });

  it("refuses what is not a photo, what is too large, and where it does not belong", async () => {
    expect((await add("project=page&shows=x", Buffer.from("<svg xmlns='http://www.w3.org/2000/svg' onload='alert(1)'/>"))).status).toBe(400);
    expect((await add("project=page&shows=", fromPhone())).status).toBe(400);
    expect((await add("project=page", fromPhone())).status).toBe(400);
    expect((await add("project=page&shows=x", Buffer.concat([fromPhone(), Buffer.alloc(MAX_OWN_PHOTO)]))).status).toBe(400);
    expect((await add("project=code&shows=x", fromPhone())).status).toBe(400);
    expect((await add("project=nope&shows=x", fromPhone())).status).toBe(404);
    expect((await add("project=page&shows=x", fromPhone(), {})).status).toBe(401);
    expect((await add("project=page&shows=x", fromPhone(), { Cookie: cookie, Origin: "https://elsewhere.example" })).status).toBe(403);
    // A form on another site can send text or a file, but not something that calls itself a JPEG.
    expect((await add("project=page&shows=x", fromPhone(), { Cookie: cookie, "Content-Type": "text/plain" })).status).toBe(403);
    expect((await add("project=page&shows=x", fromPhone(), { Cookie: cookie, "Content-Type": "multipart/form-data; boundary=x" })).status).toBe(403);
    expect(existsSync(join(dir, "page", "pictures"))).toBe(false);
    expect(await turns()).toEqual([]);
  });

  it("stops at a sensible number of pictures in one project", async () => {
    mkdirSync(join(dir, "page", "pictures"));
    for (let i = 0; i < 30; i++) writeFileSync(join(dir, "page", "pictures", `p${i}.jpg`), "x");
    const res = await add("project=page&shows=x", fromPhone());
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("up to 30 pictures");
  });

  it("tells the model about a photo sent with a message, and only one that is really in the project", async () => {
    await add("project=page&shows=A%20plate%20of%20jollof%20rice", fromPhone());
    writeFileSync(join(dir, "secret.jpg"), "x");
    const res = await fetch(`${base}/api/run`, { method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie }, body: JSON.stringify({ project: "page", task: "A page for my food business, using the image attached", attached: ["pictures/a-plate-of-jollof-rice.jpg", "pictures/not-there.jpg", "pictures/../../secret.jpg", "../secret.jpg", 7] }) });
    expect(res.status).toBe(200);
    for (let i = 0; i < 100 && !existsSync(join(dir, "asked.json")); i++) await new Promise((r) => setTimeout(r, 50));
    const asked = (JSON.parse(readFileSync(join(dir, "asked.json"), "utf8")) as string[]).find((a) => a.startsWith("A page for my food business")) ?? "";
    expect(asked).toContain("pictures/a-plate-of-jollof-rice.jpg (it shows: A plate of jollof rice)");
    expect(asked).not.toContain("not-there");
    expect(asked).not.toContain("secret");
    const last = (await turns()).pop();
    expect(last?.task).toBe("A page for my food business, using the image attached");
    expect(last?.attached).toEqual(["pictures/a-plate-of-jollof-rice.jpg"]);
  });
});
