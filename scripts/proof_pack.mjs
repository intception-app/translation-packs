#!/usr/bin/env node
// Proofread and fix a Langception Translation Pack over a local HTTP server:
// an index of chapters, each chapter its own page (one tab per part),
// every JSONL line as side-by-side EN | TH. Click a line to edit
// en/th/speaker/type/part; Ctrl+S writes every dirty chapter back to its
// JSONL file (temp file + rename beside the target).
//   node proof_pack.mjs <pack-folder> [--port N] [--lm http://127.0.0.1:1234/v1]
// GETs never write. A save touches only <stem>.jsonl, glossary.json,
// pack.json or proof.json inside the pack folder, each replaced atomically
// via its own .<name>.tmp for a few milliseconds; a summary save rewrites
// the notes the same way. A chapter save tolerates lines whose
// th is empty or missing (a mid-fill chapter saves); the build validator
// still refuses them at publish. The LM notes are proof.json inside the
// pack folder and publish_pack.mjs excludes it from every zip; an older
// <pack-folder>.proof.json beside the folder is renamed in at startup.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const usage = () => {
  console.error("usage: node proof_pack.mjs <pack-folder> [--port N] [--lm http://127.0.0.1:1234/v1]");
  process.exit(2);
};

// ---- args ----
const argv = process.argv.slice(2);
const dir = argv[0];
let portArg = null;
let lmArg = null;
for (let i = 1; i < argv.length; i++) {
  if (argv[i] === "--port") portArg = argv[++i];
  else if (argv[i] === "--lm") lmArg = argv[++i];
}
if (!dir || (argv.includes("--port") && !portArg) || (argv.includes("--lm") && !lmArg)) usage();
const port = portArg === null ? 8123 : Number(portArg);
if (!Number.isInteger(port) || port < 1 || port > 65535) usage();
const dirAbs = path.resolve(dir);
if (!fs.existsSync(dirAbs) || !fs.statSync(dirAbs).isDirectory()) {
  console.error(`not a folder: ${dirAbs}`);
  process.exit(1);
}
if (lmArg !== null) {
  let u;
  try { u = new URL(lmArg); } catch {}
  if (!u || (u.protocol !== "http:" && u.protocol !== "https:")) {
    console.error(`--lm must be an http(s) base URL, got: ${lmArg}`);
    process.exit(1);
  }
}

// ---- chapters ----
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const files = fs.readdirSync(dirAbs).filter((f) => f.endsWith(".jsonl")).sort((a, b) => collator.compare(a, b));
if (!files.length) {
  console.error(`no *.jsonl chapter files in ${dirAbs}`);
  process.exit(1);
}
const stems = new Set(files.map((f) => f.replace(/\.jsonl$/, "")));

// re-read on every GET so a reload always shows what is on disk
const readManifest = () => {
  const manifestPath = path.join(dirAbs, "pack.json");
  if (!fs.existsSync(manifestPath)) throw new Error("pack.json is missing");
  try {
    return JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (e) {
    throw new Error(`pack.json does not parse: ${e.message}`);
  }
};
const chapterMeta = (manifest, stem) => ((manifest.chapters && manifest.chapters[stem]) || {});
const chapterLines = (stem) => {
  const lines = [];
  fs.readFileSync(path.join(dirAbs, `${stem}.jsonl`), "utf8").split(/\r?\n/).forEach((line, idx) => {
    if (!line.trim()) return;
    let e;
    try {
      e = JSON.parse(line);
    } catch (x) {
      throw new Error(`${stem}.jsonl:${idx + 1} does not parse: ${x.message}`);
    }
    lines.push(e);
  });
  return lines;
};
const loadPack = () => {
  const manifest = readManifest();
  const chapters = files.map((f) => {
    const stem = f.replace(/\.jsonl$/, "");
    const meta = chapterMeta(manifest, stem);
    const lines = chapterLines(stem);
    return { stem, title_en: meta.title_en, title_th: meta.title_th, subtitle_en: meta.subtitle_en, subtitle_th: meta.subtitle_th, game_version: meta.game_version, lines };
  });
  return { manifest, chapters, total: chapters.reduce((a, c) => a + c.lines.length, 0) };
};
const loadIndex = () => {
  const manifest = readManifest();
  const chapters = files.map((f) => {
    const stem = f.replace(/\.jsonl$/, "");
    const meta = chapterMeta(manifest, stem);
    const count = fs.readFileSync(path.join(dirAbs, f), "utf8").split(/\r?\n/).filter((s) => s.trim()).length;
    return { stem, title_en: meta.title_en, title_th: meta.title_th, game_version: meta.game_version, count };
  });
  return { manifest, chapters, total: chapters.reduce((a, c) => a + c.count, 0) };
};
const loadChapter = (stem) => {
  const manifest = readManifest();
  const meta = chapterMeta(manifest, stem);
  return { manifest, chapter: { stem, title_en: meta.title_en, title_th: meta.title_th, subtitle_en: meta.subtitle_en, subtitle_th: meta.subtitle_th, game_version: meta.game_version, lines: chapterLines(stem) } };
};

let manifest, chapters, total;
try {
  ({ manifest, chapters, total } = loadPack());
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
console.log(`pack ${manifest.id ?? path.basename(dirAbs)}: ${files.length} chapter file(s), ${total} lines`);
for (const c of chapters) console.log(`  ${c.stem.padEnd(20)} ${c.lines.length} lines`);

// ---- LM Studio ----
const LM_DEFAULT = "http://127.0.0.1:1234/v1";
const SIDECAR = path.join(dirAbs, "proof.json");
// the notes used to live beside the pack folder; bring an old file in
const OLD_SIDECAR = dirAbs + ".proof.json";
if (fs.existsSync(OLD_SIDECAR)) {
  if (fs.existsSync(SIDECAR)) console.log(`notes: ${SIDECAR} kept, ${OLD_SIDECAR} left in place`);
  else {
    fs.renameSync(OLD_SIDECAR, SIDECAR);
    console.log(`notes migrated: ${OLD_SIDECAR} -> ${SIDECAR}`);
  }
}
const sidecar = (() => {
  if (!fs.existsSync(SIDECAR)) return { lm: {}, terms: {}, cast: {} };
  let j;
  try {
    j = JSON.parse(fs.readFileSync(SIDECAR, "utf8"));
  } catch (e) {
    console.error(`sidecar ${SIDECAR} does not parse: ${e.message}`);
    process.exit(1);
  }
  return { lm: j.lm || {}, terms: j.terms || {}, cast: j.cast || {} };
})();
const saveSidecar = () => atomicWrite("proof.json", JSON.stringify(sidecar, null, 2) + "\n");
const lmUrl = () => lmArg || sidecar.lm.url || LM_DEFAULT;
let modelsCache = null;
const lmModel = () => sidecar.lm.model || (modelsCache ? modelsCache[0] : null);
const lmChat = async (messages) => {
  const model = lmModel();
  if (!model) throw new Error("no model selected: pick one in the LM Studio dropdown");
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 180000);
  let r;
  try {
    r = await fetch(`${lmUrl()}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, messages, temperature: 0.2, stream: false, max_tokens: 1000 }),
      signal: ac.signal,
    });
  } catch (e) {
    throw new Error(ac.signal.aborted ? `LM Studio timeout after 180s (${lmUrl()})` : `LM Studio unreachable at ${lmUrl()}: ${e.cause && e.cause.code ? e.cause.code : e.message}`);
  } finally {
    clearTimeout(timer);
  }
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error(j && j.error && j.error.message ? j.error.message : `LM Studio returned HTTP ${r.status}`);
  if (!j) throw new Error("LM Studio returned a non-JSON response");
  const msg = j.choices && j.choices[0] && j.choices[0].message;
  const out = msg && msg.content;
  if (typeof out !== "string" || !out.trim()) {
    if (msg && typeof msg.reasoning_content === "string" && msg.reasoning_content.trim()) {
      throw new Error(`model ${model} returned only reasoning content — pick a non-reasoning model such as translategemma-12b-it`);
    }
    throw new Error("LM Studio returned an empty completion");
  }
  return out;
};
const TERM_SYSTEM = "You help analyze game terminology for translating a game script into Thai. Given one term and example lines from the game's English script, clearly identify what it is (e.g., character, place, item, faction, creature, skill, or concept) and summarize its meaning, function, or role within the game based on the context. Answer in English only: 1-2 clear sentences, no quotes, no preamble.";
const SPEAKER_SYSTEM = 'You help analyze characters for translating a game script into Thai. Given a character\'s own lines and lines that mention them, analyze their personality, gender, and speaking style (tone, formality, emotional traits, and notable speech patterns) to guide natural Thai dialogue translation. Answer with strict JSON only, no markdown fences: {"summary": "...", "gender": "m" or "f" or null}. The "summary" value MUST be in English, 2-3 clear sentences describing the character\'s traits and how they speak. gender is the character\'s gender as far as the lines show; null when unclear.';
const lmTerm = async (body) => {
  const term = body && body.term;
  if (typeof term !== "string" || !term.trim()) return { code: 400, obj: { ok: false, error: "term must be a non-empty string" } };
  if (term.length > 120) return { code: 400, obj: { ok: false, error: "term is over 120 chars" } };
  const needle = term.toLowerCase();
  const ex = [];
  outer: for (const c of loadPack().chapters) {
    for (const l of c.lines) {
      if ((l.en || "").toLowerCase().includes(needle)) {
        ex.push(l.en);
        if (ex.length >= 30) break outer;
      }
    }
  }
  const user = [`Game: ${packLabel()}`, `Term: ${term}`, "", ex.length ? `English lines that mention it (first ${ex.length}):` : "No example lines mention it in this pack.", ...ex.map((s, i) => `${i + 1}. ${s}`), "", `In 1-2 sentences of Thai, what is "${term}" in this game?`].join("\n");
  const summary = (await lmChat([{ role: "system", content: TERM_SYSTEM }, { role: "user", content: user }])).trim();
  sidecar.terms[term] = { summary };
  saveSidecar();
  return { code: 200, obj: { ok: true, summary } };
};
const parseSpeakerJson = (reply) => {
  const a = reply.indexOf("{");
  const b = reply.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  let j;
  try {
    j = JSON.parse(reply.slice(a, b + 1));
  } catch {
    return null;
  }
  if (!j || typeof j.summary !== "string" || !j.summary.trim() || !(j.gender === "m" || j.gender === "f" || j.gender === null)) return null;
  return { summary: j.summary.trim(), gender: j.gender };
};
const lmSpeaker = async (body) => {
  const speaker = body && body.speaker;
  if (typeof speaker !== "string" || !speaker.trim()) return { code: 400, obj: { ok: false, error: "speaker must be a non-empty string" } };
  if (speaker.length > 120) return { code: 400, obj: { ok: false, error: "speaker is over 120 chars" } };
  const lines = loadPack().chapters.flatMap((c) => c.lines);
  const needle = speaker.toLowerCase();
  const spoken = lines.filter((l) => l.speaker === speaker).slice(0, 40);
  const mentions = [];
  for (const l of lines) {
    if (mentions.length >= 20) break;
    if (l.speaker !== speaker && (l.en || "").toLowerCase().includes(needle)) mentions.push(l.en);
  }
  const user = [`Game: ${packLabel()}`, `Speaker: ${speaker}`, "", spoken.length ? `Lines they speak (first ${spoken.length}):` : "No lines where they are the speaker.", ...spoken.map((l, i) => `${i + 1}. ${l.en}`), "", mentions.length ? `Lines that mention them (first ${mentions.length}):` : "No lines mention them.", ...mentions.map((s, i) => `${i + 1}. ${s}`), "", "Answer the JSON now."].join("\n");
  const reply = await lmChat([{ role: "system", content: SPEAKER_SYSTEM }, { role: "user", content: user }]);
  const parsed = parseSpeakerJson(reply);
  if (!parsed) return { code: 502, obj: { ok: false, error: `speaker reply is not the expected JSON: ${reply}` } };
  sidecar.cast[speaker] = parsed;
  saveSidecar();
  return { code: 200, obj: { ok: true, summary: parsed.summary, gender: parsed.gender } };
};
const lmConfig = (raw) => {
  const body = tryParse(raw);
  if (body === null || typeof body !== "object" || Array.isArray(body)) return { code: 400, obj: { ok: false, error: "body must be a JSON object" } };
  let changed = false;
  if (body.url !== undefined) {
    let u;
    try { u = new URL(body.url); } catch {}
    if (!u || (u.protocol !== "http:" && u.protocol !== "https:")) return { code: 400, obj: { ok: false, error: "url must be an http(s) URL" } };
    sidecar.lm.url = body.url;
    changed = true;
  }
  if (body.model !== undefined) {
    if (typeof body.model !== "string" || !body.model.trim()) return { code: 400, obj: { ok: false, error: "model must be a non-empty string" } };
    sidecar.lm.model = body.model;
    changed = true;
  }
  if (changed) saveSidecar();
  return { code: 200, obj: { ok: true, lm: { url: lmUrl(), model: sidecar.lm.model || null } } };
};
console.log(`lm: ${lmUrl()}${sidecar.lm.model ? ` model ${sidecar.lm.model}` : " (model unset, notes " + SIDECAR + ")"}`);
// translation rules are the build skill's "4. Translate" rules, for target_lang th;
// style.genderless swaps the gender wording for the build skill's genderless rule
const translateSystem = (genderless) => [
  "You translate one line of a game script from English into Thai (target_lang th).",
  genderless
    ? "Genderless style: no ครับ ค่ะ คะ จ้า จ้ะ นะครับ นะคะ anywhere; first person is ฉัน, never ผม or หนู."
    : "The speaker's gender decides the wording: a male speaker uses ผม/ครับ, a female speaker uses ฉัน/ค่ะ, and a speaker with no known gender (including ???) stays neutral: ฉัน, never ครับ ค่ะ คะ.",
  "Glossary terms use their exact Thai spelling, given in the prompt.",
  'Keep "?", "!", "?!", "!!", "...", "…", "—" and quotation marks from the source, same form and same count. Drop only the statement full stop; a trailing "?" or "!" never disappears and the output never ends with ".".',
  "Numerals stay Arabic digits. Acronyms and codes (SPDM, Su-02Be) stay Latin.",
  "Translate what the line does in its scene, not word by word.",
  "Output ONLY the Thai translation of the last line of the user message, on a single line. No quotes, no speaker name, no brackets, no labels, no explanation.",
].join("\n");
const translateTitleSystem = [
  "You translate one title card of a game script from English into Thai.",
  "Translate the title as a title: concise, a single line, no politeness particles (ครับ ค่ะ คะ จ้า จ้ะ), no quotation marks.",
  "Glossary terms use their exact Thai spelling, given in the prompt.",
  'Keep "?", "!", "?!", "!!", "...", "…", "—" and quotation marks from the source, same form and same count. Drop only the statement full stop; a trailing "?" or "!" never disappears and the output never ends with ".".',
  "Numerals stay Arabic digits. Keep \"·\" separators.",
  "Output ONLY the Thai translation of the title, on a single line. No quotes, no brackets, no labels, no explanation.",
].join("\n");
const translatePrompt = (manifest, meta, lines, li, en) => {
  const l = lines[li];
  if (l.type === "title") {
    const titleEn = en || l.en;
    const terms = Object.entries(readGlossary()).filter(([k]) => k && titleEn.toLowerCase().includes(k.toLowerCase())).map(([k, v]) => `${k}=${v}`);
    const parts = [`Game: ${manifest.name || manifest.id || "?"}`, `Kind: ${l.part ? "part" : "chapter"} title card`];
    if (terms.length) parts.push(`Glossary: ${terms.join("; ")}`);
    const known = [meta.title_th, meta.subtitle_th].filter((t) => typeof t === "string" && t.trim());
    if (known.length) parts.push(`Existing titles for this chapter, match their style: ${known.join("; ")}`);
    parts.push("", "Translate this title into Thai. Output only the Thai:", titleEn);
    return [{ role: "system", content: translateTitleSystem }, { role: "user", content: parts.join("\n") }];
  }
  const cast = manifest.cast || {};
  const genderless = !!(manifest.style && manifest.style.genderless);
  const winEn = lines.slice(Math.max(0, li - 3), li + 4).map((x) => x.en || "").join("\n");
  const terms = Object.entries(readGlossary()).filter(([k]) => k && winEn.toLowerCase().includes(k.toLowerCase())).map(([k, v]) => `${k}=${v}`);
  const g = cast[l.speaker];
  const parts = [`Game: ${manifest.name || manifest.id || "?"}`, genderless ? `Speaker: ${l.speaker || "???"} (genderless style)` : `Speaker: ${l.speaker || "???"} (gender: ${g === "m" ? "male, uses ผม/ครับ" : g === "f" ? "female, uses ฉัน/ค่ะ" : "unknown, neutral — never ครับ/ค่ะ/คะ"})`];
  if (terms.length) parts.push(`Glossary: ${terms.join("; ")}`);
  const before = lines.slice(Math.max(0, li - 3), li);
  if (before.length) {
    parts.push("", "Context (before):");
    before.forEach((x, i) => {
      parts.push(`${i + 1}. ${x.speaker || "???"}: ${x.en}`);
      if (x.th) parts.push(`   th: ${x.th}`);
    });
  }
  const after = lines.slice(li + 1, li + 4);
  if (after.length) {
    parts.push("", "Context (after):");
    after.forEach((x, i) => parts.push(`${i + 1}. ${x.speaker || "???"}: ${x.en}`));
  }
  parts.push("", "Translate the LAST line of this message into Thai. Output only the Thai:", en || l.en);
  return [
    { role: "system", content: translateSystem(genderless) },
    { role: "user", content: parts.join("\n") },
  ];
};
const cleanThai = (s) => {
  let t = s.trim();
  const pairs = { '"': '"', "“": "”", "‘": "’", "'": "'" };
  for (const [a, b] of Object.entries(pairs)) {
    if (t.length >= 2 && t.startsWith(a) && t.endsWith(b)) {
      t = t.slice(1, -1).trim();
      break;
    }
  }
  t = t.replace(/^(?:text|th|thai|translation|output)\s*[:：]\s*/i, "");
  t = t.replace(/(?<!\.)\.$/, "");
  return t.replace(/\s*\r?\n\s*/g, " ").replace(/ {2,}/g, " ").trim();
};

// ---- glossary and cast (read fresh on every page GET) ----
const readGlossary = () => {
  const p = path.join(dirAbs, "glossary.json");
  if (!fs.existsSync(p)) return {};
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch (e) {
    throw new Error(`glossary.json does not parse: ${e.message}`);
  }
};
const STOP = new Set("i the a an and but or if so he she it they we you what who when where why how yes no okay ok chapter part episode".split(" "));
const TOKEN = /(?:[A-Z][A-Za-z0-9]*(?:[-'’][A-Za-z0-9]+)*)/g;
const LOWER_TOKEN = /(?:[a-z][A-Za-z0-9]*(?:[-'’][A-Za-z0-9]+)*)/g;
const glossaryEntries = () => {
  const glossary = readGlossary();
  const chapters = loadPack().chapters;
  const counts = new Map();
  const lowers = new Map();
  const bigrams = new Map();
  for (const c of chapters) {
    for (const l of c.lines) {
      const en = l.en || "";
      if (!en) continue;
      for (const m of en.matchAll(LOWER_TOKEN)) lowers.set(m[0].toLowerCase(), (lowers.get(m[0].toLowerCase()) || 0) + 1);
      const toks = [...en.matchAll(TOKEN)];
      for (const m of toks) counts.set(m[0], (counts.get(m[0]) || 0) + 1);
      for (let i = 0; i + 1 < toks.length; i++) {
        if (!/^\s*$/.test(en.slice(toks[i].index + toks[i][0].length, toks[i + 1].index))) continue;
        const bg = toks[i][0] + " " + toks[i + 1][0];
        bigrams.set(bg, (bigrams.get(bg) || 0) + 1);
      }
    }
  }
  const stopped = (t) => STOP.has(t.split(/['’]/)[0].toLowerCase());
  const cand = new Map();
  for (const [t, n] of counts) cand.set(t, n);
  for (const [bg, n] of bigrams) {
    if (n < 2 || bg.split(" ").some(stopped)) continue;
    cand.set(bg, n);
  }
  const entries = Object.entries(glossary).map(([term, th]) => {
    const re = new RegExp("\\b" + term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b", "g");
    let count = 0;
    for (const c of chapters) for (const l of c.lines) if (l.en) count += [...l.en.matchAll(re)].length;
    return { term, th, count, ex: true, sum: (sidecar.terms[term] || {}).summary || "" };
  });
  const seen = new Set(Object.keys(glossary));
  const rest = [...cand].filter(([t]) => !seen.has(t) && !stopped(t) && !lowers.has(t.toLowerCase())).sort((a, b) => b[1] - a[1] || collator.compare(a[0], b[0]));
  for (const [term, count] of rest) entries.push({ term, th: "", count, ex: false, sum: sidecar.terms[term] ? sidecar.terms[term].summary || "" : "" });
  return entries;
};
const speakerRows = () => {
  const counts = new Map();
  for (const c of loadPack().chapters) for (const l of c.lines) if (l.speaker) counts.set(l.speaker, (counts.get(l.speaker) || 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || collator.compare(a[0], b[0])).map(([name, count]) => ({ name, count }));
};

// ---- vendored Sarabun (woff2, inlined as base64 so the page stays offline) ----
const FONT_DIR = path.join(import.meta.dirname, "fonts");
const LATIN_RANGE = "U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD";
const THAI_RANGE = "U+02D7, U+0303, U+0331, U+0E01-0E5B, U+200C-200D, U+25CC";
const FONT_FILES = [
  ["Sarabun-Regular-latin.woff2", "400", LATIN_RANGE],
  ["Sarabun-Regular-thai.woff2", "400", THAI_RANGE],
  ["Sarabun-Bold-latin.woff2", "700", LATIN_RANGE],
  ["Sarabun-Bold-thai.woff2", "700", THAI_RANGE],
];
let fontCss = "";
let fontsLoaded = 0;
for (const [file, weight, range] of FONT_FILES) {
  let buf;
  try {
    buf = fs.readFileSync(path.join(FONT_DIR, file));
  } catch {
    console.error(`font ${file}: not found in ${FONT_DIR}, falling back to system fonts`);
    continue;
  }
  if (buf.subarray(0, 4).toString("latin1") !== "wOF2") {
    console.error(`font ${file}: missing wOF2 magic bytes, skipped`);
    continue;
  }
  fontCss += `@font-face{font-family:'Sarabun';font-style:normal;font-weight:${weight};font-display:swap;src:url(data:font/woff2;base64,${buf.toString("base64")}) format('woff2');unicode-range:${range};}`;
  fontsLoaded++;
}
console.log(`fonts: ${fontsLoaded}/${FONT_FILES.length} Sarabun subsets inlined`);

// ---- page ----
const escHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const CSS = `${fontCss}
:root {
  color-scheme: light;
  --bg: #fff; --fg: #2b2b2b; --muted: #888; --faint: #999; --fainter: #bbb;
  --border: #e2e2e2; --border-soft: #eee; --border-row: #f2f2f2;
  --nav-bg: #fff;
  --surface: #fafafa; --surface-hover: #efefef;
  --btn-border: #ddd; --btn-fg: #444;
  --input-bg: #fff; --input-border: #ddd;
  --row-alt: #fafafa; --row-hover: #eef4fb; --row-edit: #fdf6e3;
  --save-bg: #eaf2fb; --save-border: #93b4d8; --save-fg: #1d4e89; --save-hover: #dce9f7;
  --ok: #15803d; --warn: #b45309; --err: #dc2626;
  --spk-bg: #f0f0f0; --spk-fg: #444;
  --g-m: #6e8fb0; --g-f: #b07f9d;
  --ty-fg: #999; --ty-border: #e3e3e3;
  --ta-bg: #fff; --ta-border: #cbd5e1;
  --link: #1d4e89;
  --tab-on-bg: #eef2f7; --tab-on-border: #93b4d8; --tab-on-fg: #1d4e89;
}
[data-theme="dark"] {
  color-scheme: dark;
  --bg: #14171c; --fg: #d8d6d0; --muted: #8f95a1; --faint: #747b87; --fainter: #565d68;
  --border: #2b313b; --border-soft: #242a33; --border-row: #1e232b;
  --nav-bg: #181c22;
  --surface: #1d222a; --surface-hover: #262c36;
  --btn-border: #3a424e; --btn-fg: #c6cad2;
  --input-bg: #161a20; --input-border: #3a424e;
  --row-alt: #181c23; --row-hover: #20304a; --row-edit: #2e2a1a;
  --save-bg: #1f3a5f; --save-border: #41628c; --save-fg: #aecdf2; --save-hover: #264a78;
  --ok: #3fb950; --warn: #d29922; --err: #f85149;
  --spk-bg: #272d37; --spk-fg: #c6cad2;
  --g-m: #5d7fa5; --g-f: #a2719a;
  --ty-fg: #8f95a1; --ty-border: #3a424e;
  --ta-bg: #10141a; --ta-border: #3a424e;
  --link: #8ab4f8;
  --tab-on-bg: #262c36; --tab-on-border: #4d5a6e; --tab-on-fg: #eceae5;
}
* { box-sizing: border-box; }
[hidden] { display: none !important; }
html { scroll-behavior: smooth; }
body { margin: 0; font-family: 'Sarabun', 'Leelawadee UI', 'Segoe UI', Tahoma, sans-serif; font-size: var(--fs, 14px); line-height: 1.5; color: var(--fg); background: var(--bg); }
header { padding: 1.2em 1.5em .4em; }
h1 { margin: 0; font-size: 1.4em; }
h1 .stem { color: var(--faint); font-weight: 400; font-size: .78em; margin-right: .5em; }
.sub { color: var(--muted); margin: .2em 0 0; font-size: .85em; }
.ct { color: var(--muted); margin: .12em 0 0; }
.cv { color: var(--faint); margin: .12em 0 .4em; font-size: .82em; }
nav { position: sticky; top: 0; z-index: 5; background: var(--nav-bg); border-bottom: 1px solid var(--border); padding: .5em 1.5em .6em; display: flex; flex-wrap: wrap; gap: .45em; align-items: center; }
nav .grow { flex: 1 1 0; }
nav .c { border: 1px solid var(--btn-border); background: var(--surface); border-radius: 6px; padding: .22em .55em; font: inherit; font-size: .8em; cursor: pointer; color: var(--btn-fg); text-decoration: none; }
nav .c:hover { background: var(--surface-hover); }
nav .c .t { color: var(--muted); max-width: 15em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; display: inline-block; vertical-align: bottom; }
nav .c i { font-style: normal; color: var(--faint); margin-left: .3em; font-size: .92em; }
.fs { display: inline-flex; align-items: center; gap: .12em; }
.fs .fsv { color: var(--muted); font-size: .8em; min-width: 1.4em; text-align: center; }
#q { font: inherit; flex: 1 1 15em; max-width: 22em; padding: .28em .6em; border: 1px solid var(--input-border); border-radius: 6px; background: var(--input-bg); color: var(--fg); }
#count { color: var(--muted); font-size: .8em; white-space: nowrap; }
#savebtn { font: inherit; font-size: .8em; border: 1px solid var(--save-border); background: var(--save-bg); border-radius: 6px; padding: .22em .8em; cursor: pointer; color: var(--save-fg); }
#savebtn:hover { background: var(--save-hover); }
#status { font-size: .78em; color: var(--warn); white-space: nowrap; }
#status.ok { color: var(--ok); }
#status.err { color: var(--err); }
#status.unsaved::before { content: "\\25CF "; }
main { padding: 0 1.5em 4em; }
.cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(19em, 1fr)); gap: .7em; padding-top: 1.2em; }
.card { display: flex; flex-direction: column; gap: .15em; border: 1px solid var(--border); background: var(--surface); border-radius: 8px; padding: .7em .9em; text-decoration: none; color: var(--fg); }
.card:hover { background: var(--surface-hover); border-color: var(--btn-border); }
.card .stem { color: var(--link); font-size: .85em; font-weight: 700; }
.card .t-en { font-weight: 700; }
.card .t-th { color: var(--muted); overflow-wrap: anywhere; }
.card .cv { color: var(--faint); font-size: .8em; margin: 0; }
.card i { font-style: normal; color: var(--muted); font-size: .78em; margin-top: .15em; }
#tabs { display: flex; flex-wrap: wrap; gap: .4em; padding: 1em 0 .8em; border-bottom: 1px solid var(--border-soft); }
.tab { font: inherit; font-size: .8em; border: 1px solid var(--btn-border); background: var(--surface); color: var(--btn-fg); border-radius: 6px; padding: .22em .7em; cursor: pointer; }
.tab i { font-style: normal; color: var(--faint); margin-left: .3em; font-size: .92em; }
.tab.on { background: var(--tab-on-bg); border-color: var(--tab-on-border); color: var(--tab-on-fg); font-weight: 700; }
.tab.on i { color: inherit; }
#rows { padding-top: .4em; }
.row { display: grid; grid-template-columns: 3.2em 10.5em 1fr 1fr; gap: 0 1.1em; padding: .3em .2em; border-bottom: 1px solid var(--border-row); }
#rows .row:nth-child(even) { background: var(--row-alt); }
#rows .row.editing { background: var(--row-edit); }
.idx { color: var(--fainter); font-size: .75em; text-align: right; padding-top: .3em; font-variant-numeric: tabular-nums; }
.meta { display: flex; flex-direction: column; align-items: flex-start; gap: .28em; padding-top: .18em; min-width: 0; }
.spk { background: var(--spk-bg); border-radius: 4px; padding: .08em .45em; font-size: .76em; color: var(--spk-fg); max-width: 100%; overflow-wrap: anywhere; }
.g { display: inline-block; min-width: 1.1em; text-align: center; border-radius: 999px; color: #fff; font-size: .8em; padding: .02em .3em; margin-left: .3em; font-weight: 600; }
.g-m { background: var(--g-m); }
.g-f { background: var(--g-f); }
.ty { font-size: .64em; text-transform: uppercase; letter-spacing: .07em; color: var(--ty-fg); border: 1px solid var(--ty-border); border-radius: 3px; padding: .06em .4em; }
.en, .th { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; min-width: 0; }
.row:not(.editing) .en, .row:not(.editing) .th { cursor: pointer; }
.row:not(.editing) .en:hover, .row:not(.editing) .th:hover { background: var(--row-hover); }
.ecell { min-width: 0; display: flex; flex-direction: column; gap: .25em; }
textarea { width: 100%; font: inherit; line-height: 1.45; padding: .3em .45em; border: 1px solid var(--ta-border); border-radius: 4px; background: var(--ta-bg); color: inherit; resize: vertical; min-height: 4.5em; }
label.f { display: flex; flex-direction: column; gap: .1em; width: 100%; min-width: 0; }
label.f span { font-size: .62em; text-transform: uppercase; letter-spacing: .07em; color: var(--faint); }
label.f input { font: inherit; padding: .15em .4em; border: 1px solid var(--ta-border); border-radius: 4px; width: 100%; color: inherit; background: var(--ta-bg); min-width: 0; }
.bad { border-color: var(--err) !important; outline: 1px solid var(--err); }
.enwarn { display: none; color: var(--warn); font-size: .74em; }
.enwarn.show { display: block; }
.rowbtns { display: flex; gap: .4em; margin-top: .15em; }
.rowbtns button { font: inherit; font-size: .74em; padding: .12em .7em; border-radius: 4px; border: 1px solid var(--ta-border); background: var(--surface); cursor: pointer; color: inherit; }
.rowbtns .b-save { border-color: var(--save-border); background: var(--save-bg); color: var(--save-fg); }
.rowbtns button:hover { background: var(--surface-hover); }
.trow { display: grid; grid-template-columns: 13em minmax(10em, 1fr) 3.5em minmax(12em, 1.1fr); gap: .2em 1.1em; padding: .35em .2em; border-bottom: 1px solid var(--border-row); align-items: center; }
#rows .trow:nth-child(even) { background: var(--row-alt); }
#rows .trow.dirty { background: var(--row-edit); }
#rows .trow.del { opacity: .45; }
#rows .trow.del .term { text-decoration: line-through; }
.trow .term { font-weight: 700; overflow-wrap: anywhere; }
.trow .termth { font: inherit; padding: .15em .4em; border: 1px solid var(--ta-border); border-radius: 4px; width: 100%; color: inherit; background: var(--ta-bg); }
.trow select { font: inherit; padding: .15em .3em; border: 1px solid var(--ta-border); border-radius: 4px; background: var(--ta-bg); color: inherit; }
.cbadge { font-size: .7em; color: var(--muted); border: 1px solid var(--ty-border); border-radius: 999px; padding: .05em .5em; font-variant-numeric: tabular-nums; justify-self: start; }
main.cast .trow { grid-template-columns: minmax(10em, 15em) 3.5em 5em minmax(12em, 1fr); }
.pill { display: inline-flex; align-items: center; gap: .35em; font-size: .78em; color: var(--muted); }
.pill .dot { width: .6em; height: .6em; border-radius: 999px; background: var(--fainter); }
.pill .dot.on { background: var(--ok); }
#lmmodel { font: inherit; font-size: .8em; max-width: 13em; padding: .12em .3em; border: 1px solid var(--input-border); border-radius: 6px; background: var(--input-bg); color: var(--fg); }
#aistatus { font-size: .78em; color: var(--ok); max-width: 24em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#aistatus.err { color: var(--err); }
.sumcell { display: flex; flex-direction: column; gap: .25em; min-width: 0; }
.sumedit { font: inherit; font-size: .8em; line-height: 1.45; color: var(--muted); width: 100%; min-height: 2.4em; padding: .1em .25em; border: 1px solid transparent; border-radius: 4px; background: transparent; resize: vertical; field-sizing: content; }
.sumedit:hover, .sumedit:focus { border-color: var(--ta-border); background: var(--ta-bg); }
.sugg { font-size: .74em; color: var(--warn); white-space: nowrap; }
`;
// runs before the body renders, so a dark reader never flashes light
const HEAD_JS = `<script>(function(){try{var t=localStorage.getItem("proof.theme");if(t==="dark")document.documentElement.dataset.theme="dark";var v=parseInt(localStorage.getItem("proof.fs"),10);if(v>=12&&v<=20)document.documentElement.style.setProperty("--fs",v+"px");}catch(e){}})();</script>`;
const CONTROLS_JS = `const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
(function(){
var root=document.documentElement;
var themebtn=document.getElementById("themebtn");
function theme(){return root.dataset.theme==="dark"?"dark":"light";}
function paintTheme(){themebtn.textContent="theme: "+theme();}
themebtn.addEventListener("click",function(){
  root.dataset.theme=theme()==="dark"?"light":"dark";
  try{localStorage.setItem("proof.theme",root.dataset.theme);}catch(e){}
  paintTheme();
});
paintTheme();
var fs=14;
try{var v=parseInt(localStorage.getItem("proof.fs"),10);if(v>=12&&v<=20)fs=v;}catch(e){}
var fsval=document.getElementById("fsval");
function paintFs(){fsval.textContent=fs;}
function setFs(n){fs=Math.min(20,Math.max(12,n));root.style.setProperty("--fs",fs+"px");try{localStorage.setItem("proof.fs",String(fs));}catch(e){}paintFs();}
document.getElementById("fsminus").addEventListener("click",function(){setFs(fs-1);});
document.getElementById("fsplus").addEventListener("click",function(){setFs(fs+1);});
paintFs();
})();`;
const CONTROLS_HTML = '<span class="grow"></span><span class="fs"><button class="c" id="fsminus" title="decrease font size">A&minus;</button><span class="fsv" id="fsval"></span><button class="c" id="fsplus" title="increase font size">A+</button></span><button class="c" id="themebtn" title="toggle dark theme"></button>';
// shared LM Studio control block for the AI pages
const LM_HTML = '<span class="pill" id="pill" title="checking LM Studio"><span class="dot" id="pilldot"></span>LM Studio</span><select id="lmmodel" title="model for AI assists"></select>';
const LM_JS = `
var pillDot = document.getElementById("pilldot");
var pill = document.getElementById("pill");
var lmSel = document.getElementById("lmmodel");
var aistatus = document.getElementById("aistatus");
var aiTimer = null;
function aiNote(msg, cls) {
  clearTimeout(aiTimer);
  aistatus.className = cls || "ok";
  aistatus.textContent = msg;
  aiTimer = setTimeout(function() { aistatus.textContent = ""; aistatus.className = ""; }, 8000);
}
function aiErr(msg) { aiNote(msg, "err"); }
function aiPost(path, body) {
  return fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then(function(r) {
    return r.json().catch(function() { return null; }).then(function(j) {
      if (r.ok && j && j.ok) return j;
      throw new Error(j && j.error ? j.error : "HTTP " + r.status);
    });
  });
}
async function lmStatus() {
  try {
    const j = await (await fetch("/lm/status")).json();
    pillDot.classList.toggle("on", !!j.ok);
    pill.title = j.ok ? j.url : (j.error || "unreachable");
    lmSel.innerHTML = j.ok && j.models.length
      ? j.models.map(function(m) { return '<option value="' + esc(m) + '"' + (m === j.model ? " selected" : "") + ">" + esc(m) + "</option>"; }).join("")
      : '<option value="">' + (j.ok ? "no models" : "offline") + "</option>";
  } catch (e) {
    pillDot.classList.remove("on");
    pill.title = e.message;
    lmSel.innerHTML = '<option value="">offline</option>';
  }
}
lmSel.addEventListener("change", function() {
  aiPost("/lm/config", { model: lmSel.value }).then(function() { aiNote("model: " + lmSel.value); }, function(e) { aiErr("model: " + e.message); lmStatus(); });
});
lmStatus();
`;
const page = (title, bodyHtml, mainJs) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escHtml(title)} — proof</title>
<style>${CSS}</style>
${HEAD_JS}
</head>
<body>
${bodyHtml}
<script>${CONTROLS_JS}</script>
${mainJs ? `<script>${mainJs}</script>` : ""}
</body>
</html>
`;

const indexPage = ({ manifest, chapters, total }) => {
  const cards = chapters.map((c) => `<a class="card" href="/ch/${encodeURIComponent(c.stem)}"><span class="stem">${escHtml(c.stem)}</span><span class="t-en">${escHtml(c.title_en || c.stem)}</span>${c.title_th ? `<span class="t-th">${escHtml(c.title_th)}</span>` : ""}<span class="cv">${c.game_version ? "v" + escHtml(c.game_version) : ""}</span><i>${c.count} lines</i></a>`).join("");
  const body = `<header><h1>${escHtml(manifest.name || manifest.id || "pack")}</h1><p class="sub">pack ${escHtml(manifest.id || "?")} · version ${escHtml(manifest.version || "?")} · ${total} lines · ${escHtml(manifest.source_lang || "en")} → ${escHtml(manifest.target_lang || "th")} · ${chapters.length} chapter${chapters.length === 1 ? "" : "s"}</p></header>
<nav><a class="c" href="/glossary">glossary</a><a class="c" href="/cast">cast</a>${CONTROLS_HTML}</nav>
<main><div class="cards">${cards}</div></main>`;
  return page(manifest.name || manifest.id || "pack", body, null);
};

const CHAPTER_JS = `
const DATA = JSON.parse(document.getElementById("data").textContent);
const CH = DATA.chapters[0];
const haystack = (l) => ((l.en || "") + "\\n" + (l.th || "") + "\\n" + (l.speaker || "")).toLowerCase();
const metaHtml = (l) => {
  let meta = "";
  if (l.speaker) {
    const g = DATA.cast[l.speaker];
    meta += '<span class="spk">' + esc(l.speaker) + (g === "m" || g === "f" ? '<b class="g g-' + g + '">' + g + '</b>' : "") + '</span>';
  }
  if (l.type && l.type !== "dialog") meta += '<span class="ty">' + esc(l.type) + '</span>';
  meta += '<span class="rowbtns"><button class="b-ai" title="translate this line with the local model">AI</button></span>';
  return meta;
};
const rowHtml = (li, l) => '<div class="row" data-ch="0" data-li="' + li + '" data-s="' + esc(haystack(l)) + '"><span class="idx">' + (li + 1) + '</span><span class="meta">' + metaHtml(l) + '</span><p class="en" title="click to edit">' + esc(l.en) + '</p><p class="th" title="click to edit">' + esc(l.th || "") + '</p></div>';
const q = document.getElementById("q");
const count = document.getElementById("count");
const savebtn = document.getElementById("savebtn");
const status = document.getElementById("status");
const tabs = document.getElementById("tabs");
const rows = document.getElementById("rows");
let activeKey = null;
let aiRunning = false;
let aiStop = false;
function groups() {
  const g = new Map();
  for (let i = 0; i < CH.lines.length; i++) {
    const l = CH.lines[i];
    const key = l.part === undefined ? "" : String(l.part);
    if (!g.has(key)) g.set(key, { key: key, num: l.part, idxs: [] });
    g.get(key).idxs.push(i);
  }
  return [...g.values()].sort((a, b) => (a.key === "" ? -1 : b.key === "" ? 1 : a.num - b.num));
}
function renderTabs() {
  const gs = groups();
  if (activeKey === null || !gs.some((x) => x.key === activeKey)) activeKey = gs.length ? gs[0].key : null;
  tabs.innerHTML = gs.map((g) => '<button class="tab' + (g.key === activeKey ? " on" : "") + '" data-k="' + esc(g.key) + '">' + (g.key === "" ? "Opening" : "Part " + esc(g.key)) + " <i>" + g.idxs.length + "</i></button>").join("") + '<button class="tab" id="aibatch" hidden></button>';
}
function renderRows() {
  const g = groups().find((x) => x.key === activeKey);
  rows.innerHTML = g ? g.idxs.map((li) => rowHtml(li, CH.lines[li])).join("") : "";
  paintBatch();
}
function runSearch() {
  const s = q.value.trim().toLowerCase();
  let hits = 0, total = 0;
  for (const r of rows.querySelectorAll(".row")) {
    total++;
    const m = !s || r.dataset.s.indexOf(s) >= 0;
    r.hidden = !m;
    if (m) hits++;
  }
  count.textContent = s ? hits + " / " + total + " lines" : total + " lines";
}
tabs.addEventListener("click", (e) => {
  const b = e.target.closest(".tab");
  if (!b) return;
  if (b.id === "aibatch") { runBatch(); return; }
  if (b.dataset.k === activeKey) return;
  activeKey = b.dataset.k;
  renderTabs();
  renderRows();
  runSearch();
});
q.addEventListener("input", runSearch);
renderTabs();
renderRows();
runSearch();

// ---- editing ----
const dirty = new Map();
const chByStem = new Map(DATA.chapters.map((c) => [c.stem, c]));
let toastTimer = null;
let saving = false;
function updateDirtyUi() {
  clearTimeout(toastTimer);
  status.className = "";
  savebtn.hidden = !dirty.size;
  let n = 0;
  for (const v of dirty.values()) n += v;
  status.textContent = n ? "unsaved " + n + " change" + (n === 1 ? "" : "s") + " in " + dirty.size + " chapter" + (dirty.size === 1 ? "" : "s") : "";
  status.classList.toggle("unsaved", n > 0);
}
function toast(msg, cls) {
  clearTimeout(toastTimer);
  status.className = cls || "ok";
  status.textContent = msg;
  toastTimer = setTimeout(updateDirtyUi, 2500);
}
function markDirty(stem) {
  dirty.set(stem, (dirty.get(stem) || 0) + 1);
  updateDirtyUi();
}
function renderRow(row) {
  const li = +row.dataset.li;
  const l = CH.lines[li];
  row.classList.remove("editing");
  row.dataset.s = haystack(l);
  row.innerHTML = '<span class="idx">' + (li + 1) + '</span><span class="meta">' + metaHtml(l) + '</span><p class="en" title="click to edit">' + esc(l.en) + '</p><p class="th" title="click to edit">' + esc(l.th) + '</p>';
}
function enterEdit(row) {
  const l = CH.lines[+row.dataset.li];
  row.classList.add("editing");
  const origEn = l.en || "";
  row.innerHTML = '<span class="idx">' + (+row.dataset.li + 1) + '</span><span class="meta">' +
    '<label class="f"><span>speaker</span><input class="f-spk" value="' + esc(l.speaker || "") + '"></label>' +
    '<label class="f"><span>type</span><input class="f-ty" value="' + esc(l.type || "") + '"></label>' +
    '<label class="f"><span>part</span><input class="f-part" inputmode="numeric" value="' + (l.part === undefined ? "" : esc(l.part)) + '"></label>' +
    '<span class="rowbtns"><button class="b-save">save</button><button class="b-cancel">cancel</button></span></span>' +
    '<span class="ecell"><textarea class="f-en">' + esc(l.en || "") + '</textarea><span class="enwarn">en is the lookup key: the app matches the captured screen text against it</span></span>' +
    '<span class="ecell"><textarea class="f-th">' + esc(l.th || "") + '</textarea></span>';
  const taEn = row.querySelector(".f-en");
  const warn = row.querySelector(".enwarn");
  taEn.addEventListener("input", () => warn.classList.toggle("show", taEn.value !== origEn));
  row.querySelector(".f-th").focus();
}
function cancelEdit(row) {
  renderRow(row);
}
function saveEdit(row) {
  const li = +row.dataset.li;
  const l = CH.lines[li];
  const enV = row.querySelector(".f-en").value;
  const thV = row.querySelector(".f-th").value;
  const spV = row.querySelector(".f-spk").value.trim();
  const tyV = row.querySelector(".f-ty").value.trim();
  const pv = row.querySelector(".f-part").value.trim();
  for (const el of row.querySelectorAll(".bad")) el.classList.remove("bad");
  let bad = null;
  let part;
  if (!enV.trim()) bad = row.querySelector(".f-en");
  else if (pv !== "") {
    const n = Number(pv);
    if (!Number.isInteger(n) || n < 1) bad = row.querySelector(".f-part");
    else part = n;
  }
  if (bad) { bad.classList.add("bad"); bad.focus(); return; }
  const oldPart = l.part;
  l.en = enV;
  l.th = thV;
  if (spV === "") delete l.speaker; else l.speaker = spV;
  if (tyV === "") delete l.type; else l.type = tyV;
  if (part === undefined) delete l.part; else l.part = part;
  markDirty(CH.stem);
  renderRow(row);
  if (oldPart !== l.part) {
    const key = l.part === undefined ? "" : String(l.part);
    if (key !== activeKey) row.remove();
    const before = activeKey;
    renderTabs();
    if (activeKey !== before) renderRows();
  }
  if (q.value) runSearch();
}
document.addEventListener("click", (e) => {
  const row = e.target.closest(".row");
  if (!row) return;
  if (row.classList.contains("editing")) {
    if (e.target.closest(".b-save")) saveEdit(row);
    else if (e.target.closest(".b-cancel")) cancelEdit(row);
    return;
  }
  if (e.target.closest(".b-ai")) { aiTranslate(row); return; }
  if (e.target.closest(".en") || e.target.closest(".th")) enterEdit(row);
});
document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); saveAll(); return; }
  const row = e.target.closest ? e.target.closest(".row.editing") : null;
  if (!row) return;
  if (e.key === "Escape") cancelEdit(row);
  else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); saveEdit(row); }
});
async function saveAll() {
  if (saving || !dirty.size) return;
  saving = true;
  const targets = [...dirty.keys()];
  let okN = 0;
  let lastErr = null;
  for (const stem of targets) {
    const ch = chByStem.get(stem);
    try {
      const r = await fetch("/save/" + encodeURIComponent(stem), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(ch.lines) });
      const j = await r.json().catch(() => null);
      if (r.ok && j && j.ok) {
        dirty.delete(stem);
        updateDirtyUi();
        okN++;
      } else lastErr = j && j.error ? j.error : "HTTP " + r.status;
    } catch (e) {
      lastErr = e.message;
    }
  }
  saving = false;
  if (lastErr) toast("save failed: " + lastErr, "err");
  else toast("saved " + okN + " chapter" + (okN === 1 ? "" : "s"));
}
// ---- AI translate ----
async function aiTranslateInner(li) {
  const j = await aiPost("/lm/translate", { stem: CH.stem, li: li, en: CH.lines[li].en });
  CH.lines[li].th = j.th;
  markDirty(CH.stem);
  const cur = rows.querySelector('.row[data-li="' + li + '"]');
  if (cur && !cur.classList.contains("editing")) renderRow(cur);
}
async function aiTranslate(row) {
  const li = +row.dataset.li;
  const btn = row.querySelector(".b-ai");
  if (!btn || btn.dataset.busy) return;
  btn.dataset.busy = "1";
  btn.textContent = "…";
  try {
    await aiTranslateInner(li);
    paintBatch();
  } catch (e) {
    aiErr(e.message);
  }
  const cur = rows.querySelector('.row[data-li="' + li + '"] .b-ai');
  if (cur) { delete cur.dataset.busy; cur.textContent = "AI"; }
}
function paintBatch() {
  const btn = document.getElementById("aibatch");
  if (!btn) return;
  if (aiRunning) { btn.hidden = false; btn.textContent = "stop AI"; return; }
  const g = groups().find((x) => x.key === activeKey);
  const n = g ? g.idxs.filter((li) => !(CH.lines[li].th || "").trim()).length : 0;
  btn.hidden = !n;
  btn.textContent = "translate empty TH (" + n + ")";
}
async function runBatch() {
  if (aiRunning) { aiStop = true; return; }
  const g = groups().find((x) => x.key === activeKey);
  const targets = g ? g.idxs.filter((li) => !(CH.lines[li].th || "").trim()) : [];
  if (!targets.length) return;
  aiRunning = true;
  aiStop = false;
  paintBatch();
  let done = 0, failed = 0, firstErr = null;
  for (const li of targets) {
    if (aiStop) break;
    status.className = "";
    status.textContent = "AI " + done + "/" + targets.length + "…";
    const row = rows.querySelector('.row[data-li="' + li + '"]');
    try {
      if (row && row.classList.contains("editing")) throw new Error("row is being edited");
      await aiTranslateInner(li);
      done++;
    } catch (e) {
      failed++;
      if (!firstErr) firstErr = e.message;
    }
    paintBatch();
  }
  aiRunning = false;
  aiStop = false;
  paintBatch();
  toast("AI done " + done + (failed ? ", failed " + failed + " — first: " + firstErr.slice(0, 120) : ""), failed && !done ? "err" : "ok");
}
savebtn.addEventListener("click", saveAll);
window.addEventListener("beforeunload", (e) => {
  if (dirty.size) {
    e.preventDefault();
    e.returnValue = "";
  }
});
`;

const chapterPage = ({ manifest, chapter }) => {
  const i = files.indexOf(chapter.stem + ".jsonl");
  const neighbor = (j) => {
    if (j < 0 || j >= files.length) return null;
    const s = files[j].replace(/\.jsonl$/, "");
    return { stem: s, title: chapterMeta(manifest, s).title_en || s };
  };
  const blob = {
    pack: { id: manifest.id, name: manifest.name, version: manifest.version, source_lang: manifest.source_lang, target_lang: manifest.target_lang },
    cast: manifest.cast || {},
    total: chapter.lines.length,
    chapters: [chapter],
    prev: neighbor(i - 1),
    next: neighbor(i + 1),
  };
  // every "<" becomes \u003C, so "</script>" inside translated text cannot break out of the tag
  const blobJson = JSON.stringify(blob).replace(/</g, "\\u003C");
  const cv = [];
  if (chapter.game_version) cv.push("v" + escHtml(chapter.game_version));
  if (chapter.subtitle_en) cv.push(escHtml(chapter.subtitle_en));
  if (chapter.subtitle_th) cv.push(escHtml(chapter.subtitle_th));
  cv.push(chapter.lines.length + " lines");
  const navLinks = ['<a class="c" href="/">index</a>'];
  if (blob.prev) navLinks.push(`<a class="c" href="/ch/${encodeURIComponent(blob.prev.stem)}" title="${escHtml(blob.prev.title)}">&larr; ${escHtml(blob.prev.stem)}</a>`);
  if (blob.next) navLinks.push(`<a class="c" href="/ch/${encodeURIComponent(blob.next.stem)}" title="${escHtml(blob.next.title)}">${escHtml(blob.next.stem)} &rarr;</a>`);
  navLinks.push('<a class="c" href="/glossary">glossary</a><a class="c" href="/cast">cast</a>');
  const body = `<header><h1><span class="stem">${escHtml(chapter.stem)}</span>${escHtml(chapter.title_en || chapter.stem)}</h1>${chapter.title_th ? `<p class="ct">${escHtml(chapter.title_th)}</p>` : ""}<p class="cv">${cv.join(" · ")}</p></header>
<nav>${navLinks.join("")}${LM_HTML}<input id="q" type="search" placeholder="Search EN / TH / speaker" autocomplete="off"><span id="count"></span><button id="savebtn" hidden>save</button><span id="status"></span><span id="aistatus"></span>${CONTROLS_HTML}</nav>
<main><div id="tabs"></div><div id="rows"></div></main>
<script type="application/json" id="data">${blobJson}</script>`;
  return page(`${chapter.stem} — ${manifest.name || manifest.id || "pack"}`, body, CHAPTER_JS + LM_JS);
};

const packLabel = () => {
  try {
    const m = readManifest();
    return m.name || m.id || "pack";
  } catch {
    return "pack";
  }
};

const GLOSSARY_JS = `
const DATA = JSON.parse(document.getElementById("data").textContent);
const rows = document.getElementById("rows");
const q = document.getElementById("q");
const count = document.getElementById("count");
const savebtn = document.getElementById("savebtn");
const status = document.getElementById("status");
const rowHtml = (e) => '<div class="trow" data-t="' + esc(e.term) + '" data-s="' + esc((e.term + " " + e.th + " " + (e.sum || "")).toLowerCase()) + '">'
  + '<span class="term">' + esc(e.term) + '</span>'
  + '<input class="termth" value="' + esc(e.th) + '" placeholder="Thai spelling">'
  + '<span class="cbadge">' + e.count + '</span>'
  + '<span class="sumcell"><textarea class="sumedit">' + esc(e.sum || "") + '</textarea><span class="rowbtns"><button class="b-ai" title="ask LM Studio what this term is">AI</button>' + (e.ex ? '<button class="b-del" title="drop this key on save">del</button>' : "") + '</span></span>'
  + '</div>';
rows.innerHTML = DATA.entries.map(rowHtml).join("");
const rowByTerm = new Map();
for (const row of rows.querySelectorAll(".trow")) rowByTerm.set(row.dataset.t, row);
const aibatch = document.getElementById("aibatch");
let sumRunning = false;
let sumStop = false;
function paintBatch() {
  if (sumRunning) { aibatch.textContent = "stop AI"; return; }
  const n = DATA.entries.filter((e) => e.ex && !(e.sum || "").trim()).length;
  aibatch.hidden = !n;
  aibatch.textContent = "summarize all (" + n + ")";
}
async function commitSummary(e, text) {
  await aiPost("/save/summary", { kind: "term", key: e.term, summary: text });
  e.sum = text;
  const row = rowByTerm.get(e.term);
  if (row) {
    row.querySelector(".sumedit").value = e.sum;
    row.dataset.s = (e.term + " " + e.th + " " + (e.sum || "")).toLowerCase();
  }
  paintBatch();
}
async function summarizeTerm(e) {
  const j = await aiPost("/lm/term", { term: e.term });
  await commitSummary(e, j.summary);
}
async function summarizeAll() {
  if (sumRunning) { sumStop = true; return; }
  const targets = DATA.entries.filter((e) => e.ex && !(e.sum || "").trim());
  if (!targets.length) return;
  sumRunning = true;
  sumStop = false;
  paintBatch();
  let done = 0, failed = 0, firstErr = null;
  for (const e of targets) {
    if (sumStop) break;
    status.className = "";
    status.textContent = "AI " + done + "/" + targets.length + "…";
    try {
      await summarizeTerm(e);
      done++;
    } catch (err) {
      failed++;
      if (!firstErr) firstErr = err.message;
    }
  }
  sumRunning = false;
  sumStop = false;
  paintBatch();
  toast("summarized " + done + (failed ? ", failed " + failed + " — first: " + firstErr.slice(0, 120) : ""), failed && !done ? "err" : "ok");
}
aibatch.addEventListener("click", summarizeAll);
paintBatch();
let dirtyN = 0;
let toastTimer = null;
let saving = false;
function updateDirtyUi() {
  clearTimeout(toastTimer);
  status.className = "";
  savebtn.hidden = !dirtyN;
  status.textContent = dirtyN ? "unsaved " + dirtyN + " change" + (dirtyN === 1 ? "" : "s") : "";
  status.classList.toggle("unsaved", dirtyN > 0);
}
function toast(msg, cls) {
  clearTimeout(toastTimer);
  status.className = cls || "ok";
  status.textContent = msg;
  toastTimer = setTimeout(updateDirtyUi, 2500);
}
function markDirty(row) {
  if (row.dataset.dirty) return;
  row.dataset.dirty = "1";
  row.classList.add("dirty");
  dirtyN++;
  updateDirtyUi();
}
rows.addEventListener("input", (e) => {
  if (e.target.classList.contains("termth")) markDirty(e.target.closest(".trow"));
});
rows.addEventListener("change", async (e) => {
  if (!e.target.classList.contains("sumedit")) return;
  const entry = DATA.entries.find((x) => x.term === e.target.closest(".trow").dataset.t);
  try {
    await commitSummary(entry, e.target.value);
  } catch (err) {
    aiErr(err.message);
  }
});
rows.addEventListener("click", async (e) => {
  const b = e.target.closest(".b-del");
  if (b) {
    const row = b.closest(".trow");
    markDirty(row);
    if (row.dataset.del) { delete row.dataset.del; row.classList.remove("del"); b.textContent = "del"; }
    else { row.dataset.del = "1"; row.classList.add("del"); b.textContent = "keep"; }
    return;
  }
  const ai = e.target.closest(".b-ai");
  if (!ai || ai.dataset.busy) return;
  const row = ai.closest(".trow");
  const entry = DATA.entries.find((x) => x.term === row.dataset.t);
  ai.dataset.busy = "1";
  ai.textContent = "…";
  try {
    await summarizeTerm(entry);
    paintBatch();
  } catch (err) {
    aiErr(err.message);
  }
  delete ai.dataset.busy;
  ai.textContent = "AI";
});
function runSearch() {
  const s = q.value.trim().toLowerCase();
  let hits = 0, total = 0;
  for (const row of rows.querySelectorAll(".trow")) {
    total++;
    const m = !s || row.dataset.s.indexOf(s) >= 0;
    row.hidden = !m;
    if (m) hits++;
  }
  count.textContent = s ? hits + " / " + total + " terms" : total + " terms";
}
q.addEventListener("input", runSearch);
runSearch();
async function saveAll() {
  if (saving || !dirtyN) return;
  saving = true;
  const out = {};
  for (const row of rows.querySelectorAll(".trow")) {
    if (row.dataset.del) continue;
    const v = row.querySelector(".termth").value.trim();
    if (v) out[row.dataset.t] = v;
  }
  try {
    const r = await fetch("/save/glossary", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(out) });
    const j = await r.json().catch(() => null);
    if (r.ok && j && j.ok) {
      dirtyN = 0;
      for (const row of rows.querySelectorAll(".trow")) { delete row.dataset.dirty; row.classList.remove("dirty"); }
      updateDirtyUi();
      toast("saved " + j.terms + " term" + (j.terms === 1 ? "" : "s"));
    } else toast("save failed: " + (j && j.error ? j.error : "HTTP " + r.status), "err");
  } catch (e) {
    toast("save failed: " + e.message, "err");
  }
  saving = false;
}
savebtn.addEventListener("click", saveAll);
document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); saveAll(); }
});
window.addEventListener("beforeunload", (e) => {
  if (dirtyN) { e.preventDefault(); e.returnValue = ""; }
});
`;

const glossaryPage = (entries) => {
  const existingN = entries.filter((e) => e.ex).length;
  const blobJson = JSON.stringify({ entries }).replace(/</g, "\\u003C");
  const body = `<header><h1>glossary — ${escHtml(packLabel())}</h1><p class="sub">${existingN} in glossary.json · ${entries.length - existingN} new candidates from the script · save writes glossary.json</p></header>
<nav><a class="c" href="/">index</a><a class="c" href="/cast">cast</a>${LM_HTML}<input id="q" type="search" placeholder="Search term or Thai" autocomplete="off"><span id="count"></span><button class="tab" id="aibatch" hidden>summarize all</button><button id="savebtn" hidden>save</button><span id="status"></span><span id="aistatus"></span>${CONTROLS_HTML}</nav>
<main><div id="rows"></div></main>
<script type="application/json" id="data">${blobJson}</script>`;
  return page(`glossary — ${packLabel()}`, body, GLOSSARY_JS + LM_JS);
};

const CAST_JS = `
const DATA = JSON.parse(document.getElementById("data").textContent);
const rows = document.getElementById("rows");
const status = document.getElementById("status");
const gsel = (g) => '<select class="gsel"><option value=""' + (g ? "" : " selected") + '>&mdash;</option><option value="m"' + (g === "m" ? " selected" : "") + '>m</option><option value="f"' + (g === "f" ? " selected" : "") + '>f</option></select>';
const suggHtml = (s) => (s.sg === "m" || s.sg === "f") && s.sg !== s.g
  ? '<span class="sugg">AI: ' + s.sg + ' <button class="b-apply" title="set the gender select to the AI suggestion">apply</button></span>'
  : '<span class="sugg" hidden></span>';
const rowHtml = (s) => '<div class="trow" data-spk="' + esc(s.name) + '"' + (s.g ? ' data-g="' + s.g + '"' : "") + '>'
  + '<span class="spk">' + esc(s.name) + (s.g === "m" || s.g === "f" ? '<b class="g g-' + s.g + '">' + s.g + '</b>' : "") + '</span>'
  + '<span class="cbadge">' + s.count + '</span>'
  + gsel(s.g)
  + '<span class="sumcell"><textarea class="sumedit">' + esc(s.sum || "") + '</textarea><span class="rowbtns"><button class="b-ai" title="ask LM Studio about this speaker">AI</button>' + suggHtml(s) + '</span></span>'
  + '</div>';
rows.innerHTML = DATA.speakers.map(rowHtml).join("");
const rowBySpk = new Map();
for (const row of rows.querySelectorAll(".trow")) rowBySpk.set(row.dataset.spk, row);
const aibatch = document.getElementById("aibatch");
let sumRunning = false;
let sumStop = false;
function paintBatch() {
  if (sumRunning) { aibatch.textContent = "stop AI"; return; }
  const n = DATA.speakers.filter((s) => !(s.sum || "").trim()).length;
  aibatch.hidden = !n;
  aibatch.textContent = "summarize all (" + n + ")";
}
function suggest(row, g) {
  const sugg = row.querySelector(".sugg");
  if (g !== "m" && g !== "f" || row.querySelector(".gsel").value === g) { sugg.hidden = true; return; }
  row.dataset.sg = g;
  sugg.innerHTML = "AI: " + g + ' <button class="b-apply" title="set the gender select to the AI suggestion">apply</button>';
  sugg.hidden = false;
}
async function commitSummary(s, text) {
  await aiPost("/save/summary", { kind: "cast", key: s.name, summary: text });
  s.sum = text;
  const row = rowBySpk.get(s.name);
  if (row) row.querySelector(".sumedit").value = s.sum;
  paintBatch();
}
async function summarizeSpk(s) {
  const j = await aiPost("/lm/speaker", { speaker: s.name });
  await commitSummary(s, j.summary);
  const row = rowBySpk.get(s.name);
  if (row) suggest(row, j.gender);
}
async function summarizeAll() {
  if (sumRunning) { sumStop = true; return; }
  const targets = DATA.speakers.filter((s) => !(s.sum || "").trim());
  if (!targets.length) return;
  sumRunning = true;
  sumStop = false;
  paintBatch();
  let done = 0, failed = 0, firstErr = null;
  for (const s of targets) {
    if (sumStop) break;
    status.className = "";
    status.textContent = "AI " + done + "/" + targets.length + "…";
    try {
      await summarizeSpk(s);
      done++;
    } catch (err) {
      failed++;
      if (!firstErr) firstErr = err.message;
    }
    paintBatch();
  }
  sumRunning = false;
  sumStop = false;
  paintBatch();
  toast("summarized " + done + (failed ? ", failed " + failed + " — first: " + firstErr.slice(0, 120) : ""), failed && !done ? "err" : "ok");
}
aibatch.addEventListener("click", summarizeAll);
paintBatch();
let toastTimer = null;
function toast(msg, cls) {
  clearTimeout(toastTimer);
  status.className = cls || "ok";
  status.textContent = msg;
  toastTimer = setTimeout(function() { status.textContent = ""; status.className = ""; }, 2500);
}
async function saveCast() {
  const out = {};
  for (const r of rows.querySelectorAll(".trow")) out[r.dataset.spk] = r.querySelector(".gsel").value;
  try {
    const j = await aiPost("/save/cast", out);
    for (const r of rows.querySelectorAll(".trow")) { r.dataset.g = r.querySelector(".gsel").value; paintBadge(r); }
    aiNote("saved cast: " + Object.keys(j.cast).length + " speaker" + (Object.keys(j.cast).length === 1 ? "" : "s"));
  } catch (err) {
    aiErr("cast: " + err.message);
  }
}
function paintBadge(row) {
  const g = row.dataset.g;
  row.querySelector(".spk").innerHTML = esc(row.dataset.spk) + (g === "m" || g === "f" ? '<b class="g g-' + g + '">' + g + '</b>' : "");
}
rows.addEventListener("click", async (e) => {
  const apply = e.target.closest(".b-apply");
  if (apply) {
    const row = apply.closest(".trow");
    row.querySelector(".gsel").value = row.dataset.sg;
    row.querySelector(".sugg").hidden = true;
    saveCast();
    return;
  }
  const ai = e.target.closest(".b-ai");
  if (!ai || ai.dataset.busy) return;
  const row = ai.closest(".trow");
  const s = DATA.speakers.find((x) => x.name === row.dataset.spk);
  ai.dataset.busy = "1";
  ai.textContent = "…";
  try {
    await summarizeSpk(s);
    paintBatch();
  } catch (err) {
    aiErr(err.message);
  }
  delete ai.dataset.busy;
  ai.textContent = "AI";
});
rows.addEventListener("change", async (e) => {
  if (e.target.classList.contains("gsel")) { saveCast(); return; }
  if (e.target.classList.contains("sumedit")) {
    const s = DATA.speakers.find((x) => x.name === e.target.closest(".trow").dataset.spk);
    try {
      await commitSummary(s, e.target.value);
    } catch (err) {
      aiErr(err.message);
    }
  }
});
`;

const castPage = (speakers) => {
  const cast = readManifest().cast || {};
  const rows = speakers.map((s) => {
    const note = sidecar.cast[s.name] || {};
    return { name: s.name, count: s.count, g: cast[s.name] || "", sum: note.summary || "", sg: note.gender || "" };
  });
  const blobJson = JSON.stringify({ speakers: rows }).replace(/</g, "\\u003C");
  const body = `<header><h1>cast — ${escHtml(packLabel())}</h1><p class="sub">${speakers.length} speaker${speakers.length === 1 ? "" : "s"} · ${Object.keys(cast).length} in pack.json cast · genders save into pack.json</p></header>
<nav><a class="c" href="/">index</a><a class="c" href="/glossary">glossary</a>${LM_HTML}<button class="tab" id="aibatch" hidden>summarize all</button><span id="status"></span><span id="aistatus"></span>${CONTROLS_HTML}</nav>
<main class="cast"><div id="rows"></div></main>
<script type="application/json" id="data">${blobJson}</script>`;
  return page(`cast — ${packLabel()}`, body, CAST_JS + LM_JS);
};

// ---- save endpoint ----
const MAX_BODY = 20 * 1024 * 1024;
const lineProblem = (l, i) => {
  if (typeof l !== "object" || l === null || Array.isArray(l)) return `line ${i} is not an object`;
  if (typeof l.en !== "string" || !l.en.trim()) return `line ${i}: "en" must be a non-empty string`;
  if (l.th !== undefined && typeof l.th !== "string") return `line ${i}: "th" must be a string if present`;
  for (const k of ["speaker", "type"]) if (l[k] !== undefined && (typeof l[k] !== "string" || !l[k].trim())) return `line ${i}: "${k}" must be a non-empty string`;
  if (l.part !== undefined && (!Number.isInteger(l.part) || l.part < 1)) return `line ${i}: "part" must be a positive integer`;
  return null;
};
const saveChapter = (stem, raw) => {
  let lines;
  try {
    lines = JSON.parse(raw);
  } catch (e) {
    return { code: 400, obj: { ok: false, error: `body does not parse: ${e.message}` } };
  }
  if (!Array.isArray(lines)) return { code: 400, obj: { ok: false, error: "body must be a JSON array of line objects" } };
  for (let i = 0; i < lines.length; i++) {
    const p = lineProblem(lines[i], i);
    if (p) return { code: 400, obj: { ok: false, error: p } };
  }
  const data = lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
  try {
    atomicWrite(stem + ".jsonl", data);
  } catch (e) {
    return { code: 500, obj: { ok: false, error: `writing ${stem}.jsonl failed: ${e.message}` } };
  }
  return { code: 200, obj: { ok: true, lines: lines.length, bytes: Buffer.byteLength(data, "utf8") } };
};
const readBody = (req) => new Promise((resolve, reject) => {
  const chunks = [];
  let size = 0;
  req.on("data", (c) => {
    size += c.length;
    if (size > MAX_BODY) {
      chunks.length = 0;
      reject(new Error("too-big"));
      req.resume();
      return;
    }
    chunks.push(c);
  });
  req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  req.on("error", () => reject(new Error("request aborted")));
});
const withBody = async (req, res, fn) => {
  let raw;
  try {
    raw = await readBody(req);
  } catch (e) {
    if (e && e.message === "too-big") return json(res, 413, { ok: false, error: "request body is over 20 MB" });
    return json(res, 400, { ok: false, error: "request aborted" });
  }
  try {
    const result = await fn(raw);
    json(res, result.code, result.obj);
  } catch (e) {
    json(res, 500, { ok: false, error: e.message });
  }
};
const tryParse = (raw) => {
  try {
    return JSON.parse(raw);
  } catch (e) {
    return null;
  }
};
const atomicWrite = (name, data) => {
  const tmp = path.join(dirAbs, `.${name}.tmp`);
  try {
    fs.writeFileSync(tmp, data, "utf8");
    fs.renameSync(tmp, path.join(dirAbs, name));
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw e;
  }
};
const saveGlossary = (raw) => {
  const body = tryParse(raw);
  if (body === null || typeof body !== "object" || Array.isArray(body)) return { code: 400, obj: { ok: false, error: "body must be a JSON object of term -> Thai" } };
  for (const [k, v] of Object.entries(body)) {
    if (!k.trim()) return { code: 400, obj: { ok: false, error: "glossary term is empty" } };
    if (typeof v !== "string" || !v.trim()) return { code: 400, obj: { ok: false, error: `glossary "${k}" has no Thai` } };
  }
  try {
    atomicWrite("glossary.json", JSON.stringify(body, null, 2) + "\n");
  } catch (e) {
    return { code: 500, obj: { ok: false, error: `writing glossary.json failed: ${e.message}` } };
  }
  return { code: 200, obj: { ok: true, terms: Object.keys(body).length } };
};
const saveCast = (raw) => {
  const body = tryParse(raw);
  if (body === null || typeof body !== "object" || Array.isArray(body)) return { code: 400, obj: { ok: false, error: "body must be a JSON object of speaker -> m/f" } };
  for (const [k, v] of Object.entries(body)) {
    if (!k.trim()) return { code: 400, obj: { ok: false, error: "cast speaker name is empty" } };
    if (v !== "" && v !== "m" && v !== "f") return { code: 400, obj: { ok: false, error: `cast "${k}" must be "m", "f" or ""` } };
  }
  let manifest;
  try {
    manifest = readManifest();
  } catch (e) {
    return { code: 500, obj: { ok: false, error: e.message } };
  }
  const cast = manifest.cast || (manifest.cast = {});
  for (const [k, v] of Object.entries(body)) {
    if (v === "") delete cast[k]; else cast[k] = v;
  }
  try {
    atomicWrite("pack.json", JSON.stringify(manifest, null, 2) + "\n");
  } catch (e) {
    return { code: 500, obj: { ok: false, error: `writing pack.json failed: ${e.message}` } };
  }
  return { code: 200, obj: { ok: true, cast } };
};
const saveSummary = (raw) => {
  const body = tryParse(raw);
  if (body === null || typeof body !== "object" || Array.isArray(body)) return { code: 400, obj: { ok: false, error: "body must be a JSON object" } };
  if (body.kind !== "term" && body.kind !== "cast") return { code: 400, obj: { ok: false, error: 'kind must be "term" or "cast"' } };
  if (typeof body.key !== "string" || !body.key.trim() || body.key.length > 120) return { code: 400, obj: { ok: false, error: "key must be a non-empty string of 120 chars or fewer" } };
  if (typeof body.summary !== "string" || body.summary.length > 4000) return { code: 400, obj: { ok: false, error: "summary must be a string of 4000 chars or fewer" } };
  if (body.kind === "term") {
    if (!body.summary.trim()) delete sidecar.terms[body.key];
    else sidecar.terms[body.key] = { summary: body.summary };
  } else {
    const gender = (sidecar.cast[body.key] || {}).gender;
    if (!body.summary.trim() && gender === undefined) delete sidecar.cast[body.key];
    else sidecar.cast[body.key] = gender === undefined ? { summary: body.summary } : { summary: body.summary, gender };
  }
  saveSidecar();
  return { code: 200, obj: { ok: true } };
};
const json = (res, code, obj, extra) => {
  res.writeHead(code, Object.assign({ "Content-Type": "application/json; charset=utf-8" }, extra || {}));
  res.end(JSON.stringify(obj));
};
const sendPage = (res, pageHtml) => {
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(pageHtml);
};

// ---- server ----
const server = http.createServer(async (req, res) => {
  let pathname = "/";
  try {
    pathname = new URL(req.url, "http://127.0.0.1").pathname;
  } catch {}
  if (pathname === "/") {
    if (req.method !== "GET") return json(res, 405, { ok: false, error: "method not allowed, use GET" }, { Allow: "GET" });
    let pageHtml;
    try {
      pageHtml = indexPage(loadIndex());
    } catch (e) {
      return json(res, 500, { ok: false, error: e.message });
    }
    sendPage(res, pageHtml);
    return;
  }
  if (pathname.startsWith("/ch/")) {
    if (req.method !== "GET") return json(res, 405, { ok: false, error: "method not allowed, use GET" }, { Allow: "GET" });
    let stem = null;
    try {
      stem = decodeURIComponent(pathname.slice("/ch/".length));
    } catch {}
    if (!stem || stem.includes("/") || stem.includes("\\") || !stems.has(stem)) {
      return json(res, 404, { ok: false, error: "unknown chapter stem" });
    }
    let pageHtml;
    try {
      pageHtml = chapterPage(loadChapter(stem));
    } catch (e) {
      return json(res, 500, { ok: false, error: e.message });
    }
    sendPage(res, pageHtml);
    return;
  }
  if (pathname === "/glossary") {
    if (req.method !== "GET") return json(res, 405, { ok: false, error: "method not allowed, use GET" }, { Allow: "GET" });
    let pageHtml;
    try {
      pageHtml = glossaryPage(glossaryEntries());
    } catch (e) {
      return json(res, 500, { ok: false, error: e.message });
    }
    sendPage(res, pageHtml);
    return;
  }
  if (pathname === "/cast") {
    if (req.method !== "GET") return json(res, 405, { ok: false, error: "method not allowed, use GET" }, { Allow: "GET" });
    let pageHtml;
    try {
      pageHtml = castPage(speakerRows());
    } catch (e) {
      return json(res, 500, { ok: false, error: e.message });
    }
    sendPage(res, pageHtml);
    return;
  }
  if (pathname === "/lm/status") {
    if (req.method !== "GET") return json(res, 405, { ok: false, error: "method not allowed, use GET" }, { Allow: "GET" });
    try {
      const r = await fetch(`${lmUrl()}/models`, { signal: AbortSignal.timeout(10000) });
      const j = await r.json().catch(() => null);
      if (!r.ok || !j || !Array.isArray(j.data)) throw new Error(j && j.error ? JSON.stringify(j.error) : `HTTP ${r.status}`);
      modelsCache = j.data.map((m) => m && m.id).filter((id) => typeof id === "string" && !/embed/i.test(id));
      json(res, 200, { ok: true, url: lmUrl(), model: lmModel(), models: modelsCache });
    } catch (e) {
      json(res, 200, { ok: false, url: lmUrl(), error: e.name === "TimeoutError" ? "timeout after 10s" : e.cause && e.cause.code ? e.cause.code : e.message });
    }
    return;
  }
  if (pathname === "/lm/config") {
    if (req.method !== "POST") return json(res, 405, { ok: false, error: "method not allowed, use POST" }, { Allow: "POST" });
    withBody(req, res, lmConfig);
    return;
  }
  if (pathname === "/lm/term") {
    if (req.method !== "POST") return json(res, 405, { ok: false, error: "method not allowed, use POST" }, { Allow: "POST" });
    withBody(req, res, async (raw) => {
      try {
        return await lmTerm(tryParse(raw));
      } catch (e) {
        return { code: 502, obj: { ok: false, error: e.message } };
      }
    });
    return;
  }
  if (pathname === "/lm/speaker") {
    if (req.method !== "POST") return json(res, 405, { ok: false, error: "method not allowed, use POST" }, { Allow: "POST" });
    withBody(req, res, async (raw) => {
      try {
        return await lmSpeaker(tryParse(raw));
      } catch (e) {
        return { code: 502, obj: { ok: false, error: e.message } };
      }
    });
    return;
  }
  if (pathname === "/lm/translate") {
    if (req.method !== "POST") return json(res, 405, { ok: false, error: "method not allowed, use POST" }, { Allow: "POST" });
    withBody(req, res, async (raw) => {
      try {
        const body = tryParse(raw);
        const stem = body && body.stem;
        if (typeof stem !== "string" || !stem || stem.includes("/") || stem.includes("\\") || !stems.has(stem)) return { code: 404, obj: { ok: false, error: "unknown chapter stem" } };
        const li = body ? body.li : undefined;
        if (!Number.isInteger(li) || li < 0) return { code: 400, obj: { ok: false, error: "li must be a non-negative integer" } };
        const lines = chapterLines(stem);
        if (li >= lines.length) return { code: 400, obj: { ok: false, error: `li out of range, the chapter has ${lines.length} lines` } };
        const en = body.en;
        if (en !== undefined && (typeof en !== "string" || !en.trim())) return { code: 400, obj: { ok: false, error: "en must be a non-empty string" } };
        const manifest = readManifest();
        const meta = chapterMeta(manifest, stem);
        if (lines[li].type === "title") {
          const eff = (en || lines[li].en || "").trim();
          const hit = [[meta.title_en, meta.title_th], [meta.subtitle_en, meta.subtitle_th]].find(([e, t]) => typeof e === "string" && e.trim() === eff && typeof t === "string" && t.trim());
          if (hit) return { code: 200, obj: { ok: true, th: hit[1].trim() } };
        }
        const th = cleanThai(await lmChat(translatePrompt(manifest, meta, lines, li, en)));
        if (!th) return { code: 502, obj: { ok: false, error: "LM Studio returned an empty translation" } };
        return { code: 200, obj: { ok: true, th } };
      } catch (e) {
        return { code: 502, obj: { ok: false, error: e.message } };
      }
    });
    return;
  }
  if (pathname === "/save/glossary") {
    if (req.method !== "POST") return json(res, 405, { ok: false, error: "method not allowed, use POST" }, { Allow: "POST" });
    withBody(req, res, saveGlossary);
    return;
  }
  if (pathname === "/save/cast") {
    if (req.method !== "POST") return json(res, 405, { ok: false, error: "method not allowed, use POST" }, { Allow: "POST" });
    withBody(req, res, saveCast);
    return;
  }
  if (pathname === "/save/summary") {
    if (req.method !== "POST") return json(res, 405, { ok: false, error: "method not allowed, use POST" }, { Allow: "POST" });
    withBody(req, res, saveSummary);
    return;
  }
  if (pathname.startsWith("/save/")) {
    if (req.method !== "POST") return json(res, 405, { ok: false, error: "method not allowed, use POST" }, { Allow: "POST" });
    let stem = null;
    try {
      stem = decodeURIComponent(pathname.slice("/save/".length));
    } catch {}
    if (!stem || stem.includes("/") || stem.includes("\\") || !stems.has(stem)) {
      return json(res, 404, { ok: false, error: "unknown chapter stem" });
    }
    withBody(req, res, (raw) => saveChapter(stem, raw));
    return;
  }
  json(res, 404, { ok: false, error: "not found" });
});
server.on("error", (e) => {
  console.error(`cannot listen on 127.0.0.1:${port}: ${e.message}`);
  process.exit(1);
});
server.listen(port, "127.0.0.1", () => {
  console.log(`http://127.0.0.1:${port}/`);
});
