#!/usr/bin/env node
// Proofread and fix a Langception Translation Pack over a local HTTP server:
// an index of chapters, each chapter its own page (one tab per part),
// every JSONL line as side-by-side EN | TH. Click a line to edit
// en/th/speaker/type/part; clean mode clears the Thai of selected rows for a
// redo; an AI batch fills the tab's empty rows or re-translates the whole
// chapter under a progress bar. Rows an AI translation filled carry an AI mark
// until they are checked, adjusted and proofed. Ctrl+S writes every dirty
// chapter back to its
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
    const lines = chapterLines(stem);
    const count = lines.length;
    const translated = lines.filter((l) => (l.th || "").trim()).length;
    return { stem, title_en: meta.title_en, title_th: meta.title_th, game_version: meta.game_version, count, translated };
  });
  return { manifest, chapters, total: chapters.reduce((a, c) => a + c.count, 0), translatedTotal: chapters.reduce((a, c) => a + c.translated, 0) };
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
const OLD_SIDECAR = dirAbs + ".proof.json";
if (fs.existsSync(OLD_SIDECAR)) {
  if (fs.existsSync(SIDECAR)) console.log(`notes: ${SIDECAR} kept, ${OLD_SIDECAR} left in place`);
  else {
    fs.renameSync(OLD_SIDECAR, SIDECAR);
    console.log(`notes migrated: ${OLD_SIDECAR} -> ${SIDECAR}`);
  }
}
const sidecar = (() => {
  if (!fs.existsSync(SIDECAR)) return { lm: {}, terms: {}, cast: {}, proof: {} };
  let j;
  try {
    j = JSON.parse(fs.readFileSync(SIDECAR, "utf8"));
  } catch (e) {
    console.error(`sidecar ${SIDECAR} does not parse: ${e.message}`);
    process.exit(1);
  }
  return { lm: j.lm || {}, terms: j.terms || {}, cast: j.cast || {}, ignored: j.ignored || {}, proof: j.proof || {} };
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
const TERM_SYSTEM = "You are a game lore analyst building a glossary. Given one term and example lines from the game's English script, concisely state its category (character, place, item, faction, creature, skill, or concept) and its meaning or role within the game based on the context. Write strictly in English only (do not use Thai or any other language): 1-2 direct sentences, no quotes, no preamble, avoid overly tentative phrasing like 'appears to be' unless truly ambiguous.";
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const SPEAKER_SYSTEM = 'You are a literary and dialogue analyst preparing character notes for game localization. Given a character\'s own lines and lines that mention them, analyze their personality, gender, and speaking style. Answer with strict JSON only, no markdown fences: {"summary": "...", "gender": "m" or "f" or null}. The "summary" value MUST be written strictly in English (no Thai or other languages), 2-3 concise sentences covering: (1) core personality and attitude toward others, (2) speech tone and formality (e.g., calm, blunt, formal, sarcastic, playful), and (3) how their politeness level and pronouns should be handled in translation (describe strictly in English, e.g., polite particles, casual/blunt phrasing, respectful toward superiors). gender is the character\'s gender as far as the lines show; null when unclear.';
const lmTerm = async (body) => {
  const term = body && body.term;
  if (typeof term !== "string" || !term.trim()) return { code: 400, obj: { ok: false, error: "term must be a non-empty string" } };
  if (term.length > 120) return { code: 400, obj: { ok: false, error: "term is over 120 chars" } };
  const wordRe = new RegExp("\\b" + escRe(term) + "\\b");
  const lowerRe = new RegExp("\\b" + escRe(term) + "\\b", "i");
  const lines = loadPack().chapters.flatMap((c) => c.lines);
  const ex = [];
  const take = (l) => { if (ex.length < 30 && !ex.includes(l.en)) ex.push(l.en); };
  // pick examples the way a person would: the term as a name first, loose matches last,
  // so "Prima" the character is not buried under 30 hits of "primary" and "primal"
  for (const l of lines) { if (ex.length >= 12) break; if (l.speaker === term) take(l); }
  for (const l of lines) { if (ex.length >= 18) break; if (l.speaker && l.speaker !== term && wordRe.test(l.speaker)) take(l); }
  for (const l of lines) { if (ex.length >= 30) break; if (wordRe.test(l.en || "")) take(l); }
  if (ex.length < 12) for (const l of lines) { if (ex.length >= 30) break; if (lowerRe.test(l.en || "")) take(l); }
  if (!ex.length) for (const l of lines) { if (ex.length >= 30) break; if ((l.en || "").toLowerCase().includes(term.toLowerCase())) take(l); }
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
  const wordRe = new RegExp("\\b" + escRe(speaker) + "\\b");
  for (const l of lines) {
    if (mentions.length >= 20) break;
    if (l.speaker !== speaker && wordRe.test(l.en || "")) mentions.push(l.en);
  }
  if (!mentions.length) for (const l of lines) {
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

const translateSystem = (genderless) => [
  "You translate one line of a game script from English into Thai (target_lang th).",
  genderless
    ? "Genderless style: no ครับ ค่ะ คะ จ้า จ้ะ นะครับ นะคะ anywhere; first person is ฉัน, never ผม or หนู."
    : "Strictly follow the speaker's gender for Thai pronouns and particles: a female speaker MUST NEVER use male words (ผม, กระผม, ครับ, นะครับ), and a male speaker MUST NEVER use female words (ค่ะ, คะ, นะคะ, หนู). Use polite particles (ครับ, ค่ะ, คะ) only when the speaker's profile or the scene genuinely calls for politeness or formality; otherwise use natural casual endings or drop them.",
  "Glossary terms use their exact Thai spelling, given in the prompt.",
  'Keep "?", "!", "?!", "!!", "...", "…", "—" and quotation marks from the source, same form and same count. Drop only the statement full stop; a trailing "?" or "!" never disappears and the output never ends with ".".',
  'A line whose text is only punctuation or symbols (like "...", "?!", "***") has nothing to translate: output it unchanged.',
  "Numerals stay Arabic digits. Acronyms and codes (SPDM, Su-02Be) stay Latin.",
  "Translate what the line does in its scene, not word by word.",
  "Output ONLY the Thai translation of the last line of the user message, on a single line. No quotes, no speaker name, no brackets, no labels, no explanation.",
].join("\n");
const translateTitleSystem = [
  "You translate one title card of a game script from English into Thai.",
  "Translate the title as a title: concise, a single line, no politeness particles (ครับ ค่ะ คะ จ้า จ้ะ), no quotation marks.",
  "Glossary terms use their exact Thai spelling, given in the prompt.",
  'Keep "?", "!", "?!", "!!", "...", "…", "—" and quotation marks from the source, same form and same count. Drop only the statement full stop; a trailing "?" or "!" never disappears and the output never ends with ".".',
  'A line whose text is only punctuation or symbols (like "...", "?!", "***") has nothing to translate: output it unchanged.',
  "Numerals stay Arabic digits. Keep \"·\" separators.",
  "Output ONLY the Thai translation of the title, on a single line. No quotes, no brackets, no labels, no explanation.",
].join("\n");
const translatePrompt = (manifest, meta, lines, li, en) => {
  const l = lines[li];
  if (l.type === "title") {
    const titleEn = en || l.en;
    const hits = glossaryHits(titleEn);
    const parts = [`Game: ${manifest.name || manifest.id || "?"}`, `Kind: ${l.part ? "part" : "chapter"} title card`];
    if (hits.length) parts.push(`Glossary: ${hits.map(([k, v]) => `${k}=${v}`).join("; ")}`);
    const known = [meta.title_th, meta.subtitle_th].filter((t) => typeof t === "string" && t.trim());
    if (known.length) parts.push(`Existing titles for this chapter, match their style: ${known.join("; ")}`);
    parts.push("", "Translate this title into Thai. Output only the Thai:", titleEn);
    return [{ role: "system", content: translateTitleSystem }, { role: "user", content: parts.join("\n") }];
  }
  const cast = manifest.cast || {};
  const genderless = !!(manifest.style && manifest.style.genderless);
  const winEn = lines.slice(Math.max(0, li - 3), li + 4).map((x) => x.en || "").join("\n");
  const terms = glossaryHits(winEn);
  const speakerName = (l.speaker || "").trim();
  const isNarrator = !speakerName || speakerName.toLowerCase() === "narrator";
  const speakerInfo = cast[l.speaker];
  const g = typeof speakerInfo === "string" ? speakerInfo : speakerInfo?.gender;
  const profile = typeof speakerInfo === "object" ? speakerInfo?.summary : null;

  const genderRule = isNarrator
    ? "narrator (objective narration; NEVER add ฉัน/ผม or polite particles ครับ/ค่ะ/คะ unless the source explicitly has 'I'/'me')"
    : genderless
    ? "genderless (no ครับ/ค่ะ/คะ; use ฉัน only if the source uses 'I'/'me')"
    : g === "m"
    ? "male (NEVER use ค่ะ/คะ/หนู; if polite use ผม/ครับ)"
    : g === "f"
    ? "female (NEVER use ผม/ครับ/กระผม; if polite use ฉัน/ค่ะ/คะ)"
    : "neutral (no ครับ/ค่ะ/คะ; use ฉัน only if the source uses 'I'/'me')";
  
  const parts = [
    `Game: ${manifest.name || manifest.id || "?"}`,
    genderless
      ? `Speaker: ${l.speaker || "???"} (genderless style)`
      : `Speaker: ${l.speaker || "???"} (gender: ${g === "m" ? "male" : g === "f" ? "female" : "unknown, neutral — never ครับ/ค่ะ/คะ"})`,
  ];
  if (profile) parts.push(`Speaker profile: ${profile}`);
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
  parts.push(
    "",
    `Translate the LAST line into Thai as ${l.speaker || "???"} [${genderRule}]. Output only the Thai:`,
    en || l.en
  );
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
// glossary terms whose key occurs in the text, longest key first so "Alpha Two" wins over "Alpha"
const glossaryHits = (text) => {
  const t = (text || "").toLowerCase();
  return Object.entries(readGlossary())
    .filter(([k, v]) => k && v && String(v).trim() && t.includes(k.toLowerCase()))
    .sort((a, b) => b[0].length - a[0].length);
};
// the model must not leave a glossary term untranslated: any key that survived
// into the Thai output is replaced with its gloss (a weak model ignores the prompt)
const applyGlossary = (th, hits) => {
  let t = th;
  const applied = [];
  // \b only where the key touches a word char, so "Alpha" never eats into "Alphas"
  for (const [k, v] of hits) {
    const re = new RegExp((/\w/.test(k[0]) ? "\\b" : "") + k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + (/\w$/.test(k) ? "\\b" : ""), "gi");
    const next = t.replace(re, () => v);
    if (next !== t) { t = next; applied.push(k); }
  }
  return { th: t, applied };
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
  const perCh = new Map(); // term -> { stem: occurrences in that chapter }
  const bump = (term, stem, n) => {
    const m = perCh.get(term) || {};
    m[stem] = (m[stem] || 0) + n;
    perCh.set(term, m);
  };
  for (const c of chapters) {
    for (const l of c.lines) {
      const en = l.en || "";
      if (!en) continue;
      for (const m of en.matchAll(LOWER_TOKEN)) lowers.set(m[0].toLowerCase(), (lowers.get(m[0].toLowerCase()) || 0) + 1);
      const toks = [...en.matchAll(TOKEN)];
      for (const m of toks) { counts.set(m[0], (counts.get(m[0]) || 0) + 1); bump(m[0], c.stem, 1); }
      for (let i = 0; i + 1 < toks.length; i++) {
        if (!/^\s*$/.test(en.slice(toks[i].index + toks[i][0].length, toks[i + 1].index))) continue;
        const bg = toks[i][0] + " " + toks[i + 1][0];
        bigrams.set(bg, (bigrams.get(bg) || 0) + 1);
        bump(bg, c.stem, 1);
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
  // \b only where the key touches a word char, so a key like "Ms." still matches "Ms. Grace"
  const reKey = (term) => new RegExp((/\w/.test(term[0]) ? "\\b" : "") + term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + (/\w$/.test(term) ? "\\b" : ""), "g");
  const entries = Object.entries(glossary).map(([term, th]) => {
    const re = reKey(term);
    let count = 0;
    const chs = {}; // existing keys count by regex; the harvest map above would double-count them
    for (const c of chapters) {
      let cn = 0;
      for (const l of c.lines) if (l.en) cn += [...l.en.matchAll(re)].length;
      if (cn) { chs[c.stem] = cn; count += cn; }
    }
    return { term, th, count, chs, ex: true, sum: (sidecar.terms[term] || {}).summary || "" };
  });
  const seen = new Set(Object.keys(glossary));
  const rest = [...cand].filter(([t]) => !seen.has(t) && !stopped(t) && !lowers.has(t.toLowerCase())).sort((a, b) => b[1] - a[1] || collator.compare(a[0], b[0]));
  for (const [term, count] of rest) if (!sidecar.ignored[term]) entries.push({ term, th: "", count, chs: perCh.get(term) || {}, ex: false, sum: sidecar.terms[term] ? sidecar.terms[term].summary || "" : "" });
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
  --bg: #f8fafc; --fg: #0f172a; --muted: #64748b; --faint: #94a3b8; --fainter: #cbd5e1;
  --border: #e2e8f0; --border-soft: #f1f5f9; --border-row: #e2e8f0;
  --nav-bg: rgba(255, 255, 255, 0.88);
  --surface: #ffffff; --surface-hover: #f1f5f9;
  --btn-border: #cbd5e1; --btn-fg: #334155;
  --input-bg: #ffffff; --input-border: #cbd5e1;
  --row-alt: #f8fafc; --row-hover: #eff6ff; --row-edit: #fffbeb;
  --save-bg: #2563eb; --save-border: #1d4ed8; --save-fg: #ffffff; --save-hover: #1d4ed8;
  --ok: #059669; --ok-soft: #ecfdf5; --warn: #d97706; --warn-soft: #fffbeb; --err: #dc2626; --err-soft: #fef2f2;
  --spk-bg: #f1f5f9; --spk-fg: #334155;
  --g-m: #3b82f6; --g-f: #ec4899;
  --ty-fg: #64748b; --ty-border: #cbd5e1;
  --ta-bg: #ffffff; --ta-border: #94a3b8;
  --link: #2563eb;
  --tab-on-bg: #eff6ff; --tab-on-border: #93c5fd; --tab-on-fg: #1d4ed8;
  --shadow-sm: 0 1px 2px rgba(15, 23, 42, 0.04);
  --shadow-md: 0 6px 20px rgba(15, 23, 42, 0.08);
  --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}
[data-theme="dark"] {
  color-scheme: dark;
  --bg: #0b1120; --fg: #e2e8f0; --muted: #94a3b8; --faint: #64748b; --fainter: #475569;
  --border: #1e293b; --border-soft: #1e293b; --border-row: #1e293b;
  --nav-bg: rgba(11, 17, 32, 0.88);
  --surface: #131c31; --surface-hover: #1e293b;
  --btn-border: #334155; --btn-fg: #e2e8f0;
  --input-bg: #0f172a; --input-border: #334155;
  --row-alt: #10182b; --row-hover: #172554; --row-edit: #2b2410;
  --save-bg: #3b82f6; --save-border: #2563eb; --save-fg: #ffffff; --save-hover: #2563eb;
  --ok: #34d399; --ok-soft: rgba(16, 185, 129, 0.12); --warn: #fbbf24; --warn-soft: rgba(245, 158, 11, 0.12); --err: #f87171; --err-soft: rgba(239, 68, 68, 0.12);
  --spk-bg: #1e293b; --spk-fg: #e2e8f0;
  --g-m: #60a5fa; --g-f: #f472b6;
  --ty-fg: #94a3b8; --ty-border: #475569;
  --ta-bg: #0b1120; --ta-border: #475569;
  --link: #60a5fa;
  --tab-on-bg: #172554; --tab-on-border: #3b82f6; --tab-on-fg: #bfdbfe;
  --shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.35);
  --shadow-md: 0 10px 28px rgba(0, 0, 0, 0.45);
}
* { box-sizing: border-box; }
[hidden] { display: none !important; }
html { scroll-behavior: smooth; }
body { margin: 0; font-family: 'Sarabun', 'Leelawadee UI', 'Segoe UI', Tahoma, sans-serif; font-size: var(--fs, 14px); line-height: 1.55; color: var(--fg); background: var(--bg); }

/* App Shell & 2-tier Sticky Header */
#top { position: sticky; top: 0; z-index: 30; background: var(--nav-bg); backdrop-filter: blur(10px); border-bottom: 1px solid var(--border); box-shadow: var(--shadow-sm); }
.topbar, .toolbar { max-width: 1480px; margin: 0 auto; padding: .5em 1.5em; display: flex; flex-wrap: wrap; gap: .5em; align-items: center; }
.toolbar { border-top: 1px solid var(--border-soft); padding-top: .45em; padding-bottom: .5em; }
.grow { flex: 1 1 0; }
.btn { border: 1px solid var(--btn-border); background: var(--surface); border-radius: 8px; padding: .28em .72em; font: inherit; font-size: .82em; font-weight: 500; cursor: pointer; color: var(--btn-fg); text-decoration: none; display: inline-flex; align-items: center; gap: .3em; transition: background .12s, border-color .12s, color .12s; white-space: nowrap; }
.btn:hover { background: var(--surface-hover); border-color: var(--faint); }
.btn.on { background: var(--tab-on-bg); border-color: var(--tab-on-border); color: var(--tab-on-fg); font-weight: 700; }
.btn.primary { border-color: var(--save-border); background: var(--save-bg); color: var(--save-fg); font-weight: 700; box-shadow: var(--shadow-sm); }
.btn.primary:hover { background: var(--save-hover); }
.btn.danger { border-color: var(--err); color: var(--err); background: var(--err-soft); }
.btn.danger:hover { filter: brightness(0.95); }
.btn.ai { border-color: var(--tab-on-border); color: var(--link); background: var(--tab-on-bg); }
.btn.ai:hover { filter: brightness(0.96); }
.fs { display: inline-flex; align-items: center; gap: .1em; background: var(--surface); border: 1px solid var(--btn-border); border-radius: 8px; padding: .08em; }
.fs .btn { border: 0; padding: .2em .48em; background: transparent; }
.fs .fsv { color: var(--muted); font-size: .78em; min-width: 1.6em; text-align: center; font-variant-numeric: tabular-nums; }
.sep { width: 1px; height: 18px; background: var(--border); margin: 0 .15em; }

/* Page Header */
header { padding: 1.35em 1.5em .5em; max-width: 1480px; margin: 0 auto; }
h1 { margin: 0; font-size: 1.5em; font-weight: 700; letter-spacing: -0.015em; display: flex; flex-wrap: wrap; align-items: center; gap: .45em; }
h1 .stem { color: var(--link); background: var(--tab-on-bg); border: 1px solid var(--tab-on-border); border-radius: 6px; font-weight: 700; font-size: .62em; padding: .12em .5em; font-family: var(--mono); }
.sub, .ct { color: var(--muted); margin: .25em 0 0; font-size: .92em; }
.cv { color: var(--faint); margin: .25em 0 .1em; font-size: .82em; display: flex; flex-wrap: wrap; gap: .5em; align-items: center; }
main { padding: 0 1.5em 5em; max-width: 1480px; margin: 0 auto; }

/* Controls & Search */
#q { font: inherit; font-size: .85em; flex: 1 1 14em; max-width: 24em; padding: .32em .75em; border: 1px solid var(--input-border); border-radius: 8px; background: var(--input-bg); color: var(--fg); transition: border-color .15s, box-shadow .15s; }
#q:focus { outline: none; border-color: var(--link); box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.14); }
#count { color: var(--muted); font-size: .8em; white-space: nowrap; font-variant-numeric: tabular-nums; }
#status { font-size: .8em; font-weight: 600; color: var(--warn); white-space: nowrap; padding: .15em .5em; border-radius: 6px; }
#status.ok { color: var(--ok); background: var(--ok-soft); }
#status.err { color: var(--err); background: var(--err-soft); }
#status.unsaved { background: var(--warn-soft); }
#status.unsaved::before { content: "\\25CF "; }
#onlyemptywrap, #onlyaiwrap, #aiallwrap { display: inline-flex; align-items: center; gap: .3em; font-size: .82em; color: var(--muted); cursor: pointer; white-space: nowrap; padding: .24em .5em; border-radius: 6px; border: 1px solid transparent; }
#onlyemptywrap:hover, #onlyaiwrap:hover, #aiallwrap:hover { background: var(--surface-hover); color: var(--fg); border-color: var(--border); }
#onlyemptywrap input, #onlyaiwrap input, #aiallwrap input { accent-color: var(--link); margin: 0; }
#aiallwrap input { accent-color: var(--err); }
.pill { display: inline-flex; align-items: center; gap: .4em; font-size: .8em; font-weight: 500; color: var(--muted); padding: .22em .6em; border-radius: 999px; background: var(--surface); border: 1px solid var(--border); white-space: nowrap; }
.pill .dot { width: .58em; height: .58em; border-radius: 999px; background: var(--fainter); }
.pill .dot.on { background: var(--ok); box-shadow: 0 0 0 3px rgba(5, 150, 105, 0.18); }
#lmmodel { font: inherit; font-size: .8em; max-width: 14em; padding: .25em .5em; border: 1px solid var(--input-border); border-radius: 8px; background: var(--input-bg); color: var(--fg); }
#chsel { font: inherit; font-size: .85em; max-width: 17em; padding: .3em .6em; border: 1px solid var(--input-border); border-radius: 8px; background: var(--input-bg); color: var(--fg); }
#aistatus { font-size: .78em; font-weight: 600; color: var(--ok); max-width: 22em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#aistatus.err { color: var(--err); }

/* Progress Bar */
#prog { position: relative; height: 26px; background: var(--surface-hover); border-top: 1px solid var(--border); overflow: hidden; }
#progfill { position: absolute; left: 0; top: 0; bottom: 0; width: 0; background: var(--link); opacity: .22; transition: width .2s ease; }
#progtext { position: relative; z-index: 1; display: block; line-height: 26px; padding: 0 1.5em; max-width: 1480px; margin: 0 auto; font-size: .78em; font-weight: 700; color: var(--fg); white-space: nowrap; }

/* Index Dashboard */
.stats-bar { display: grid; grid-template-columns: repeat(auto-fit, minmax(11em, 1fr)); gap: .8em; margin-top: 1em; }
.stat-card { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: .85em 1.1em; box-shadow: var(--shadow-sm); }
.stat-card .lbl { font-size: .76em; color: var(--muted); text-transform: uppercase; letter-spacing: .05em; font-weight: 600; }
.stat-card .val { font-size: 1.45em; font-weight: 700; margin-top: .1em; font-variant-numeric: tabular-nums; }
.pbar { height: 6px; background: var(--border); border-radius: 999px; overflow: hidden; margin-top: .5em; }
.pbar > i { display: block; height: 100%; background: var(--ok); border-radius: 999px; transition: width .25s ease; }
.cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(20.5em, 1fr)); gap: .9em; padding-top: 1.2em; }
.card { display: flex; flex-direction: column; gap: .25em; border: 1px solid var(--border); background: var(--surface); border-radius: 12px; padding: 1em 1.15em; text-decoration: none; color: var(--fg); box-shadow: var(--shadow-sm); transition: transform .12s, border-color .12s, box-shadow .12s; }
.card:hover { transform: translateY(-2px); border-color: var(--link); box-shadow: var(--shadow-md); }
.card-top { display: flex; justify-content: space-between; align-items: center; gap: .5em; }
.card .stem { color: var(--link); font-size: .78em; font-weight: 700; font-family: var(--mono); background: var(--tab-on-bg); padding: .1em .45em; border-radius: 5px; }
.card .cv { color: var(--faint); font-size: .75em; margin: 0; font-family: var(--mono); }
.card .t-en { font-weight: 700; font-size: 1.05em; margin-top: .25em; }
.card .t-th { color: var(--muted); overflow-wrap: anywhere; font-size: .92em; }
.card-foot { display: flex; justify-content: space-between; align-items: center; font-size: .78em; color: var(--muted); margin-top: .5em; font-variant-numeric: tabular-nums; }
.card-foot b { color: var(--fg); }

/* Tabs */
#tabs { display: flex; flex-wrap: wrap; gap: .4em; padding: 1em 0 .85em; border-bottom: 1px solid var(--border); align-items: center; }
.tab { font: inherit; font-size: .82em; font-weight: 500; border: 1px solid var(--btn-border); background: var(--surface); color: var(--btn-fg); border-radius: 999px; padding: .26em .85em; cursor: pointer; transition: background .12s, border-color .12s; }
.tab:hover { background: var(--surface-hover); }
.tab i { font-style: normal; color: var(--faint); margin-left: .35em; font-size: .9em; font-variant-numeric: tabular-nums; }
.tab.on { background: var(--tab-on-bg); border-color: var(--tab-on-border); color: var(--tab-on-fg); font-weight: 700; }
.tab.on i { color: inherit; opacity: .8; }

/* Table / Rows */
#rows { margin-top: .9em; background: var(--surface); border: 1px solid var(--border); border-radius: 12px; overflow: hidden; box-shadow: var(--shadow-sm); }
.thead { display: grid; grid-template-columns: 3.4em 11.5em 1fr 1fr; gap: 0 1.1em; padding: .55em .85em; background: var(--surface-hover); border-bottom: 1px solid var(--border); font-size: .72em; font-weight: 700; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); }
.thead.gloss { grid-template-columns: 13.5em minmax(10em, 1fr) 4.2em minmax(14em, 1.2fr); }
.thead.cast { grid-template-columns: minmax(10em, 14em) 4.2em 5.5em minmax(14em, 1fr); }
.row { display: grid; grid-template-columns: 3.4em 11.5em 1fr 1fr; gap: 0 1.1em; padding: .6em .85em; border-bottom: 1px solid var(--border-row); align-items: start; transition: background .08s; }
#rows .row:last-child, #rows .trow:last-child { border-bottom: 0; }
#rows .row:nth-child(even), #rows .trow:nth-child(even) { background: var(--row-alt); }
#rows .row[data-empty="1"]:not(.editing) .th::after { content: "— click to translate —"; color: var(--fainter); font-style: italic; font-size: .88em; }
#rows .row.editing { background: var(--row-edit); box-shadow: inset 3px 0 0 var(--warn); }
#rows .row.sel { background: var(--tab-on-bg); box-shadow: inset 3px 0 0 var(--link); }
body.clean .row .b-ai { display: none; }
.idx { color: var(--faint); font-size: .78em; text-align: right; padding-top: .25em; font-variant-numeric: tabular-nums; font-family: var(--mono); }
.meta { display: flex; flex-direction: column; align-items: flex-start; gap: .3em; padding-top: .1em; min-width: 0; }
.spk { background: var(--spk-bg); border: 1px solid var(--border); border-radius: 6px; padding: .12em .5em; font-size: .8em; font-weight: 700; color: var(--spk-fg); max-width: 100%; overflow-wrap: anywhere; }
.g { display: inline-block; min-width: 1.25em; text-align: center; border-radius: 999px; color: #fff; font-size: .78em; padding: .02em .35em; margin-left: .35em; font-weight: 700; }
.g-m { background: var(--g-m); }
.g-f { background: var(--g-f); }
.ty { font-size: .64em; text-transform: uppercase; letter-spacing: .06em; color: var(--ty-fg); border: 1px solid var(--ty-border); border-radius: 4px; padding: .06em .42em; font-weight: 700; }
.b-proof { font: inherit; font-size: .68em; font-weight: 700; letter-spacing: .04em; border-radius: 999px; padding: .1em .6em; cursor: pointer; border: 1px solid var(--warn); color: var(--warn); background: var(--warn-soft); }
.b-proof.ok { border-color: var(--ok); color: var(--ok); background: var(--ok-soft); }
.b-proof:hover { filter: brightness(0.93); }
.en, .th { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; min-width: 0; padding: .18em .4em; border-radius: 6px; }
.row:not(.editing) .en, .row:not(.editing) .th { cursor: pointer; }
.row:not(.editing) .en:hover, .row:not(.editing) .th:hover { background: var(--row-hover); }
.row:not(.editing) .b-ai { opacity: .4; transition: opacity .12s; }
.row:hover .b-ai { opacity: 1; }
.ecell { min-width: 0; display: flex; flex-direction: column; gap: .3em; }
textarea { width: 100%; font: inherit; line-height: 1.5; padding: .45em .6em; border: 1px solid var(--ta-border); border-radius: 8px; background: var(--ta-bg); color: inherit; resize: vertical; min-height: 5em; }
textarea:focus { outline: none; border-color: var(--link); box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.14); }
label.f { display: flex; flex-direction: column; gap: .12em; width: 100%; min-width: 0; }
label.f span { font-size: .64em; font-weight: 700; text-transform: uppercase; letter-spacing: .06em; color: var(--faint); }
label.f input { font: inherit; font-size: .88em; padding: .2em .45em; border: 1px solid var(--ta-border); border-radius: 6px; width: 100%; color: inherit; background: var(--ta-bg); min-width: 0; }
.bad { border-color: var(--err) !important; outline: 1px solid var(--err); }
.enwarn { display: none; color: var(--warn); font-size: .75em; font-weight: 600; }
.enwarn.show { display: block; }
.rowbtns { display: flex; gap: .35em; margin-top: .15em; align-items: center; flex-wrap: wrap; }
.rowbtns button { font: inherit; font-size: .76em; font-weight: 600; padding: .18em .65em; border-radius: 6px; border: 1px solid var(--btn-border); background: var(--surface); cursor: pointer; color: var(--btn-fg); }
.rowbtns .b-save { border-color: var(--save-border); background: var(--save-bg); color: var(--save-fg); }
.rowbtns button:hover { background: var(--surface-hover); }
.hint { font-size: .72em; color: var(--faint); }

/* Glossary & Cast rows */
.trow { display: grid; grid-template-columns: 13.5em minmax(10em, 1fr) 4.2em minmax(14em, 1.2fr); gap: .3em 1.1em; padding: .65em .85em; border-bottom: 1px solid var(--border-row); align-items: start; }
#rows .trow.dirty { background: var(--row-edit); box-shadow: inset 3px 0 0 var(--warn); }
#rows .trow.del { opacity: .45; }
#rows .trow.del .termkey { text-decoration: line-through; }
.trow .term { font-weight: 700; overflow-wrap: anywhere; padding-top: .25em; }
.trow .termth { font: inherit; padding: .28em .55em; border: 1px solid var(--ta-border); border-radius: 6px; width: 100%; color: inherit; background: var(--ta-bg); }
.trow .termth:focus { outline: none; border-color: var(--link); }
.trow .termkey { font: inherit; font-weight: 700; padding: .28em .55em; border: 1px solid var(--ta-border); border-radius: 6px; width: 100%; color: inherit; background: var(--ta-bg); }
.trow.cand .termkey { color: var(--muted); font-style: italic; }
.trow .termkey:focus { outline: none; border-color: var(--link); }
.trow.addrow { background: var(--surface); }
.trow.addrow .newterm, .trow.addrow .newth { font: inherit; padding: .28em .55em; border: 1px dashed var(--btn-border); border-radius: 6px; width: 100%; color: inherit; background: var(--ta-bg); }
.trow.addrow .newterm:focus, .trow.addrow .newth:focus { outline: none; border-color: var(--link); border-style: solid; }
.trow select { font: inherit; font-size: .9em; padding: .24em .45em; border: 1px solid var(--ta-border); border-radius: 6px; background: var(--ta-bg); color: inherit; }
.cbadge { font-size: .75em; font-weight: 700; color: var(--muted); background: var(--spk-bg); border: 1px solid var(--border); border-radius: 999px; padding: .12em .55em; font-variant-numeric: tabular-nums; justify-self: start; margin-top: .22em; }
main.cast .trow { grid-template-columns: minmax(10em, 14em) 4.2em 5.5em minmax(14em, 1fr); }
.sumcell { display: flex; flex-direction: column; gap: .25em; min-width: 0; }
.sumedit { font: inherit; font-size: .84em; line-height: 1.45; color: var(--muted); width: 100%; min-height: 2.6em; padding: .25em .45em; border: 1px solid transparent; border-radius: 6px; background: transparent; resize: vertical; field-sizing: content; }
.sumedit:hover, .sumedit:focus { border-color: var(--ta-border); background: var(--ta-bg); color: var(--fg); }
.sugg { font-size: .76em; font-weight: 700; color: var(--warn); white-space: nowrap; background: var(--warn-soft); border: 1px solid var(--warn); border-radius: 6px; padding: .1em .45em; display: inline-flex; align-items: center; gap: .3em; }
.sugg button { padding: .05em .45em; font-size: .92em; border-color: var(--warn); color: var(--warn); background: transparent; }

/* Floating Clean Bar */
#selbar { position: fixed; bottom: 1.25em; left: 50%; transform: translateX(-50%); z-index: 40; display: inline-flex; gap: .45em; align-items: center; padding: .55em .85em; background: var(--surface); border: 1px solid var(--link); border-radius: 12px; box-shadow: var(--shadow-md); }
#selbar .slabel { font-size: .82em; font-weight: 700; color: var(--link); padding-right: .3em; }

@media (max-width: 820px) {
  .thead { display: none; }
  .row { grid-template-columns: 1fr; gap: .4em; }
  .trow, main.cast .trow { grid-template-columns: 1fr; gap: .4em; }
  .idx { text-align: left; }
}
`;
const HEAD_JS = `<script>(function(){try{var t=localStorage.getItem("proof.theme");if(t==="dark")document.documentElement.dataset.theme="dark";var v=parseInt(localStorage.getItem("proof.fs"),10);if(v>=12&&v<=20)document.documentElement.style.setProperty("--fs",v+"px");}catch(e){}})();</script>`;
const CONTROLS_JS = `const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const genderWord = (g) => (g === "m" ? "Male" : g === "f" ? "Female" : "");
(function(){
var root=document.documentElement;
var themebtn=document.getElementById("themebtn");
function theme(){return root.dataset.theme==="dark"?"dark":"light";}
function paintTheme(){themebtn.textContent=theme()==="dark"?"☀ Light":"☾ Dark";}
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
const CONTROLS_HTML = '<span class="fs"><button class="btn" id="fsminus" title="decrease font size">A&minus;</button><span class="fsv" id="fsval"></span><button class="btn" id="fsplus" title="increase font size">A+</button></span><button class="btn" id="themebtn" title="toggle dark theme"></button>';
const LM_HTML = '<span class="pill" id="pill" title="checking LM Studio"><span class="dot" id="pilldot"></span>LM Studio</span><select id="lmmodel" title="model for AI assists"></select>';
const LM_JS = `
var pillDot = document.getElementById("pilldot");
var pill = document.getElementById("pill");
var lmSel = document.getElementById("lmmodel");
var aistatus = document.getElementById("aistatus");
var aiTimer = null;
function aiNote(msg, cls) {
  if (!aistatus) return;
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
  if (!lmSel) return;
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
if (lmSel) {
  lmSel.addEventListener("change", function() {
    aiPost("/lm/config", { model: lmSel.value }).then(function() { aiNote("model: " + lmSel.value); }, function(e) { aiErr("model: " + e.message); lmStatus(); });
  });
  lmStatus();
}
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

const indexPage = ({ manifest, chapters, total, translatedTotal }) => {
  const pct = total ? Math.round((translatedTotal / total) * 100) : 0;
  const cards = chapters.map((c) => {
    const cpct = c.count ? Math.round((c.translated / c.count) * 100) : 0;
    return `<a class="card" href="/ch/${encodeURIComponent(c.stem)}">
      <div class="card-top"><span class="stem">${escHtml(c.stem)}</span>${c.game_version ? `<span class="cv">v${escHtml(c.game_version)}</span>` : ""}</div>
      <span class="t-en">${escHtml(c.title_en || c.stem)}</span>
      ${c.title_th ? `<span class="t-th">${escHtml(c.title_th)}</span>` : ""}
      <div class="pbar"><i style="width:${cpct}%"></i></div>
      <div class="card-foot"><span><b>${c.translated}</b> / ${c.count} lines</span><span>${cpct}%</span></div>
    </a>`;
  }).join("");
  const body = `<div id="top"><div class="topbar">
    <a class="btn on" href="/">Index</a>
    <a class="btn" href="/glossary">Glossary</a>
    <a class="btn" href="/cast">Cast</a>
    <span class="grow"></span>
    ${CONTROLS_HTML}
  </div></div>
  <header>
    <h1>${escHtml(manifest.name || manifest.id || "pack")}</h1>
    <p class="sub">pack ${escHtml(manifest.id || "?")} · version ${escHtml(manifest.version || "?")} · ${escHtml(manifest.source_lang || "en")} → ${escHtml(manifest.target_lang || "th")}</p>
    <div class="stats-bar">
      <div class="stat-card"><div class="lbl">Chapters</div><div class="val">${chapters.length}</div></div>
      <div class="stat-card"><div class="lbl">Total Lines</div><div class="val">${total.toLocaleString()}</div></div>
      <div class="stat-card"><div class="lbl">Translated</div><div class="val">${translatedTotal.toLocaleString()}</div></div>
      <div class="stat-card"><div class="lbl">Progress</div><div class="val">${pct}%</div><div class="pbar"><i style="width:${pct}%"></i></div></div>
    </div>
  </header>
  <main><div class="cards">${cards}</div></main>`;
  return page(manifest.name || manifest.id || "pack", body, null);
};

const CHAPTER_JS = `
const DATA = JSON.parse(document.getElementById("data").textContent);
const CH = DATA.chapters[0];
const STATE = DATA.proof || {}; // en -> "ai" (Thai came from the AI, waits for a check) | "ok" (proofed)
const haystack = (l) => ((l.en || "") + "\\n" + (l.th || "") + "\\n" + (l.speaker || "")).toLowerCase();
const needsProof = (l) => !!((l.th || "").trim() && STATE[l.en] === "ai");
const markHtml = (l) => {
  if (!(l.th || "").trim()) return "";
  const st = STATE[l.en];
  if (st === "ai") return '<button class="b-proof" title="Thai came from the AI — check it, adjust it, then save the row (or click here) to mark it Proofed">AI</button>';
  if (st === "ok") return '<button class="b-proof ok" title="Proofed — click to put it back in the check queue">Proofed</button>';
  return "";
};
const metaHtml = (l) => {
  let meta = "";
  if (l.speaker) {
    const g = DATA.cast[l.speaker];
    meta += '<span class="spk">' + esc(l.speaker) + (g === "m" || g === "f" ? '<b class="g g-' + g + '">' + genderWord(g) + '</b>' : "") + '</span>';
  }
  if (l.type && l.type !== "dialog") meta += '<span class="ty">' + esc(l.type) + '</span>';
  meta += markHtml(l);
  meta += '<span class="rowbtns"><button class="b-ai" title="translate this line with the local model">AI</button></span>';
  return meta;
};
const rowHtml = (li, l) => '<div class="row' + (sel.has(li) ? " sel" : "") + '" data-ch="0" data-li="' + li + '" data-empty="' + ((l.th || "").trim() ? 0 : 1) + '" data-ai="' + (needsProof(l) ? 1 : 0) + '" data-s="' + esc(haystack(l)) + '"><span class="idx">' + (li + 1) + '</span><span class="meta">' + metaHtml(l) + '</span><p class="en" title="click to edit">' + esc(l.en) + '</p><p class="th" title="click to edit">' + esc(l.th || "") + '</p></div>';
const q = document.getElementById("q");
const count = document.getElementById("count");
const savebtn = document.getElementById("savebtn");
const status = document.getElementById("status");
const tabs = document.getElementById("tabs");
const rows = document.getElementById("rows");
const stat = document.getElementById("stat");
const prog = document.getElementById("prog");
const progfill = document.getElementById("progfill");
const progtext = document.getElementById("progtext");
const cleanbtn = document.getElementById("cleanbtn");
const selbar = document.getElementById("selbar");
const selclear = document.getElementById("selclear");
const selmark = document.getElementById("selmark");
const onlyempty = document.getElementById("onlyempty");
const onlyai = document.getElementById("onlyai");
const aiall = document.getElementById("aiall");
const aibatchBtn = document.getElementById("aibatch");
const aichapBtn = document.getElementById("aichap");
let activeKey = null;
let job = null;
const sel = new Set();
let cleanOn = false;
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
  tabs.innerHTML = gs.map((g) => '<button class="tab' + (g.key === activeKey ? " on" : "") + '" data-k="' + esc(g.key) + '">' + (g.key === "" ? "Opening" : "Part " + esc(g.key)) + " <i>" + g.idxs.length + "</i></button>").join("");
  paintBatch();
}
function renderRows() {
  const g = groups().find((x) => x.key === activeKey);
  const head = '<div class="thead"><span>#</span><span>Speaker / Meta</span><span>English (Source)</span><span>Thai (Target)</span></div>';
  rows.innerHTML = head + (g ? g.idxs.map((li) => rowHtml(li, CH.lines[li])).join("") : "");
  paintBatch();
}
function runSearch() {
  const s = q.value.trim().toLowerCase();
  let hits = 0, total = 0;
  for (const r of rows.querySelectorAll(".row")) {
    total++;
    const m = (!s || r.dataset.s.indexOf(s) >= 0) && (!onlyempty.checked || r.dataset.empty === "1") && (!onlyai.checked || r.dataset.ai === "1");
    r.hidden = !m;
    if (m) hits++;
  }
  count.textContent = (s || onlyempty.checked || onlyai.checked) ? hits + " / " + total + " lines" : total + " lines";
}
function paintStats() {
  let n = 0, ai = 0, okd = 0;
  for (const l of CH.lines) {
    if ((l.th || "").trim()) n++;
    const st = STATE[l.en];
    if (st === "ai") ai++;
    else if (st === "ok") okd++;
  }
  const pct = CH.lines.length ? Math.round((n / CH.lines.length) * 100) : 0;
  stat.textContent = n + "/" + CH.lines.length + " translated (" + pct + "%)"
    + (ai ? " · " + ai + " to proof" : "") + (okd ? " · " + okd + " Proofed" : "");
}
tabs.addEventListener("click", (e) => {
  const b = e.target.closest(".tab");
  if (!b || b.dataset.k === activeKey) return;
  activeKey = b.dataset.k;
  renderTabs();
  renderRows();
  runSearch();
});
aibatchBtn.addEventListener("click", () => { if (job) job.stop = true; else runJob("part"); });
aichapBtn.addEventListener("click", () => { if (job) job.stop = true; else runJob("chapter"); });
q.addEventListener("input", runSearch);
onlyempty.addEventListener("change", runSearch);
onlyai.addEventListener("change", runSearch);
aiall.addEventListener("change", paintBatch);
renderTabs();
renderRows();
runSearch();
paintStats();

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
  status.textContent = n ? "unsaved " + n + " change" + (n === 1 ? "" : "s") : "";
  status.classList.toggle("unsaved", n > 0);
}
function toast(msg, cls) {
  clearTimeout(toastTimer);
  status.className = cls || "ok";
  status.textContent = msg;
  toastTimer = setTimeout(updateDirtyUi, 2800);
}
function markDirty(stem) {
  dirty.set(stem, (dirty.get(stem) || 0) + 1);
  updateDirtyUi();
}
// proof states are not part of the JSONL: every change goes to the sidecar at
// once (like a cast gender change), chained so rapid clicks cannot write an
// older map over a newer one
let proofChain = Promise.resolve();
function saveProof() {
  proofChain = proofChain.then(function() {
    return aiPost("/save/proof/" + encodeURIComponent(CH.stem), STATE);
  }).catch(function(e) { aiErr("proof: " + e.message); });
  return proofChain;
}
function proofAfterEdit(l, oldEn, oldTh) {
  let changed = false;
  if (oldEn !== l.en && STATE[oldEn] !== undefined) { STATE[l.en] = STATE[oldEn]; delete STATE[oldEn]; changed = true; }
  if (!(l.th || "").trim()) {
    if (STATE[l.en] !== undefined) { delete STATE[l.en]; changed = true; }
  } else if (oldTh !== l.th && STATE[l.en] !== "ok") {
    STATE[l.en] = "ok"; // a saved human edit of the Thai is a proofed line
    changed = true;
  }
  return changed;
}
async function toggleProof(row) {
  const li = +row.dataset.li;
  const l = CH.lines[li];
  const en = l.en;
  STATE[en] = STATE[en] === "ok" ? "ai" : "ok";
  renderRow(row);
  for (const r of rows.querySelectorAll(".row")) if (+r.dataset.li !== li && CH.lines[+r.dataset.li].en === en) renderRow(r);
  paintStats();
  if (onlyai.checked || q.value) runSearch();
  saveProof();
  aiNote(STATE[en] === "ok" ? "marked as Proofed" : "back in the check queue");
}
function renderRow(row) {
  const li = +row.dataset.li;
  const l = CH.lines[li];
  row.classList.remove("editing");
  row.dataset.s = haystack(l);
  row.dataset.empty = (l.th || "").trim() ? "0" : "1";
  row.dataset.ai = needsProof(l) ? "1" : "0";
  row.classList.toggle("sel", sel.has(li));
  row.innerHTML = '<span class="idx">' + (li + 1) + '</span><span class="meta">' + metaHtml(l) + '</span><p class="en" title="click to edit">' + esc(l.en) + '</p><p class="th" title="click to edit">' + esc(l.th || "") + '</p>';
}
function enterEdit(row) {
  const l = CH.lines[+row.dataset.li];
  row.classList.add("editing");
  const origEn = l.en || "";
  row.innerHTML = '<span class="idx">' + (+row.dataset.li + 1) + '</span><span class="meta">' +
    '<label class="f"><span>speaker</span><input class="f-spk" value="' + esc(l.speaker || "") + '"></label>' +
    '<label class="f"><span>type</span><input class="f-ty" value="' + esc(l.type || "") + '"></label>' +
    '<label class="f"><span>part</span><input class="f-part" inputmode="numeric" value="' + (l.part === undefined ? "" : esc(l.part)) + '"></label>' +
    '<span class="rowbtns"><button class="b-save">Save</button><button class="b-cancel">Cancel</button></span></span>' +
    '<span class="ecell"><textarea class="f-en">' + esc(l.en || "") + '</textarea><span class="enwarn">en is the lookup key: the app matches the captured screen text against it</span></span>' +
    '<span class="ecell"><textarea class="f-th" placeholder="Enter Thai translation...">' + esc(l.th || "") + '</textarea><span class="hint">Ctrl+Enter to save · Esc to cancel</span></span>';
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
  const oldEn = l.en;
  const oldTh = l.th;
  l.en = enV;
  l.th = thV;
  if (spV === "") delete l.speaker; else l.speaker = spV;
  if (tyV === "") delete l.type; else l.type = tyV;
  if (part === undefined) delete l.part; else l.part = part;
  if (proofAfterEdit(l, oldEn, oldTh)) saveProof();
  markDirty(CH.stem);
  renderRow(row);
  paintStats();
  if (oldPart !== l.part) {
    const key = l.part === undefined ? "" : String(l.part);
    if (key !== activeKey) row.remove();
    const before = activeKey;
    renderTabs();
    if (activeKey !== before) renderRows();
  }
  if (q.value || onlyempty.checked) runSearch();
}
document.addEventListener("click", (e) => {
  const row = e.target.closest(".row");
  if (!row) return;
  if (row.classList.contains("editing")) {
    if (e.target.closest(".b-save")) saveEdit(row);
    else if (e.target.closest(".b-cancel")) cancelEdit(row);
    return;
  }
  if (e.target.closest(".b-proof")) { toggleProof(row); return; }
  if (cleanOn) {
    const li = +row.dataset.li;
    if (sel.has(li)) { sel.delete(li); row.classList.remove("sel"); }
    else { sel.add(li); row.classList.add("sel"); }
    paintSel();
    return;
  }
  if (e.target.closest(".b-ai")) { aiTranslate(row); return; }
  if (e.target.closest(".en") || e.target.closest(".th")) enterEdit(row);
});
document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); saveAll(); return; }
  const row = e.target.closest ? e.target.closest(".row.editing") : null;
  if (!row) { if (e.key === "Escape" && cleanOn) setClean(false); return; }
  if (e.key === "Escape") cancelEdit(row);
  else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); saveEdit(row); }
});

// ---- clean mode ----
function paintSel() {
  selclear.textContent = "Clear TH (" + sel.size + ")";
  selmark.textContent = "Mark AI (" + sel.size + ")";
}
function setClean(on) {
  cleanOn = on;
  document.body.classList.toggle("clean", on);
  cleanbtn.classList.toggle("on", on);
  selbar.hidden = !on;
  if (!on) {
    sel.clear();
    for (const r of rows.querySelectorAll(".row.sel")) r.classList.remove("sel");
  }
  paintSel();
}
cleanbtn.addEventListener("click", () => setClean(!cleanOn));
document.getElementById("selexit").addEventListener("click", () => setClean(false));
document.getElementById("selsel").addEventListener("click", () => {
  for (const r of rows.querySelectorAll(".row")) {
    if (r.hidden) continue;
    sel.add(+r.dataset.li);
    r.classList.add("sel");
  }
  paintSel();
});
selclear.addEventListener("click", () => {
  let proofChanged = false;
  for (const li of sel) {
    delete CH.lines[li].th;
    if (STATE[CH.lines[li].en] !== undefined) { delete STATE[CH.lines[li].en]; proofChanged = true; }
    markDirty(CH.stem);
    const cur = rows.querySelector('.row[data-li="' + li + '"]');
    if (cur) renderRow(cur);
  }
  if (proofChanged) saveProof();
  paintStats();
  paintBatch();
  runSearch();
});
selmark.addEventListener("click", () => {
  let n = 0;
  for (const li of sel) {
    const l = CH.lines[li];
    if (!(l.th || "").trim() || !/[A-Za-z0-9]/.test(l.en || "") || STATE[l.en] === "ai") continue;
    STATE[l.en] = "ai";
    n++;
    const cur = rows.querySelector('.row[data-li="' + li + '"]');
    if (cur) renderRow(cur);
  }
  if (n) {
    saveProof();
    paintStats();
    if (onlyai.checked) runSearch();
    toast("marked " + n + " line" + (n === 1 ? "" : "s") + " for the AI check queue");
  }
});
document.getElementById("selnone").addEventListener("click", () => {
  sel.clear();
  for (const r of rows.querySelectorAll(".row.sel")) r.classList.remove("sel");
  paintSel();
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
  const l = CH.lines[li];
  const prev = l.th;
  const j = await aiPost("/lm/translate", { stem: CH.stem, li: li, en: l.en });
  l.th = j.th;
  // the server had to force a glossary spelling the model left in English (single fills only — a batch would spam)
  if (!job && Array.isArray(j.applied) && j.applied.length) aiNote("glossary applied: " + j.applied.join(", "));
  // an AI-filled row joins the proof check queue; a symbol-only pass-through
  // or an identical re-translate leaves the row's proof state alone
  if ((l.th || "").trim() && l.th !== prev && /[A-Za-z0-9]/.test(l.en || "") && STATE[l.en] !== "ai") {
    STATE[l.en] = "ai";
    saveProof();
  }
  markDirty(CH.stem);
  paintStats();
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
function paintProg() {
  if (!job) { prog.hidden = true; return; }
  prog.hidden = false;
  progfill.style.width = (job.targets.length ? Math.round((job.done / job.targets.length) * 100) : 0) + "%";
  progtext.textContent = "AI " + job.done + "/" + job.targets.length + (job.failed ? " · " + job.failed + " failed" : "") + ' · click "Stop AI" to cancel';
}
function paintBatch() {
  if (job) {
    aibatchBtn.hidden = false;
    aichapBtn.hidden = false;
    aibatchBtn.className = "btn danger";
    aichapBtn.className = "btn danger";
    aibatchBtn.textContent = "Stop AI (" + job.done + "/" + job.targets.length + ")";
    aichapBtn.textContent = "Stop AI";
  } else {
    const g = groups().find((x) => x.key === activeKey);
    const all = aiall.checked;
    const pool = g ? g.idxs : [];
    const n = all ? pool.length : pool.filter((li) => !(CH.lines[li].th || "").trim()).length;
    const nCh = all ? CH.lines.length : CH.lines.filter((l) => !(l.th || "").trim()).length;
    aibatchBtn.className = all ? "btn danger" : "btn ai";
    aichapBtn.className = all ? "btn danger" : "btn";
    aibatchBtn.hidden = !n;
    aibatchBtn.textContent = all ? "AI Part (" + n + ")" : "AI Empty (" + n + ")";
    aichapBtn.hidden = !nCh;
    aichapBtn.textContent = all ? "AI Chapter (" + nCh + ")" : "AI Chapter Empty (" + nCh + ")";
    aichapBtn.title = all ? "AI-translate every line of the chapter, existing Thai too" : "AI-translate the chapter's lines that have no Thai yet";
  }
  paintProg();
}
async function runJob(scope) {
  if (job) { job.stop = true; return; }
  const all = aiall.checked;
  const pool = scope === "chapter" ? CH.lines.map((l, i) => i) : (groups().find((x) => x.key === activeKey) || { idxs: [] }).idxs;
  const targets = all ? pool : pool.filter((li) => !(CH.lines[li].th || "").trim());
  if (!targets.length) return;
  if (all && !confirm("Re-translate all " + targets.length + " lines of " + (scope === "chapter" ? "the chapter" : "this part") + "? Existing Thai is replaced. Nothing is written until Ctrl+S.")) return;
  job = { scope: scope, targets: targets, done: 0, failed: 0, firstErr: null, stop: false };
  paintBatch();
  for (const li of targets) {
    if (job.stop) break;
    paintProg();
    const row = rows.querySelector('.row[data-li="' + li + '"]');
    try {
      if (row && row.classList.contains("editing")) throw new Error("row is being edited");
      await aiTranslateInner(li);
      job.done++;
    } catch (e) {
      job.failed++;
      if (!job.firstErr) job.firstErr = e.message;
    }
    paintBatch();
  }
  const stopped = job.stop;
  const done = job.done;
  const failed = job.failed;
  const firstErr = job.firstErr;
  const total = targets.length;
  job = null;
  paintBatch();
  toast("AI " + (stopped ? "stopped " : "done ") + done + "/" + total + (failed ? ", failed " + failed + " — first: " + firstErr.slice(0, 120) : ""), failed && !done ? "err" : "ok");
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
    proof: sidecar.proof[chapter.stem] || {},
    total: chapter.lines.length,
    chapters: [chapter],
    prev: neighbor(i - 1),
    next: neighbor(i + 1),
  };
  const blobJson = JSON.stringify(blob).replace(/</g, "\\u003C");
  const cv = [];
  if (chapter.game_version) cv.push("v" + escHtml(chapter.game_version));
  if (chapter.subtitle_en) cv.push(escHtml(chapter.subtitle_en));
  if (chapter.subtitle_th) cv.push(escHtml(chapter.subtitle_th));
  const navLinks = ['<a class="btn" href="/">Index</a>'];
  if (blob.prev) navLinks.push(`<a class="btn" href="/ch/${encodeURIComponent(blob.prev.stem)}" title="${escHtml(blob.prev.title)}">&larr; ${escHtml(blob.prev.stem)}</a>`);
  if (blob.next) navLinks.push(`<a class="btn" href="/ch/${encodeURIComponent(blob.next.stem)}" title="${escHtml(blob.next.title)}">${escHtml(blob.next.stem)} &rarr;</a>`);
  navLinks.push('<a class="btn" href="/glossary">Glossary</a><a class="btn" href="/cast">Cast</a>');
  const body = `<div id="top">
    <div class="topbar">${navLinks.join("")}<span class="grow"></span><span id="status"></span><button class="btn primary" id="savebtn" hidden>Save (Ctrl+S)</button>${LM_HTML}${CONTROLS_HTML}</div>
    <div class="toolbar">
      <input id="q" type="search" placeholder="Search EN / TH / speaker..." autocomplete="off">
      <label id="onlyemptywrap" title="show only lines with no Thai yet"><input type="checkbox" id="onlyempty"> Empty TH</label>
      <label id="onlyaiwrap" title="show only rows waiting for a proof check: Thai came from the AI, not proofed yet"><input type="checkbox" id="onlyai"> Needs proof</label>
      <span id="count"></span>
      <span class="sep"></span>
      <button class="btn" id="cleanbtn" title="clean mode: click rows to select, then clear their Thai">Clean Mode</button>
      <button class="btn ai" id="aibatch" hidden></button>
      <button class="btn" id="aichap" title="AI-translate every line of the chapter, existing Thai too"></button>
      <label id="aiallwrap" title="re-translate every row, replacing the existing Thai"><input type="checkbox" id="aiall"> All (Replaces Thai)</label>
      <span class="grow"></span>
      <span id="aistatus"></span>
    </div>
    <div id="prog" hidden><div id="progfill"></div><span id="progtext"></span></div>
  </div>
  <header>
    <h1><span class="stem">${escHtml(chapter.stem)}</span>${escHtml(chapter.title_en || chapter.stem)}</h1>
    ${chapter.title_th ? `<p class="ct">${escHtml(chapter.title_th)}</p>` : ""}
    <p class="cv">${cv.length ? cv.join(" · ") + " · " : ""}<span id="stat"></span></p>
  </header>
  <main>
    <div id="tabs"></div>
    <div id="rows"></div>
  </main>
  <div id="selbar" hidden>
    <span class="slabel">Clean Mode</span>
    <button class="btn" id="selsel" title="select every visible row of this tab">Select Shown</button>
    <button class="btn" id="selmark" title="flag every selected line as AI-translated, pending proof (for rows translated before marking existed)">Mark AI (0)</button>
    <button class="btn danger" id="selclear" title="delete the Thai of every selected line">Clear TH (0)</button>
    <button class="btn" id="selnone" title="deselect all">None</button>
    <button class="btn" id="selexit" title="exit clean mode (Esc)">Done</button>
  </div>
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
const ignored = new Set(DATA.ignored || []);
const rows = document.getElementById("rows");
const q = document.getElementById("q");
const count = document.getElementById("count");
const savebtn = document.getElementById("savebtn");
const status = document.getElementById("status");
const head = '<div class="thead gloss"><span>Term</span><span>Thai Spelling</span><span>Count</span><span>Lore Note & Actions</span></div>';
const rowHtml = (e) => '<div class="trow' + (e.ex ? "" : " cand") + '" data-t="' + esc(e.term) + '" data-s="' + esc((e.term + " " + e.th + " " + (e.sum || "")).toLowerCase()) + '">'
  + '<input class="termkey" value="' + esc(e.term) + '" title="the term the app matches in EN text — edit to rename">'
  + '<input class="termth" value="' + esc(e.th) + '" placeholder="Thai spelling">'
  + '<span class="cbadge" title="occurrences across all chapters">' + e.count + '</span>'
  + '<span class="sumcell"><textarea class="sumedit" placeholder="Add lore note...">' + esc(e.sum || "") + '</textarea><span class="rowbtns"><button class="b-ai" title="ask LM Studio what this term is">AI</button><button class="b-del" title="' + (e.ex ? "remove this term from glossary.json on save" : "hide this suggestion permanently (kept in proof.json, never published)") + '">Del</button></span></span>'
  + '</div>';
rows.innerHTML = head + DATA.entries.map(rowHtml).join("");
const rowByTerm = new Map();
const entryByTerm = new Map(DATA.entries.map((e) => [e.term, e]));
for (const row of rows.querySelectorAll(".trow")) rowByTerm.set(row.dataset.t, row);
const chsel = document.getElementById("chsel");
chsel.innerHTML = '<option value="">All chapters</option>' + (DATA.chapters || []).map((c) => '<option value="' + esc(c.stem) + '">' + esc(c.stem + (c.title_en ? " — " + c.title_en : "")) + "</option>").join("");
const addrow = document.createElement("div");
addrow.className = "trow addrow";
addrow.innerHTML = '<input class="newterm" placeholder="New term (exact EN)">'
  + '<input class="newth" placeholder="Thai spelling">'
  + '<span class="cbadge">new</span>'
  + '<span class="sumcell"><span class="rowbtns"><button class="b-add" title="add this term to the glossary">Add</button></span></span>';
rows.insertBefore(addrow, rows.children[1]);
function addTerm() {
  const kIn = addrow.querySelector(".newterm");
  const k = kIn.value.trim();
  const v = addrow.querySelector(".newth").value.trim();
  kIn.classList.remove("bad");
  if (!k) { kIn.classList.add("bad"); kIn.focus(); return; }
  if (rowByTerm.has(k)) { kIn.classList.add("bad"); aiErr('term "' + k + '" already exists'); return; }
  const entry = { term: k, th: v, count: 0, ex: false, sum: "" };
  DATA.entries.unshift(entry);
  entryByTerm.set(k, entry);
  const div = document.createElement("div");
  div.innerHTML = rowHtml(entry);
  const row = div.firstChild;
  rows.insertBefore(row, addrow.nextSibling);
  rowByTerm.set(k, row);
  markDirty(row);
  kIn.value = "";
  addrow.querySelector(".newth").value = "";
  kIn.focus();
  runSearch();
}
addrow.querySelector(".b-add").addEventListener("click", addTerm);
addrow.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); addTerm(); } });
const aibatch = document.getElementById("aibatch");
let sumRunning = false;
let sumStop = false;
// the chapter dropdown scopes the visible list, the count badges and the summarize-all batch
const pool = () => {
  const ch = chsel.value;
  return ch ? DATA.entries.filter((e) => e.chs && e.chs[ch]) : DATA.entries;
};
function paintCounts() {
  const ch = chsel.value;
  for (const row of rows.querySelectorAll(".trow")) {
    if (row.classList.contains("addrow")) continue;
    const e = entryByTerm.get(row.dataset.t);
    if (!e) continue;
    const badge = row.querySelector(".cbadge");
    badge.textContent = ch && e.chs ? e.chs[ch] || 0 : e.count;
    badge.title = ch ? "occurrences in " + ch : "occurrences across all chapters";
  }
}
function paintBatch() {
  if (sumRunning) { aibatch.className = "btn danger"; aibatch.textContent = "Stop AI"; return; }
  aibatch.className = "btn ai";
  const n = pool().filter((e) => e.ex && !(e.sum || "").trim()).length;
  aibatch.hidden = !n;
  aibatch.textContent = "Summarize All (" + n + ")";
  aibatch.title = chsel.value ? "ask the model for the missing notes of " + chsel.value + "'s terms" : "ask the model for every missing note";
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
  const targets = pool().filter((e) => e.ex && !(e.sum || "").trim());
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
function applyRename(input) {
  const row = input.closest(".trow");
  const old = row.dataset.t;
  const nk = input.value.trim();
  if (!nk || nk === old) { input.value = old; return false; }
  const clash = rowByTerm.has(nk) && rowByTerm.get(nk) !== row;
  input.classList.toggle("bad", clash);
  if (clash) aiErr('term "' + nk + '" already exists — save is blocked until it is renamed');
  row.dataset.t = nk;
  row.dataset.s = (nk + " " + row.querySelector(".termth").value + " " + row.querySelector(".sumedit").value).toLowerCase();
  rowByTerm.delete(old);
  rowByTerm.set(nk, row);
  const entry = DATA.entries.find((x) => x.term === old);
  if (entry) { entry.term = nk; entryByTerm.delete(old); entryByTerm.set(nk, entry); }
  markDirty(row);
  runSearch();
  return true;
}
rows.addEventListener("keydown", (e) => {
  if (e.target.classList.contains("termkey") && e.key === "Enter") { e.preventDefault(); applyRename(e.target); }
});
rows.addEventListener("change", async (e) => {
  if (e.target.classList.contains("termkey")) { applyRename(e.target); return; }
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
    const term = row.dataset.t;
    const entry = DATA.entries.find((x) => x.term === term);
    if (entry && !entry.ex) {
      // a candidate is only a suggestion: hiding it persists to proof.json at once
      ignored.add(term);
      try {
        await aiPost("/save/ignored", Object.fromEntries([...ignored].map((t) => [t, true])));
        row.remove();
        rowByTerm.delete(term);
        entryByTerm.delete(term);
        DATA.entries.splice(DATA.entries.indexOf(entry), 1);
        runSearch();
        aiNote('hidden "' + term + '" — candidates never enter glossary.json without a Thai spelling');
      } catch (err) {
        aiErr(err.message);
      }
      return;
    }
    markDirty(row);
    if (row.dataset.del) { delete row.dataset.del; row.classList.remove("del"); b.textContent = "Del"; }
    else { row.dataset.del = "1"; row.classList.add("del"); b.textContent = "Keep"; }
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
  const ch = chsel.value;
  let hits = 0, total = 0;
  for (const row of rows.querySelectorAll(".trow")) {
    if (row.classList.contains("addrow")) continue;
    total++;
    const e = entryByTerm.get(row.dataset.t);
    const m = (!s || row.dataset.s.indexOf(s) >= 0) && (!ch || (e && e.chs && e.chs[ch]));
    row.hidden = !m;
    if (m) hits++;
  }
  count.textContent = (s || ch) ? hits + " / " + total + " terms" : total + " terms";
}
q.addEventListener("input", runSearch);
chsel.addEventListener("change", () => { paintCounts(); runSearch(); paintBatch(); });
paintCounts();
runSearch();
async function saveAll() {
  if (saving || !dirtyN) return;
  saving = true;
  const out = {};
  let dup = null;
  for (const el of rows.querySelectorAll(".termkey.bad")) el.classList.remove("bad");
  for (const row of rows.querySelectorAll(".trow")) {
    if (row.classList.contains("addrow")) continue;
    if (row.dataset.del) continue;
    const k = row.dataset.t;
    const v = row.querySelector(".termth").value.trim();
    if (!v) continue;
    if (out[k] !== undefined) { row.querySelector(".termkey").classList.add("bad"); dup = k; }
    else out[k] = v;
  }
  if (dup) {
    saving = false;
    toast('duplicate term "' + dup + '" — rename one of the red rows, then save again', "err");
    return;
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
  const manifest = readManifest();
  const chapters = files.map((f) => {
    const stem = f.replace(/\.jsonl$/, "");
    return { stem, title_en: chapterMeta(manifest, stem).title_en };
  });
  const blobJson = JSON.stringify({ entries, chapters, ignored: Object.keys(sidecar.ignored) }).replace(/</g, "\\u003C");
  const body = `<div id="top">
    <div class="topbar"><a class="btn" href="/">Index</a><a class="btn on" href="/glossary">Glossary</a><a class="btn" href="/cast">Cast</a><span class="grow"></span><span id="status"></span><button class="btn primary" id="savebtn" hidden>Save (Ctrl+S)</button>${LM_HTML}${CONTROLS_HTML}</div>
    <div class="toolbar"><select id="chsel" title="show only the terms that appear in this chapter"></select><input id="q" type="search" placeholder="Search term or Thai..." autocomplete="off"><span id="count"></span><button class="btn ai" id="aibatch" hidden>Summarize All</button><span class="grow"></span><span id="aistatus"></span></div>
  </div>
  <header><h1>Glossary — ${escHtml(packLabel())}</h1><p class="sub">${existingN} in glossary.json · ${entries.length - existingN} new candidates from the script · save writes glossary.json</p></header>
  <main><div id="rows"></div></main>
  <script type="application/json" id="data">${blobJson}</script>`;
  return page(`glossary — ${packLabel()}`, body, GLOSSARY_JS + LM_JS);
};

const CAST_JS = `
const DATA = JSON.parse(document.getElementById("data").textContent);
const rows = document.getElementById("rows");
const status = document.getElementById("status");
const gsel = (g) => '<select class="gsel"><option value=""' + (g ? "" : " selected") + '>&mdash;</option><option value="m"' + (g === "m" ? " selected" : "") + '>Male</option><option value="f"' + (g === "f" ? " selected" : "") + '>Female</option></select>';
const suggHtml = (s) => (s.sg === "m" || s.sg === "f") && s.sg !== s.g
  ? '<span class="sugg">AI: ' + genderWord(s.sg) + ' <button class="b-apply" title="set the gender select to the AI suggestion">Apply</button></span>'
  : '<span class="sugg" hidden></span>';
const head = '<div class="thead cast"><span>Speaker</span><span>Lines</span><span>Gender</span><span>Character Note & AI</span></div>';
const rowHtml = (s) => '<div class="trow" data-spk="' + esc(s.name) + '"' + (s.g ? ' data-g="' + s.g + '"' : "") + '>'
  + '<span class="spk">' + esc(s.name) + (s.g === "m" || s.g === "f" ? '<b class="g g-' + s.g + '">' + genderWord(s.g) + '</b>' : "") + '</span>'
  + '<span class="cbadge">' + s.count + '</span>'
  + gsel(s.g)
  + '<span class="sumcell"><textarea class="sumedit" placeholder="Add character note...">' + esc(s.sum || "") + '</textarea><span class="rowbtns"><button class="b-ai" title="ask LM Studio about this speaker">AI</button>' + suggHtml(s) + '</span></span>'
  + '</div>';
rows.innerHTML = head + DATA.speakers.map(rowHtml).join("");
const rowBySpk = new Map();
for (const row of rows.querySelectorAll(".trow")) rowBySpk.set(row.dataset.spk, row);
const aibatch = document.getElementById("aibatch");
let sumRunning = false;
let sumStop = false;
function paintBatch() {
  if (sumRunning) { aibatch.className = "btn danger"; aibatch.textContent = "Stop AI"; return; }
  aibatch.className = "btn ai";
  const n = DATA.speakers.filter((s) => !(s.sum || "").trim()).length;
  aibatch.hidden = !n;
  aibatch.textContent = "Summarize All (" + n + ")";
}
function suggest(row, g) {
  const sugg = row.querySelector(".sugg");
  if (g !== "m" && g !== "f" || row.querySelector(".gsel").value === g) { sugg.hidden = true; return; }
  row.dataset.sg = g;
  sugg.innerHTML = "AI: " + genderWord(g) + ' <button class="b-apply" title="set the gender select to the AI suggestion">Apply</button>';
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
  row.querySelector(".spk").innerHTML = esc(row.dataset.spk) + (g === "m" || g === "f" ? '<b class="g g-' + g + '">' + genderWord(g) + '</b>' : "");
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
  const body = `<div id="top">
    <div class="topbar"><a class="btn" href="/">Index</a><a class="btn" href="/glossary">Glossary</a><a class="btn on" href="/cast">Cast</a><span class="grow"></span><span id="status"></span>${LM_HTML}${CONTROLS_HTML}</div>
    <div class="toolbar"><button class="btn ai" id="aibatch" hidden>Summarize All</button><span class="grow"></span><span id="aistatus"></span></div>
  </div>
  <header><h1>Cast — ${escHtml(packLabel())}</h1><p class="sub">${speakers.length} speaker${speakers.length === 1 ? "" : "s"} · ${Object.keys(cast).length} in pack.json cast · genders save into pack.json</p></header>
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
const saveIgnored = (raw) => {
  const body = tryParse(raw);
  if (body === null || typeof body !== "object" || Array.isArray(body)) return { code: 400, obj: { ok: false, error: "body must be a JSON object of term -> true" } };
  for (const [k, v] of Object.entries(body)) {
    if (!k.trim()) return { code: 400, obj: { ok: false, error: "ignored term is empty" } };
    if (k.length > 120) return { code: 400, obj: { ok: false, error: "ignored term is over 120 chars" } };
    if (v !== true) return { code: 400, obj: { ok: false, error: "ignored value must be true" } };
  }
  sidecar.ignored = body;
  saveSidecar();
  return { code: 200, obj: { ok: true, ignored: Object.keys(body).length } };
};
// proof states for one chapter, keyed by the line's en text: "ai" = the Thai
// came from the model and waits for a human check, "ok" = checked and proofed
const saveProof = (stem, raw) => {
  const body = tryParse(raw);
  if (body === null || typeof body !== "object" || Array.isArray(body)) return { code: 400, obj: { ok: false, error: "body must be a JSON object of en -> ai|ok" } };
  for (const [k, v] of Object.entries(body)) {
    if (!k.trim()) return { code: 400, obj: { ok: false, error: "proof key (en) is empty" } };
    if (k.length > 4000) return { code: 400, obj: { ok: false, error: "proof key (en) is over 4000 chars" } };
    if (v !== "ai" && v !== "ok") return { code: 400, obj: { ok: false, error: `proof value for "${k.slice(0, 60)}" must be "ai" or "ok"` } };
  }
  if (Object.keys(body).length) sidecar.proof[stem] = body;
  else delete sidecar.proof[stem];
  saveSidecar();
  return { code: 200, obj: { ok: true, marked: Object.keys(body).length } };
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
        const eff = (en || lines[li].en || "").trim();
        if (lines[li].type === "title") {
          const hit = [[meta.title_en, meta.title_th], [meta.subtitle_en, meta.subtitle_th]].find(([e, t]) => typeof e === "string" && e.trim() === eff && typeof t === "string" && t.trim());
          if (hit) return { code: 200, obj: { ok: true, th: hit[1].trim() } };
        }
        if (!/[A-Za-z0-9]/.test(eff)) return { code: 200, obj: { ok: true, th: eff } };
        const draft = cleanThai(await lmChat(translatePrompt(manifest, meta, lines, li, en)));
        if (!draft) return { code: 502, obj: { ok: false, error: "LM Studio returned an empty translation" } };
        // the prompt asks for glossary spellings; this guarantees it on this line's own terms
        const { th, applied } = applyGlossary(draft, glossaryHits(eff));
        return { code: 200, obj: { ok: true, th, applied } };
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
  if (pathname === "/save/ignored") {
    if (req.method !== "POST") return json(res, 405, { ok: false, error: "method not allowed, use POST" }, { Allow: "POST" });
    withBody(req, res, saveIgnored);
    return;
  }
  if (pathname.startsWith("/save/proof/")) {
    if (req.method !== "POST") return json(res, 405, { ok: false, error: "method not allowed, use POST" }, { Allow: "POST" });
    let stem = null;
    try {
      stem = decodeURIComponent(pathname.slice("/save/proof/".length));
    } catch {}
    if (!stem || stem.includes("/") || stem.includes("\\") || !stems.has(stem)) {
      return json(res, 404, { ok: false, error: "unknown chapter stem" });
    }
    withBody(req, res, (raw) => saveProof(stem, raw));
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
