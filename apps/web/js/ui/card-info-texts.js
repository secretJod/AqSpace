/*
  card-info-texts.js - the plain-language "what is this?" text for every card in the app (AQ.cardInfoTexts).

  Read by js/ui/card-info.js, which shows the text in a small info card when someone hovers or focuses a
  card, or taps its "?" button. Edit the copy here; nothing else needs to change.

  Each entry:
    selector  CSS selector of the card (or button) the text describes.
    text      One or two short sentences: what it shows, what you can do there.
    anchor    Optional. Selector, inside the card, of the heading that gets a "?" button. Leave it out for
              buttons and small items: they explain themselves on hover and keyboard focus only.

  Tone: plain words, second person, no jargon, at most two sentences.
*/
/* global module */ // present only when Node loads this file for the tests
(function (root) {
  "use strict";

  var TEXTS = [
    // ----- dashboard panels -----
    {
      selector: "#dash-continue",
      anchor: ".n-panel__title",
      text: "Shows the lecture you watched last. Press Resume to continue from where you stopped."
    },
    {
      selector: "#dash-streak",
      anchor: ".n-panel__title",
      text: "Your streak counts the days in a row on which you watched a lecture or made notes."
    },
    {
      selector: "#dash-today",
      anchor: ".n-panel__title",
      text: "Minutes you studied today against your daily target. Set the target with a minutes goal."
    },
    {
      selector: "#dash-weekly",
      anchor: ".n-panel__title",
      text: "Your study minutes from Monday to Sunday against your weekly goal. Set the goal below."
    },
    {
      selector: "#dash-trend",
      anchor: ".n-panel__title",
      text: "Each bar is one day: taller bars mean more minutes studied. The dashed line is your daily target."
    },
    {
      selector: "#dash-best",
      anchor: ".n-panel__title",
      text: "The hours of the day when you usually study. Taller bars mean more minutes in that hour."
    },
    {
      selector: "#dash-badges",
      anchor: ".n-panel__title",
      text: "Badges reward studying several days in a row. Each one unlocks when your best run reaches its days."
    },
    {
      selector: "#dash-playlists",
      anchor: ".n-panel__title",
      text: "How much of each playlist you have watched. Open Playlists to add or manage them."
    },
    {
      selector: "#dash-notes",
      anchor: ".n-panel__title",
      text: "The last lectures you made notes for. Open one to read it next to the video."
    },
    {
      selector: "#dash-ai",
      anchor: ".n-panel__title",
      text: "Ask a question about your lectures. The answer comes from your own notes and links to the video moment."
    },
    {
      selector: "#dash-reminders",
      anchor: ".n-panel__title",
      text: "Short notes to yourself, like \u201crevise chapter 3\u201d. They stay here until you remove them."
    },

    // ----- playlists (#/playlists) -----
    {
      selector: ".pcard",
      anchor: ".pcard__meta",
      text: "One of your playlists, with how much of it you have watched. Open it to watch, reorder or make notes."
    },
    {
      selector: ".woverall",
      text: "How much you have watched across all your playlists together."
    },
    {
      selector: '[data-act="import"]',
      text: "Paste a YouTube playlist link to make your own copy here, with progress tracking and notes."
    },

    // ----- one playlist (#/playlist/...) -----
    {
      selector: '[data-act="playall"]',
      text: "Plays the playlist in order, starting at the first video you have not finished."
    },
    {
      selector: '[data-act="smart"]',
      text: "Groups the videos into topics and suggests a learning path, so you know what to watch next."
    },
    {
      selector: ".vrow__grip",
      text: "Drag to move this video up or down the list."
    },
    {
      selector: '.vrow [data-act="notes"]',
      text: "Makes study notes from this lecture, or opens them next to the video once they are ready."
    },
    {
      selector: '.vrow [data-act="edit"]',
      text: "Change this video's title or description. The video itself is not changed."
    },
    {
      selector: '.vrow [data-act="up"]',
      text: "Moves this video one place up the list."
    },
    {
      selector: '.vrow [data-act="down"]',
      text: "Moves this video one place down the list."
    },
    {
      selector: '.vrow [data-act="remove"]',
      text: "Removes this video from this playlist. You can undo it right after."
    },
    {
      selector: "#smart-drawer",
      anchor: ".smart-drawer__bar .eyebrow",
      text: "The topics this playlist covers, how far along you are in each, and the videos to watch for them."
    },
    {
      selector: ".modal__dialog:has(.imp)",
      anchor: ".modal__title",
      text: "Paste a YouTube playlist link and press Fetch. Check the preview, then import it as your own copy."
    },

    // ----- notes next to the video -----
    {
      selector: ".nview__head",
      anchor: ".nview__eyebrow",
      text: "Study notes for this lecture. Timestamps jump the video to that moment; you can also download a PDF."
    },
    {
      selector: ".snav__head",
      text: "The videos of this playlist. Pick one to open its notes."
    },

    // ----- AI assistant (#/ai) -----
    {
      selector: ".aia__head",
      anchor: ".aia__title",
      text: "Ask questions about your lectures. Answers come only from your notes, with links to the video moment."
    },
    {
      selector: ".aia-cites",
      text: "Where the answer came from. Each link opens the lecture at that moment."
    },

    // ----- sticky notes -----
    {
      selector: ".sboard--full",
      anchor: ".sboard__h",
      text: "Your sticky notes. Press New note to add one; open a note to edit, pin or delete it."
    },
    {
      selector: ".sticky",
      text: "One of your sticky notes. Click to edit, pin or delete it."
    },

    // ----- Settings (#/settings) -----
    {
      selector: 'section[aria-labelledby="ai-keys-title"]',
      anchor: "#ai-keys-title",
      text: "Connect the AI services that make your notes. Keys stay on your account and are never shown again."
    },
    {
      selector: ".ai-row",
      anchor: ".ai-row__name",
      text: "One AI service. The badge says whether it is connected; add or remove its key here."
    },
    {
      selector: 'section[aria-labelledby="ai-task-h"]',
      anchor: "#ai-task-h",
      text: "Which AI service does each job, such as notes or Smart arrange. Change it to use another one."
    },
    {
      selector: 'section[aria-labelledby="ai-quota-title"]',
      anchor: "#ai-quota-title",
      text: "How many free AI uses are left today. It starts again each day."
    },
    {
      selector: 'section[aria-labelledby="sync-title"]',
      anchor: "#sync-title",
      text: "Keeps your playlists and notes the same on every device, using your Google Drive."
    },
    {
      selector: 'section[aria-labelledby="data-title"]',
      anchor: "#data-title",
      text: "Save all your data to a file, or load it back on another device."
    },
    {
      selector: 'section[aria-labelledby="about-title"]',
      anchor: "#about-title",
      text: "Which version of AQspace you are using."
    }
  ];

  if (typeof module === "object" && module.exports) module.exports = TEXTS;
  else {
    root.AQ = root.AQ || {};
    root.AQ.cardInfoTexts = TEXTS;
  }
})(typeof window !== "undefined" ? window : globalThis);
