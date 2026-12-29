---
name: proof-translation-pack
description: Proof and fix a Langception translation pack in this repository. Serves one pack as a local proof page with side-by-side EN | TH lines, speaker chips with cast gender badges, and game → chapter → part grouping; editing a row and pressing Ctrl+S writes the chapter JSONL back in place. Use when the user asks to proof, review, check, or fix pack translations or a chapter's Thai text, even when they do not say "pack" or "proof".
---

# Proof a translation pack

Start the proof server for one pack folder:

```
node scripts/proof_pack.mjs <pack-folder>
```

The server binds 127.0.0.1:8123 (`--port` to change) and prints the URL. Open it in a browser. The index lists the chapters; each chapter is its own page with the parts as tabs. It serves read-only until a save.

## The proof loop

1. Open a chapter, pick a part tab. Rows are EN | TH side by side with a speaker chip and cast gender badge, searchable across EN, TH and speaker. Theme and text size are adjustable and persist.
2. Edit the wrong rows. `th` fixes, speaker or type corrections, part moves. Changing `en` shows a warning, because `en` is the lookup key the app matches captured screen text against.
3. Press Ctrl+S. Every dirty chapter is saved: the page sends the chapter's full line array, the server validates it, and the chapter JSONL is replaced atomically. No autosave. Unsaved edits are lost on close or on navigating to another chapter; the page warns.

## Rules

- While a proof session is open, the server is the only writer for that pack folder. Never hand-edit a chapter JSONL in parallel. Last save wins.
- The only file the server leaves in the pack folder is the transient `.<stem>.jsonl.tmp` during an atomic save. Anything else appearing there is a bug.
- Saved changes are ordinary tracked changes. Commit them, and raise `version` in `pack.json` before publishing (README, "Publishing a pack"; the build contract is the sibling `build-translation-pack` skill in this repository).
- The page re-reads the pack from disk on every reload, so `pack.json` edits (cast, titles) show after a browser reload. Adding or removing a chapter file needs a server restart, because the chapter list is fixed at startup.
- Gender wording problems may need a `cast` entry in `pack.json`. The proof page cannot edit cast yet, so add it by hand, reload the page, and re-check the affected speaker's lines with a speaker search.
