/* =====================================================================================================
   gzip.js - read and write gzip-compressed JSON with the browser's own streams (AQ.gzip)

   What this file does:
     The API hands notes over as the stored gzip file, byte for byte (Content-Type: application/gzip and,
     on purpose, no Content-Encoding, so the browser does not unpack it on the way). This file unpacks
     such a body with DecompressionStream and parses the JSON, and packs JSON for the few uploads that
     send gzip (rendering a PDF from notes that exist only in this browser).

   How it fits:
     Loaded by index.html before migration.js. Used by migration.js (the server export) and api.js
     (notes files, PDF rendering).

   Start reading at:
     `readJson()`.
   ===================================================================================================== */
window.AQ = window.AQ || {};
(function () {
  "use strict";

  function supported() {
    return typeof DecompressionStream === "function" && typeof CompressionStream === "function";
  }

  /**
   * Parse a response body that is either gzip-compressed JSON (application/gzip) or plain JSON.
   * @param {Response} res A fetch response whose body has not been read yet.
   * @returns {Promise<*>} The parsed JSON. Rejects when the body is not valid gzip or JSON.
   */
  function readJson(res) {
    var type = String((res.headers && res.headers.get("Content-Type")) || "").toLowerCase();
    if (type.indexOf("application/gzip") < 0 && type.indexOf("application/x-gzip") < 0) return res.json();
    if (!supported() || !res.body) return Promise.reject(new Error("This browser cannot unpack notes files."));
    var text = new Response(res.body.pipeThrough(new DecompressionStream("gzip"))).text();
    return text.then(function (t) {
      return JSON.parse(t);
    });
  }

  /**
   * Gzip a value as UTF-8 JSON.
   * @param {*} value Anything JSON.stringify accepts.
   * @returns {Promise<Blob>} The compressed bytes (type application/gzip).
   */
  function packJson(value) {
    if (!supported()) return Promise.reject(new Error("This browser cannot pack files."));
    var stream = new Blob([JSON.stringify(value)]).stream().pipeThrough(new CompressionStream("gzip"));
    return new Response(stream).blob().then(function (b) {
      return new Blob([b], { type: "application/gzip" });
    });
  }

  /**
   * Unpack gzip-compressed JSON held in a Blob (a file downloaded from Google Drive).
   * @param {Blob} blob
   * @returns {Promise<*>} The parsed JSON. Rejects when the bytes are not valid gzip or JSON.
   */
  function unpackJson(blob) {
    if (!supported()) return Promise.reject(new Error("This browser cannot unpack files."));
    return new Response(blob.stream().pipeThrough(new DecompressionStream("gzip"))).text().then(function (t) {
      return JSON.parse(t);
    });
  }

  AQ.gzip = { supported: supported, readJson: readJson, packJson: packJson, unpackJson: unpackJson };
})();
