import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolvePreview, sendPreview, withShim, type PreviewSource } from "./preview.js";

let box: string;
let root: string;
const put = (rel: string, text = "x"): void => {
  const f = join(box, rel);
  mkdirSync(join(f, ".."), { recursive: true });
  writeFileSync(f, text);
};
beforeEach(() => {
  box = realpathSync(mkdtempSync(join(tmpdir(), "ladder-preview-")));
  root = join(box, "site");
  for (const f of ["index.html", "css/a.css", "blog/index.html", "notes.sql", "server.py", ".env", ".git/config", "cert.key", "node_modules/x/i.js"]) put(`site/${f}`);
  put("private.html", "secret");
});
afterEach(() => rmSync(box, { recursive: true, force: true }));

describe("resolvePreview", () => {
  it("finds pages, folders and files", () => {
    const find = (p: string): string | undefined => resolvePreview({ root }, p)?.slice(root.length + 1);
    expect(find("")).toBe("index.html");
    expect(find("/")).toBe("index.html");
    expect(find("css/a.css")).toBe("css/a.css");
    expect(find("blog")).toBe("blog/index.html");
    expect(find("blog/")).toBe("blog/index.html");
    expect(find("nope.html")).toBeUndefined();
  });

  it("never leaves the project, or shows what is not part of a page", () => {
    symlinkSync(join(box, "private.html"), join(root, "link.html"));
    symlinkSync(box, join(root, "up"));
    for (const p of ["../private.html", "%2e%2e/private.html", "..%2fprivate.html", "css/..%5c..%5cprivate.html", "link.html", "up/private.html", ".env", ".git/config", "cert.key", "node_modules/x/i.js", "server.py", "notes.sql", "%", "a%00.html"]) {
      expect(resolvePreview({ root }, p), p).toBeUndefined();
    }
  });

  it("lays a proposed change over the project", () => {
    put("after/index.html", "new");
    put("after/extra.html", "new");
    const source: PreviewSource = { root, proposal: { dir: join(box, "after"), deleted: ["css/a.css"] } };
    expect(resolvePreview(source, "")).toBe(join(box, "after", "index.html"));
    expect(resolvePreview(source, "extra.html")).toBe(join(box, "after", "extra.html"));
    expect(resolvePreview(source, "css/a.css")).toBeUndefined();
    expect(resolvePreview(source, "blog/")).toBe(join(root, "blog", "index.html"));
  });

  it("copes with a proposal that changed no files on disk", () => {
    expect(resolvePreview({ root, proposal: { dir: join(box, "missing"), deleted: [] } }, "")).toBe(join(root, "index.html"));
  });
});

describe("withShim", () => {
  it("goes inside the head, and never before the doctype", () => {
    expect(withShim("<!DOCTYPE html><html><head lang=x><title>a")).toMatch(/^<!DOCTYPE html><html><head lang=x><script>/);
    expect(withShim("<!doctype html><p>hi")).toMatch(/^<!doctype html><script>/);
    expect(withShim("<p>hi")).toMatch(/^<script>.*<\/script><p>hi$/s);
    expect(withShim('<p><script src="a.js"></script><script>1</script><script crossorigin src=b.js>')).toMatch(/<p><script crossorigin src="a\.js"><\/script><script>1<\/script><script crossorigin src=b\.js>$/);
    expect(withShim("<!DOCTYPE html><header>x")).toMatch(/^<!DOCTYPE html><script>/);
  });
});

describe("sendPreview", () => {
  let server: Server;
  let at: string;
  beforeEach(async () => {
    server = createServer((req, res) => sendPreview(req, res, { root }, (req.url ?? "/").slice(1), "http://127.0.0.1:1/preview/abc/", "http://127.0.0.1:1"));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    at = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });
  afterEach(() => { server.close(); });

  it("gives every answer an identity of its own and nowhere to send anything", async () => {
    for (const p of ["", "css/a.css", "nope.html"]) {
      const policy = (await fetch(at + p)).headers.get("content-security-policy") ?? "";
      expect(policy, p).toMatch(/^sandbox allow-scripts /);
      expect(policy, p).not.toMatch(/allow-same-origin|allow-top-navigation|allow-popups/);
      expect(policy, p).toContain("connect-src http://127.0.0.1:1/preview/abc/ data: blob:;");
      expect(policy, p).not.toContain("*");
    }
  });

  it("serves pages with the right kind, and only for reading", async () => {
    const page = await fetch(at);
    expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await page.text()).toContain("ladder-preview:");
    const css = await fetch(`${at}css/a.css`);
    expect([css.headers.get("content-type"), await css.text()]).toEqual(["text/css; charset=utf-8", "x"]);
    expect((await fetch(`${at}nope.html`)).status).toBe(404);
    expect((await fetch(at, { method: "POST", body: "x" })).status).toBe(405);
  });
});
