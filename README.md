# Langception Translation Packs

The catalog and the versioned pack archives that [Langception](https://github.com/intception-app/langception) downloads from. The Translation Packs tab in the app's Settings reads `translation-pack-releases/catalog.json` on this repository's `main` branch over raw.githubusercontent.com. Each catalog entry names one pack's zip beside it, with a size and a SHA-256 for every file inside the zip.

## Layout

- `translation-pack-releases/catalog.json` — the catalog. One entry per published pack: id, name, version, the zip's URL, the zip's size, and a pin (name, SHA-256, size) for every file in the zip.
- `translation-pack-releases/<id>-<version>.zip` — one archive per published version. A publish keeps the newest zip and the one before it, so an app that read the catalog a few minutes ago still finds its zip. The raw CDN caches a file for about five minutes.

## Publishing a pack

A pack is built in the Langception repository with the `build-translation-pack` skill (`.agents/skills/build-translation-pack/`). To publish a finished pack, put the pack folder inside a clone of this repository and run Langception's publish script with that folder as its argument:

```
node <path-to-langception>/.agents/skills/build-translation-pack/scripts/publish_pack.mjs <pack-folder>
git add translation-pack-releases
git commit -m "translation-pack-releases: <id> <version>"
git push
```

The script validates the pack, writes a byte-stable zip, pins every file's hash, and updates `catalog.json`. The full contract is `docs/translation-pack-catalog.md` in the Langception repository.

A published pack carries the game's script. This repository is public on purpose, and publishing a pack is the maintainer's decision for each game.
