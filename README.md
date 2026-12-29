# Langception Translation Packs

The catalog and the versioned pack archives that [Langception](https://github.com/intception-app/langception) downloads from. The Translation Packs tab in the app's Settings reads `translation-pack-releases/catalog.json` on this repository's `main` branch over raw.githubusercontent.com. Each catalog entry names one pack's zip beside it, with a size and a SHA-256 for every file inside the zip.

## Layout

- `translation-pack-releases/catalog.json` — the catalog. One entry per published pack: id, name, version, the zip's URL, the zip's size, and a pin (name, SHA-256, size) for every file in the zip.
- `translation-pack-releases/<id>-<version>.zip` — one archive per published version. A publish keeps the newest zip and the one before it, so an app that read the catalog a few minutes ago still finds its zip. The raw CDN caches a file for about five minutes.

## Proofing a pack

Proof or fix a pack's translations in place:

```
node scripts/proof_pack.mjs <pack-folder>
```

The command starts a local server on 127.0.0.1:8123 (`--port` to change) and prints the URL. The index lists the chapters; each chapter opens on its own page with the parts (episodes) as tabs, rows side-by-side EN | TH with the speaker and cast gender badge, searchable, in a light or dark theme with an adjustable text size. Edit a row, press Ctrl+S, and the changed chapters are written back to their JSONL files. A save replaces the whole chapter file, and the server is the only writer. The edited files are ordinary tracked changes: commit them, and raise the pack's `version` if you publish them.

With LM Studio running locally, the server also assists: a glossary page harvests candidate terms and summarizes them with the selected local model, a cast page edits `pack.json` cast genders and batch-summarizes its speakers, and each chapter row gets a one-click AI translation plus a batch fill for empty Thai rows, with its notes kept in a `proof.json` file inside the pack folder. The notes travel with the pack, and the publish script never puts them in a zip.

## Publishing a pack

A pack is built with the `build-translation-pack` skill in this repository (`.zcode/skills/build-translation-pack/`). To publish a finished pack, put the pack folder inside a clone of this repository and run the publish script from the clone's root with the folder as its argument:

```
node .zcode/skills/build-translation-pack/scripts/publish_pack.mjs <pack-folder>
git add translation-pack-releases
git commit -m "translation-pack-releases: <id> <version>"
git push
```

The script validates the pack, writes a byte-stable zip, pins every file's hash, and updates `catalog.json`. The full contract is `docs/translation-pack-catalog.md` in the Langception repository.

A published pack carries the game's script. This repository is public on purpose, and publishing a pack is the maintainer's decision for each game.
