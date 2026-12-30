/* =====================================================================================================
   water-button.js - the springy primary button (AQ.water)

   What this file does:
     Builds the primary button used for "New playlist", "Import from YouTube" and "Smart arrange": a solid
     key in the area's hue (css/styles.css, `.wbtn`) that moves with damped springs.
       Hover:  the key swells a little with a spring (overshoot) and leans toward the pointer; --hv (0..1)
               fades in the hue halo.
       Click:  the action runs immediately; the global click spark (click-spark.js) is the click effect.
       Idle:   no work. The spring loop stops as soon as everything has settled, even while the pointer rests
               on it; the button rect is cached and re-read only after scroll/resize or on enter.

   How it fits:
     Loaded after core/ (needs AQ.util). app.js and smart-magic.js place the returned <button> on the page.

   Accessibility:
     It is a real <button>, so keyboard and screen readers work as usual; keyboard focus gets the same
     swell as hover. Under prefers-reduced-motion it is static and the action runs immediately.

   Start reading at:
     `button()` in section 2; the spring physics in section 1 can be skipped on a first read.
   ===================================================================================================== */
(function () {
  "use strict";
  var u = AQ.util,
    el = u.el;
  var reduceMq = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : { matches: false };
  function reduced() {
    return reduceMq.matches;
  } // read per button, so a changed OS setting applies without a reload

  /* shared geometry epoch: cached button rects are re-read after any scroll / resize (one listener for all buttons) */
  var epoch = 0;
  function bump() {
    epoch++;
  }
  window.addEventListener("scroll", bump, { passive: true, capture: true });
  window.addEventListener("resize", bump, { passive: true });

  function clamp(v, a, b) {
    return v < a ? a : v > b ? b : v;
  }

  // ===== 1. damped spring (semi-implicit Euler, sub-stepped) =====
  function Spring(x, k, c, eps) {
    this.x = x;
    this.v = 0;
    this.t = x;
    this.k = k;
    this.c = c;
    this.e = eps || 0.0015;
  }
  Spring.prototype.step = function (dt) {
    this.v += (this.k * (this.t - this.x) - this.c * this.v) * dt;
    this.x += this.v * dt;
  };
  Spring.prototype.settled = function () {
    return Math.abs(this.v) < this.e * 12 && Math.abs(this.t - this.x) < this.e;
  };

  // ===== 2. the button =====
  /**
   * Build a springy primary button.
   * @param {string} label Visible text (also the accessible name).
   * @param {{icon?: string, iconNode?: Element, cls?: string, onActivate?: function(HTMLButtonElement): void}} [opts]
   *   `icon` is an AQ.util icon name, `iconNode` a ready-made icon, `cls` extra classes,
   *   `onActivate` runs on click with the button.
   * @returns {HTMLButtonElement} A type="button" element; the caller places it on the page.
   */
  function button(label, opts) {
    opts = opts || {};
    var btn = el("button", "wbtn" + (opts.cls ? " " + opts.cls : ""));
    btn.type = "button";
    var glass = el("span", "wbtn__glass"),
      spot = el("span", "wbtn__spot"),
      rim = el("span", "wbtn__rim");
    var face = el("span", "wbtn__face");
    if (opts.iconNode)
      face.appendChild(opts.iconNode); // a ready-made icon (the Smart arrange sparkle)
    else if (opts.icon) face.appendChild(u.icon(opts.icon));
    face.appendChild(el("span", "wbtn__label", label));
    [glass, spot, rim, face].forEach(function (n) {
      btn.appendChild(n);
    });
    function activate() {
      opts.onActivate && opts.onActivate(btn);
    }

    if (reduced()) {
      // static key, no motion, immediate action
      btn.addEventListener("click", activate);
      return btn;
    }

    /* ----- state ----- */
    var sx = new Spring(1, 230, 12),
      sy = new Spring(1, 230, 12); // jelly scale (zeta ~0.4: visible overshoot)
    var tx = new Spring(0, 170, 15),
      ty = new Spring(0, 170, 15); // pull toward the pointer
    var sk = new Spring(0, 190, 8, 0.002); // viscous shear wobble (deg)
    var hv = new Spring(0, 140, 18, 0.002); // hover amount (drives highlight)
    var lx = new Spring(-0.7, 80, 13, 0.002),
      ly = new Spring(-0.7, 80, 13, 0.002); // light direction (rim)
    var mx = new Spring(0, 260, 28, 0.05),
      my = new Spring(0, 260, 28, 0.05); // highlight position (px)
    var fl = new Spring(0, 70, 17, 0.003); // rim brighten on click (~critically damped: no flicker)
    var springs = [sx, sy, tx, ty, sk, hv, lx, ly, mx, my, fl];
    var hovering = false,
      pressed = false,
      nx = 0,
      ny = 0,
      lastX = null;
    var rafId = 0,
      lastT = 0;

    /* The layout rect, cached (no per-frame layout reads). Re-read only on enter or after scroll/resize, and
       de-transformed (the button's own hover scale/pull must not feed back into the pointer maths). */
    var rc = null,
      rcEpoch = -1;
    function baseRect() {
      if (!rc || rcEpoch !== epoch) {
        var r = btn.getBoundingClientRect(),
          w = btn.offsetWidth,
          h = btn.offsetHeight;
        rc = {
          left: r.left + r.width / 2 - tx.x - w / 2,
          top: r.top + r.height / 2 - ty.x - h / 2,
          width: w,
          height: h
        };
        rcEpoch = epoch;
      }
      return rc;
    }

    function onPointer(e, enter) {
      if (enter) rc = null;
      var r = baseRect(),
        cx = r.left + r.width / 2,
        cy = r.top + r.height / 2;
      var ex = e.clientX - cx,
        ey = e.clientY - cy;
      nx = clamp(ex / (r.width / 2), -1.2, 1.2);
      ny = clamp(ey / (r.height / 2), -1.2, 1.2);
      tx.t = nx * 5;
      ty.t = ny * 3;
      mx.t = e.clientX - r.left;
      my.t = e.clientY - r.top;
      if (enter) {
        mx.x = mx.t;
        my.x = my.t;
      }
      var len = Math.sqrt(ex * ex + ey * ey);
      if (len > 5) {
        lx.t = ex / len;
        ly.t = ey / len;
      }
      if (lastX != null && !enter) sk.v += clamp(e.clientX - lastX, -40, 40) * 1.5; // drag the body: it wobbles
      lastX = e.clientX;
    }
    function targets() {
      var base = hovering ? 1.065 : 1;
      if (pressed) {
        sx.t = base;
        sy.t = base;
      } // pressed: the button holds its size, it does NOT shrink
      else {
        sx.t = base * (1 + 0.03 * Math.abs(nx));
        sy.t = base * (1 - 0.02 * Math.abs(nx));
      }
      hv.t = hovering ? 1 : 0;
      if (!hovering) {
        tx.t = 0;
        ty.t = 0;
      }
    }

    /* ----- animation loop ----- */
    function apply() {
      var skew = clamp(sk.x, -7, 7);
      btn.style.transform =
        "translate3d(" +
        tx.x.toFixed(2) +
        "px," +
        ty.x.toFixed(2) +
        "px,0) skewX(" +
        skew.toFixed(2) +
        "deg) scale(" +
        sx.x.toFixed(4) +
        "," +
        sy.x.toFixed(4) +
        ")";
      btn.style.setProperty("--hv", clamp(hv.x, 0, 1).toFixed(3));
      btn.style.setProperty("--fl", clamp(fl.x, 0, 1).toFixed(3));
      btn.style.setProperty("--mx", mx.x.toFixed(1) + "px");
      btn.style.setProperty("--my", my.x.toFixed(1) + "px");
      btn.style.setProperty("--la", ((Math.atan2(lx.x, -ly.x) * 180) / Math.PI).toFixed(1));
    }
    function tick(now) {
      rafId = 0;
      var dt = Math.min((now - lastT) / 1000 || 0.016, 0.034);
      lastT = now;
      targets();
      var n = Math.max(1, Math.ceil(dt / (1 / 120))),
        h = dt / n;
      for (var i = 0; i < n; i++) {
        sx.step(h);
        sy.step(h);
        tx.step(h);
        ty.step(h);
        sk.step(h);
        hv.step(h);
        lx.step(h);
        ly.step(h);
        mx.step(h);
        my.step(h);
        fl.step(h);
      }
      apply();
      var alive = false;
      for (var j = 0; !alive && j < springs.length; j++) if (!springs[j].settled()) alive = true;
      if (alive)
        rafId = requestAnimationFrame(tick); // otherwise the loop sleeps (even while the pointer rests on the button)
      else if (!hovering && !pressed) btn.style.transform = "";
    }
    function run() {
      if (!rafId) {
        lastT = performance.now();
        rafId = requestAnimationFrame(tick);
      }
    }

    /* ----- events ----- */
    btn.addEventListener("pointerenter", function (e) {
      hovering = true;
      onPointer(e, true);
      lastX = e.clientX;
      sx.v += 1.2;
      sy.v -= 0.9; // a little kick: the key bulges toward you
      run();
    });
    btn.addEventListener("pointermove", function (e) {
      if (!hovering) return;
      onPointer(e, false);
      run();
    });
    btn.addEventListener("pointerleave", function () {
      hovering = false;
      pressed = false;
      nx = 0;
      ny = 0;
      lastX = null;
      lx.t = -0.7;
      ly.t = -0.7;
      sk.v += 6;
      run();
    });
    btn.addEventListener("pointerdown", function (e) {
      pressed = true;
      hovering = true;
      onPointer(e, false);
      run();
    });
    function release() {
      if (pressed) {
        pressed = false;
        run();
      }
    }
    btn.addEventListener("pointerup", release);
    btn.addEventListener("pointercancel", release);
    btn.addEventListener("focus", function () {
      if (btn.matches(":focus-visible")) {
        hovering = true;
        nx = 0;
        ny = 0;
        mx.t = btn.offsetWidth / 2;
        my.t = btn.offsetHeight / 2;
        run();
      }
    });
    btn.addEventListener("blur", function () {
      hovering = false;
      pressed = false;
      run();
    });
    btn.addEventListener("keydown", function (e) {
      if (e.key === "Enter" || e.key === " ") {
        pressed = true;
        run();
      }
    });
    btn.addEventListener("keyup", function (e) {
      if (e.key === "Enter" || e.key === " ") release();
    });

    btn.addEventListener("click", function () {
      fl.x = 0.5;
      fl.v = 0; // brief soft rim brighten (the button itself is unchanged)
      run();
      activate(); // the global click spark (click-spark.js) is the click effect
    });
    return btn;
  }

  window.AQ = window.AQ || {};
  AQ.water = { button: button };
})();
