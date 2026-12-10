// @ts-check
/*
 * Draws the Ladder AI panel. All decisions live in the extension host
 * (src/state.ts); this file only turns the state it is sent into HTML and
 * reports what the user did. Every value from outside is escaped before it
 * reaches innerHTML: file names, tasks and model answers are untrusted text.
 * Model replies are formatted, and escaped, by markdown.js.
 */
(function () {
  const vscode = acquireVsCodeApi();
  const app = /** @type {HTMLElement} */ (document.getElementById("app"));

  /** What the user has typed and chosen, kept across reloads of the panel. */
  const draft = Object.assign({ text: "", mode: "change", failingOk: false, startTier: "", showModels: false, showOptions: false }, vscode.getState() || {});
  let state = null;

  const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const usd = (v) => (v === 0 ? "free" : "$" + v.toFixed(v < 0.1 ? 3 : 2));
  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const isActive = (run) => run && (run.status === "starting" || run.status === "running");
  const duration = (s) => (s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`);

  const ICON = {
    ladder: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M8 3v18M16 3v18M8 7.5h8M8 12h8M8 16.5h8"/></svg>',
    send: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 13V3M3.5 7.5 8 3l4.5 4.5"/></svg>',
    stop: '<svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><rect width="10" height="10" rx="2" fill="currentColor"/></svg>',
    close: '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="m4 4 8 8M12 4l-8 8"/></svg>',
    plus: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M8 3v10M3 8h10"/></svg>',
  };

  // ---------- one-time shell ----------
  app.innerHTML = `
    <header class="header">
      <div class="brand">${ICON.ladder}<span class="brand-name" id="title">Ladder AI</span></div>
      <div class="chips" id="chips"></div>
      <button class="icon-btn" id="new" data-act="new" title="Start a new conversation" aria-label="Start a new conversation">${ICON.plus}</button>
    </header>
    <main class="body" id="body"></main>
    <div class="problem-bar" id="problem" hidden></div>
    <div class="sr-only" id="announce" role="status"></div>
    <form class="composer" id="composer" hidden>
      <div class="toolbar"><div class="modes" role="group" aria-label="What should Ladder AI do?">
        <button type="button" class="mode" data-mode="change" title="Propose a change and test it. Nothing is written until you apply it.">Change</button>
        <button type="button" class="mode" data-mode="plan" title="Propose how a task would be done, for you to correct before any work starts. Changes nothing.">Plan</button>
        <button type="button" class="mode" data-mode="ask" title="Answer a question about the code. Changes nothing.">Ask</button>
      </div>
        <button type="button" class="mention" data-act="mention" title="Add the file open in the editor (and any selected lines) to your message">@ file</button>
      </div>
      <div class="box">
        <label class="sr-only" for="input">Message</label>
        <textarea id="input" rows="1"></textarea>
        <button class="send" id="send" type="submit"></button>
      </div>
      <div class="options" id="options"></div>
    </form>`;

  const el = (id) => /** @type {HTMLElement} */ (document.getElementById(id));
  const input = /** @type {HTMLTextAreaElement} */ (el("input"));
  input.value = draft.text;

  function saveDraft() {
    vscode.setState(draft);
  }

  function autosize() {
    input.style.height = "auto";
    input.style.height = Math.min(input.scrollHeight, 160) + "px";
  }

  // ---------- pieces ----------
  function rungMeta(r) {
    if (r.state === "waiting") return r.free ? '<span class="badge">free</span>' : `about ${usd(r.estCostUsd)}`;
    if (r.state === "skipped") return "";
    const cost = r.free ? "free" : usd(r.costUsd);
    if (r.state === "working" || r.state === "retrying") return `${plural(r.requests, "step")} · ${cost}`;
    if (r.state === "checking") return "running your checks";
    return `${duration(r.seconds)} · ${cost}`;
  }

  function rungs(run) {
    if (run.rungs.length === 0) return "";
    return `<ol class="rungs" aria-label="Models, cheapest first">${run.rungs
      .map(
        (r) => `<li class="rung" data-state="${esc(r.state)}">
          <span class="dot"><i></i></span>
          <span class="rung-name" title="${esc(r.model)}">${esc(r.label)}</span>
          <span class="rung-meta">${rungMeta(r)}</span>
          ${r.detail ? `<span class="rung-detail">${esc(r.detail)}</span>` : ""}
        </li>`,
      )
      .join("")}</ol>`;
  }

  /** An answered question that the first model handled needs no ladder: the byline already names it. */
  function showRungs(run) {
    return !(run.mode !== "change" && run.status === "answered" && run.rungs.filter((r) => r.state !== "waiting").length <= 1);
  }

  function fileRow(runId, f) {
    const counts = f.added + f.removed > 0 ? `<span class="counts"><span class="plus">+${f.added}</span> <span class="minus">−${f.removed}</span></span>` : "";
    const tag = f.status === "modified" ? "" : `<span class="file-tag">${esc(f.status === "added" ? "new" : f.status)}</span>`;
    return `<li><button type="button" class="file" data-act="view" data-run="${esc(runId)}" data-file="${esc(f.path)}" title="Compare ${esc(f.path)} with your current file">
      <span class="file-path"><bdi>${esc(f.path)}</bdi></span>${tag}${counts}</button></li>`;
  }

  function cautions(result) {
    const out = [];
    if (result.alteredTests.length > 0) out.push(`<div class="caution"><strong>Existing tests were changed</strong>Check they were not weakened to pass: ${result.alteredTests.map(esc).join(", ")}</div>`);
    if (result.alteredCheckConfig.length > 0) out.push(`<div class="caution"><strong>The checks themselves were changed</strong>A pass may not mean what it should: ${result.alteredCheckConfig.map(esc).join(", ")}</div>`);
    return out.join("");
  }

  const BUSY_TEXT = { apply: "Applying…", undo: "Undoing…", pr: "Opening pull request…", discard: "Discarding…", restore: "Bringing it back…" };
  const working = (text) => `<i class="spinner" aria-hidden="true"></i>${text}`;

  /** A proposed change: the files, any cautions, and what you can do with it. */
  function resultCard(result, resultState, heading) {
    const busy = ((state && state.busy) || {})[result.runId];
    const error = ((state && state.actionErrors) || {})[result.runId];
    // Every button on the card waits while one is at work. They stay focusable, so the keyboard does not lose its place.
    const wait = busy ? ' aria-disabled="true"' : "";
    const label = (act, text) => (busy === act ? working(BUSY_TEXT[act]) : text);
    const link = (act, text, title) => `<button type="button" class="link" data-act="${act}" data-run="${esc(result.runId)}" title="${title}"${wait}>${label(act, text)}</button>`;
    const problem = error ? `<div class="problem" role="alert">${esc(error)}</div>` : "";
    const pr = result.prUrl ? `<div class="settled">Sent as a pull request. <button type="button" class="link" data-act="open" data-url="${esc(result.prUrl)}">Open it</button></div>` : "";
    const settled = {
      applied: `Applied to your project. The changes are uncommitted, so review and commit them as usual. ${link("undo", "Undo", "Take these changes back out, if the files have not been edited since")}`,
      discarded: `Discarded. Your project was not changed. ${link("restore", "Undo", "Bring this result back. Discarded results are kept for a week.")}`,
      superseded: "Included in the newer change below.",
    }[resultState];
    const buttons = settled
      ? `<div class="settled">${settled}</div>`
      : `<div class="actions">
          <button type="button" class="btn primary" data-act="apply" data-run="${esc(result.runId)}" title="Write these changes into your project. They stay uncommitted."${wait}>${label("apply", "Apply")}</button>
          <button type="button" class="btn" data-act="view" data-run="${esc(result.runId)}">View changes</button>
          ${result.prUrl ? "" : `<button type="button" class="btn" data-act="pr" data-run="${esc(result.runId)}" title="Push these changes on a new branch and open a pull request. Your working folder is not touched."${wait}>${label("pr", "Pull request")}</button>`}
          <button type="button" class="btn quiet" data-act="discard" data-run="${esc(result.runId)}"${wait}>${label("discard", "Discard")}</button>
        </div>`;
    return `<section class="card ${settled ? "" : "pass"}" data-key="result-${esc(result.runId)}">
      ${heading ? `<div class="card-head"><div class="card-task" title="${esc(result.task)}">${esc(result.task)}</div></div>` : ""}
      <ul class="files">${result.files.map((f) => fileRow(result.runId, f)).join("")}</ul>
      ${settled ? "" : cautions(result)}
      ${pr}${problem}${buttons}
    </section>`;
  }

  function verdict(run, isLast) {
    const spent = usd(run.spentUsd);
    if (run.status === "passed" && run.result) {
      return `<div class="verdict pass">Passed your checks<span class="sub">${plural(run.result.files.length, "file")} · ${duration(run.result.seconds)} · ${spent}</span></div>${resultCard(run.result, run.resultState, false)}`;
    }
    if (run.status === "answered") {
      const by = run.rungs.find((r) => r.state === "passed");
      // Offered only on the newest message: an older plan may no longer match what was discussed since.
      const go = run.mode === "plan" && isLast ? '<div class="actions"><button type="button" class="btn primary" data-act="doplan" title="Start the change, following this plan. It is tested before you see it.">Carry out this plan</button></div>' : "";
      return `<div class="answer">${globalThis.ladderMarkdown(run.answer)}</div><div class="answer-by">${by ? esc(by.label) + " · " : ""}${spent}</div>${go}`;
    }
    if (run.status === "failed") {
      return run.mode !== "change"
        ? `<div class="verdict fail">No model could answer<span class="sub">${spent}</span></div>`
        : `<div class="verdict fail">No model passed your checks<span class="sub">${spent} spent</span></div><div class="note">Your project was not changed. Try again starting from a stronger model, or break the task into smaller steps.</div>`;
    }
    if (run.status === "stopped") return `<div class="verdict fail">Stopped<span class="sub">${spent} spent</span></div><div class="note">Your project was not changed.</div>`;
    if (run.status === "error") return `<div class="problem">${esc(run.error)}</div>`;
    if (run.status === "starting") return '<div class="note">Starting…</div>';
    return "";
  }

  function turn(run, i, all) {
    const notes = run.notes.map((n) => `<div class="note${/^warning/i.test(n) ? " warn" : ""}">${esc(n)}</div>`).join("");
    const baseline = run.checkingBaseline ? '<div class="note">Checking that your project passes its own checks before any model starts…</div>' : "";
    return `<article class="turn" data-key="turn-${esc(run.id)}">
      <div class="you"><span class="mode-tag">${run.mode === "ask" ? "Question" : run.mode === "plan" ? "Plan" : "Change"}</span>${esc(run.task)}</div>
      <div class="reply">${notes}${baseline}${showRungs(run) ? rungs(run) : ""}${verdict(run, i === all.length - 1)}</div>
    </article>`;
  }

  const SUGGESTIONS = [
    { mode: "ask", text: "Give me a tour of this project: what are the main parts and how do they fit together?", hint: "Ask · changes nothing" },
    { mode: "change", text: "Find a small, well-contained function that has no tests and add tests for it.", hint: "Change · tested before you see it" },
    { mode: "ask", text: "Where are the riskiest parts of this code base, and why?", hint: "Ask · changes nothing" },
  ];

  function screen(s) {
    const folder = esc(s.folderName || "this folder");
    switch (s.phase) {
      case "loading":
        // If the first look at the folder failed, say why and offer another go, not an endless "Checking".
        return s.problem
          ? `<div class="screen"><h2>Ladder AI could not start</h2><p>${esc(s.problem)}</p><div class="actions flush"><button type="button" class="btn primary" data-act="refresh">Try again</button><button type="button" class="btn" data-act="settings">Set the path…</button></div></div>`
          : '<div class="screen"><p>Checking this folder…</p></div>';
      case "no-folder":
        return '<div class="screen"><h2>Open a project folder</h2><p>Ladder AI works on the folder you have open in the editor.</p></div>';
      case "no-sandbox":
        return `<div class="screen"><h2>Ladder AI cannot run safely here yet</h2>
          <p>Ladder AI runs model-written code inside a sandbox, so it cannot touch the rest of your computer. That sandbox could not be started on this system.</p>
          <p>${esc((s.status && s.status.sandboxProblem) || "")}</p>
          <div class="actions flush"><button type="button" class="btn primary" data-act="refresh">Try again</button></div></div>`;
      case "no-opencode":
        return `<div class="screen"><h2>One more thing to install</h2>
          <p>Ladder AI drives the models through OpenCode, a free open-source coding agent, which is not installed yet.</p>
          <p>Install opens a terminal and runs <code>npm install -g opencode-ai</code>. When it finishes, press Try again.</p>
          <div class="actions flush"><button type="button" class="btn primary" data-act="install">Install OpenCode</button><button type="button" class="btn" data-act="refresh">Try again</button></div></div>`;
      case "no-cli":
        return `<div class="screen"><h2>Node.js was not found</h2>
          <p>Ladder AI runs on Node.js 22 or newer, which could not be found on this computer. If you set a path to ladder in the settings, check that it is right.</p>
          <ol><li>Install it from <code>nodejs.org</code>.</li><li>Then press Try again.</li></ol>
          <div class="actions flush"><button type="button" class="btn primary" data-act="refresh">Try again</button><button type="button" class="btn" data-act="settings">Set the path…</button></div></div>`;
      case "not-git":
        return `<div class="screen"><h2>${folder} is not a git repository</h2>
          <p>Ladder AI starts every task from your last commit and hands back a patch, so the folder needs git. Run <code>git init</code>, commit your files, then try again.</p>
          <div class="actions flush"><button type="button" class="btn primary" data-act="refresh">Try again</button></div></div>`;
      case "unregistered":
        return `<div class="screen"><h2>Set up ${folder}</h2>
          <p>Ladder AI will work out how to check this project (its test and typecheck commands) and remember it.</p>
          <label class="check"><input type="checkbox" id="allowFree"><span>Allow free models<small>They cost nothing, but their providers may log or train on the code they are sent. Leave off for anything sensitive.</small></span></label>
          <div class="actions flush"><button type="button" class="btn primary" data-act="register">Set up project</button></div></div>`;
      default:
        return "";
    }
  }

  function welcome(s) {
    const l = s.status && s.status.lineup;
    const fix = fixes(s);
    // Said plainly up front: how many models can run here, and the one-click ways to unlock the rest.
    const key = l && l.ready < l.total && fix
      ? `<div class="connect${l.ready === 0 ? " stop" : ""}"><p><strong>${l.ready === 0 ? "No model can run on this project yet." : `${l.ready} of ${l.total} models can run on this project.`}</strong> ${l.ready === 0 ? "Choose one of these to get started:" : "Unlock the rest:"}</p><div class="actions flush">${fix}<button type="button" class="btn quiet" data-act="models">See all models</button></div></div>`
      : "";
    const free = "";
    return `<div class="screen">
      <h2>What would you like to do?</h2>
      <p><strong>Change</strong> proposes an edit, tests it on a copy of your project, and shows it to you before anything is written. <strong>Plan</strong> shows how it would do a task first. <strong>Ask</strong> answers questions about the code.</p>
      ${key}${free}
      <div class="section-label">Try</div>
      <div class="suggestions">${SUGGESTIONS.map((x, i) => `<button type="button" class="suggestion" data-act="suggest" data-i="${i}">${esc(x.text)}<small>${esc(x.hint)}</small></button>`).join("")}</div>
    </div>`;
  }

  const allModels = (s) => (s.status && s.status.lineup ? s.status.lineup.tiers.flatMap((t) => t.models) : []);

  /** The header's summary of what is left today. Pressing it opens the full model list. */
  function chips(s) {
    if (s.phase !== "ready" || !s.status) return "";
    const out = [];
    const l = s.status.lineup;
    if (l) out.push(`<span class="chip${l.ready === 0 ? " low" : ""}">${l.ready} of ${l.total} models</span>`);
    const q = s.status.freeQuota;
    if (q && s.status.project && s.status.project.allowFree) {
      const left = Math.max(0, q.limit - q.used);
      out.push(`<span class="chip${left <= q.limit / 5 ? " low" : ""}">${left} free left</span>`);
    }
    out.push(`<span class="chip">${s.status.spentTodayUsd === 0 ? "$0" : usd(s.status.spentTodayUsd)} today</span>`);
    return `<button type="button" class="chips-btn" data-act="models" aria-expanded="${draft.showModels}" title="Show every model: which are free, which are ready, and what is left today">${out.join("")}</button>`;
  }

  /** What stops a model, in a few words, with the full reason on hover. */
  const BLOCKED = { needs_key: "Connect OpenRouter", needs_credit: "Needs OpenRouter credit", not_allowed: "Free models are off here", quota: "Free allowance used up", budget: "Over today's budget", gone: "No longer offered", other: "Not available" };

  function modelRow(m) {
    const price = m.free
      ? '<span class="badge">free</span>'
      : m.inputUsdPerM === null ? '<span class="price">price unknown</span>'
      : `<span class="price" title="$${m.inputUsdPerM.toFixed(2)} per million tokens read, $${m.outputUsdPerM.toFixed(2)} per million written">about ${usd(m.typicalTaskUsd)} a task</span>`;
    const kind = m.ready ? (m.standby ? "standby" : "ready") : "blocked";
    const status = m.ready ? (m.standby ? "Standing by" : "Ready") : BLOCKED[m.blocker] || BLOCKED.other;
    const record = m.attempts > 0 ? ` · passed ${m.passes} of ${m.attempts} here` : "";
    return `<li class="model" data-kind="${kind}" title="${esc(m.id)}${m.reason ? " — " + esc(m.reason) : ""}">
      <span class="dot"><i></i></span><span class="model-name">${esc(m.label || m.id)}</span>${price}
      <span class="model-status">${esc(status)}${esc(record)}</span></li>`;
  }

  /** What can be done, right now, about models that cannot run. One button per kind of obstacle. */
  function fixes(s) {
    const blockers = new Set(allModels(s).filter((m) => !m.ready).map((m) => m.blocker));
    const out = [];
    if (blockers.has("needs_key")) out.push('<button type="button" class="btn" data-act="login" title="Sign in on OpenRouter\'s site. Ladder AI never sees your password.">Connect OpenRouter</button>');
    if (blockers.has("needs_credit")) out.push('<button type="button" class="btn" data-act="open" data-url="https://openrouter.ai/credits" title="Paid models need a balance on your OpenRouter account">Add OpenRouter credit</button>');
    if (blockers.has("not_allowed")) out.push('<button type="button" class="btn" data-act="allowfree" title="Free models cost nothing, but their providers may log or train on your code">Allow free models here…</button>');
    return out.join("");
  }

  function modelsSheet(s) {
    const st = s.status;
    const l = st.lineup;
    if (!l) return "";
    const rows = [];
    const q = st.freeQuota;
    if (q) rows.push(["Free requests left today", `${Math.max(0, q.limit - q.used)} of ${q.limit}`, "Free models are limited by requests a day, not tokens. Resets at midnight UTC."]);
    if (!st.keySet) rows.push(["OpenRouter", "Not connected", "Only models that need no account can run."]);
    else if (typeof st.creditUsd === "number") rows.push(["OpenRouter credit", st.creditUsd > 0 ? `$${st.creditUsd.toFixed(2)}` : "None", st.creditUsd > 0 ? "Paid models draw on this balance." : "Paid models cannot run until you add credit."]);
    rows.push(["Ladder AI budget left today", `$${Math.max(0, st.dayBudgetUsd - st.spentTodayUsd).toFixed(2)} of $${st.dayBudgetUsd.toFixed(2)}`, typeof st.perTaskUsd === "number" ? `Your own safety limit. One task can spend at most $${st.perTaskUsd.toFixed(2)}.` : "Your own safety limit."]);
    const fix = fixes(s);
    return `<section class="models" aria-label="Models">
      <div class="models-head"><strong>Models</strong><span>${l.ready} of ${l.total} ready for this project</span><button type="button" class="icon-btn" data-act="models" title="Close" aria-label="Close the model list">${ICON.close}</button></div>
      <dl class="today">${rows.map((r) => `<div><dt>${esc(r[0])}</dt><dd>${esc(r[1])}</dd><small>${esc(r[2])}</small></div>`).join("")}</dl>
      ${fix ? `<div class="actions flush">${fix}</div>` : ""}
      ${l.tiers.map((t) => `<div class="section-label">${esc(t.name)}</div><ul class="model-list">${t.models.map(modelRow).join("")}</ul>`).join("")}
      <p class="note">A task starts with the cheapest tier and moves up only when your checks fail. Each tier tries its best performers first; the others stand by.</p>
    </section>`;
  }

  function setupCheck(s) {
    const c = s.setupCheck;
    if (!c) return "";
    if (c.state === "running") return '<div class="note setup">Checking that this project\'s own checks pass in Ladder AI\'s sandbox. You can keep working; this can take a few minutes.</div>';
    if (c.state === "passed") return `<div class="note setup ok">This project's checks pass (${duration(c.seconds)}). It is ready for changes.</div>`;
    return `<div class="caution"><strong>This project's checks do not pass in Ladder AI's sandbox</strong>
      Change will not work here until they do, because there would be no way to tell a good change from a bad one. Ask and Plan still work.
      ${c.command ? `<div>Failed: <code>${esc(c.command)}</code>${c.timedOut ? " (ran out of time)" : ""}</div>` : ""}
      ${c.output ? `<pre class="output">${esc(c.output.slice(-900))}</pre>` : ""}
      <div class="actions flush-top"><button type="button" class="btn" data-act="check">Check again</button></div></div>`;
  }

  // ---------- render ----------
  /**
   * Makes `have` match `want` by changing only what differs. The panel is
   * redrawn on every step a model takes; replacing it wholesale would drop
   * keyboard focus, selected text and running animations several times a
   * minute. Elements are paired by data-key where they have one, else by position.
   */
  function morph(have, want) {
    const keyOf = (n) => (n.nodeType === 1 ? n.getAttribute("data-key") : null);
    let at = have.firstChild;
    for (const w of Array.from(want.childNodes)) {
      const key = keyOf(w);
      let match = at;
      if (key !== null) while (match && keyOf(match) !== key) match = match.nextSibling;
      const same = match && match.nodeName === w.nodeName && keyOf(match) === key;
      if (!same) { have.insertBefore(w, at); continue; }
      // Anything stepped over on the way to a keyed match is gone from the new version.
      while (at !== match) { const gone = at; at = at.nextSibling; gone.remove(); }
      at = match.nextSibling;
      if (w.nodeType !== 1) { if (match.nodeValue !== w.nodeValue) match.nodeValue = w.nodeValue; continue; }
      for (const a of Array.from(match.attributes)) if (!w.hasAttribute(a.name)) match.removeAttribute(a.name);
      for (const a of Array.from(w.attributes)) if (match.getAttribute(a.name) !== a.value) match.setAttribute(a.name, a.value);
      morph(match, w);
    }
    while (at) { const gone = at; at = at.nextSibling; gone.remove(); }
  }

  function draw(target, html) {
    const t = document.createElement("template");
    t.innerHTML = html;
    morph(target, t.content);
  }

  /** What a screen reader is told: each change of stage, not every step and every cent. */
  function announcement(run) {
    if (!run) return "";
    if (run.status === "passed") return "Passed your checks. The change is ready for review.";
    if (run.status === "answered") return run.mode === "plan" ? "The plan is ready." : "The answer is ready.";
    if (run.status === "failed") return run.mode === "change" ? "No model passed your checks." : "No model could answer.";
    if (run.status === "stopped") return "Stopped.";
    if (run.status === "error") return run.error;
    if (run.checkingBaseline) return "Checking your project first.";
    const r = run.rungs.find((x) => x.state === "working" || x.state === "checking" || x.state === "retrying");
    if (!r) return "Starting.";
    return `${r.label} is ${r.state === "checking" ? "running your checks" : r.state === "retrying" ? "trying again" : "working"}.`;
  }

  function render() {
    if (!state) return;
    const s = state;
    const ready = s.phase === "ready";
    const turns = s.turns || [];
    const running = isActive(turns[turns.length - 1]);

    el("title").textContent = ready && s.status && s.status.project ? s.status.project.name : "Ladder AI";
    el("chips").innerHTML = chips(s);
    /** @type {HTMLButtonElement} */ (el("new")).disabled = !ready || running || turns.length === 0;
    el("new").hidden = !ready;

    const body = el("body");
    const pinned = body.scrollHeight - body.scrollTop - body.clientHeight < 60;
    let html = "";
    if (!ready) html += screen(s);
    else {
      if (draft.showModels && s.status) html += modelsSheet(s);
      html += setupCheck(s);
      const shown = new Set(turns.map((t) => t.result && t.result.runId));
      const waiting = (s.status ? s.status.pending : []).filter((r) => !shown.has(r.runId));
      if (waiting.length > 0) html += `<div class="section-label">Waiting for your review</div>${waiting.map((r) => resultCard(r, "pending", true)).join("")}`;
      html += turns.length === 0 ? (waiting.length === 0 ? welcome(s) : "") : turns.map(turn).join("");
    }
    draw(body, html);
    // Outside the part that scrolls: at the top of a long conversation nobody would see it.
    el("problem").hidden = !s.problem;
    draw(el("problem"), s.problem ? `<div class="problem" role="alert">${esc(s.problem)}</div><button type="button" class="icon-btn" data-act="dismiss" title="Dismiss" aria-label="Dismiss">${ICON.close}</button>` : "");
    const say = announcement(turns[turns.length - 1]);
    if (el("announce").textContent !== say) el("announce").textContent = say;
    if (pinned) body.scrollTop = body.scrollHeight;

    // composer
    const composer = el("composer");
    composer.hidden = !ready;
    for (const b of composer.querySelectorAll(".mode")) b.setAttribute("aria-pressed", String(b.getAttribute("data-mode") === draft.mode));
    input.placeholder = draft.mode === "ask" ? "Ask about this code…" : draft.mode === "plan" ? "Describe a task to plan…" : turns.length > 0 ? "Describe the next change…" : "Describe a change…";
    const send = /** @type {HTMLButtonElement} */ (el("send"));
    send.className = running ? "send stop" : "send";
    send.innerHTML = running ? ICON.stop : ICON.send;
    send.title = running ? "Stop" : "Send (Enter)";
    send.setAttribute("aria-label", running ? "Stop" : "Send");
    send.disabled = !running && input.value.trim().length === 0;

    const tiers = (s.status && s.status.tiers) || [];
    const lineup = s.status && s.status.lineup;
    const tierReady = (name) => !lineup || (lineup.tiers.find((t) => t.name === name) || { models: [] }).models.some((m) => m.ready);
    // A choice that can no longer run (credit ran out since it was picked) falls back to the cheapest.
    if (draft.startTier && !tierReady(draft.startTier)) draft.startTier = "";
    // What will actually happen on Send, said before it is pressed.
    let first = null;
    if (lineup) {
      const from = draft.mode === "change" && draft.startTier ? lineup.tiers.slice(lineup.tiers.findIndex((t) => t.name === draft.startTier)) : lineup.tiers;
      const usable = from.flatMap((t) => t.models).filter((m) => m.ready && !m.standby);
      first = (!draft.startTier && usable.find((m) => m.id === lineup.first)) || usable[0] || null;
    }
    const checks = s.status && s.status.project ? s.status.project.verify.join(", ") : "";
    const summary = !lineup ? ""
      : !first ? '<button type="button" class="link warn" data-act="models">No model can run here yet. See why</button>'
      : `<button type="button" class="summary" data-act="models" title="Show every model">${draft.mode === "change" ? "Starts with" : "Answered by"} <strong>${esc(first.label || first.id)}</strong>${first.free ? " (free)" : ` (about ${usd(first.typicalTaskUsd)})`}${draft.mode === "change" && checks ? ` · checked by <code>${esc(checks)}</code>` : " · changes nothing"}</button>`;
    const optionsOn = draft.mode === "change" && (draft.showOptions || draft.failingOk || draft.startTier);
    draw(
      el("options"),
      `${summary}${draft.mode === "change" ? `<button type="button" class="link opts" data-act="options" aria-expanded="${Boolean(optionsOn)}">Options</button>` : ""}
       ${optionsOn ? `<div class="options-more">
           <label title="Tick this when a test is already failing and fixing it is the task. Otherwise Ladder AI refuses to start on a project that does not pass."><input type="checkbox" id="failingOk" ${draft.failingOk ? "checked" : ""}>Checks already failing</label>
           <label title="Skip the cheaper models for a task you know is hard.">Start at <select id="startTier"><option value="">cheapest</option>${tiers.slice(1).map((t) => `<option value="${esc(t)}" ${draft.startTier === t ? "selected" : ""} ${tierReady(t) ? "" : "disabled"}>${esc(t)}${tierReady(t) ? "" : " (not available)"}</option>`).join("")}</select></label>
         </div>` : ""}`,
    );
    // Redrawing in place leaves what the user last set on these; the draft is what counts.
    const failing = /** @type {HTMLInputElement | null} */ (document.getElementById("failingOk"));
    if (failing) failing.checked = draft.failingOk;
    const tier = /** @type {HTMLSelectElement | null} */ (document.getElementById("startTier"));
    if (tier) tier.value = draft.startTier;
  }

  // ---------- input ----------
  function submit() {
    if (!state) return;
    const turns = state.turns || [];
    if (isActive(turns[turns.length - 1])) return vscode.postMessage({ type: "stop" });
    const task = input.value.trim();
    if (task.length === 0) return;
    vscode.postMessage({ type: "run", task, mode: draft.mode, failingOk: draft.mode === "change" && draft.failingOk, startTier: draft.mode === "change" ? draft.startTier : "" });
    input.value = "";
    draft.text = "";
    draft.failingOk = false; // A one-off choice: the next task should start from the safe default.
    saveDraft();
    autosize();
    const body = el("body");
    body.scrollTop = body.scrollHeight;
  }

  el("composer").addEventListener("submit", (e) => { e.preventDefault(); submit(); });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); }
  });
  input.addEventListener("input", () => { draft.text = input.value; saveDraft(); autosize(); /** @type {HTMLButtonElement} */ (el("send")).disabled = state && isActive((state.turns || [])[state.turns.length - 1]) ? false : input.value.trim().length === 0; });

  document.addEventListener("change", (e) => {
    const t = /** @type {HTMLInputElement} */ (e.target);
    if (t.id === "failingOk") draft.failingOk = t.checked;
    if (t.id === "startTier") draft.startTier = t.value;
    saveDraft();
    render();
  });

  document.addEventListener("click", (e) => {
    const target = /** @type {HTMLElement} */ (e.target).closest("[data-act],[data-mode]");
    if (!target || target.getAttribute("aria-disabled") === "true") return;
    const mode = target.getAttribute("data-mode");
    if (mode) { draft.mode = mode; saveDraft(); render(); input.focus(); return; }
    const run = target.getAttribute("data-run");
    switch (target.getAttribute("data-act")) {
      case "new": return vscode.postMessage({ type: "newConversation" });
      case "refresh": return vscode.postMessage({ type: "refresh" });
      case "models": draft.showModels = !draft.showModels; saveDraft(); render(); if (draft.showModels) el("body").scrollTop = 0; return;
      case "options": draft.showOptions = !(draft.showOptions || draft.failingOk || draft.startTier); if (!draft.showOptions) { draft.failingOk = false; draft.startTier = ""; } saveDraft(); render(); return;
      case "check": return vscode.postMessage({ type: "checkProject" });
      case "allowfree": return vscode.postMessage({ type: "allowFree" });
      case "settings": return vscode.postMessage({ type: "openSettings" });
      case "register": return vscode.postMessage({ type: "register", allowFree: /** @type {HTMLInputElement} */ (el("allowFree")).checked });
      case "view": return vscode.postMessage({ type: "view", runId: run, file: target.getAttribute("data-file") || undefined });
      case "apply": return vscode.postMessage({ type: "apply", runId: run });
      case "discard": return vscode.postMessage({ type: "discard", runId: run });
      case "restore": return vscode.postMessage({ type: "restore", runId: run });
      case "dismiss": return vscode.postMessage({ type: "dismissProblem" });
      case "undo": return vscode.postMessage({ type: "undo", runId: run });
      case "pr": return vscode.postMessage({ type: "pr", runId: run });
      case "open": return vscode.postMessage({ type: "openUrl", url: target.getAttribute("data-url") });
      case "login": return vscode.postMessage({ type: "login" });
      case "install": return vscode.postMessage({ type: "installOpencode" });
      case "mention": return vscode.postMessage({ type: "mention" });
      case "doplan": return vscode.postMessage({ type: "run", task: "Carry out the plan you proposed above.", mode: "change", failingOk: false, startTier: "" });
      case "suggest": {
        const pick = SUGGESTIONS[Number(target.getAttribute("data-i"))];
        if (!pick) return;
        draft.mode = pick.mode;
        draft.text = input.value = pick.text;
        saveDraft();
        render();
        autosize();
        input.focus();
      }
    }
  });

  window.addEventListener("message", (e) => {
    const m = e.data;
    if (m.type === "state") { state = m.state; render(); }
    if (m.type === "focusInput") input.focus();
    if (m.type === "insert") {
      // Placed where the cursor is, so a file can be named mid-sentence.
      const at = input.selectionStart ?? input.value.length;
      input.value = input.value.slice(0, at) + m.text + input.value.slice(input.selectionEnd ?? at);
      input.selectionStart = input.selectionEnd = at + m.text.length;
      draft.text = input.value;
      saveDraft();
      autosize();
      render();
      input.focus();
    }
  });

  autosize();
  vscode.postMessage({ type: "ready" });
})();
