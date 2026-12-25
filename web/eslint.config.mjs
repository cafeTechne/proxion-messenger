// Minimal ESLint config — its job is the `no-undef` safety net for refactors.
// A reference to a variable that an extraction/rename breaks shows up as an
// undefined global, which this catches. Not a style linter.
import fs from "node:fs";
import globals from "globals";

const pkg = JSON.parse(fs.readFileSync(new URL("./package.json", import.meta.url), "utf8"));
const lintFiles = pkg.scripts.lint.replace(/^eslint\s+/, "").split(/\s+/).filter(Boolean);

export default [
  // Vendored build of the Solid auth library; its own eslint-disable comments
  // name typescript-eslint rules this config does not load.
  { ignores: ["solid-authn.bundle.js", "pq.bundle.js", "dist/**"] },
  {
    files: lintFiles,
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: {
        ...globals.browser,
        // App/runtime globals not in the standard browser set:
        __TAURI__: "readonly",
        RTCPeerConnection: "readonly",
        RTCSessionDescription: "readonly",
        RTCIceCandidate: "readonly",
        // Vendor libs loaded via <script> in index.html:
        QRCode: "readonly",
        jsQR: "readonly",
        // attachListener was removed: it is scoped to setupEventListeners(); any
        // reference outside it is a real bug (3 stranded top-level calls that
        // threw "attachListener is not defined" at eval and broke the page were
        // fixed by moving them inside setupEventListeners).
      },
    },
    rules: {
      "no-undef": "error",
      "no-unused-vars": "off",
      // A param/local shadowing a closure var (e.g. a handler param named `state`
      // shadowing the module's state cluster) silently broke voice ICE handling —
      // exactly the class no-shadow catches. Kept as an error to prevent recurrence.
      "no-shadow": "error",
    },
  },
];
