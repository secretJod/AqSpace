// ESLint flat config for the browser app.
// Every file under js/ is a classic <script> (no modules, no bundler) that shares the global `AQ` object,
// so files are linted as scripts with browser globals.
import js from "@eslint/js";
import globals from "globals";

export default [
  { ignores: ["node_modules/**"] },
  js.configs.recommended,
  {
    files: ["js/**/*.js"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "script",
      globals: { ...globals.browser, AQ: "writable" }
    },
    rules: {
      "no-unused-vars": ["error", { args: "none" }]
    }
  },
  {
    // node:test files for the pure parts of js/core (run with `npm test`)
    files: ["test/**/*.js"],
    languageOptions: { ecmaVersion: 2022, sourceType: "commonjs", globals: { ...globals.node } }
  }
];
