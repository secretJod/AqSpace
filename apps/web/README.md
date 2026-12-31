# AQspace web app

The browser side of AQspace: collect YouTube lectures into playlists, watch them in order, track progress on a
dashboard and turn any lecture into hand-drawn notes.

It is plain HTML, CSS and JavaScript. There is no framework, no bundler and no build step: what is in this folder is
exactly what the browser loads. The API in `apps/api` serves these files on the same origin as `/api/v1/*`.

## Run it

The app needs the API, because the API serves it and stores your data.

```sh
# whole stack (API + worker), from the repo root
docker compose up --build          # then open http://localhost:5180

# or only the API, from apps/api (enough for UI work; notes need the worker)
npm ci && npm start                # http://localhost:5180, serves ../web
```

Edit a file, reload the page. Nothing to rebuild.

Do not open `index.html` from disk (`file://`): the API only answers same-origin requests and the CSP
(`script-src 'self'`) needs a real origin.

Checks, from this folder:

```sh
npm ci                 # ESLint and Prettier, cached in the repo's .npm-cache/
npm run lint           # ESLint (flat config in eslint.config.mjs)
npm run format:check   # Prettier (npm run format rewrites files)
```

### What the server sends

`apps/api/src/routes/ui-static.js` serves only what the page loads: `.html`, `.css`, `.js`, images and fonts.
Dot-files, `package.json`, `*.md`, `*.json`, `*.mjs`, `node_modules/` and tooling configs return 404. So a new
runtime file must be one of those types and live under `css/`, `js/` or `fonts/`; config and docs can sit next to them safely.

## How the UI is organised

```
index.html            the only page: page shell, modal markup, every <link>, and the two start-up scripts
css/
  tokens.css          Noir design tokens: fonts, surfaces, ink, the seven-hue spectrum, one hue per area
  styles.css          base: top bar, buttons, dialog, playlist grid and rows, split view
  noir.css            Noir components (buttons, switch, panels, chips, help tips) and every screen's finish; loaded last
  <feature>.css       one file per feature (goals, dashboard, navbar, profile, ...)
fonts/                self-hosted Newsreader, Inter Tight and JetBrains Mono (woff2) with their OFL licences
js/
  core/               data and helpers, no screens
    storage.js        AQ.storage small settings in localStorage, kept separate per signed-in account (loaded first)
    db.js             AQ.db      this account's IndexedDB database: playlists, progress, notes, AI keys, settings
    gzip.js           AQ.gzip    unpack and pack gzip JSON (notes files) with the browser's own streams
    migration.js      AQ.migration  one-time move of data still on the server into this browser
    boot.js           AQ.boot    finds the API, asks who is signed in, opens the database, then loads every other script
    demo-cleanup.js   one-time removal of old sample data from this browser's storage
    util.js           AQ.util    creates window.AQ; el(), icons, YouTube ids, durations, "3 days ago"
    watch-time.js     AQ.watchTime  seconds actually played per video (seeking does not count), pure, tested
    store.js          AQ.store   playlists, videos and watch progress (AQ.db + subscribe)
    api.js            AQ.api     talks to apps/api: request(), AI key headers, notes files, health
  ui/                 widgets that are not tied to one feature
    dialog.js         AQ.dialog  the one accessible modal (focus trap, Esc, confirm)
    card-info-texts.js AQ.cardInfoTexts  the plain "what is this?" text of every card (edit copy here)
    card-info.js      AQ.cardInfo  shows that text on hover, keyboard focus or a tap on a card's "?"
    water-button.js   AQ.water   the springy primary button ("New playlist", "Smart arrange")
    click-spark.js    AQ.clickspark  the spark burst on every click
    switch.js         Enter key for on/off switches (checkboxes with role="switch")
  features/           one folder per feature
    playlists/        split view (notes next to the list), Import from YouTube
    player/           YouTube player dialog, saves watch progress
    notes/            Get notes jobs, the notes button, the notes panel (with a live preview while notes are written)
    ai/               the user's own AI keys: the key setup card and the "connect a key in Settings" prompt
    settings/         the Settings page (#/settings, from the profile menu): AI keys and which AI does what
    smart/            Smart arrange (best order + missing topics) and its animation
    profile/          profile menu, sign-in and expired-session screens
    navbar/           bottom navigation bar
    streak/           daily streak data
    achievements/     "achievement unlocked" celebration
    dashboard/        dashboard screen and its pure metrics, goals, sticky board, activity log
  app.js              router and the playlist screens; loaded last
```

Every file starts with a header that says what it does, what it depends on and where to read next. Larger files are
split into numbered sections (`// ===== 3. rows =====`).

### One global, classic scripts

Every script is a classic `<script>` (not an ES module) wrapped in an IIFE, so its private variables stay private.
Each file adds its public piece to one global object, `window.AQ`: `AQ.store`, `AQ.player`, `AQ.dashboardView` and
so on. Public functions carry JSDoc.

### Load order

`index.html` loads only `js/core/storage.js`, `db.js`, `gzip.js`, `migration.js`, `sync-merge.js`, `drive-client.js`,
`drive-sync.js` and `boot.js`. boot.js finds the API, asks who is signed in (`GET /api/v1/auth/status`), lets
`AQ.storage` pick that account's storage, opens the account's IndexedDB database (moving any data the server still
holds into it first, and on a device with no data offering to restore it from Google Drive), and only then loads every other script
from its `APP_SCRIPTS` list, top to bottom, in five commented groups: core, playlist features, streak and
badges, the dashboard, and finally `app.js`. While a file loads it may only use `AQ.*` pieces from files above it.
Inside event handlers and render functions anything is fine, because by then every file has loaded. Optional pieces
are checked before use (`if (AQ.split) AQ.split.reset();`), so a missing feature never breaks the page.

CSS order matters too: a later file may override an earlier one.

### Sync across devices (Google Drive)

The account's data is also kept in one file, `aqspace-sync.json.gz`, in the hidden app-data folder of the
user's own Google Drive, so it comes back on another device or after clearing the browser. The browser talks to
Google directly (`core/drive-client.js`, scope `drive.appdata`); the access token stays in memory and never
reaches the AQspace server. `core/sync-merge.js` holds the merge rules (newest record wins, deletions are
tombstones kept 90 days) as pure functions, tested with `npm test`. Besides the IndexedDB stores, the sync file
carries the sticky board and goals: they still live in localStorage (`aq.sticky.v1`, `aq.goals.v1`), and
drive-sync.js reads them with `AQ.sticky.syncRecords()` / `AQ.goals.syncRecords()` and writes merged changes back
with `applySync(put, del)`. Both are matched by `id` and dated by `updated` (goals saved before that field existed
use `created`). `core/drive-sync.js` decides when to sync and
draws the "Restoring your data" card; `features/settings/sync-section.js` is the Settings section.

### Data flow

```
user action -> AQ.store.addVideo(...)          (or create, moveVideo, watchSave, ...)
                 |  store.js: update memory -> save to IndexedDB via AQ.db (in the background)
                 v
               every AQ.store.subscribe(fn) listener runs
                 v
               app.js render() rebuilds the current screen from AQ.store.all() / get(id)
```

- `AQ.store` is the single source of truth for playlists and progress. Screens never keep their own copy.
- `AQ.notesJobs`, `AQ.activity`, `AQ.goals`, `AQ.sticky` and `AQ.streak` follow the same pattern: read, write,
  `subscribe(fn)`.
- The browser is where the data lives: the server keeps only the account and the session. If IndexedDB is blocked
  the app keeps working in memory and shows a banner. Settings offers "Export my data" / "Import my data" (a JSON
  file) to move it to another browser.

### Browser storage and accounts (`AQ.storage`)

Every feature reads and writes browser storage through `AQ.storage.get / set / remove`, never through
`localStorage` directly. With Google sign-in several people can share one browser, so each account gets its own
namespace; otherwise the next person would see, or upload, the previous person's data.

| Mode                     | Where `aq.goals.v1` is stored |
| ------------------------ | ----------------------------- |
| Sign-in off (local mode) | `aq.goals.v1` (unchanged)     |
| Google, signed in        | `aq.u<userId>.goals.v1`       |
| Google, signed out       | memory only, nothing kept     |

IndexedDB follows the same rule with one database per account: `aq.local` in local mode, `aq.u<userId>` for a
signed-in Google account, none (memory only) when signed out. Data is never moved between namespaces: signing out
leaves it in place for that account's next sign-in. When a tab is shown again, `api.js` checks that the server's
session is still the account the page started with and reloads the page otherwise. A new feature that saves data just
picks a versioned key (`aq.<name>.v1`) and uses `AQ.storage`; the namespace is handled for it.

### Talking to the API (`AQ.api`)

All network calls go through `js/core/api.js`, so there is one base URL, one timeout policy and one place that
handles sign-out.

| Call                                  | What it does                                                                                        |
| ------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `AQ.api.ready()`                      | Promise that resolves (true or false) once the API has been found and the first sync is done.       |
| `AQ.api.available()`                  | `true` when the API is reachable and in sync. Features fall back or show an offline message if not. |
| `AQ.api.request(method, path, body?)` | JSON request; resolves `{ status, json }`, rejects only on network failure or timeout.              |
| `AQ.api.record(name, args)`           | Called by `store.js` after every change; queues the matching `/api/v1/playlists/*` call in order.   |
| `AQ.api.signedOut()`                  | `true` after any call returned 401 `auth_required`; later calls short-circuit.                      |

On a 401 `auth_required`, `api.js` stops all traffic once and calls `AQ.profile.authRequired()`, which shows the
sign-in screen. Features never handle sign-out themselves.

### Rules every file follows

- **No `innerHTML` with data.** Titles, names and anything from the API or the user go in with `textContent`,
  `setAttribute` or `AQ.util.el(tag, className, text)`. YouTube ids are validated (11 characters) before they reach
  an embed URL.
- **Accessibility.** Real buttons, visible focus rings, focus moves to the new screen's heading on navigation,
  announcements go to the `#live` region, the dialog traps focus and returns it to the opener.
- **Reduced motion.** Animations check `prefers-reduced-motion` (in CSS, and in JS for canvas or timer
  effects) and shows the final state at once.
- **Storage.** Every `AQ.storage` access is wrapped in `try`, keys are versioned (`aq.playlists.v1`), and data read
  back is sanitised before use.

## How to add a feature

Worked example: a **Notes library** screen at `#/library` that lists every video that has notes, with a nav item in
the bottom bar. It uses the existing `GET /api/v1/notes` endpoint, which answers
`{ notes: [{ videoId, state, pct, ... }] }`.

The files to touch, in order:

### 1. The feature file: `js/features/library/library.js`

```js
/* =====================================================================================================
   What this file does:
     The Notes library screen (#/library): lists every video that has notes on the server.

   How it fits:
     Needs AQ.util and AQ.api (core). app.js mounts it for the #/library route with
     `AQ.libraryView.mount(container)` and calls destroy() when the route changes.
     Styles: css/library.css (classes start with `lib`).

   Start reading at:
     `mount()`.
   ===================================================================================================== */
(function () {
  "use strict";
  var el = AQ.util.el;

  /**
   * Draws the library into `container` and loads the list from the API.
   * @param {HTMLElement} container the #view element
   * @returns {{destroy: function(): void}} removes the screen and ignores a late response
   */
  function mount(container) {
    var alive = true;
    var root = el("section", "lib");
    var h1 = el("h1", "lib__title", "Notes library");
    h1.tabIndex = -1;
    h1.setAttribute("data-focus-fallback", ""); // app.js focuses this after navigation
    var list = el("ul", "lib__list");
    var status = el("p", "muted", "Loading...");
    root.append(h1, status, list);
    container.appendChild(root);

    AQ.api
      .ready()
      .then(function () {
        return AQ.api.request("GET", "/api/v1/notes");
      })
      .then(function (res) {
        if (!alive) return;
        var notes = (res.status === 200 && res.json && res.json.notes) || [];
        status.textContent = notes.length ? "" : "No notes yet.";
        notes.forEach(function (n) {
          // textContent, never innerHTML: the values come from the server
          list.appendChild(el("li", "lib__item", n.videoId + " - " + n.state));
        });
      })
      .catch(function () {
        if (alive) status.textContent = "The server is not reachable.";
      });

    return {
      destroy: function () {
        alive = false;
        root.remove();
      }
    };
  }

  AQ.libraryView = { mount: mount };
})();
```

Shape rules: one IIFE, one public object on `AQ`, a `mount(container)` that returns `{ destroy() }`, user-visible
text through `textContent`, a JSDoc on every public function.

### 2. The styles: `css/library.css`

```css
/* What this file styles:
   The Notes library screen (js/features/library/library.js). Classes start with `lib`.
   Uses the tokens from styles.css. */
.lib {
  display: grid;
  gap: 16px;
}
.lib__item {
  padding: 12px 16px;
  border: 1px solid var(--line);
  border-radius: var(--r-md);
}
```

### 3. Link both: the stylesheet in `index.html`, the script in `js/core/boot.js`

Add the stylesheet before `profile.css` in `index.html`. Add the script to `APP_SCRIPTS` in `js/core/boot.js`,
anywhere after `api.js` and before `app.js` (group 2 is a good place, because the file only needs core pieces):

```html
<link rel="stylesheet" href="css/library.css" />
```

```js
"js/features/library/library.js",
```

### 4. Add the route in `js/app.js` (section "router")

1. `route()`: add the name to the screen pattern: `/^#\/(dashboard|ai|goals|library)\/?$/`.
2. `renderScreen(name)`: add a branch that sets `document.title = "Notes library - AQspace"` and calls
   `screen = AQ.libraryView.mount(view)`. `render()` already destroys the previous screen.
3. `render()`: include `r.name === "library"` in the condition that calls `renderScreen`.
4. `syncNav(r)` and the navbar's `onSelect`: map the route `library` to the nav id `library`.

### 5. Add the nav item in `js/features/navbar/navbar.js`

Add `{ id: "library", label: "Library", icon: "library" }` to `DEFAULT_ITEMS`, and a `library` entry to `ICON_DEFS`
(a list of SVG elements with their attributes; an unknown name falls back to the dashboard icon). Check that four
items still fit the bar on a phone: the bar width is `--nb-w` in `css/navbar.css`.

### 6. Check it

```sh
npm run lint && npm run format:check
```

Start the API, open `http://localhost:5180/#/library`, and check that the browser console shows no errors (a CSP
error means an inline script or a file type the server does not send). Tab through the screen with the keyboard and
try it with reduced motion turned on.

If the feature needs a new endpoint, that work happens in `apps/api` first; the UI only ever calls
`AQ.api.request(...)`.

## Behaviour worth knowing

**Speed numbers.** `js/core/perf.js` (loaded first, before `boot.js`) records LCP, FCP, CLS, INP and TTFB, and
features time their own moments with `var stop = AQ.perf.start("notes-ready"); ... stop();` (pass `false` to drop
a failed attempt). The numbers go to `POST /api/v1/metrics/web` with `sendBeacon` when the tab is hidden: a fixed
page label and numbers only, never an address, id or text. A new moment name must also be added to `WEB_METRICS` in
`apps/api/src/routes/metrics.js`, or the server refuses the batch. See "Performance and monitoring" in
docs/architecture.md.

- **AI tab** (`js/features/ai/`): each question sends at most 20 notes (the worker's limit). With more, `assistant-logic.js`
  picks the most relevant by matching the question's words against lecture titles, section headings and glossary terms,
  and the answer says how many lectures were searched. Each note carries its `playlistId`, so the API returns citation
  links (`#/playlist/<id>/notes/<videoId>?t=<sec>`); a citation without a link is linked to wherever the lecture lives
  now, and only a lecture missing from every playlist shows "not in your playlists". The key prompt appears only when a
  question fails with `ai_key_required`, and the free-limit dialog only on `server_quota_exhausted`. Answers are parsed
  into plain data (paragraphs, lists, fenced and inline code, bold) and built with `textContent`; links stay text.
  Inline code that is really one-line code (it starts with a language word such as `python`, or is longer than 60
  characters and looks like a statement) is shown as a code block with that language label. Code blocks here and in
  the notes view have `tabindex="0"`, so keyboard users can focus and scroll long lines.
- **Watch progress** (`js/core/watch-time.js`): the player reports the position every second; only forward steps of
  up to 15 seconds add to the watched time, so clicking a citation deep into a long lecture moves the resume position
  without counting as watched. A video is finished at 95% watched. Progress records from before this have no
  `watchedSec` and keep counting by position.
- **Timestamps in notes**: the notes page (an iframe) posts `{type: "aq:seek", videoId, t}`. `split-view.js` accepts it
  only from our own origin and from a frame on the page, then seeks the open player or opens one at `t`. `?t=` in a
  notes address does the same.
- **Video length**: a pasted video uses a length already known (another playlist, or the player earlier); otherwise it
  shows "—" until the player reports it, and the playlist total updates at once.
- **Course ETA** (`js/core/eta.js`): the chip and its tooltip come from one estimate; a year or more reads
  "Over a year" instead of a date.
- **Smart arrange goal**: when the result includes the inferred `goal`, the panel shows it in an editable box; "Re-run"
  sends the edited text as `goal`. Older results without it hide the box.

## Where to start reading

1. `index.html`: the page shell; then `js/core/boot.js` for the script list and start-up order.
2. `js/core/store.js`: the data model is in its header.
3. `js/app.js`: from `render()` at the bottom up to `renderHome()` and `renderDetail()`.
4. Then whichever feature folder you need.

## Glossary

| Name              | Meaning                                                                                         |
| ----------------- | ----------------------------------------------------------------------------------------------- |
| `AQ`              | the one global object every file adds to                                                        |
| `u`, `el`, `$`    | `AQ.util`, its element builder `el(tag, class, text)`, and `querySelector`                      |
| `p`, `pid`        | a playlist object, a playlist id (a slug like `data-science`)                                   |
| `v`, `vid`, `id`  | a video object, a YouTube video id (11 characters)                                              |
| `opts`            | an options object                                                                               |
| job               | one "Get notes" request (notes-jobs.js)                                                         |
| watch info        | per-video progress `{ pos, dur, done, watched }` in seconds (store.js): `pos` resumes playback, |
|                   | `watched` is time actually played and drives progress bars, completion and goals                |
| route             | the part of the address after `#`, e.g. `#/playlist/data-science`                               |
| FLIP              | animation trick: measure First and Last positions, Invert with a transform, Play (split view)   |
| `?celebrate=<id>` | shows the achievement modal for a badge, for testing (e.g. `?celebrate=blaze`)                  |
