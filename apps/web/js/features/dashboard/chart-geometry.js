/* =====================================================================================================
   chart-geometry.js - safe sizes for the custom canvas drawing on dashboard charts (AQ.chartGeometry)

   What this file does:
     Canvas `arc()` throws an IndexSizeError for a negative radius, and a tiny chart area (a narrow card,
     a chart still laying out, or a donut with no data yet) can make "radius minus padding" negative.
     These helpers turn any radius or size into a finite number that is never below a floor.
     Pure: no DOM, so node:test checks it (test/chart-geometry.test.js).

   How it fits:
     Loaded by boot.js just before charts.js, whose canvas plugins (centre text, dial ticks) call it.

   Public API:
     AQ.chartGeometry.safeRadius(r, inset?, min?) -> max(min, r - inset), or `min` when r is not a number
   ===================================================================================================== */
/* global module */ // present only when Node loads this file for the tests
(function (root) {
  "use strict";

  /**
   * A radius (or any length) reduced by `inset`, never below `min` and never NaN.
   * @param {number} r      the starting radius in px (may be 0, negative, undefined or NaN)
   * @param {number} [inset] how much to take off (default 0)
   * @param {number} [min]   the smallest value returned (default 0)
   * @returns {number}
   */
  function safeRadius(r, inset, min) {
    var floor = Number.isFinite(min) ? min : 0;
    var v = (Number.isFinite(r) ? r : 0) - (Number.isFinite(inset) ? inset : 0);
    return v > floor ? v : floor;
  }

  var api = { safeRadius: safeRadius };
  if (typeof module === "object" && module.exports) module.exports = api;
  else {
    root.AQ = root.AQ || {};
    root.AQ.chartGeometry = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
