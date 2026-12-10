import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { findBrowser, lookAt } from "./browser.js";
import { checkPages, findPages, readPage, scriptProblem } from "./pagecheck.js";

let dir: string;
const put = (rel: string, text: string): void => {
  mkdirSync(join(dir, rel, ".."), { recursive: true });
  writeFileSync(join(dir, rel), text);
};
const page = (body: string, head = ""): string => `<!DOCTYPE html><html><head>${head}</head><body>${body}</body></html>`;
const texts = (p: string): string[] => readPage(dir, p).problems.map((x) => x.text);
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "ladder-pages-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("reading pages", () => {
  it("finds the pages, front page first, skipping hidden and installed folders", () => {
    for (const f of ["z.html", "about.html", "blog/index.html", "index.html", "node_modules/a.html", ".cache/b.html", "readme.md"]) put(f, "x");
    expect(findPages(dir)).toEqual(["index.html", "about.html", "z.html", "blog/index.html"]);
  });

  it("reports what a page needs and does not have", () => {
    put("index.html", page('<img src="logo.png"><a href="about.html">x</a><a href="/shop/">s</a><script src=app.js></script>', "<link rel=stylesheet href='style.css?v=2'>"));
    expect(texts("index.html")).toEqual([
      'index.html loads the script "app.js", which does not exist',
      'index.html uses "style.css?v=2", which does not exist',
      'index.html uses "logo.png", which does not exist',
      'index.html links to "about.html", which does not exist',
      'index.html links to "/shop/", which does not exist',
    ]);
  });

  it("says nothing about a page with everything in place", () => {
    put("style.css", "");
    put("js/app.js", "const a = 1;");
    put("js/mod.js", "import './app.js'; export const b = await 1;");
    put("blog/index.html", page('<a href="../index.html#top">home</a><a href="/">home</a>'));
    put("index.html", page('<a href="blog/">b</a><a href="#x">x</a><a href="mailto:a@b.c">m</a><a href="https://x.test/y.html">o</a><a href="">e</a><img src="data:image/png;base64,AA"><!-- <img src="gone.png"> --><script src="js/app.js"></script><script type="module" src="js/mod.js"></script><script type="application/json">{"a": }</script><script>const t = "<img src=\'x.png\'>";</script>', '<link rel="stylesheet" href="style.css">'));
    expect(texts("index.html")).toEqual([]);
    expect(texts("blog/index.html")).toEqual([]);
  });

  it("notices scripts that cannot run", () => {
    put("app.js", "function (");
    put("index.html", page('<script src="app.js"></script><script>let a = ;</script>'));
    expect(texts("index.html")).toEqual([expect.stringMatching(/^app\.js has a mistake that stops it running/), expect.stringMatching(/^a script inside index\.html has a mistake/)]);
    expect(scriptProblem("export const a = ;", true)).toMatch(/SyntaxError/);
    expect(scriptProblem("throw new Error('not run')", false)).toBeUndefined();
  });

  it("is not stalled by a page made to be slow to read", () => {
    put("index.html", "<script>".repeat(100_000) + "<!--".repeat(100_000));
    const started = Date.now();
    readPage(dir, "index.html");
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("asks for a page when there is none", async () => {
    put("main.py", "print(1)");
    expect((await checkPages(dir)).problems[0]?.text).toMatch(/index\.html/);
  });

  it("still reads the files when there is no browser", async () => {
    const before = process.env.LADDER_BROWSER;
    process.env.LADDER_BROWSER = "off";
    try {
      put("index.html", page('<img src="gone.png">'));
      expect(await checkPages(dir)).toEqual({ how: "files", problems: [{ key: 'index.html uses "gone.png", which does not exist', text: 'index.html uses "gone.png", which does not exist' }] });
    } finally {
      if (before === undefined) delete process.env.LADDER_BROWSER;
      else process.env.LADDER_BROWSER = before;
    }
  });
});

const browser = findBrowser();
describe.skipIf(browser === undefined)("opening pages in a real browser", () => {
  let works = false;
  beforeAll(async () => { works = browser !== undefined && (await lookAt(browser, ["about:blank"])) !== undefined; }, 30_000);
  const problems = async (): Promise<string[]> => (await checkPages(dir)).problems.map((p) => p.text);

  it("passes a working page and takes its picture", async (t) => {
    if (!works) return t.skip();
    put("index.html", page("<h1>Hello</h1><script>localStorage.setItem('a','1'); alert('hi'); if (localStorage.a !== '1') throw new Error('no storage');</script>"));
    const r = await checkPages(dir);
    expect(r.problems).toEqual([]);
    expect(r.how).toBe("browser");
    expect(r.picture?.subarray(8, 12).toString()).toBe("WEBP");
  }, 30_000);

  it("reports errors only running it can show", async (t) => {
    if (!works) return t.skip();
    put("app.js", "\n\nshowMenu();");
    put("index.html", page('<h1>Hi</h1><script src="app.js"></script>'));
    put("about.html", page("<h1>About</h1><script>document.getElementById('x').focus()</script>"));
    const r = await checkPages(dir);
    expect(r.problems.map((p) => p.text)).toEqual(["index.html: ReferenceError: showMenu is not defined (app.js, line 3)", expect.stringMatching(/^about\.html: TypeError/)]);
    expect(r.problems[0]?.key).toBe("index.html: ReferenceError: showMenu is not defined");
  }, 30_000);

  it("notices a blank page, and one that never finishes", async (t) => {
    if (!works) return t.skip();
    put("index.html", page("<div id=root></div>"));
    expect(await problems()).toEqual(["index.html opens but shows nothing."]);
    put("index.html", page("<h1>x</h1><script>while(true){}</script>"));
    expect(await problems()).toEqual([expect.stringMatching(/never finishes opening/)]);
  }, 60_000);

  it("keeps the page cut off from everything else", async (t) => {
    if (!works) return t.skip();
    put("index.html", page("<h1>x</h1><script>const out=[];Promise.allSettled([fetch('https://example.com/'),fetch('http://127.0.0.1:9/'),fetch('data.json').then(r=>r.json()).then(j=>out.push('own '+j.ok))]).then(r=>{const n=r.slice(0,2).filter(x=>x.status==='fulfilled').length; setTimeout(()=>{throw new Error('reached '+n+', '+out+', origin '+origin)},0)})</script>"));
    put("data.json", '{"ok":1}');
    expect((await problems())[0]).toContain("reached 0, own 1, origin null");
  }, 30_000);

  it("does not blame a page for what it could not fetch from the internet", async (t) => {
    if (!works) return t.skip();
    put("index.html", page('<script src="https://cdn.example.com/lib.js"></script><script>Lib.start()</script>'));
    expect(await problems()).toEqual([]);
  }, 30_000);
});
