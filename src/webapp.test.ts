import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const here = (f: string): string => readFileSync(join(__dirname, "..", f), "utf8");

it("gives the web app the same reply formatter as the editor panel", () => {
  expect(here("webapp/markdown.js")).toBe(here("extension/media/markdown.js"));
});

it("keeps the web app within its own security policy: no inline scripts or style attributes", () => {
  const page = here("webapp/index.html");
  expect(page).not.toMatch(/<script(?![^>]*\ssrc=)|\sstyle=|\son\w+=/i);
  expect(here("webapp/app.js")).not.toMatch(/\sstyle="|\son[a-z]+="/);
});
