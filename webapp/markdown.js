// @ts-check
/*
 * Turns a model's reply into HTML for the panel: headings, lists, tables, bold,
 * inline code and code blocks, which is what models actually write. It is
 * deliberately small and knows nothing about links or images, so a reply can
 * never make the panel load or open anything. All text is escaped first, so
 * the only tags that come out are the ones written in this file.
 */
(function (root) {
  const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

  const FENCE = /^\s*(`{3,}|~{3,})/;
  const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*$/;
  const RULE = /^\s{0,3}(-{3,}|\*{3,}|_{3,})\s*$/;
  const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
  const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)+\|?\s*$/;
  const MAX_DEPTH = 6;

  const indentOf = (line) => line.length - line.trimStart().length;
  const isNumber = (marker) => /\d/.test(marker);

  function inline(text) {
    // Code is taken out before anything else, so that ** or < inside it is left exactly as written.
    const codes = [];
    const held = text.replace(/\u0000/g, "").replace(/`([^`\n]+)`/g, (_, code) => `\u0000${codes.push(code) - 1}\u0000`);
    // Bold has to stand clear of words and slashes, or a path such as src/**/*.ts would set it off.
    return esc(held)
      .replace(/(?<![\w/*])\*\*(?![\s/*])(.*?[^\s*])\*\*(?![\w/*])/g, "<strong>$1</strong>")
      .replace(/(?<![\w/*])\*(?![\s/*])([^*\n]*?[^\s*])\*(?![\w/*])/g, "<em>$1</em>")
      .replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${esc(codes[Number(i)])}</code>`);
  }

  /** True when a line begins something other than a paragraph. */
  const startsBlock = (line, next) => FENCE.test(line) || HEADING.test(line) || RULE.test(line) || ITEM.test(line) || (line.includes("|") && next !== undefined && TABLE_RULE.test(next));

  /** Removes the indentation shared by all the lines. */
  function dedent(lines) {
    const least = Math.min(...lines.filter((l) => l.trim().length > 0).map(indentOf));
    return lines.map((l) => l.slice(Number.isFinite(least) ? least : 0));
  }

  /** Draws the list starting at `from`; returns its HTML and the line after it. */
  function list(lines, from, depth) {
    const first = /** @type {RegExpExecArray} */ (ITEM.exec(lines[from]));
    const base = first[1].length;
    const numbered = isNumber(first[2]);
    const items = [];
    let i = from;
    while (i < lines.length) {
      const line = lines[i];
      const m = ITEM.exec(line);
      if (m && m[1].length <= base + 1) {
        if (m[1].length < base || isNumber(m[2]) !== numbered) break;
        items.push({ text: m[3], rest: [] });
      } else if (line.trim().length === 0) {
        // A gap belongs to the list only if the list carries on after it.
        let next = i + 1;
        while (next < lines.length && lines[next].trim().length === 0) next++;
        if (next >= lines.length) break;
        const after = ITEM.exec(lines[next]);
        const another = after && Math.abs(after[1].length - base) <= 1 && isNumber(after[2]) === numbered;
        if (!another && indentOf(lines[next]) <= base + 1) break;
        items[items.length - 1].rest.push("");
      } else if (indentOf(line) > base + 1) {
        items[items.length - 1].rest.push(line);
      } else if (startsBlock(line, lines[i + 1])) {
        break;
      } else {
        items[items.length - 1].text += ` ${line.trim()}`; // A wrapped line that was not indented.
      }
      i++;
    }
    const start = numbered ? parseInt(first[2], 10) : 1;
    const html = items.map(({ text, rest }) => {
      let body = text;
      // Indented lines straight after the item are the same sentence, wrapped.
      while (rest.length > 0 && rest[0].trim().length > 0 && !startsBlock(rest[0], rest[1])) body += ` ${rest.shift().trim()}`;
      return `<li>${inline(body)}${rest.some((l) => l.trim().length > 0) ? blocks(dedent(rest), depth + 1) : ""}</li>`;
    }).join("");
    return { html: numbered ? `<ol${start === 1 ? "" : ` start="${start}"`}>${html}</ol>` : `<ul>${html}</ul>`, next: i };
  }

  function blocks(lines, depth) {
    if (depth > MAX_DEPTH) return `<pre>${esc(lines.join("\n"))}</pre>`;
    const out = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (line.trim().length === 0) { i++; continue; }

      const fence = FENCE.exec(line);
      if (fence) {
        const margin = indentOf(line);
        const code = [];
        i++;
        // A block the model never closed runs to the end.
        while (i < lines.length && !(lines[i].trim().startsWith(fence[1]) && lines[i].trim().replace(/[`~]/g, "") === "")) {
          code.push(lines[i].slice(Math.min(margin, indentOf(lines[i]))));
          i++;
        }
        i++;
        out.push(`<pre><code>${esc(code.join("\n"))}</code></pre>`);
        continue;
      }

      const heading = HEADING.exec(line);
      if (heading) { out.push(`<h${heading[1].length <= 2 ? 3 : 4}>${inline(heading[2])}</h${heading[1].length <= 2 ? 3 : 4}>`); i++; continue; }

      if (RULE.test(line)) { out.push("<hr>"); i++; continue; }

      if (ITEM.test(line)) { const drawn = list(lines, i, depth); out.push(drawn.html); i = drawn.next; continue; }

      if (startsBlock(line, lines[i + 1])) {
        // A table. It sits in a box of its own that scrolls sideways, because a panel or a phone is narrower than most tables.
        const cells = (row) => row.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => inline(c.trim()));
        const head = cells(lines[i]);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].includes("|") && lines[i].trim().length > 0) rows.push(cells(lines[i++]));
        // Every row is given as many cells as the heading has: models leave some off, or add a stray one.
        const row = (r, tag) => `<tr>${head.map((_, k) => `<${tag}>${r[k] ?? ""}</${tag}>`).join("")}</tr>`;
        out.push(`<div class="table"><table><thead>${row(head, "th")}</thead><tbody>${rows.map((r) => row(r, "td")).join("")}</tbody></table></div>`);
        continue;
      }

      const para = [];
      while (i < lines.length && lines[i].trim().length > 0 && (para.length === 0 || !startsBlock(lines[i], lines[i + 1]))) para.push(inline(lines[i++].trim()));
      out.push(`<p>${para.join("<br>")}</p>`);
    }
    return out.join("");
  }

  root.ladderMarkdown = (text) => blocks(String(text).replace(/\r\n?/g, "\n").replace(/\t/g, "    ").split("\n"), 0);
})(globalThis);
