/* =====================================================================================================
   notes-view.js - the content of the notes panel (AQ.notesView)

   What this file does:
     Draws a header (title, channel, Download PDF, Open in new tab, Close) and a body that shows the
     finished notes page in an iframe, or the notes button with its progress while the notes are not ready.
     Notes that exist only in this browser (moved from the old server copy, or saved while the shared
     store was down) are drawn from IndexedDB as plain text, and their PDF is rendered on request.
     While the notes are still being written, the pages finished so far (the draft) are shown live, so
     the reader can start straight away; new pages are swapped in without losing the reading position.

   Depends on:
     AQ.util, AQ.notesJobs (status, subscribe, urls, draftUrl, start, retry, local, pdf) and AQ.noteButton. The two notes
     pieces are optional: every call is guarded, so the panel still renders without them.
     The API must allow this origin to frame the notes page (CSP frame-ancestors).

   Read next:
     `mount()`. split-view.js opens the panel that hosts this view; notes-jobs.js owns the job state.
   ===================================================================================================== */
(function () {
  "use strict";
  var AQ = (window.AQ = window.AQ || {});
  var u = AQ.util,
    el = u.el;

  function jobs() {
    return AQ.notesJobs || null;
  }
  function getStatus(video) {
    var j = jobs();
    if (!j || typeof j.status !== "function") return { state: "none" };
    try {
      return j.status(video.id) || { state: "none" };
    } catch {
      return { state: "none" };
    }
  }
  function getUrls(video) {
    var j = jobs();
    if (!j || typeof j.urls !== "function") return {};
    try {
      return j.urls(video.id) || {};
    } catch {
      return {};
    }
  }
  function getDraftUrl(video) {
    var j = jobs();
    if (!j || typeof j.draftUrl !== "function") return "";
    try {
      return j.draftUrl(video.id) || "";
    } catch {
      return "";
    }
  }
  /* scroll position inside a notes frame (null when it cannot be read, e.g. another origin) */
  function readScroll(frame) {
    try {
      return frame && frame.contentWindow ? frame.contentWindow.scrollY : null;
    } catch {
      return null;
    }
  }
  /* the page paginates itself after it loads, so the position is applied again a moment later */
  function restoreScroll(frame, y, done) {
    if (!y) {
      if (done) done();
      return;
    }
    var go = function () {
      try {
        frame.contentWindow.scrollTo(0, y);
      } catch {
        /* other origin */
      }
    };
    go();
    setTimeout(function () {
      go();
      if (done) done();
    }, 260);
    setTimeout(go, 900);
  }
  function restart(video) {
    var j = jobs();
    if (!j) return;
    if (typeof j.retry === "function") j.retry(video.id);
    else if (typeof j.start === "function") j.start(video);
  }
  /* idle | running | ready | error */
  function modeOf(st) {
    var s = String((st && st.state) || "idle").toLowerCase();
    if (s === "done" || s === "ready") return "ready";
    if (s === "running" || s === "preparing" || s === "queued" || s === "pending" || s === "starting") return "running";
    if (s === "error" || s === "failed" || s === "offline") return "error";
    return "idle";
  }
  function dlIcon() {
    var ns = "http://www.w3.org/2000/svg",
      svg = document.createElementNS(ns, "svg"),
      p = document.createElementNS(ns, "path");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("class", "icon");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    p.setAttribute("d", "M12 4v11M7 11l5 5 5-5M5 20h14");
    p.setAttribute("fill", "none");
    p.setAttribute("stroke", "currentColor");
    p.setAttribute("stroke-width", "2");
    p.setAttribute("stroke-linecap", "round");
    p.setAttribute("stroke-linejoin", "round");
    svg.appendChild(p);
    return svg;
  }
  // Security: these URLs end up in href and iframe src, so only absolute http(s) URLs and same-origin paths
  // ("/api/v1/..." when the UI is served by the API) pass. "javascript:", "data:" and "//host" are rejected.
  function safeUrl(s) {
    return typeof s === "string" && (/^https?:\/\//i.test(s) || /^\/(?!\/)/.test(s)) ? s : "";
  }

  /**
   * Render the notes panel for one video into a container and keep it in sync with its notes job.
   * @param {HTMLElement} container Where the panel is appended.
   * @param {{id: string, title: string, channel?: string}} video The video whose notes are shown.
   * @param {{onClose?: function(): void}} [opts] onClose runs when the Close button is pressed.
   * @returns {{destroy: function(): void}} destroy() stops live updates, blanks the iframe and removes the panel.
   */
  function mount(container, video, opts) {
    opts = opts || {};
    var root = el("section", "nview");
    root.setAttribute("aria-label", "Notes for " + video.title);
    var body = el("div", "nview__body");
    var shownMode = null,
      shownSrc = null,
      unsub = null,
      destroyed = false,
      loadTimer = 0;
    var live = null; // live preview: {stage, frame, pill, text, more, pages, swapping}

    /* ----- header ----- */
    var head = el("header", "nview__head");
    var titles = el("div", "nview__titles");
    titles.appendChild(el("p", "eyebrow nview__eyebrow", "Lecture notes"));
    var h = el("h2", "nview__title", video.title);
    h.title = video.title;
    titles.appendChild(h);
    if (video.channel) titles.appendChild(el("p", "nview__channel", video.channel));
    var actions = el("div", "nview__actions");

    var pdfLink = el("a", "btn btn--ghost btn--sm nview__act");
    pdfLink.appendChild(dlIcon());
    pdfLink.appendChild(el("span", null, "Download PDF"));
    var tabLink = el("a", "btn btn--ghost btn--sm nview__act");
    tabLink.appendChild(u.icon("external"));
    tabLink.appendChild(el("span", null, "Open in new tab"));
    tabLink.target = "_blank";
    tabLink.rel = "noopener";
    var closeBtn = el("button", "iconbtn nview__close");
    closeBtn.type = "button";
    closeBtn.setAttribute("aria-label", "Close notes");
    closeBtn.textContent = "\u00d7";
    closeBtn.addEventListener("click", function () {
      if (typeof opts.onClose === "function") opts.onClose();
    });
    // notes kept only in this browser: the PDF is rendered by the server on request, then downloaded
    pdfLink.addEventListener("click", function (e) {
      if (pdfLink.getAttribute("data-local") !== "1") return;
      e.preventDefault();
      var j = jobs();
      if (!j || typeof j.pdf !== "function" || pdfLink.getAttribute("aria-busy") === "true") return;
      pdfLink.setAttribute("aria-busy", "true");
      j.pdf(video.id).then(
        function (blob) {
          pdfLink.removeAttribute("aria-busy");
          var url = URL.createObjectURL(blob);
          var a = document.createElement("a");
          a.href = url;
          a.download = "notes-" + video.id + ".pdf";
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(function () {
            URL.revokeObjectURL(url);
          }, 10000);
        },
        function (err) {
          pdfLink.removeAttribute("aria-busy");
          var said = document.getElementById("live");
          if (said) said.textContent = (err && err.message) || "The PDF could not be made.";
        }
      );
    });
    actions.appendChild(pdfLink);
    actions.appendChild(tabLink);
    actions.appendChild(closeBtn);
    head.appendChild(titles);
    head.appendChild(actions);
    root.appendChild(head);
    root.appendChild(body);
    container.appendChild(root);

    function setLink(a, href) {
      if (href) {
        a.href = href;
        a.removeAttribute("aria-disabled");
        a.classList.remove("is-off");
      } else {
        a.removeAttribute("href");
        a.setAttribute("aria-disabled", "true");
        a.classList.add("is-off");
      }
    }

    /* ----- live preview: the pages written so far, while the rest is still being made ----- */
    function liveText(st) {
      var n = st.pages || 0;
      return "Writing your notes · " + n + (n === 1 ? " page" : " pages") + " ready · " + (st.pct || 0) + "%";
    }
    function makeFrame(cls) {
      var f = el("iframe", cls);
      f.title = "Notes (being written): " + video.title;
      f.setAttribute("referrerpolicy", "no-referrer");
      return f;
    }
    function withPages(src, pages) {
      return src + (src.indexOf("?") < 0 ? "?" : "&") + "p=" + pages; // a new URL per page count: no stale cache
    }
    function swapLive(src, pages) {
      if (!live || live.swapping) return;
      live.swapping = true;
      live.more.hidden = true;
      var y = readScroll(live.frame),
        cur = live;
      var next = makeFrame("nview__frame nview__frame--next");
      var took = false;
      next.addEventListener("load", function () {
        if (took || destroyed || live !== cur) return;
        try {
          if (next.contentWindow.location.href === "about:blank") return;
        } catch {
          /* other origin: it is the real page */
        }
        took = true;
        restoreScroll(next, y, function () {
          if (destroyed || live !== cur) return;
          var old = live.frame;
          next.classList.remove("nview__frame--next");
          next.classList.add("is-in");
          live.frame = next;
          live.pages = pages;
          live.swapping = false;
          setTimeout(function () {
            if (old.parentNode) old.parentNode.removeChild(old);
          }, 450);
          render(); // more pages may have arrived meanwhile
        });
      });
      next.src = withPages(src, pages); // src first: no about:blank load
      live.stage.insertBefore(next, live.pill);
    }
    function drawLive(src, st) {
      if (shownMode !== "live" || !live) {
        clearTimeout(loadTimer);
        shownSrc = null;
        body.textContent = "";
        body.className = "nview__body nview__body--ready";
        var stage = el("div", "nview__stage nview__stage--live");
        var frame = makeFrame("nview__frame");
        frame.addEventListener("load", function () {
          frame.classList.add("is-in");
        });
        var pill = el("div", "nview__live");
        pill.setAttribute("role", "status");
        var dot = el("span", "nview__live-dot");
        dot.setAttribute("aria-hidden", "true");
        var text = el("span", "nview__live-text", liveText(st));
        var more = el("button", "nview__live-more", "Show new pages");
        more.type = "button";
        more.hidden = true;
        pill.appendChild(dot);
        pill.appendChild(text);
        pill.appendChild(more);
        stage.appendChild(frame);
        stage.appendChild(pill);
        body.appendChild(stage);
        live = { stage: stage, frame: frame, pill: pill, text: text, more: more, pages: st.pages, swapping: false };
        frame.src = withPages(src, st.pages);
        return;
      }
      live.text.textContent = liveText(st);
      if (st.pages > live.pages && !live.swapping) {
        /* same origin: swap in the new pages and keep the reading position; otherwise let the reader choose */
        if (readScroll(live.frame) !== null) swapLive(src, st.pages);
        else {
          var fresh = st.pages - live.pages;
          live.more.textContent = "Show " + fresh + " new " + (fresh === 1 ? "page" : "pages");
          live.more.hidden = false;
          live.more.onclick = function () {
            swapLive(src, st.pages);
          };
        }
      }
    }

    /* ----- body states ----- */
    function drawReady(urls) {
      var src = safeUrl(urls.html);
      if (!src)
        return drawState("error", { message: "The finished notes could not be located. Try generating them again." });
      if (shownMode === "ready" && shownSrc === src) return;
      var keepY = live ? readScroll(live.frame) : null; // carry the reading position over from the preview
      live = null;
      body.textContent = "";
      body.className = "nview__body nview__body--ready";
      var stage = el("div", "nview__stage");
      var skel = el("div", "nview__skeleton");
      skel.setAttribute("aria-hidden", "true");
      for (var i = 0; i < 3; i++) skel.appendChild(el("span", "nview__sheet"));
      // a screen-reader-only status line, because the skeleton and the fade-in are purely visual
      var status = el("p", "sr", "Loading notes");
      status.setAttribute("role", "status");
      var frame = el("iframe", "nview__frame");
      frame.title = "Notes: " + video.title;
      frame.setAttribute("referrerpolicy", "no-referrer");
      frame.addEventListener("load", function () {
        clearTimeout(loadTimer);
        if (keepY) restoreScroll(frame, keepY);
        frame.classList.add("is-in");
        skel.classList.add("is-out");
        status.textContent = "Notes loaded";
        setTimeout(function () {
          if (skel.parentNode) skel.parentNode.removeChild(skel);
        }, 500);
      });
      /* a framing block gives no event: offer a way out if the page has not appeared after a while */
      loadTimer = setTimeout(function () {
        if (frame.classList.contains("is-in") || destroyed) return;
        var hint = el("p", "nview__hint");
        hint.appendChild(document.createTextNode("Taking a while? "));
        var a = el("a", null, "Open the notes in a new tab");
        a.href = src;
        a.target = "_blank";
        a.rel = "noopener";
        hint.appendChild(a);
        stage.appendChild(hint);
      }, 12000);
      stage.appendChild(skel);
      stage.appendChild(frame);
      stage.appendChild(status);
      body.appendChild(stage);
      frame.src = src;
      shownSrc = src;
    }

    /* ----- notes kept only in this browser: a plain reading view built with textContent ----- */
    function blocksInto(parent, blocks) {
      (Array.isArray(blocks) ? blocks : []).forEach(function (b) {
        if (!b || typeof b !== "object") return;
        if (b.type === "bullets" || b.type === "steps") {
          var list = el(b.type === "steps" ? "ol" : "ul", "nview__doc-list");
          (Array.isArray(b.items) ? b.items : []).forEach(function (it) {
            list.appendChild(el("li", null, String(it)));
          });
          parent.appendChild(list);
        } else if (b.type === "definition") {
          var d = el("p", "nview__state-copy");
          d.appendChild(el("strong", null, String(b.term || "") + ": "));
          d.appendChild(document.createTextNode(String(b.text || "")));
          parent.appendChild(d);
        } else if (b.type === "code") {
          var pre = el("pre", "nview__doc-code");
          pre.tabIndex = 0; // reachable by keyboard so long lines can be scrolled
          pre.appendChild(el("code", null, String(b.code || "")));
          parent.appendChild(pre);
        } else if (b.type === "table") {
          var t = el("table", "nview__doc-table");
          var hr = el("tr");
          (Array.isArray(b.headers) ? b.headers : []).forEach(function (c) {
            hr.appendChild(el("th", null, String(c)));
          });
          t.appendChild(hr);
          (Array.isArray(b.rows) ? b.rows : []).forEach(function (row) {
            var tr = el("tr");
            (Array.isArray(row) ? row : []).forEach(function (c) {
              tr.appendChild(el("td", null, String(c)));
            });
            t.appendChild(tr);
          });
          parent.appendChild(t);
        } else {
          var text = [b.title, b.text].filter(Boolean).join(": ");
          if (text) parent.appendChild(el("p", "nview__state-copy", text));
        }
      });
    }
    function drawLocal() {
      if (shownMode === "local") return;
      live = null;
      clearTimeout(loadTimer);
      shownSrc = null;
      body.textContent = "";
      body.className = "nview__body nview__body--state";
      var card = el("article", "nview__card nview__card--ready nview__doc");
      card.appendChild(el("p", "nview__state-copy muted", "Loading notes…"));
      body.appendChild(card);
      var j = jobs();
      var read = j && typeof j.local === "function" ? j.local(video.id) : Promise.resolve(null);
      read.then(function (rec) {
        if (destroyed || shownMode !== "local") return;
        card.textContent = "";
        var n = rec && rec.notes;
        if (!n) {
          card.appendChild(
            el("p", "nview__state-copy nview__error", "These notes could not be read from this browser.")
          );
          return;
        }
        var meta = n.meta || {},
          cover = n.cover || {};
        card.appendChild(el("h3", "nview__state-title", String(meta.title || video.title)));
        if (cover.summary) card.appendChild(el("p", "nview__state-copy", String(cover.summary)));
        (Array.isArray(n.sections) ? n.sections : []).forEach(function (sec) {
          if (!sec || typeof sec !== "object") return;
          var head = [sec.timestamp, sec.title].filter(Boolean).join(" · ");
          card.appendChild(el("h4", "nview__doc-h", head));
          blocksInto(card, sec.blocks);
          if (Array.isArray(sec.key_takeaways) && sec.key_takeaways.length)
            blocksInto(card, [{ type: "bullets", items: sec.key_takeaways }]);
        });
        var recap = n.recap || {};
        if (Array.isArray(recap.points) && recap.points.length) {
          card.appendChild(el("h4", "nview__doc-h", String(recap.title || "Recap")));
          blocksInto(card, [{ type: "bullets", items: recap.points }]);
        }
        if (rec.origin === "migrated")
          card.appendChild(
            el(
              "p",
              "nview__state-copy muted",
              "These notes were made by an earlier version of AQspace and are kept in this browser."
            )
          );
      });
    }

    function drawState(mode, st) {
      if (shownMode === mode && mode !== "error") return;
      live = null;
      clearTimeout(loadTimer);
      shownSrc = null;
      body.textContent = "";
      body.className = "nview__body nview__body--state";
      var card = el("div", "nview__card nview__card--" + mode);
      var ic = el("span", "nview__ic");
      ic.appendChild(u.icon("notes"));
      card.appendChild(ic);
      if (mode === "error") {
        card.appendChild(el("h3", "nview__state-title", "Notes could not be made"));
        var msg = el(
          "p",
          "nview__state-copy nview__error",
          (st && (st.error || st.message)) || "Something went wrong. Please try again."
        );
        msg.setAttribute("role", "alert");
        card.appendChild(msg);
        var retry = el("button", "btn btn--white", "Try again");
        retry.type = "button";
        retry.addEventListener("click", function () {
          restart(video);
        });
        card.appendChild(retry);
      } else {
        card.appendChild(
          el(
            "h3",
            "nview__state-title",
            mode === "running" ? "Preparing your notes" : "Notes for this lecture aren’t ready yet"
          )
        );
        card.appendChild(
          el(
            "p",
            "nview__state-copy",
            mode === "running"
              ? "This usually takes a few minutes. You can keep watching or close this panel - progress is kept."
              : "Create hand-drawn notes from the lecture. It takes a few minutes, and they will appear right here."
          )
        );
        var slot = el("div", "nview__btnslot");
        if (typeof AQ.noteButton === "function") {
          try {
            var nb = AQ.noteButton(video, { onView: render });
            var node = nb && nb.el ? nb.el : nb;
            if (node && node.nodeType === 1) slot.appendChild(node);
          } catch {
            /* fall back to the plain button */
          }
        }
        if (!slot.firstChild) {
          var go = el("button", "btn btn--white", "Generate notes");
          go.type = "button";
          go.addEventListener("click", function () {
            var j = jobs();
            if (j && typeof j.start === "function") j.start(video);
          });
          slot.appendChild(go);
        }
        card.appendChild(slot);
      }
      body.appendChild(card);
    }

    function render() {
      if (destroyed) return;
      var st = getStatus(video);
      var mode = modeOf(st);
      var urls = getUrls(video);
      var localOnly = mode === "ready" && !urls.html && !!urls.local;
      setLink(pdfLink, mode === "ready" ? safeUrl(urls.pdf) || (localOnly ? "#notes-pdf" : "") : "");
      if (localOnly) pdfLink.setAttribute("data-local", "1");
      else pdfLink.removeAttribute("data-local");
      setLink(tabLink, mode === "ready" ? safeUrl(urls.html) : "");
      var draft = mode === "running" ? safeUrl(getDraftUrl(video)) : "";
      if (localOnly) {
        drawLocal();
        shownMode = "local";
        return;
      }
      if (mode === "ready") drawReady(urls);
      else if (draft && st.pages > 0) {
        drawLive(draft, st);
        shownMode = "live";
        return;
      } else drawState(mode, st);
      shownMode = mode === "ready" && !shownSrc ? "error" : mode;
    }

    render();
    var j = jobs();
    if (j && typeof j.subscribe === "function") {
      try {
        var r = j.subscribe(function (id) {
          if (id === video.id) render();
        });
        if (typeof r === "function") unsub = r;
      } catch {
        /* no live updates */
      }
    }

    return {
      destroy: function () {
        if (destroyed) return;
        destroyed = true;
        clearTimeout(loadTimer);
        if (unsub) {
          try {
            unsub();
          } catch {
            /* ignore */
          }
        }
        var f = root.querySelector("iframe");
        if (f) f.src = "about:blank";
        if (root.parentNode) root.parentNode.removeChild(root);
      }
    };
  }

  AQ.notesView = { mount: mount };
})();
