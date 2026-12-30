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

1. Open a chapter, pick a part tab. Rows are EN | TH side by side with a speaker chip and cast gender badge, searchable across EN, TH and speaker; an "empty TH" checkbox narrows the view to untranslated rows, and the header keeps a live translated counter. Rows a model translated carry an amber AI mark until they are proofed (then a green one), a "Needs proof" checkbox narrows the view to the pending ones, and the counter shows both. Theme and text size are adjustable and persist.
2. Clean mode is for redoing lines: click "Clean Mode", then click the rows to select (or "select shown" while the search and the "Empty TH" filter are active) and "clear TH (n)" deletes their Thai. Esc leaves the mode. Cleared rows are ordinary unsaved edits until Ctrl+S, and the "AI Empty" batch then refills them.
3. Edit the wrong rows. `th` fixes, speaker or type corrections, part moves; Ctrl+Enter saves the row, Esc cancels. Changing `en` shows a warning, because `en` is the lookup key the app matches captured screen text against.
4. Press Ctrl+S. Every dirty chapter is saved: the page sends the chapter's full line array, the server validates it, and the chapter JSONL is replaced atomically. No autosave. Unsaved edits are lost on close or on navigating to another chapter; the page warns.

## AI assist (LM Studio)

With LM Studio running locally (OpenAI-compatible server, default `http://127.0.0.1:1234/v1`), the proof pages assist the loop:

- The chapter, glossary and cast pages show an LM Studio pill (green when the server answers) and a model dropdown fed by `/models` with embedding models filtered out. Picking a model sends it to the server; `--lm <base-url>` overrides the URL for one run.
- The glossary page lists the existing `glossary.json` keys plus candidate terms harvested from the script (always-capitalized tokens and repeated capitalized bigrams), with line counts, and an add row at the top for manual terms. A chapter dropdown narrows the list to the terms that appear in that chapter: the count badges switch to that chapter's occurrences and "summarize all" walks only the chapter's missing notes. Candidates render italic and are only suggestions — they never enter glossary.json unless a Thai is typed in; Del on a candidate hides it permanently (kept in `proof.json`, never published). The term key is editable (Enter or leaving the field applies the rename) and every saved row has a Del toggle that drops the term from glossary.json on save; a rename onto an existing key marks the rows red and blocks the save until it is resolved. Each term row has an AI button asking the model for a 1–2 sentence English summary; "summarize all" walks the missing ones sequentially. Each summary is an editable text field; an edit persists to the sidecar as you leave the field.
- The cast page lists every speaker with a line count, a gender select bound to `pack.json`'s `cast` (values m/f, shown as Male/Female), and an AI button that summarizes the speaker in English (personality and speaking style) and suggests a gender to apply; "summarize all" walks the characters without a summary sequentially. Summaries are editable here too and persist the same way. A gender change (select or apply) saves into pack.json immediately, no save step.
- A chapter row's AI button translates that line. Two batch buttons, "AI Empty" (active part) and "AI Chapter Empty" (whole chapter), fill only the rows with no Thai yet. The "All (Replaces Thai)" toggle turns them into "AI Part" and "AI Chapter", which re-translate every row of the scope, existing Thai included, behind a confirm dialog. Batches run under a progress bar in the toolbar, stop between lines at "Stop AI", count failures without breaking the run, and report the first error at the end. All fills land as ordinary dirty rows — nothing is written until Ctrl+S. A chapter save accepts rows with empty or missing `th`, so a mid-fill chapter saves; the build validator still refuses them at publish. Glossary spellings are enforced on every AI reply: a glossary term the model left in English inside the Thai is replaced with its gloss before the row sees it (longest key wins, so "Alpha Two" beats "Alpha"), and a single fill names the forced terms in a toast.
- Every row an AI fill actually changes joins the proof check queue: it gains an amber AI mark that persists to `proof.json` at once — no Ctrl+S needed. Check the Thai, adjust it, and save the row — a saved human edit of the Thai marks the line Proofed (green) automatically. The badge click toggles a line between Proofed and the check queue; clearing the Thai drops the mark, and a symbol-only pass-through or an identical re-translate leaves it alone. Clean Mode's "Mark AI (n)" tags selected rows retroactively, for lines translated before marking existed.
- Term and speaker summaries and the per-line AI/proofed marks are kept in `proof.json` inside the pack folder, so they survive reloads and travel with the pack; the publish script excludes it, so it never enters a zip. An older `<pack-folder>.proof.json` beside the folder is renamed in at server startup. Saving the glossary page writes `glossary.json`; a cast gender change writes `pack.json` immediately, and a proof mark writes `proof.json` immediately.

## Rules

- While a proof session is open, the server is the only writer for that pack folder. Never hand-edit a chapter JSONL in parallel. Last save wins. The server also owns `proof.json` inside the folder while it runs; hand-editing it means restarting the server afterwards.
- The only files the server leaves in the pack folder are the transient `.<stem>.jsonl.tmp`, `.glossary.json.tmp`, `.pack.json.tmp` and `.proof.json.tmp` during an atomic save, and its own notes file `proof.json`. Anything else appearing there is a bug.
- Saved changes are ordinary tracked changes. Commit them, and raise `version` in `pack.json` before publishing (README, "Publishing a pack"; the build contract is the sibling `build-translation-pack` skill in this repository).
- The page re-reads the pack from disk on every reload, so `pack.json` edits (cast, titles) show after a browser reload. Adding or removing a chapter file needs a server restart, because the chapter list is fixed at startup.
- Gender wording problems may need a `cast` entry in `pack.json`. Set it on the cast page (or by hand in `pack.json`), reload the page, and re-check the affected speaker's lines with a speaker search.
