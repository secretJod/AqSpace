/*
  card-info.js - the small info card that tells people what a card does (AQ.cardInfo).

  Every card listed in card-info-texts.js explains itself:
    - mouse: hover the card for 400 ms;
    - keyboard: focus the card's "?" button (or a listed button) with the keyboard;
    - touch: tap the "?" button to open or close it.
  It closes on Escape, when the pointer leaves, when focus moves away, and on scroll.

  One shared info card (role="tooltip", position: fixed) is reused for everything, so it never shifts the
  layout. place() keeps it above or below the card, never over it, and inside the screen; it is pure and
  tested in test/card-info.test.js. Styles: .n-help and .n-info in css/noir.css.

  Loaded by boot.js (APP_SCRIPTS) after card-info-texts.js. Screens need no code: the "?" buttons are added
  to matching cards as they appear.
*/
/* global module */ // present only when Node loads this file for the tests
(function (root) {
  "use strict";

  var GAP = 8; // space between the card and the info card
  var MARGIN = 8; // smallest distance from the screen edge
  var HOVER_DELAY = 400;

  /**
   * Where to put the info card.
   * @param {{top:number,bottom:number,left:number,right:number}} card  the card's screen rectangle
   * @param {{w:number,h:number}} tip  the info card's size
   * @param {{w:number,h:number}} view  the viewport size
   * @param {{top:number,bottom:number,left:number}} [anchor]  the "?" button, used when the card is taller
   *   than the free space both above and below it (then the info card sits just under the heading)
   * @returns {{top:number,left:number,side:"above"|"below"}}
   */
  function place(card, tip, view, anchor) {
    var side, top;
    var x = card.left;
    if (card.top - GAP - tip.h >= MARGIN) {
      side = "above";
      top = card.top - GAP - tip.h;
    } else if (card.bottom + GAP + tip.h <= view.h - MARGIN) {
      side = "below";
      top = card.bottom + GAP;
    } else {
      side = "below";
      var a = anchor || card;
      top = Math.max(MARGIN, Math.min(a.bottom + GAP, view.h - MARGIN - tip.h));
      x = a.left;
    }
    var left = Math.max(MARGIN, Math.min(x, view.w - MARGIN - tip.w));
    return { top: Math.round(top), left: Math.round(left), side: side };
  }

  /** The first entry whose selector matches `node` (entries are checked in order). */
  function entryFor(node, entries) {
    for (var i = 0; i < entries.length; i++) {
      try {
        if (node.matches(entries[i].selector)) return entries[i];
      } catch {
        /* a selector this browser does not support (e.g. :has) never matches */
      }
    }
    return null;
  }

  var api = { place: place, entryFor: entryFor, GAP: GAP, MARGIN: MARGIN, HOVER_DELAY: HOVER_DELAY };
  if (typeof module === "object" && module.exports) {
    module.exports = api;
    return;
  }

  // ===== browser =====
  var doc = root.document;
  var entries = (root.AQ && root.AQ.cardInfoTexts) || [];
  var allSel = entries
    .map(function (e) {
      return e.selector;
    })
    .filter(function (s) {
      try {
        doc.querySelector(s);
        return true;
      } catch {
        return false;
      }
    })
    .join(",");
  var tip = null;
  var current = null; // { card, trigger, pinned }
  var timer = 0;

  function tipEl() {
    if (tip) return tip;
    tip = doc.createElement("div");
    tip.className = "n-info";
    tip.id = "card-info";
    tip.setAttribute("role", "tooltip");
    tip.hidden = true;
    doc.body.appendChild(tip);
    return tip;
  }

  function cardOf(node) {
    if (!allSel || !node || !node.closest) return null;
    return node.closest(allSel);
  }

  function show(card, trigger, pinned) {
    var entry = entryFor(card, entries);
    if (!entry) return;
    clearTimeout(timer);
    if (current && current.trigger !== trigger) hide();
    var t = tipEl();
    t.textContent = entry.text;
    t.hidden = false;
    t.classList.remove("is-open");
    var r = card.getBoundingClientRect();
    var help = card.querySelector(":scope .n-help__btn");
    var ar = help ? help.getBoundingClientRect() : null;
    var p = place(r, { w: t.offsetWidth, h: t.offsetHeight }, { w: root.innerWidth, h: root.innerHeight }, ar);
    t.style.top = p.top + "px";
    t.style.left = p.left + "px";
    t.setAttribute("data-side", p.side);
    void t.offsetWidth; // start the entrance transition from the resting state
    t.classList.add("is-open");
    trigger.setAttribute("aria-describedby", "card-info");
    if (help) help.setAttribute("aria-expanded", "true");
    current = { card: card, trigger: trigger, pinned: !!pinned, help: help };
  }

  function hide() {
    clearTimeout(timer);
    if (!current) return;
    if (current.trigger.getAttribute("aria-describedby") === "card-info")
      current.trigger.removeAttribute("aria-describedby");
    if (current.help) current.help.setAttribute("aria-expanded", "false");
    current = null;
    if (tip) {
      tip.classList.remove("is-open");
      tip.hidden = true;
    }
  }

  /* Adds a "?" button to every matching card that has a heading for it, and drops native title tooltips
     on listed buttons so two tooltips never show at once. Runs again whenever the page changes. */
  function scan() {
    entries.forEach(function (entry) {
      var nodes;
      try {
        nodes = doc.querySelectorAll(entry.selector);
      } catch {
        return;
      }
      nodes.forEach(function (card) {
        if (card.hasAttribute("title")) card.removeAttribute("title");
        if (!entry.anchor) return;
        var head = card.querySelector(entry.anchor);
        if (!head || head.querySelector(".n-help__btn")) return;
        var btn = doc.createElement("button");
        btn.type = "button";
        btn.className = "n-help__btn";
        btn.textContent = "?";
        btn.setAttribute("aria-label", "What is this?");
        btn.setAttribute("aria-expanded", "false");
        var wrap = doc.createElement("span");
        wrap.className = "n-help";
        wrap.appendChild(btn);
        head.appendChild(wrap);
      });
    });
  }

  var scanQueued = false;
  function queueScan() {
    if (scanQueued) return;
    scanQueued = true;
    root.requestAnimationFrame(function () {
      scanQueued = false;
      scan();
    });
  }

  function onOver(e) {
    if (e.pointerType && e.pointerType !== "mouse") return;
    var card = cardOf(e.target);
    if (!card || (current && current.card === card)) return;
    if (current && current.pinned) return;
    clearTimeout(timer);
    timer = setTimeout(function () {
      if (card.matches(":hover")) show(card, card, false);
    }, HOVER_DELAY);
  }

  function onOut(e) {
    if (e.pointerType && e.pointerType !== "mouse") return;
    var card = cardOf(e.target);
    if (!card || card.contains(e.relatedTarget)) return;
    clearTimeout(timer);
    if (current && current.card === card && !current.pinned) hide();
  }

  function onFocusIn(e) {
    var t = e.target;
    var visible;
    try {
      visible = t.matches(":focus-visible");
    } catch {
      visible = true;
    }
    if (!visible) return;
    var isHelp = t.classList && t.classList.contains("n-help__btn");
    var card = cardOf(t);
    if (!card) return;
    if (isHelp || t === card) show(card, t, false);
  }

  function onFocusOut(e) {
    if (current && current.trigger === e.target && !current.pinned) hide();
  }

  function onClick(e) {
    var btn = e.target.closest && e.target.closest(".n-help__btn");
    if (!btn) {
      if (current && current.pinned && !current.card.contains(e.target)) hide();
      return;
    }
    var card = cardOf(btn);
    if (!card) return;
    e.preventDefault();
    e.stopPropagation(); // the "?" never also opens the card it sits on
    if (current && current.trigger === btn && current.pinned) hide();
    else show(card, btn, true);
  }

  function onKey(e) {
    if (e.key === "Escape" && current) {
      e.stopPropagation(); // the first Escape closes only the info card, not the dialog under it
      hide();
    }
  }

  function start() {
    scan();
    new MutationObserver(queueScan).observe(doc.body, { childList: true, subtree: true });
    doc.addEventListener("pointerover", onOver);
    doc.addEventListener("pointerout", onOut);
    doc.addEventListener("focusin", onFocusIn);
    doc.addEventListener("focusout", onFocusOut);
    doc.addEventListener("click", onClick, true);
    doc.addEventListener("keydown", onKey, true);
    root.addEventListener("scroll", hide, { passive: true, capture: true });
    root.addEventListener("resize", hide);
    root.addEventListener("hashchange", hide);
  }

  api.hide = hide;
  root.AQ = root.AQ || {};
  root.AQ.cardInfo = api;
  if (doc.readyState === "loading") doc.addEventListener("DOMContentLoaded", start);
  else start();
})(typeof window !== "undefined" ? window : globalThis);
