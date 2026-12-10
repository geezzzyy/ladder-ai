/*
 * Progressive enhancement only. Every page is complete and readable without
 * this file; it adds a replay of the ladder climb, copy buttons on code
 * blocks, and a "you are here" marker in the docs contents list.
 */
(function () {
  "use strict";

  var reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  /* ---------- Ladder climb ---------- */

  /**
   * Replays the illustrated run: the task marker starts on the bottom rung
   * and each rung reveals its (already written) outcome in turn. The markup
   * holds the finished state, so stopping at any point, or never starting,
   * still leaves a correct picture.
   */
  function setUpLadder() {
    var ladder = document.querySelector("[data-ladder]");
    var replay = document.querySelector("[data-replay]");
    if (!ladder || !replay || reducedMotion) return;

    var rungs = Array.prototype.slice.call(ladder.querySelectorAll(".rung"));
    var lastStop = rungs.findIndex(function (r) { return r.dataset.state === "passed"; });
    if (lastStop === -1) return;

    var timers = [];
    var STEP_MS = 1100;

    function finish() {
      rungs.forEach(function (r) { delete r.dataset.play; });
      delete ladder.dataset.step;
    }

    function play() {
      timers.forEach(clearTimeout);
      timers = [];
      rungs.forEach(function (r) { r.dataset.play = "pending"; });
      ladder.dataset.step = "0";

      rungs.forEach(function (rung, i) {
        if (i > lastStop) return;
        timers.push(setTimeout(function () {
          ladder.dataset.step = String(i);
          rung.dataset.play = "running";
        }, i * STEP_MS + 300));
        timers.push(setTimeout(function () {
          rung.dataset.play = "done";
        }, (i + 1) * STEP_MS));
      });
      timers.push(setTimeout(finish, (lastStop + 1) * STEP_MS + 400));
    }

    replay.hidden = false;
    replay.addEventListener("click", play);

    // Play once, the first time the ladder scrolls into view.
    if ("IntersectionObserver" in window) {
      var seen = new IntersectionObserver(function (entries) {
        if (entries.some(function (e) { return e.isIntersecting; })) {
          seen.disconnect();
          play();
        }
      }, { threshold: 0.5 });
      seen.observe(ladder);
    }
  }

  /* ---------- Copy buttons ---------- */

  function setUpCopyButtons() {
    if (!navigator.clipboard || !navigator.clipboard.writeText) return;

    document.querySelectorAll(".term").forEach(function (term) {
      var pre = term.querySelector("pre");
      var bar = term.querySelector(".term-bar");
      if (!pre || !bar) return;

      var button = document.createElement("button");
      button.type = "button";
      button.className = "copy-btn";
      button.textContent = "Copy";
      button.setAttribute("aria-label", "Copy commands");

      button.addEventListener("click", function () {
        // data-copy holds the bare commands where the visible text also
        // carries prompts and comments that should not be pasted.
        var text = pre.dataset.copy || pre.textContent;
        navigator.clipboard.writeText(text.trim() + "\n").then(function () {
          button.textContent = "Copied";
        }, function () {
          // Clipboard access can be refused by the browser; say so rather
          // than pretending it worked.
          button.textContent = "Copy failed";
        }).then(function () {
          setTimeout(function () { button.textContent = "Copy"; }, 1800);
        });
      });

      bar.appendChild(button);
    });
  }

  /* ---------- Docs contents: mark the section being read ---------- */

  function setUpToc() {
    var links = Array.prototype.slice.call(document.querySelectorAll(".toc a[href^='#']"));
    if (!links.length || !("IntersectionObserver" in window)) return;

    var byId = {};
    links.forEach(function (a) { byId[a.getAttribute("href").slice(1)] = a; });

    var observer = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (!entry.isIntersecting) return;
        links.forEach(function (a) { a.classList.remove("is-current"); });
        var link = byId[entry.target.id];
        if (link) link.classList.add("is-current");
      });
    }, { rootMargin: "-20% 0px -70% 0px" });

    Object.keys(byId).forEach(function (id) {
      var section = document.getElementById(id);
      if (section) observer.observe(section);
    });
  }

  setUpLadder();
  setUpCopyButtons();
  setUpToc();
})();
