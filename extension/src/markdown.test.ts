import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInThisContext } from "node:vm";
import { describe, expect, it } from "vitest";

// The panel loads this as a plain script, so the test does too.
runInThisContext(readFileSync(join(__dirname, "../media/markdown.js"), "utf8"));
const md = (globalThis as unknown as { ladderMarkdown: (text: string) => string }).ladderMarkdown;

describe("markdown", () => {
  it("draws the plan a model typically writes", () => {
    expect(md("## Plan\n\n1. Add a **small** limiter in `src/limit.ts`.\n2. Call it.\n\nTo decide: per user?")).toBe(
      "<h3>Plan</h3><ol><li>Add a <strong>small</strong> limiter in <code>src/limit.ts</code>.</li><li>Call it.</li></ol><p>To decide: per user?</p>",
    );
  });

  it("nests lists and keeps the code that belongs to a step", () => {
    expect(md("1. First\n   - a\n   - b\n2. Second\n   ```ts\n   const x = 1;\n     y();\n   ```")).toBe(
      "<ol><li>First<ul><li>a</li><li>b</li></ul></li><li>Second<pre><code>const x = 1;\n  y();</code></pre></li></ol>",
    );
  });

  it("keeps one list across blank lines, and the number a list starts from", () => {
    expect(md("1. One\n\n2. Two")).toBe("<ol><li>One</li><li>Two</li></ol>");
    expect(md("3. Three\n4. Four")).toBe('<ol start="3"><li>Three</li><li>Four</li></ol>');
    expect(md("1. One\n\nText\n\n2. Two")).toBe('<ol><li>One</li></ol><p>Text</p><ol start="2"><li>Two</li></ol>');
  });

  it("joins wrapped lines into their list item, and keeps line breaks in paragraphs", () => {
    expect(md("- a long\n  sentence\n- next")).toBe("<ul><li>a long sentence</li><li>next</li></ul>");
    expect(md("one\ntwo\n\nthree")).toBe("<p>one<br>two</p><p>three</p>");
  });

  it("lets bold and code combine, and leaves markup inside code alone", () => {
    expect(md("**`a.ts`**: use `**` and `<b>`")).toBe("<p><strong><code>a.ts</code></strong>: use <code>**</code> and <code>&lt;b&gt;</code></p>");
    expect(md("glob src/**/*.ts and **/*.test.ts and test/**")).toBe("<p>glob src/**/*.ts and **/*.test.ts and test/**</p>");
  });

  it("escapes everything a model writes", () => {
    for (const text of ['<img src=x onerror="alert(1)">', "# <script>x</script>", "- <b>x</b>", "```\n</code></pre><script>\n```", "`<i>`", "| <a> | b |\n|---|---|", "[x](javascript:alert(1))", "\u00000\u0000"]) {
      expect(md(text)).not.toMatch(/<(img|script|b|i|a)\b/);
    }
    expect(md("```js\"><script>\nx\n```")).toBe("<pre><code>x</code></pre>");
  });

  it("lays a table out, and gives every row as many cells as the heading", () => {
    expect(md("| a | b |\n|---|---|\n| 1 | **2** |\n| 3 |\n| 4 | 5 | 6 |\n\nafter")).toBe(
      '<div class="table"><table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td><strong>2</strong></td></tr><tr><td>3</td><td></td></tr><tr><td>4</td><td>5</td></tr></tbody></table></div><p>after</p>');
    expect(md("Name | Price\n--- | ---\n<b> | ₦500")).toContain("<td>&lt;b&gt;</td><td>₦500</td>");
  });

  it("slants words between single stars, but leaves sums and file patterns alone", () => {
    expect(md("to *use* a sort, not **learn** one")).toBe("<p>to <em>use</em> a sort, not <strong>learn</strong> one</p>");
    expect(md("2 * 3 * 4 and *.ts or *.js and a*b*c")).toBe("<p>2 * 3 * 4 and *.ts or *.js and a*b*c</p>");
  });

  it("copes with an unclosed code block, empty text and very deep nesting", () => {
    expect(md("```\nx")).toBe("<pre><code>x</code></pre>");
    expect(md("")).toBe("");
    const deep = Array.from({ length: 200 }, (_, i) => `${"  ".repeat(i)}- x`).join("\n");
    expect(md(deep)).toContain("<pre>");
  });

  it("stays quick on awkward input", () => {
    const started = Date.now();
    for (const text of ["**".repeat(5000), "**a ".repeat(4000), "`".repeat(9999), "- ".repeat(5000), "|".repeat(9999) + "\n" + "|-".repeat(5000), "# " + "#".repeat(9999) + "x", "a" + " ".repeat(20000) + "b"]) md(text);
    expect(Date.now() - started).toBeLessThan(1500);
  });
});
