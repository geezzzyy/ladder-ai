/*
 * Ladder AI's web app. It draws what `ladder serve` tells it and reports what
 * was tapped; the conversation, the projects and the work all stay on the
 * machine running ladder. Nothing but the last project opened is kept in
 * this browser, so a shared phone holds no one's work.
 *
 * Built for phones on slow connections: no libraries, nothing fetched from
 * other sites, and a task keeps running while the page is closed.
 *
 * Every value from outside is escaped before it reaches innerHTML: file
 * names, messages and model replies are untrusted text.
 */
(function () {
  "use strict";
  const app = document.getElementById("app");
  const dlg = document.getElementById("dlg");
  const $ = (id) => document.getElementById(id);
  const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const icon = (n) => `<svg class="i" aria-hidden="true"><use href="#i-${n}"/></svg>`;
  const local = (amount, code) => {
    try { return new Intl.NumberFormat(undefined, { style: "currency", currency: code, maximumFractionDigits: amount < 10 ? 2 : 0 }).format(amount); }
    catch (e) { return `${Math.round(amount)} ${code}`; }
  };
  /**
   * An amount in the units the person is charged in: kobo in Nigeria, hundredths of a cent elsewhere.
   * Someone charged in dollars also sees roughly what that is in their own money; it is the dollars they pay.
   */
  const naira = (kobo, short) => {
    const me = s.me || {};
    if (me.currency !== "USD") return "₦" + (Math.ceil(kobo) / 100).toLocaleString("en-NG", { maximumFractionDigits: 2 });
    const usd = kobo / me.unitsPerMajor;
    const text = "$" + (usd > 0 && usd < 0.1 ? usd.toFixed(3) : usd.toFixed(2));
    return me.show && usd > 0 && !short ? `${text} (about ${local(usd * me.show.perMajor, me.show.code)})` : text;
  };
  /** What something cost. Where people have accounts they are charged in naira, so that is what they are shown. */
  const usd = (v) => (v === 0 ? "free" : s.me ? naira(v * s.me.koboPerUsd) : "$" + v.toFixed(v < 0.1 ? 3 : 2));
  const duration = (sec) => (sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m ${sec % 60}s`);
  const md = (text) => window.ladderMarkdown(text);
  /** Only a convenience, and browsers may refuse it (private windows, strict settings): never relied on. */
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* Not remembered; nothing else changes. */ } },
  };

  /** "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free" becomes "Nemotron 3 Ultra". */
  function label(id) {
    const last = id.split("/").pop().replace(/:free$|-free$/, "").replace(/-\d{4}$/, "");
    return last.split("-").filter((w) => !/^a?\d+b$/i.test(w)).map((w) => (/^v?\d/.test(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1))).join(" ");
  }

  const s = { paired: null, projects: [], project: "", status: null, turns: [], working: false, busy: false, side: "chat", tab: "preview", device: "phone", versions: null, preview: "", previewN: 0, mode: "run", photo: false, menu: false, problem: "", offline: false, pairError: "", told: "", creating: false, newError: "", rmError: "", hosted: false, me: null, codeFor: "", notice: "", links: {}, places: null, sites: "", site: undefined, canPublish: false, chat: false, out: null, running: false, files: null, file: "", fileText: null, fileWhy: "", attached: [], firstPhoto: null, photoNew: null, adding: false };
  /** The general conversation: filed like a project on the server, but nothing is built in it. */
  const CHAT = "_chat";
  const inChat = () => s.project === CHAT;
  const proj = () => (inChat() ? { name: CHAT, title: "Chat", chat: true } : s.projects.find((p) => p.name === s.project) || {});
  async function loadProjects() {
    const r = await call("GET", "/api/projects");
    s.projects = r.projects;
    s.chat = !!r.chat;
  }
  const canPicture = () => !!(proj().preview && proj().managed);
  /** What the side beside the conversation can show for this project, first one first. */
  const tabsOf = (p) => [...(p.preview ? [["preview", "Preview"]] : []), ...(p.program ? [["run", "Run"]] : []), ...(p.managed ? [["code", "Code"], ["versions", "Versions"]] : [])];

  async function call(method, path, body) {
    const res = await fetch(path, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined, credentials: "same-origin" });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && path !== "/api/pair" && path !== "/api/signin/finish") { s.paired = false; render(); }
    if (!res.ok) throw new Error(data.error || `The server answered ${res.status}.`);
    return data;
  }
  const q = (extra) => `project=${encodeURIComponent(s.project)}${extra || ""}`;
  const fail = (err) => { s.problem = err.message; render(); };

  // ---------- a person's own photos ----------
  // One chooser for the whole app, outside anything that is redrawn.
  const picker = Object.assign(document.createElement("input"), { type: "file", accept: "image/*", hidden: true });
  document.body.append(picker);
  const PHOTO_BYTES = 560 * 1024;

  /**
   * A photo straight from a phone is several megabytes, and every visitor to the page would pay to
   * fetch it. So it is made smaller here, before it is sent. Redrawing it also leaves behind what
   * the camera wrote into the file: where and when it was taken.
   */
  async function shrink(file) {
    let img;
    try { img = await createImageBitmap(file); }
    catch (err) { throw new Error("That file could not be opened as a picture."); }
    const draw = (side) => {
      const k = Math.min(1, side / Math.max(img.width, img.height));
      const c = Object.assign(document.createElement("canvas"), { width: Math.max(1, Math.round(img.width * k)), height: Math.max(1, Math.round(img.height * k)) });
      const g = c.getContext("2d");
      // A see-through background would come out black in a JPEG.
      g.fillStyle = "#fff";
      g.fillRect(0, 0, c.width, c.height);
      g.drawImage(img, 0, 0, c.width, c.height);
      return c;
    };
    let side = 1600;
    let quality = 0.82;
    for (let n = 0; n < 5; n++) {
      const blob = await new Promise((done) => draw(side).toBlob(done, "image/jpeg", quality));
      if (blob && blob.size <= PHOTO_BYTES) return { blob, small: draw(240).toDataURL("image/jpeg", 0.7) };
      side = Math.round(side * 0.8);
      quality -= 0.06;
    }
    throw new Error("That picture could not be made small enough to use.");
  }
  /** A guess at what a photo shows from its file name; a camera's own name (IMG_2041) says nothing. */
  const guessShows = (name) => { const base = name.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").trim(); return /^(img|dsc|pxl|image|photo|screenshot|whatsapp)?[\s\d()]*$/i.test(base) || /\d{6,}/.test(base) ? "" : base.slice(0, 120); };

  async function addPhoto(project, blob, shows) {
    const res = await fetch(`/api/add-photo?project=${encodeURIComponent(project)}&shows=${encodeURIComponent(shows)}`, { method: "POST", headers: { "Content-Type": "image/jpeg" }, body: blob, credentials: "same-origin" });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `The server answered ${res.status}.`);
    return data;
  }
  const photoFields = (ph) => `<div class="photo"><img src="${ph.small}" alt=""><label>What does the photo show?<input type="text" id="ph-shows" maxlength="120" required autocomplete="off" placeholder="A plate of jollof rice with chicken" value="${esc(ph.shows)}"></label></div>`;
  function photoForm() {
    return `<form class="start" id="add-photo">${photoFields(s.photoNew)}
      <p class="soft">It is saved in your project, made smaller so your page stays quick to open. Only add photos you have the right to use.</p>
      ${s.newError ? `<p class="error" role="alert">${esc(s.newError)}</p>` : ""}
      <button class="btn main" type="submit" ${s.adding ? "disabled" : ""}>${s.adding ? "Adding…" : "Add to my project"}</button></form>`;
  }
  picker.addEventListener("change", async () => {
    const file = picker.files && picker.files[0];
    picker.value = "";
    if (!file) return;
    const starting = !!$("new-project");
    try {
      const made = await shrink(file);
      const ph = Object.assign(made, { shows: guessShows(file.name) });
      if (starting) { s.firstPhoto = ph; drawNew(); $("ph-shows").focus(); }
      else { Object.assign(s, { photoNew: ph, newError: "", adding: false }); show("Add your photo", photoForm()); $("ph-shows").focus(); }
    } catch (err) {
      if (starting) { s.newError = err.message; drawNew(); } else fail(err);
    }
  });

  // ---------- keeping up with the server ----------
  let timer = 0;
  let wait = 1000;
  async function sync() {
    clearTimeout(timer);
    if (!s.project || !s.paired) return;
    const asked = s.project;
    const was = s.working;
    try {
      const feed = await call("GET", `/api/feed?${q()}`);
      if (asked !== s.project) return; // Another project was opened while this was on its way.
      Object.assign(s, { turns: feed.turns, working: feed.working, busy: feed.busy, offline: false });
      wait = 1000;
      if (was && !feed.working) settledNow();
    } catch (err) {
      if (!s.paired) return;
      s.offline = true;
      wait = Math.min(wait * 2, 8000); // The task carries on at the other end; keep asking.
    }
    render();
    if (s.working || s.offline) timer = setTimeout(sync, wait);
  }

  /** Something may have changed the project: show it as it now is. */
  function settledNow() {
    s.previewN += 1;
    s.told = "";
    if (s.tab === "versions") loadVersions();
    s.files = null;
    if (s.tab === "code") loadFiles();
    call("GET", `/api/status?${q()}`).then((st) => { s.status = st; render(); }).catch(() => undefined);
    if (s.hosted) whoAmI().then(render).catch(() => undefined);
  }

  async function loadVersions() {
    try { s.versions = (await call("GET", `/api/versions?${q()}`)).versions; } catch (err) { s.versions = []; s.problem = err.message; }
    render();
  }

  /** The saved files, and the text of the one being read. */
  async function loadFiles() {
    const asked = s.project;
    try {
      const r = await call("GET", `/api/files?${q()}`);
      if (asked !== s.project) return;
      s.files = r.files;
      const p = proj();
      if (!s.files.some((f) => f.path === s.file)) s.file = (s.files.find((f) => f.path === (p.entry || "index.html")) || s.files[0] || {}).path || "";
      await loadFile(s.file);
    } catch (err) { s.files = []; s.problem = err.message; render(); }
  }
  async function loadFile(path) {
    const asked = s.project;
    Object.assign(s, { file: path, fileText: null, fileWhy: "" });
    render();
    if (!path) return;
    try {
      const r = await call("GET", `/api/file?${q(`&path=${encodeURIComponent(path)}`)}`);
      if (asked !== s.project || s.file !== path) return;
      if (r.text === null) s.fileWhy = r.why; else s.fileText = r.text;
    } catch (err) { s.fileWhy = err.message; }
    render();
  }
  function showTab(tab) {
    s.tab = tab;
    if (tab === "versions") { s.versions = null; loadVersions(); }
    if (tab === "code" && !s.files) loadFiles();
  }

  async function openProject(name) {
    clearTimeout(timer);
    Object.assign(s, { project: name, status: null, turns: [], working: false, versions: null, preview: "", told: "", problem: "", mode: "run", menu: false, attached: [], tab: "preview", out: null, running: false, files: null, file: "", fileText: null, fileWhy: "" });
    s.tab = (tabsOf(proj())[0] || ["preview"])[0];
    store.set("ladder:project", name);
    render();
    if (!name) return;
    if (proj().preview) call("GET", `/api/preview?${q()}`).then((r) => { if (s.project === name) { s.preview = r.path; render(); } }).catch(fail);
    call("GET", `/api/status?${q()}`).then((st) => { if (s.project === name) { s.status = st; render(); } }).catch(fail);
    await sync();
    const feed = $("feed");
    if (feed) feed.scrollTop = feed.scrollHeight;
  }

  /** Whether this device is signed in and, where people have accounts, what they have left to spend. */
  async function whoAmI() {
    const me = await call("GET", "/api/me");
    Object.assign(s, { paired: me.paired, hosted: !!me.accounts, me: me.accounts && me.paired ? me : null, links: me.links || {}, sites: me.sites || "" });
  }

  /** Paystack sends the person back with the payment's reference in the address. The server checks it with Paystack; this only asks. */
  async function backFromPaying() {
    const ref = new URLSearchParams(window.location.search).get("reference");
    if (!ref) return;
    window.history.replaceState(null, "", window.location.pathname);
    try {
      const paid = await call("POST", "/api/topup/check", { reference: ref });
      s.problem = paid.added ? "" : "That payment did not go through, so nothing was added.";
      if (paid.added) { s.notice = `${naira(paid.kobo)} was added. Thank you.`; await whoAmI(); }
    } catch (err) { s.problem = err.message; }
  }

  async function start() {
    try {
      await whoAmI();
      if (s.paired && s.me && s.me.country === null) { s.places = (await call("GET", "/api/places")).places; render(); return; }
      if (s.paired) await backFromPaying();
      if (s.paired) {
        await loadProjects();
        const kept = store.get("ladder:project");
        await openProject((kept === CHAT && s.chat) || s.projects.some((p) => p.name === kept) ? kept : (s.projects[0] || {}).name || "");
      }
    } catch (err) { s.problem = err.message; }
    render();
  }

  // ---------- pieces ----------
  const SUGGEST = {
    page: ["A page for my food business, with a menu, prices in naira and a WhatsApp order button", "A page about me for job applications: my skills, my projects and how to reach me", "A study timer: 25 minutes of work, 5 minutes of rest, and a count for today"],
    chat: ["Explain how the internet works, as if I were twelve", "Help me write a short message asking a customer to pay an overdue invoice", "Give me a four-week plan to learn Python from nothing", "What is the difference between a loop and a function? Show a small example"],
    program: ["A tip calculator: it reads the bill and the tip percent, then prints the tip and the total", "Read a list of marks, one on each line, and print the average, the highest and the lowest", "A quiz with five questions about my country that reads the answers and prints the score"],
    code: ["Give me a tour of this project: the main parts and how they fit together", "Find a small function that has no tests and add tests for it"],
  };

  function navHtml() {
    const l = s.status && s.status.lineup;
    return `<div class="nav"><div class="top"><span class="mark">${icon("ladder")}</span>Ladder AI</div>
      <button class="row" data-act="new">${icon("plus")}<span>New project</span></button>
      ${s.chat ? `<button class="row" data-act="open" data-p="${CHAT}" aria-current="${inChat()}">${icon("ask")}<span>Chat<small>Ask anything</small></span></button>` : ""}
      ${s.projects.length ? "<h2>Projects</h2>" : ""}
      ${s.projects.map((p) => `<button class="row" data-act="open" data-p="${esc(p.name)}" aria-current="${p.name === s.project}"><span>${esc(p.title || p.name)}</span></button>`).join("")}
      <div class="foot">
        ${inChat() ? (s.turns.length ? '<button class="row" data-act="newchat"><span>Start a new chat<small>Forgets this conversation</small></span></button>' : "") : s.project ? '<button class="row" data-act="project"><span>This project<small>' + (s.sites ? "Publish, download, rename or remove it" : "Download, rename or remove it") + "</small></span></button>" : ""}
        <button class="row" data-act="models"><span>Models and spending<small>${s.me ? `${naira(s.me.freeKobo + s.me.balanceKobo, true)} left to use` : l ? `${l.ready} of ${l.total} models ready` : "Checking…"}</small></span></button>
        <button class="row" data-act="signout"><span>${s.me ? `Sign out<small>${esc(s.me.email)}</small>` : "Sign out of this device"}</span></button>
      </div></div>`;
  }

  const sides = () => `<div class="seg phone-only" role="group" aria-label="Show">${[["chat", "", "Chat"], ...tabsOf(proj()).map((t) => ["look", t[0], t[1]])].map((x) => `<button data-act="side" data-s="${x[0]}" data-t="${x[1]}" aria-pressed="${s.side === x[0] && (x[0] === "chat" || s.tab === x[1])}">${x[2]}</button>`).join("")}</div>`;

  function startForm() {
    return `<form class="start" id="new-project">
      <label>What is it called?<input type="text" id="np-title" maxlength="80" required autocomplete="off" placeholder="Mama's Kitchen"></label>
      <fieldset class="kinds"><legend>What is it?</legend>${[["page", "A web page", "A site or a small app you can share"], ["python", "A Python program", "Runs here and prints its results"], ["node", "A JavaScript program", "Runs here and prints its results"]].map((k, i) => `<label><input type="radio" name="np-kind" id="np-kind-${k[0]}" value="${k[0]}" ${i === 0 ? "checked" : ""}><span>${k[1]}<small>${k[2]}</small></span></label>`).join("")}</fieldset>
      <label>What should it do?<textarea class="field" id="np-idea" rows="4" placeholder="A page for my food business, with a menu, prices and a WhatsApp button. Use the photo attached."></textarea></label>
      <div class="for-page" id="np-photo">${s.firstPhoto ? `${photoFields(s.firstPhoto)}<button type="button" class="btn quiet" data-act="unattach-first">Remove the photo</button>` : `<button type="button" class="btn" data-act="attach">${icon("pic")} Attach a photo of your own</button>`}</div>
      <label class="check"><input type="checkbox" id="np-free" checked><span>Use free models<small>They cost nothing, but the companies running them may keep what you write and learn from it. Untick this for anything private.</small></span></label>
      ${s.newError ? `<p class="error" role="alert">${esc(s.newError)}</p>` : ""}
      <button class="btn main" type="submit" ${s.creating ? "disabled" : ""}>${s.creating ? "Starting…" : "Start building"}</button>
    </form>`;
  }

  function resultHtml(t, last) {
    const r = t.result;
    const page = proj().preview;
    const run = esc(r.runId);
    const caution = (r.alteredTests || []).length || (r.alteredCheckConfig || []).length
      ? `<p class="caution"><strong>Check this one carefully.</strong> It changed existing tests or the checks themselves: ${[...r.alteredTests, ...r.alteredCheckConfig].map(esc).join(", ")}</p>` : "";
    const files = `<ul class="files">${r.files.map((f) => `<li><span>${esc(f.path)}</span><span><span class="plus">+${f.added}</span> <span class="minus">−${f.removed}</span></span></li>`).join("")}</ul>`;
    if (r.state === "waiting") {
      return `${caution}<div class="card">${files}<div class="acts"><button class="btn main" data-act="apply" data-run="${run}">${page ? "Keep it" : "Apply"}</button><button class="btn" data-act="diff" data-run="${run}">View changes</button><button class="btn quiet" data-act="discard" data-run="${run}">Discard</button></div></div>`;
    }
    if (r.state === "gone") return `<p class="soft">${proj().managed ? "This change was undone." : "No longer waiting: it was discarded, or a newer change replaced it."}</p>`;
    if (!proj().managed) return `<div class="card">${files}<p class="soft">Applied to your project. The changes are uncommitted.${last ? ` <button class="btn quiet" data-act="undo" data-run="${run}">Undo</button>` : ""}</p></div>`;
    const blanks = last && (r.blanks || []).length
      ? `<form class="card blank" id="blanks"><p>Only you know these. Fill in what you can and I will add them.</p>${r.blanks.map((b, i) => `<label>${esc(b)}<input type="text" id="blank-${i}" data-name="${esc(b)}" autocomplete="off"></label>`).join("")}<button class="btn main">Add to my page</button></form>` : "";
    return `<div class="card ver">${r.hasPicture ? `<span class="shot"><img src="/api/picture?${esc(q(`&run=${run}`))}" alt="" loading="lazy"></span>` : ""}<div><b>Saved as a new version</b><small>${duration(t.seconds)}</small></div>${last ? `<button class="btn" data-act="undo" data-run="${run}">Undo</button>` : ""}</div>${blanks}`;
  }

  function picturesHtml(t, i) {
    const p = t.pictures;
    const cells = Array.from({ length: p.count }, (_, k) => k + 1).map((n) => `<button data-act="pick" data-turn="${i}" data-n="${n}" aria-label="Picture ${n}${p.used[n] ? ", in your project" : ": use this one"}" ${p.used[n] ? "disabled" : ""}><img src="/api/option?${esc(q(`&id=${encodeURIComponent(p.id)}&n=${n}`))}" alt=""></button>`).join("");
    const used = Object.keys(p.used).map((n) => `<div class="card ver"><div><b>Saved in your project</b><small>${esc(p.used[n])}</small></div><button class="btn" data-act="place" data-turn="${i}" data-n="${n}">Put it on the page</button></div>`).join("");
    return `<div class="pics">${cells}</div>${used}`;
  }

  function turnHtml(t, i, all) {
    const last = i === all.length - 1;
    const kind = inChat() ? "" : { ask: "Question", plan: "Plan", picture: t.own ? "Your photo" : t.photo ? "Photo" : "Drawing" }[t.mode];
    const sent = (t.attached || []).map((a) => `<small>With ${esc(a)}</small>`).join("");
    let body;
    if (t.status === "working") {
      const slow = t.mode === "run" && proj().preview ? '<p class="soft">A new page takes two to five minutes. You can close this and come back.</p>' : "";
      body = `<p class="work"><i></i><span>${esc(t.stage || "Working")}</span><span class="soft" id="elapsed"></span></p>${slow}`;
    } else {
      body = `<div class="text${t.status === "error" ? " error" : ""}">${t.status === "done" ? md(t.text) : `<p>${esc(t.text)}</p>`}</div>`;
      if (t.result && t.status === "done") body += resultHtml(t, last);
      if (t.pictures) body += picturesHtml(t, i);
      if (t.mode === "plan" && t.status === "done" && last) body += '<button class="btn main" data-act="doplan">Carry out this plan</button>';
      const tries = t.tries.map((x) => `<li>${esc(label(x.model))}: ${esc({ passed: "worked", answered: "answered", failed: "did not pass the checks", error: "the provider failed", timeout: "ran out of time", no_changes: "changed nothing", quota: "free allowance used up", over_budget: "stopped at the budget", interrupted: "stopped" }[x.outcome] || x.outcome)}, ${duration(x.seconds)}</li>`).join("");
      const diff = t.result && t.result.state !== "waiting" && t.result.state !== "gone" ? `<button class="btn quiet" data-act="diff" data-run="${esc(t.result.runId)}">See what changed in the code</button>` : "";
      if (tries || diff) body += `<details><summary>${duration(t.seconds)} · ${usd(t.spentUsd)}</summary><ul>${tries}</ul>${t.notes.map((n) => `<p>${esc(n)}</p>`).join("")}${diff}</details>`;
    }
    return `<div class="you">${kind ? `<small>${kind}</small>` : ""}${esc(t.task)}${sent}</div><div class="me">${body}</div>`;
  }

  function feedHtml() {
    const top = (s.problem ? `<p class="banner error" role="alert">${esc(s.problem)} <button class="btn quiet" data-act="dismiss">Dismiss</button></p>` : "") + (s.notice ? `<p class="banner" role="status">${esc(s.notice)} <button class="btn quiet" data-act="dismiss">Dismiss</button></p>` : "") + (s.offline ? '<p class="banner">Connection lost. Your work is safe and still running; reconnecting…</p>' : "");
    if (inChat()) {
      if (s.turns.length === 0) return `${top}<div class="welcome"><h2>What can I help with?</h2><p class="soft">Questions, explanations, writing, study help, ideas. To build a website, start a project instead.</p><div class="ideas">${SUGGEST.chat.map((x) => `<button class="btn" data-act="idea">${esc(x)}</button>`).join("")}</div></div>`;
      const last = s.turns[s.turns.length - 1];
      return top + s.turns.map(turnHtml).join("") + (last.status === "done" ? '<p class="after"><button class="btn quiet" data-act="toproject">Build this as a project…</button></p>' : "");
    }
    if (s.projects.length === 0) return `${top}<div class="welcome"><h2>What do you want to build?</h2>${startForm()}</div>`;
    if (s.turns.length > 0) return top + s.turns.map(turnHtml).join("");
    const l = s.status && s.status.lineup;
    const none = l && l.ready === 0 ? '<p class="banner">No model can run on this project yet. Open “Models and spending” to see why.</p>' : "";
    return `${top}<div class="welcome"><h2>${proj().preview ? "What should we build?" : proj().program ? "What should it do?" : "What needs doing?"}</h2>${none}<div class="ideas">${SUGGEST[proj().preview ? "page" : proj().program ? "program" : "code"].map((x) => `<button class="btn" data-act="idea">${esc(x)}</button>`).join("")}</div></div>`;
  }

  function menuHtml() {
    const st = s.status;
    const noPhoto = !st ? "…" : !st.keySet ? "needs an OpenRouter account" : typeof st.creditUsd === "number" && st.creditUsd < st.photosUsd ? "needs OpenRouter credit" : "";
    const item = (mode, photo, ic, text, small, off) => `<button type="button" class="row" role="menuitem" data-act="mode" data-m="${mode}" data-photo="${photo}" ${off ? "disabled" : ""}>${icon(ic)}<span>${text}<small>${small}</small></span></button>`;
    return (canPicture() ? `<button type="button" class="row" role="menuitem" data-act="attach">${icon("pic")}<span>Add your own photo<small>From this ${matchMedia("(pointer: coarse)").matches ? "phone" : "computer"}</small></span></button>` + item("picture", "", "pen", "Make a drawing", "A logo, an icon or an illustration", false) + item("picture", "1", "pic", "Make a photo", noPhoto || `About ${usd(st.photosUsd)} for three`, !!noPhoto) : "")
      + (proj().preview ? "" : item("plan", "", "list", "Plan it first", "See how it would be done; changes nothing", false))
      + item("ask", "", "ask", "Ask a question", "Changes nothing", false);
  }

  function lookHtml() {
    if (s.tab === "versions") {
      if (!s.versions) return '<p class="soft">Loading…</p>';
      const when = (at) => new Date(at).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
      return `<ul class="list">${s.versions.map((v, i) => `<li><div>${esc(v.title)}<small>${i === 0 ? "This is your project now" : esc(when(v.at))}</small></div>${i === 0 ? "" : `<button class="btn" data-act="back" data-v="${esc(v.id)}" ${s.working ? "disabled" : ""}>Go back to this</button>`}</li>`).join("")}</ul>`;
    }
    if (s.tab === "run") {
      const o = s.out;
      const shown = s.running ? '<p class="soft">Running…</p>' : !o ? `<p class="soft">Press Run to start ${esc(proj().entry || "your program")} and see what it prints. It runs the version that was last saved.</p>`
        : `<pre class="out" tabindex="0">${o.output ? esc(o.output) : '<span class="soft">It printed nothing.</span>'}</pre><p class="${o.ok ? "soft" : "error"}">${esc(o.ended || `Finished in ${o.seconds} s.`)}</p>${o.ok ? "" : '<button class="btn" data-act="fixrun">Ask for a fix</button>'}`;
      return `<div class="pane"><form id="runform"><label for="run-input">What to type in, if it asks for anything<small>One answer on each line. It is all given to the program at the start.</small></label><textarea class="field" id="run-input" rows="3"></textarea><button class="btn main" type="submit" ${s.running ? "disabled" : ""}>Run</button></form><div class="result" aria-live="polite">${shown}</div></div>`;
    }
    if (s.tab === "code") {
      if (!s.files) return '<p class="soft">Loading…</p>';
      if (s.files.length === 0) return '<p class="soft">Nothing has been saved yet.</p>';
      return `<div class="pane"><label class="sr" for="file-pick">File</label><select class="field" id="file-pick">${s.files.map((f) => `<option value="${esc(f.path)}" ${f.path === s.file ? "selected" : ""}>${esc(f.path)}</option>`).join("")}</select>${s.fileWhy ? `<p class="soft">${esc(s.fileWhy)}</p>` : s.fileText === null ? '<p class="soft">Loading…</p>' : `<pre class="out code" tabindex="0">${esc(s.fileText) || " "}</pre>`}</div>`;
    }
    return `<div class="frame ${s.device}"><iframe id="preview" title="Your project, working" sandbox="allow-scripts allow-forms allow-modals"></iframe></div>`;
  }

  // ---------- drawing ----------
  /** What each part of the page was last drawn with, so that nothing is redrawn (or reloaded) without cause. */
  const drawn = new Map();
  function redraw(id, html) {
    if (drawn.get(id) === html) return false;
    const el = $(id);
    const filled = [...el.querySelectorAll("input[id],textarea[id]")].map((f) => ({ id: f.id, value: f.value, checked: f.checked }));
    const focus = document.activeElement && el.contains(document.activeElement) ? document.activeElement.id : "";
    el.innerHTML = html;
    drawn.set(id, html);
    for (const f of filled) { const now = $(f.id); if (now) { now.value = f.value; now.checked = f.checked; } }
    if (focus && $(focus)) $(focus).focus();
    return true;
  }

  let shell = false;
  function render() {
    if (s.paired === null) { app.innerHTML = '<p class="pad soft">Connecting…</p>'; shell = false; return; }
    if (!s.paired) {
      shell = false;
      drawn.clear();
      if (dlg.open) dlg.close();
      if (s.hosted) {
        app.innerHTML = s.codeFor
          ? `<div class="pair"><form id="signin-code"><span class="mark">${icon("ladder")}</span><h1>Check your email</h1>
            <p class="soft">We sent a 6-digit code to ${esc(s.codeFor)}. It works for 10 minutes.</p>
            <label class="sr" for="code">Code</label><input type="text" id="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" required>
            ${s.pairError ? `<p class="error" role="alert">${esc(s.pairError)}</p>` : ""}
            <button class="btn main" type="submit">Sign in</button><button class="btn" type="button" data-act="other-email">Use a different address</button></form></div>`
          : `<div class="pair"><form id="signin"><span class="mark">${icon("ladder")}</span><h1>Sign in to Ladder AI</h1>
            <p class="soft">Enter your email address and we will send you a code. There is no password to remember.</p>
            <label class="sr" for="email">Email address</label><input type="email" id="email" autocomplete="email" placeholder="you@example.com" maxlength="254" required>
            ${s.pairError ? `<p class="error" role="alert">${esc(s.pairError)}</p>` : ""}
            <button class="btn main" type="submit">Send code</button>${agreeHtml()}</form></div>`;
        const first = $("code") || $("email");
        if (first) first.focus();
        return;
      }
      app.innerHTML = `<div class="pair"><form id="pair"><span class="mark">${icon("ladder")}</span><h1>Connect this device</h1>
        <p class="soft">On the computer running Ladder AI, the terminal shows an 8-character code. Type it here.</p>
        <label class="sr" for="code">Code</label><input type="text" id="code" autocomplete="one-time-code" autocapitalize="characters" maxlength="8" required>
        ${s.pairError ? `<p class="error" role="alert">${esc(s.pairError)}</p>` : ""}
        <button class="btn main" type="submit">Connect</button></form></div>`;
      return;
    }
    if (s.me && s.me.country === null && s.places) {
      shell = false;
      drawn.clear();
      app.innerHTML = `<div class="pair">${placeForm()}</div>`;
      return;
    }
    if (!shell) {
      app.innerHTML = `<div class="app" id="shell"><aside class="rail" id="rail"></aside>
        <section class="chat"><header class="head"><button class="icon narrow" data-act="projects" aria-label="Projects and settings">${icon("menu")}</button><h1 id="title"></h1><span id="sides-a"></span></header>
          <div class="feed" id="feed"></div><div class="sr" id="status" role="status"></div>
          <form class="box" id="composer"><div id="chip"></div><label class="sr" for="input">Message</label><textarea id="input" rows="1"></textarea>
            <div class="bar"><button type="button" class="icon" id="plus" data-act="menu" aria-label="Pictures, questions and more" aria-haspopup="menu">${icon("plus")}</button><div class="menu" id="menu" role="menu" hidden></div><button class="icon send" id="send" type="submit"></button></div></form>
          <p class="fine" id="fine"></p></section>
        <section class="look" id="look"><header class="head"><span id="sides-b"></span><div class="seg desk-only" id="tabs"></div><span class="grow"></span><span id="tools"></span></header>
          <div class="told" id="told" hidden></div><div class="stage" id="stage"></div></section></div>`;
      shell = true;
      drawn.clear();
    }
    const p = proj();
    const look = !!p.preview || !!p.program;
    if (look && !tabsOf(p).some((t) => t[0] === s.tab)) s.tab = tabsOf(p)[0][0];
    const el = $("shell");
    el.dataset.look = look ? "yes" : "no";
    el.dataset.side = look ? s.side : "chat";
    redraw("rail", navHtml());
    $("title").textContent = proj().title || s.project || "Ladder AI";
    redraw("sides-a", look ? sides() : "");
    redraw("sides-b", sides());

    const feed = $("feed");
    const pinned = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 80;
    if (redraw("feed", feedHtml()) && pinned) feed.scrollTop = feed.scrollHeight;
    const lastTurn = s.turns[s.turns.length - 1];
    if ($("elapsed") && lastTurn) $("elapsed").textContent = duration(Math.max(0, Math.round((Date.now() - Date.parse(lastTurn.at)) / 1000)));
    // Told to a screen reader when the stage changes, not on every tick.
    const say = !lastTurn ? "" : lastTurn.status === "working" ? lastTurn.stage : lastTurn.status === "done" ? "Done." : lastTurn.text;
    if ($("status").textContent !== say) $("status").textContent = say;

    const chat = inChat();
    $("composer").hidden = $("fine").hidden = s.projects.length === 0 && !chat;
    if (chat) { s.mode = "run"; s.menu = false; }
    $("plus").hidden = chat;
    if (s.mode === "picture" && !canPicture()) s.mode = "run";
    const chip = { ask: "Question", plan: "Plan", picture: s.photo ? "Photo" : "Drawing" }[s.mode];
    if (chat) s.attached = [];
    const held = s.mode === "run" ? s.attached.map((a, i) => `<span class="chip">${icon("pic")}${esc(a.shows || a.path)}<button type="button" class="icon" data-act="unattach" data-i="${i}" aria-label="Do not send this photo with the message">${icon("x")}</button></span>`).join("") : "";
    redraw("chip", (chip ? `<span class="chip">${chip}<button type="button" class="icon" data-act="mode" data-m="run" aria-label="Back to making changes">${icon("x")}</button></span>` : "") + held);
    $("input").placeholder = { ask: "Ask about your project", plan: "Describe the task to plan", picture: "Describe the picture" }[s.mode] || (chat ? (s.turns.length ? "Reply" : "Ask anything") : s.turns.length ? "Ask for a change" : "Describe what you want");
    $("menu").hidden = !s.menu;
    $("plus").setAttribute("aria-expanded", String(s.menu));
    if (s.menu) redraw("menu", menuHtml());
    const send = $("send");
    send.innerHTML = s.working ? icon("stop") : icon("up");
    send.setAttribute("aria-label", s.working ? "Stop" : "Send");
    send.disabled = !s.working && (s.busy || $("input").value.trim().length === 0);
    $("fine").textContent = chat ? "Answers can be wrong, and it cannot look things up online. Free models may keep what you write, so leave private details out." : s.busy && !s.working ? "Another project is being worked on. This one can start when it finishes." : p.preview ? "Check names, prices and phone numbers before you share your page." : p.program ? "Each change is checked by running its tests. Run it yourself to see that it does what you meant." : p.verify ? `Checked by ${p.verify.join(", ")} before you see it.` : "";

    if (!look) return;
    redraw("tabs", tabsOf(p).map((x) => `<button data-act="tab" data-t="${x[0]}" aria-pressed="${s.tab === x[0]}">${x[1]}</button>`).join(""));
    redraw("tools", s.tab === "preview" ? `<button class="icon desk-only" data-act="device" aria-label="Show it on a ${s.device === "phone" ? "computer" : "phone"}">${icon(s.device === "phone" ? "desk" : "phone")}</button><button class="icon" data-act="reload" aria-label="Start the preview again">${icon("again")}</button>` : "");
    redraw("stage", lookHtml());
    const frame = $("preview");
    const want = s.preview ? `${s.preview}?v=${s.previewN}` : "";
    if (frame && want && frame.dataset.src !== want) { frame.dataset.src = want; frame.src = want; }
    $("told").hidden = !s.told || s.tab !== "preview";
    redraw("told", s.told ? `<span>The page has a problem: ${esc(s.told)}</span><button class="btn" data-act="fix">Ask for a fix</button>` : "");
  }

  // ---------- dialogs: the browser's own, which hold the keyboard, close on Escape and hand focus back ----------
  function show(title, body, cls) {
    dlg.className = cls || "";
    dlg.innerHTML = cls === "drawer" ? body : `<div class="dlg-head"><h2 id="dlg-title">${esc(title)}</h2><button class="icon" data-act="close" aria-label="Close">${icon("x")}</button></div><div class="dlg-body" id="dlg-body">${body}</div>`;
    if (!dlg.open) dlg.showModal();
  }
  dlg.addEventListener("click", (e) => { if (e.target === dlg) dlg.close(); });

  function modelsHtml() {
    const st = s.status;
    if (!st) return '<p class="soft">Loading…</p>';
    const rows = [];
    let extra = "";
    if (s.me) {
      rows.push(["Free today", naira(s.me.freeKobo), "Renews every day. When it runs out, only the models that cost nothing are used."]);
      rows.push(["Paid for", naira(s.me.balanceKobo), "Used after today's free allowance. It does not run out with time."]);
      const rf = s.me.refund || {};
      if (rf.waitingKobo) rows.push(["Asked to be sent back", naira(rf.waitingKobo), "Waiting for the people who run this service. It cannot be spent meanwhile."]);
      else if (rf.outcome === "refunded") rows.push(["Last refund", naira(rf.sentKobo), "Sent back to the card or account you paid with. It can take a few working days to arrive."]);
      else if (rf.outcome === "declined") rows.push(["Last refund request", "Not sent", `It was returned to your balance${rf.note ? `: ${rf.note}` : "."}`]);
      if (s.me.topUps) extra = `<h3>Add money</h3><p class="soft">${s.me.currency === "USD" ? "You pay in US dollars on Paystack's page, with a card that works for international payments, and come back here. What you buy does not run out with time." : "You pay on Paystack's page, by card, transfer or USSD, and come back here."}</p><div class="amounts">${s.me.topUps.map((k) => `<button class="btn" data-act="topup" data-k="${k}">${naira(k)}</button>`).join("")}</div>`;
    } else if (st.freeQuota) rows.push(["Free requests left today", `${Math.max(0, st.freeQuota.limit - st.freeQuota.used)} of ${st.freeQuota.limit}`, "Resets at midnight UTC."]);
    if (s.me) { /* The service's own account is not this person's business. */ } else if (!st.keySet) rows.push(["OpenRouter", "Not connected", "Only models that need no account can run. To connect, run “ladder login” on the computer running Ladder AI."]);
    else if (typeof st.creditUsd === "number") rows.push(["OpenRouter credit", st.creditUsd > 0 ? `$${st.creditUsd.toFixed(2)}` : "None", st.creditUsd > 0 ? "Paid models draw on this." : "Paid models cannot run until credit is added at openrouter.ai/credits."]);
    if (!s.me) rows.push(["Budget left today", `$${Math.max(0, st.dayBudgetUsd - st.spentTodayUsd).toFixed(2)} of $${st.dayBudgetUsd.toFixed(2)}`, "Your own safety limit."]);
    const WHY = { needs_key: "needs an OpenRouter account", needs_credit: "needs OpenRouter credit", not_allowed: "free models are off for this project", quota: "free allowance used up today", budget: "over today's budget", gone: "no longer offered" };
    const row = (m) => `<li data-k="${m.ready ? "ready" : "blocked"}"><span>${esc(label(m.id))}</span><span>${m.free ? "Free" : m.inputUsdPerM === null ? "" : `about ${usd(m.typicalTaskUsd)} a task`}</span><small>${m.ready ? (m.standby ? "Standing by" : "Ready") : esc(WHY[m.blocker] || "not available")}${m.attempts ? ` · worked ${m.passes} of ${m.attempts} times here` : ""}</small></li>`;
    return `<dl class="today">${rows.map((r) => `<dt>${esc(r[0])}</dt><dd>${esc(r[1])}</dd><small>${esc(r[2])}</small>`).join("")}</dl>
      ${extra}
      ${s.me ? `<p class="own">${s.me.topUps && s.me.balanceKobo > 0 && !(s.me.refund || {}).waitingKobo ? '<button class="btn quiet" data-act="refund">Send my unused balance back…</button>' : ""}${s.me.currency ? '<button class="btn quiet" data-act="country">Change my country…</button>' : ""}<a class="btn quiet" href="/api/export" download>Download everything of mine</a><button class="btn quiet" data-act="leave">Delete my account…</button></p>` : ""}
      <p class="soft">Ladder AI starts with the cheapest model and moves to a stronger one only if the result does not work.</p>
      ${st.lineup ? st.lineup.tiers.map((t) => `<h3>${esc(t.name)}</h3><ul class="models">${t.models.map(row).join("")}</ul>`).join("") : ""}`;
  }

  /** Putting the page on the internet. `s.site` is undefined until the server has said whether it is published. */
  function publishHtml() {
    const site = s.site;
    if (site === undefined) return '<p class="soft">Loading…</p>';
    const wrong = s.newError ? `<p class="error" role="alert">${esc(s.newError)}</p>` : "";
    if (site && site.takenDown !== undefined) return `<h3>Published site</h3><p class="error">${esc(site.name)}.${esc(s.sites)} was taken down by the people who run this service${site.takenDown ? `: ${esc(site.takenDown)}` : "."}</p><p class="soft">It is off the internet, and you cannot publish for now. If you think this is a mistake, write to them.</p>`;
    if (site) return `<form id="publish"><h3>Published site</h3>
        <p>This page is on the internet at <a href="${esc(site.url)}" target="_blank" rel="noopener noreferrer">${esc(site.name)}.${esc(s.sites)}</a>. Anyone with the address can see it.</p>
        <p class="soft">${site.upToDate ? "Visitors see the project as it is now." : "You have changed the project since you published. Visitors still see the earlier version."}</p>
        ${wrong}
        <div class="amounts">${site.upToDate ? "" : '<button class="btn main" type="submit">Publish the latest version</button>'}<button class="btn" type="button" data-act="unpublish">Unpublish</button></div></form>`;
    if (!s.canPublish) return "";
    const first = (proj().name || "").slice(0, 32).replace(/^-+|-+$/g, "");
    return `<form id="publish"><h3>Publish</h3>
        <p>Put this page on the internet at an address of its own. Anyone with the address can see it. Changes you make later stay private until you publish again.</p>
        <label for="pb-name">Address</label>
        <div class="addr"><input type="text" id="pb-name" maxlength="32" required autocomplete="off" autocapitalize="none" spellcheck="false" value="${esc(first)}"><span>.${esc(s.sites)}</span></div>
        <p class="soft">A published page cannot send what people type into a form anywhere. Links work, such as a WhatsApp button. Each page has a small “Made with Ladder AI · Report this page” line at the bottom.</p>
        ${wrong}
        <button class="btn main" type="submit">Publish</button></form>`;
  }

  /** Opens the dialog, then asks the server about the site: only that part is drawn again, so a name being typed is not lost. */
  function showProject() {
    Object.assign(s, { newError: "", site: s.sites ? undefined : null });
    show("This project", projectHtml());
    if (!s.sites) return;
    const asked = s.project;
    call("GET", `/api/site?${q()}`).then((r) => { if (asked === s.project) { s.site = r.site; s.canPublish = r.canPublish; drawPublish(); } }).catch((err) => { s.site = null; s.canPublish = false; s.newError = err.message; drawPublish(); });
  }
  function drawPublish() {
    const at = $("pub");
    if (at && dlg.open) at.innerHTML = publishHtml();
  }

  function projectHtml() {
    const p = proj();
    const name = p.title || p.name;
    return `${s.sites ? `<div id="pub">${publishHtml()}</div>` : ""}
      <p class="keep"><a class="btn" href="/api/download?${q()}" download>Download as a zip file</a><small>Every file of the project as it is now, to keep or to put on any other web host.</small></p>
      <form id="rename"><label for="rn-title">Name</label><input type="text" id="rn-title" maxlength="80" required autocomplete="off" value="${esc(name)}">
        <button class="btn main" type="submit">Save name</button></form>
      <form id="remove"><h3>${p.managed ? "Delete this project" : "Remove this project"}</h3>
        <p>${p.managed ? `This deletes the project, its files, its versions and its conversation, for good${s.sites ? ", and takes its published site off the internet" : ""}. It cannot be undone.` : "This removes the project from Ladder AI. The folder on the computer and everything in it are left as they are."}</p>
        <label for="rm-name">Type <b>${esc(name)}</b> to confirm</label><input type="text" id="rm-name" autocomplete="off" required>
        ${s.rmError ? `<p class="error" role="alert">${esc(s.rmError)}</p>` : ""}
        <button class="btn danger" type="submit">${p.managed ? "Delete project" : "Remove project"}</button></form>`;
  }

  /** Shown only for https addresses the server gave; anything else is left out, not linked. */
  function agreeHtml() {
    const link = (url, text) => (/^https:\/\//.test(url || "") ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${text}</a>` : "");
    const both = [link(s.links.terms, "terms of use"), link(s.links.privacy, "privacy policy")].filter(Boolean);
    return both.length ? `<p class="fine">By signing in you agree to the ${both.join(" and the ")}.</p>` : "";
  }

  /** A first guess at the country, from the device's clock setting. Only a starting point: the person chooses. */
  function guessPlace() {
    let zone = "";
    try { zone = Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch (e) { /* No guess. */ }
    const byZone = { "Africa/Lagos": "NG", "Africa/Accra": "GH", "Africa/Nairobi": "KE", "Africa/Johannesburg": "ZA", "Africa/Cairo": "EG", "Africa/Kampala": "UG", "Africa/Dar_es_Salaam": "TZ", "Africa/Kigali": "RW", "Asia/Kolkata": "IN", "Asia/Calcutta": "IN", "Asia/Karachi": "PK", "Asia/Dhaka": "BD", "Asia/Jakarta": "ID", "Asia/Manila": "PH", "America/Sao_Paulo": "BR", "America/Mexico_City": "MX", "America/Bogota": "CO", "America/Lima": "PE", "Europe/London": "GB" };
    return byZone[zone] || "";
  }
  function placeForm() {
    const now = (s.me && s.me.country) || guessPlace();
    return `<form id="place"><span class="mark">${icon("ladder")}</span><h1>Where are you?</h1>
      <p class="soft">This sets the money you see prices in. In Nigeria you pay in naira; everywhere else you pay in US dollars and see roughly what that is in your own currency.</p>
      <label class="sr" for="country">Country</label><select id="country" class="field" required><option value="">Choose a country</option>${(s.places || []).map((p) => `<option value="${esc(p.code)}"${p.code === now ? " selected" : ""}>${esc(p.name)}</option>`).join("")}</select>
      ${s.pairError ? `<p class="error" role="alert">${esc(s.pairError)}</p>` : ""}
      <button class="btn main" type="submit">Continue</button></form>`;
  }

  function refundHtml() {
    return `<form id="refund"><p>You have ${naira(s.me.balanceKobo)} paid for and not used. You can ask for it to be sent back to the card or account you paid with.</p>
      <p class="soft">It is set aside straight away, so it cannot be spent while your request is looked at. The payment company's fee may be taken off. If the request is turned down, the money returns to your balance.</p>
      ${s.newError ? `<p class="error" role="alert">${esc(s.newError)}</p>` : ""}
      <button class="btn main" type="submit">Ask for ${naira(s.me.balanceKobo)} back</button></form>`;
  }

  function leaveHtml() {
    return `<form id="leave"><p>This deletes your projects, your conversations and pictures, and your account, from this service, for good. It cannot be undone.</p>
      ${s.me.balanceKobo > 0 ? `<p class="error">You have ${naira(s.me.balanceKobo)} paid for and not used. Deleting your account gives it up.</p>` : ""}
      <p class="soft">A record of any payments you made is kept, without your email address, because accounts for money must be.</p>
      <label for="leave-email">Type your email address to confirm</label><input type="email" id="leave-email" autocomplete="off" placeholder="${esc(s.me.email)}" required>
      ${s.newError ? `<p class="error" role="alert">${esc(s.newError)}</p>` : ""}
      <button class="btn danger" type="submit">Delete my account</button></form>`;
  }

  // ---------- what the person does ----------
  async function send(mode, task, photo, withPhotos) {
    if (s.working) { call("POST", "/api/stop", { project: s.project }).catch(fail); return; }
    if (!task || s.busy) return;
    try {
      if (inChat()) await call("POST", "/api/chat", { task });
      else {
        const attached = withPhotos || (mode === "run" ? s.attached.map((a) => a.path) : []);
        await call("POST", "/api/run", { project: s.project, mode, task, photo: !!photo, attached });
        if (mode === "run") s.attached = [];
      }
      Object.assign(s, { mode: "run", menu: false, problem: "", side: "chat" });
      await sync();
      $("feed").scrollTop = $("feed").scrollHeight;
    } catch (err) { fail(err); }
  }

  async function create() {
    if (s.creating) return;
    const title = $("np-title").value.trim();
    const idea = $("np-idea").value.trim();
    const allowFree = $("np-free").checked;
    const kind = (document.querySelector("input[name=np-kind]:checked") || {}).value || "page";
    const first = kind === "page" ? s.firstPhoto : null;
    if (first) first.shows = $("ph-shows").value.trim();
    Object.assign(s, { creating: true, newError: "" });
    drawNew();
    try {
      const made = await call("POST", "/api/new", { title, allowFree, kind });
      await loadProjects();
      s.creating = false;
      s.firstPhoto = null;
      if (dlg.open) dlg.close();
      await openProject(made.name);
      let photos;
      // The project exists by now, so a photo that fails to arrive is said plainly and the building goes on without it.
      if (first) try { photos = [(await addPhoto(made.name, first.blob, first.shows)).path]; } catch (err) { s.problem = `Your photo was not added: ${err.message}`; }
      if (idea) send("run", idea, false, photos);
      else if (photos) { s.attached = [{ path: photos[0], shows: first.shows }]; await sync(); }
    } catch (err) { Object.assign(s, { creating: false, newError: err.message }); drawNew(); }
  }
  /** What has been typed into the new-project form, to put back after it is redrawn. */
  function keepNew() {
    const was = [$("np-title").value, $("np-idea").value, $("np-free").checked, (document.querySelector("input[name=np-kind]:checked") || {}).id, $("ph-shows") ? $("ph-shows").value : null];
    return () => { $("np-title").value = was[0]; $("np-idea").value = was[1]; $("np-free").checked = was[2]; if ($(was[3])) $(was[3]).checked = true; if ($("ph-shows") && was[4] !== null) $("ph-shows").value = was[4]; };
  }
  /** The form lives in a dialog once there are projects, and in the page before that. */
  function drawNew() {
    if (dlg.open && $("new-project")) { const kept = keepNew(); $("dlg-body").innerHTML = startForm(); kept(); }
    else if ($("new-project")) { const kept = keepNew(); drawn.delete("feed"); render(); kept(); }
    else render();
  }

  async function act(name, body) {
    try { await call("POST", `/api/${name}`, Object.assign({ project: s.project }, body)); settledNow(); await sync(); }
    catch (err) { drawn.clear(); fail(err); } // Drawn afresh, so that the button can be pressed again.
  }

  document.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (e.target.id === "pair") {
      try { await call("POST", "/api/pair", { code: $("code").value }); s.pairError = ""; await start(); }
      catch (err) { s.pairError = err.message; render(); }
    } else if (e.target.id === "signin") {
      const email = $("email").value.trim();
      try { await call("POST", "/api/signin/start", { email }); Object.assign(s, { pairError: "", codeFor: email }); }
      catch (err) { s.pairError = err.message; }
      render();
    } else if (e.target.id === "signin-code") {
      try { await call("POST", "/api/signin/finish", { email: s.codeFor, code: $("code").value }); Object.assign(s, { pairError: "", codeFor: "" }); await start(); }
      catch (err) { s.pairError = err.message; render(); }
    } else if (e.target.id === "rename") {
      try {
        const done = await call("POST", "/api/rename", { project: s.project, title: $("rn-title").value });
        proj().title = done.title;
        if (dlg.open) dlg.close();
        render();
      } catch (err) { s.rmError = err.message; show("This project", projectHtml()); }
    } else if (e.target.id === "publish") {
      const name = $("pb-name");
      const button = e.target.querySelector("button[type=submit]");
      if (button) button.disabled = true;
      try { s.site = (await call("POST", "/api/publish", Object.assign({ project: s.project }, name ? { name: name.value.trim().toLowerCase() } : {}))).site; s.newError = ""; }
      catch (err) { s.newError = err.message; if (name) { const typed = name.value; drawPublish(); $("pb-name").value = typed; return; } }
      drawPublish();
    } else if (e.target.id === "remove") {
      try {
        await call("POST", "/api/remove", { project: s.project, confirm: $("rm-name").value.trim() });
        if (dlg.open) dlg.close();
        await loadProjects();
        await openProject((s.projects[0] || {}).name || "");
      } catch (err) { s.rmError = err.message; show("This project", projectHtml()); }
    } else if (e.target.id === "place") {
      try { await call("POST", "/api/place", { country: $("country").value }); s.pairError = ""; if (dlg.open) dlg.close(); await start(); }
      catch (err) { s.pairError = err.message; if (dlg.open) show("Where are you?", placeForm()); else render(); }
    } else if (e.target.id === "refund") {
      try {
        Object.assign(s.me, await call("POST", "/api/refund/ask", { confirm: true }));
        s.newError = "";
        show("Models and spending", modelsHtml());
      } catch (err) { s.newError = err.message; show("Ask for a refund", refundHtml()); }
    } else if (e.target.id === "leave") {
      try {
        await call("POST", "/api/account/delete", { email: $("leave-email").value });
        if (dlg.open) dlg.close();
        Object.assign(s, { paired: false, me: null, projects: [], project: "", turns: [], status: null, newError: "" });
        render();
      } catch (err) { s.newError = err.message; show("Delete my account", leaveHtml()); }
    } else if (e.target.id === "add-photo") {
      if (s.adding) return;
      const ph = s.photoNew;
      ph.shows = $("ph-shows").value.trim();
      const asked = s.project;
      Object.assign(s, { adding: true, newError: "" });
      show("Add your photo", photoForm());
      try {
        const added = await addPhoto(asked, ph.blob, ph.shows);
        Object.assign(s, { adding: false, photoNew: null });
        if (dlg.open) dlg.close();
        if (asked !== s.project) return;
        s.attached = [...s.attached.filter((a) => a.path !== added.path), { path: added.path, shows: added.shows }].slice(-6);
        Object.assign(s, { mode: "run", side: "chat" });
        await sync();
        settledNow();
        $("feed").scrollTop = $("feed").scrollHeight;
        $("input").focus();
      } catch (err) { Object.assign(s, { adding: false, newError: err.message }); show("Add your photo", photoForm()); }
    } else if (e.target.id === "new-project") create();
    else if (e.target.id === "runform") {
      if (s.running) return;
      const asked = s.project;
      Object.assign(s, { running: true, out: null });
      render();
      let out;
      try { out = await call("POST", "/api/exec", { project: asked, input: $("run-input").value }); }
      catch (err) { out = { output: "", ended: err.message, ok: false, seconds: 0 }; }
      if (asked !== s.project) return;
      Object.assign(s, { running: false, out });
      render();
    } else if (e.target.id === "blanks") {
      const given = [...e.target.querySelectorAll("input")].filter((i) => i.value.trim()).map((i) => `${i.dataset.name}: ${i.value.trim()}`);
      if (given.length) send("run", `Fill in these details on the page, replacing their placeholders: ${given.join("; ")}. Leave any other placeholder as it is.`);
    } else if (e.target.id === "composer") {
      const input = $("input");
      const task = input.value.trim();
      if (!s.working) { input.value = ""; input.style.height = "auto"; }
      send(s.mode, task, s.mode === "picture" && s.photo);
    }
  });

  document.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-act]");
    if (!b) { if (s.menu) { s.menu = false; render(); } return; }
    const d = b.dataset;
    const turn = s.turns[Number(d.turn)];
    const say = (text) => { s.mode = "run"; s.side = "chat"; render(); const i = $("input"); i.value = text; i.dispatchEvent(new Event("input", { bubbles: true })); i.focus(); };
    switch (d.act) {
      case "menu": s.menu = !s.menu; render(); return;
      case "attach": s.menu = false; if (!$("new-project")) render(); picker.click(); return;
      case "unattach": s.attached.splice(Number(d.i), 1); render(); return;
      case "unattach-first": s.firstPhoto = null; drawNew(); return;
      case "mode": Object.assign(s, { mode: d.m, photo: d.photo === "1", menu: false }); render(); $("input").focus(); return;
      case "side": s.side = d.s; if (d.t) showTab(d.t); render(); return;
      case "tab": showTab(d.t); render(); return;
      case "fixrun": return say(`When I ran the program it did this:\n${(s.out.output || "").slice(-1500)}\n${s.out.ended}\nPlease fix it.`);
      case "device": s.device = s.device === "phone" ? "wide" : "phone"; render(); return;
      case "reload": s.previewN += 1; s.told = ""; render(); return;
      case "dismiss": s.problem = ""; s.notice = ""; render(); return;
      case "close": dlg.close(); return;
      case "projects": show("", navHtml(), "drawer"); return;
      case "open": if (dlg.open) dlg.close(); return openProject(d.p);
      case "new": s.newError = ""; show("New project", startForm()); $("np-title").focus(); return;
      case "models": show("Models and spending", modelsHtml()); return;
      case "topup":
        b.disabled = true;
        try { window.location.assign((await call("POST", "/api/topup", { kobo: Number(d.k) })).url); }
        catch (err) { b.disabled = false; if (dlg.open) dlg.close(); fail(err); }
        return;
      case "project": s.rmError = ""; showProject(); return;
      case "unpublish":
        b.disabled = true;
        try { s.site = (await call("POST", "/api/unpublish", { project: s.project })).site; s.newError = ""; }
        catch (err) { s.newError = err.message; }
        drawPublish();
        return;
      case "country":
        s.pairError = "";
        try { if (!s.places) s.places = (await call("GET", "/api/places")).places; show("Where are you?", placeForm()); }
        catch (err) { if (dlg.open) dlg.close(); fail(err); }
        return;
      case "refund": s.newError = ""; show("Ask for a refund", refundHtml()); return;
      case "leave": s.newError = ""; show("Delete my account", leaveHtml()); $("leave-email").focus(); return;
      case "other-email": Object.assign(s, { codeFor: "", pairError: "" }); render(); return;
      case "signout": try { await call("POST", "/api/unpair", {}); } catch (err) { /* Signed out here either way. */ } s.paired = false; render(); return;
      case "newchat": show("Start a new chat", '<p>This forgets the conversation so far, here and on the server. It cannot be brought back.</p><p class="acts"><button class="btn main" data-act="forgetchat">Start a new chat</button><button class="btn" data-act="close">Keep it</button></p>'); return;
      case "forgetchat":
        b.disabled = true;
        try { await call("POST", "/api/chat/clear", {}); if (dlg.open) dlg.close(); await openProject(CHAT); }
        catch (err) { if (dlg.open) dlg.close(); fail(err); }
        return;
      case "toproject": {
        // The request that led here is the best first description of what to build.
        const asked = (s.turns[s.turns.length - 1] || {}).task || "";
        s.newError = "";
        show("New project", startForm());
        $("np-idea").value = asked.slice(0, 2000);
        $("np-title").focus();
        return;
      }
      case "idea": return say(b.textContent);
      case "fix": return say(`The page shows this error: ${s.told}\nPlease fix it.`);
      case "doplan": return send("run", "Carry out the plan you proposed above.");
      case "place": return say(`Put the picture ${turn.pictures.used[d.n]} on the page where it fits best. It shows: ${turn.task}`);
      case "pick": b.disabled = true; return act("use-picture", { id: turn.pictures.id, n: Number(d.n) });
      case "apply": case "discard": case "undo": b.disabled = true; return act(d.act, { run: d.run });
      case "back": b.disabled = true; await act("back", { version: d.v }); return loadVersions();
      case "diff":
        show("What changed", '<p class="soft">Loading…</p>');
        try {
          const patch = (await call("GET", `/api/diff?${q(`&run=${encodeURIComponent(d.run)}`)}`)).patch;
          $("dlg-body").innerHTML = `<pre class="diff">${patch.split("\n").map((ln) => `<span class="${/^(\+\+\+|---|diff )/.test(ln) ? "h" : ln.startsWith("+") ? "a" : ln.startsWith("-") ? "d" : ""}">${esc(ln) || " "}</span>`).join("")}</pre>`;
        } catch (err) { $("dlg-body").innerHTML = `<p class="error">${esc(err.message)}</p>`; }
    }
  });

  // With a keyboard, Enter sends and Shift+Enter starts a new line. On a touch screen Enter
  // stays a new line, because there the Send button is under the thumb and Shift is not.
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && s.menu) { s.menu = false; render(); $("plus").focus(); return; }
    if (e.target.id !== "input" || e.key !== "Enter" || e.shiftKey || e.isComposing || matchMedia("(pointer: coarse)").matches) return;
    e.preventDefault();
    $("composer").requestSubmit();
  });
  document.addEventListener("input", (e) => {
    if (e.target.id !== "input") return;
    e.target.style.height = "auto";
    e.target.style.height = Math.min(e.target.scrollHeight, 200) + "px";
    $("send").disabled = !s.working && (s.busy || e.target.value.trim().length === 0);
  });

  document.addEventListener("change", (e) => { if (e.target.id === "file-pick") loadFile(e.target.value); });

  // A previewed page says when something in it breaks. It is the page talking, so it is shown as words and nothing more.
  window.addEventListener("message", (e) => {
    const frame = $("preview");
    if (!frame || e.source !== frame.contentWindow || !e.data || e.data.ladderPreview !== "error") return;
    s.told = String(e.data.message).slice(0, 300);
    render();
  });

  // Coming back to the tab (a phone waking up) is the moment to catch up.
  document.addEventListener("visibilitychange", () => { if (!document.hidden && s.paired) sync(); });
  start();
})();
