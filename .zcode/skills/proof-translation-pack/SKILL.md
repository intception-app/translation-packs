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

## AI assist (LM Studio)

With LM Studio running locally (OpenAI-compatible server, default `http://127.0.0.1:1234/v1`), the proof pages assist the loop:

- The chapter, glossary and cast pages show an LM Studio pill (green when the server answers) and a model dropdown fed by `/models` with embedding models filtered out. Picking a model sends it to the server; `--lm <base-url>` overrides the URL for one run.
- The glossary page lists the existing `glossary.json` keys plus candidate terms harvested from the script (always-capitalized tokens and repeated capitalized bigrams), with line counts. Each term row has an AI button asking the model for a 1–2 sentence English summary; "summarize all" walks the missing ones sequentially. Each summary is an editable text field; an edit persists to the sidecar as you leave the field.
- The cast page lists every speaker with a line count, a gender select bound to `pack.json`'s `cast`, and an AI button that summarizes the speaker in English (personality and speaking style) and suggests a gender to apply; "summarize all" walks the characters without a summary sequentially. Summaries are editable here too and persist the same way. A gender change (select or apply) saves into pack.json immediately, no save step.
- A chapter row's AI button translates that line; "translate empty TH" batch-fills the active tab's untranslated rows one by one and can be stopped between lines. All fills land as ordinary dirty rows — nothing is written until Ctrl+S. A chapter save accepts rows with empty or missing `th`, so a mid-fill chapter saves; the build validator still refuses them at publish.
- Term and speaker summaries are kept in `proof.json` inside the pack folder, so they survive reloads and travel with the pack; the publish script excludes it, so it never enters a zip. An older `<pack-folder>.proof.json` beside the folder is renamed in at server startup. Saving the glossary page writes `glossary.json`; a cast gender change writes `pack.json` immediately.

## Rules

- While a proof session is open, the server is the only writer for that pack folder. Never hand-edit a chapter JSONL in parallel. Last save wins. The server also owns `proof.json` inside the folder while it runs; hand-editing it means restarting the server afterwards.
- The only files the server leaves in the pack folder are the transient `.<stem>.jsonl.tmp`, `.glossary.json.tmp`, `.pack.json.tmp` and `.proof.json.tmp` during an atomic save, and its own notes file `proof.json`. Anything else appearing there is a bug.
- Saved changes are ordinary tracked changes. Commit them, and raise `version` in `pack.json` before publishing (README, "Publishing a pack"; the build contract is the sibling `build-translation-pack` skill in this repository).
- The page re-reads the pack from disk on every reload, so `pack.json` edits (cast, titles) show after a browser reload. Adding or removing a chapter file needs a server restart, because the chapter list is fixed at startup.
- Gender wording problems may need a `cast` entry in `pack.json`. Set it on the cast page (or by hand in `pack.json`), reload the page, and re-check the affected speaker's lines with a speaker search.
