/* =====================================================================================================
   switch.js - keyboard support for on/off switches

   What this file does:
     A switch is a native checkbox with role="switch" (styled by `.n-switch` in css/noir.css), so it keeps
     its id, its change event and Space to toggle. The switch pattern also expects Enter to toggle; this
     file adds that with one delegated listener, so switches created at any time work without setup.

   How it fits:
     Loaded once by core/boot.js with the other shared widgets. No public API.
   ===================================================================================================== */
(function () {
  "use strict";
  document.addEventListener("keydown", function (e) {
    var t = e.target;
    if (e.key !== "Enter" || !t || t.type !== "checkbox" || t.getAttribute("role") !== "switch") return;
    if (t.disabled) return;
    e.preventDefault(); // Enter would otherwise submit an enclosing form
    t.click(); // click() flips the state and fires input/change like a real toggle
  });
})();
