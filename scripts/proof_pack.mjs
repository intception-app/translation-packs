#!/usr/bin/env node
// Proofread and fix a Langception Translation Pack over a local HTTP server:
// every JSONL line as side-by-side EN | TH, grouped pack > chapter > part.
// Click a line to edit en/th/speaker/type/part; Ctrl+S writes every dirty
// chapter back to its JSONL file (temp file + rename beside the target).
//   node proof_pack.mjs <pack-folder> [--port N]
// GETs never write. A save touches only <stem>.jsonl, via .<stem>.jsonl.tmp
// in the pack folder for a few milliseconds.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const usage = () => {
  console.error("usage: node proof_pack.mjs <pack-folder> [--port N]");
  process.exit(2);
};

// ---- args ----
const argv = process.argv.slice(2);
const dir = argv[0];
let portArg = null;
for (let i = 1; i < argv.length; i++) if (argv[i] === "--port") portArg = argv[++i];
if (!dir || (argv.includes("--port") && !portArg)) usage();
const port = portArg === null ? 8123 : Number(portArg);
if (!Number.isInteger(port) || port < 1 || port > 65535) usage();
const dirAbs = path.resolve(dir);
if (!fs.existsSync(dirAbs) || !fs.statSync(dirAbs).isDirectory()) {
  console.error(`not a folder: ${dirAbs}`);
  process.exit(1);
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
const loadPack = () => {
  const manifestPath = path.join(dirAbs, "pack.json");
  if (!fs.existsSync(manifestPath)) throw new Error("pack.json is missing");
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (e) {
    throw new Error(`pack.json does not parse: ${e.message}`);
  }
  const chapters = [];
  let total = 0;
  for (const f of files) {
    const stem = f.replace(/\.jsonl$/, "");
    const meta = (manifest.chapters && manifest.chapters[stem]) || {};
    const lines = [];
    fs.readFileSync(path.join(dirAbs, f), "utf8").split(/\r?\n/).forEach((line, idx) => {
      if (!line.trim()) return;
      let e;
      try {
        e = JSON.parse(line);
      } catch (x) {
        throw new Error(`${f}:${idx + 1} does not parse: ${x.message}`);
      }
      lines.push(e);
      total++;
    });
    chapters.push({ stem, title_en: meta.title_en, title_th: meta.title_th, subtitle_en: meta.subtitle_en, subtitle_th: meta.subtitle_th, game_version: meta.game_version, lines });
  }
  return { manifest, chapters, total };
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

// ---- page ----
const escHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const html = (manifest, chapters, total) => {
  const blob = {
    pack: { id: manifest.id, name: manifest.name, version: manifest.version, source_lang: manifest.source_lang, target_lang: manifest.target_lang },
    cast: manifest.cast || {},
    total,
    generated: new Date().toISOString(),
    chapters,
  };
  // every "<" becomes \u003C, so "</script>" inside translated text cannot break out of the tag
  const blobJson = JSON.stringify(blob).replace(/</g, "\\u003C");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escHtml((manifest.name || manifest.id || "pack") + " — proof")}</title>
<style>
* { box-sizing: border-box; }
[hidden] { display: none !important; }
html { scroll-behavior: smooth; }
body { margin: 0; font: 14px/1.5 system-ui, "Segoe UI", Tahoma, sans-serif; color: #2b2b2b; background: #fff; }
header { padding: 1.2em 1.5em .4em; }
h1 { margin: 0; font-size: 1.4em; }
.sub { color: #888; margin: .2em 0 0; font-size: .85em; }
nav { position: sticky; top: 0; z-index: 5; background: #fff; border-bottom: 1px solid #e2e2e2; padding: .5em 1.5em .6em; display: flex; flex-wrap: wrap; gap: .45em; align-items: center; }
nav .c { border: 1px solid #ddd; background: #fafafa; border-radius: 6px; padding: .22em .55em; font: inherit; font-size: .8em; cursor: pointer; color: #444; }
nav .c:hover { background: #efefef; }
nav .c .t { color: #888; max-width: 15em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; display: inline-block; vertical-align: bottom; }
nav .c i { font-style: normal; color: #aaa; margin-left: .3em; font-size: .92em; }
nav .c.dirty::after { content: "●"; color: #d97706; margin-left: .25em; }
#q { font: inherit; flex: 1 1 15em; max-width: 22em; padding: .28em .6em; border: 1px solid #ddd; border-radius: 6px; }
#count { color: #888; font-size: .8em; white-space: nowrap; }
#savebtn { font: inherit; font-size: .8em; border: 1px solid #93b4d8; background: #eaf2fb; border-radius: 6px; padding: .22em .8em; cursor: pointer; color: #1d4e89; }
#savebtn:hover { background: #dce9f7; }
#status { font-size: .78em; color: #b45309; white-space: nowrap; }
#status.ok { color: #15803d; }
#status.err { color: #dc2626; }
main { padding: 0 1.5em 4em; }
.ch { border-top: 1px solid #e2e2e2; margin-top: 1.6em; padding-top: .7em; scroll-margin-top: 4.5em; }
.ch > h2 { margin: 0; font-size: 1.12em; }
.ch > h2 .stem { color: #999; font-weight: 400; font-size: .78em; margin-right: .5em; }
.ct { color: #555; margin: .12em 0 0; }
.cv { color: #999; margin: .12em 0 .4em; font-size: .82em; }
.grp h3 { margin: 1.1em 0 .3em; font-size: .82em; color: #777; text-transform: uppercase; letter-spacing: .06em; border-bottom: 1px solid #eee; padding-bottom: .2em; }
.row { display: grid; grid-template-columns: 3.2em 10.5em 1fr 1fr; gap: 0 1.1em; padding: .3em .2em; border-bottom: 1px solid #f2f2f2; }
.grp .row:nth-child(even) { background: #fafafa; }
.grp .row.editing { background: #fdf6e3; }
.idx { color: #bbb; font-size: .75em; text-align: right; padding-top: .3em; font-variant-numeric: tabular-nums; }
.meta { display: flex; flex-direction: column; align-items: flex-start; gap: .28em; padding-top: .18em; min-width: 0; }
.spk { background: #f0f0f0; border-radius: 4px; padding: .08em .45em; font-size: .76em; color: #444; max-width: 100%; overflow-wrap: anywhere; }
.g { display: inline-block; min-width: 1.1em; text-align: center; border-radius: 999px; color: #fff; font-size: .8em; padding: .02em .3em; margin-left: .3em; font-weight: 600; }
.g-m { background: #6e8fb0; }
.g-f { background: #b07f9d; }
.ty { font-size: .64em; text-transform: uppercase; letter-spacing: .07em; color: #999; border: 1px solid #e3e3e3; border-radius: 3px; padding: .06em .4em; }
.en, .th { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; min-width: 0; }
.row:not(.editing) .en, .row:not(.editing) .th { cursor: pointer; }
.row:not(.editing) .en:hover, .row:not(.editing) .th:hover { background: #eef4fb; }
.ecell { min-width: 0; display: flex; flex-direction: column; gap: .25em; }
textarea { width: 100%; font: inherit; line-height: 1.45; padding: .3em .45em; border: 1px solid #cbd5e1; border-radius: 4px; background: #fff; color: inherit; resize: vertical; min-height: 4.5em; }
label.f { display: flex; flex-direction: column; gap: .1em; width: 100%; min-width: 0; }
label.f span { font-size: .62em; text-transform: uppercase; letter-spacing: .07em; color: #999; }
label.f input { font: inherit; padding: .15em .4em; border: 1px solid #cbd5e1; border-radius: 4px; width: 100%; color: inherit; background: #fff; min-width: 0; }
.bad { border-color: #dc2626 !important; outline: 1px solid #dc2626; }
.enwarn { display: none; color: #b45309; font-size: .74em; }
.enwarn.show { display: block; }
.rowbtns { display: flex; gap: .4em; margin-top: .15em; }
.rowbtns button { font: inherit; font-size: .74em; padding: .12em .7em; border-radius: 4px; border: 1px solid #cbd5e1; background: #f8fafc; cursor: pointer; color: inherit; }
.rowbtns .b-save { border-color: #93b4d8; background: #eaf2fb; }
.rowbtns button:hover { background: #eef2f7; }
</style>
</head>
<body>
<div id="app"></div>
<script type="application/json" id="data">${blobJson}</script>
<script>
const DATA = JSON.parse(document.getElementById("data").textContent);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const haystack = (l) => ((l.en || "") + "\\n" + (l.th || "") + "\\n" + (l.speaker || "")).toLowerCase();
const metaHtml = (l) => {
  let meta = "";
  if (l.speaker) {
    const g = DATA.cast[l.speaker];
    meta += '<span class="spk">' + esc(l.speaker) + (g === "m" || g === "f" ? '<b class="g g-' + g + '">' + g + '</b>' : "") + '</span>';
  }
  if (l.type && l.type !== "dialog") meta += '<span class="ty">' + esc(l.type) + '</span>';
  return meta;
};
const rowHtml = (ci, li, l) => '<div class="row" data-ch="' + ci + '" data-li="' + li + '" data-s="' + esc(haystack(l)) + '"><span class="idx">' + (li + 1) + '</span><span class="meta">' + metaHtml(l) + '</span><p class="en" title="click to edit">' + esc(l.en) + '</p><p class="th" title="click to edit">' + esc(l.th) + '</p></div>';
const h = [];
h.push('<header><h1>' + esc(DATA.pack.name || DATA.pack.id) + '</h1><p class="sub">pack ' + esc(DATA.pack.id || "?") + ' · version ' + esc(DATA.pack.version || "?") + ' · ' + DATA.total + ' lines · ' + esc(DATA.pack.source_lang || "en") + ' → ' + esc(DATA.pack.target_lang || "th") + ' · generated ' + esc(DATA.generated) + '</p></header>');
h.push('<nav><input id="q" type="search" placeholder="Search EN / TH / speaker" autocomplete="off"><span id="count"></span><button id="savebtn" hidden>save</button><span id="status"></span>');
for (const ch of DATA.chapters) h.push('<button class="c" data-t="' + esc(ch.stem) + '"><b>' + esc(ch.stem) + '</b> <span class="t">' + esc(ch.title_en || "") + '</span><i>' + ch.lines.length + '</i></button>');
h.push('</nav><main>');
DATA.chapters.forEach((ch, ci) => {
  h.push('<section class="ch" id="' + esc(ch.stem) + '"><h2><span class="stem">' + esc(ch.stem) + '</span>' + esc(ch.title_en || ch.stem) + '</h2>');
  if (ch.title_th) h.push('<p class="ct">' + esc(ch.title_th) + '</p>');
  const cv = [];
  if (ch.game_version) cv.push('v' + esc(ch.game_version));
  if (ch.subtitle_en) cv.push(esc(ch.subtitle_en));
  if (ch.subtitle_th) cv.push(esc(ch.subtitle_th));
  if (cv.length) h.push('<p class="cv">' + cv.join(' · ') + '</p>');
  const open = [];
  const parts = new Map();
  ch.lines.forEach((l, i) => {
    if (l.part === undefined) open.push(i);
    else {
      if (!parts.has(l.part)) parts.set(l.part, []);
      parts.get(l.part).push(i);
    }
  });
  const rowDiv = (li) => rowHtml(ci, li, ch.lines[li]);
  if (parts.size) {
    if (open.length) h.push('<div class="grp" data-part=""><h3>Opening</h3>' + open.map(rowDiv).join("") + '</div>');
    for (const p of [...parts.keys()].sort((a, b) => a - b)) h.push('<div class="grp" data-part="' + p + '"><h3>Part ' + esc(p) + '</h3>' + parts.get(p).map(rowDiv).join("") + '</div>');
  } else {
    h.push('<div class="grp" data-part="">' + open.map(rowDiv).join("") + '</div>');
  }
  h.push('</section>');
});
h.push('</main>');
document.getElementById("app").innerHTML = h.join("");
const q = document.getElementById("q");
const count = document.getElementById("count");
const savebtn = document.getElementById("savebtn");
const status = document.getElementById("status");
const chEls = [...document.querySelectorAll("main section.ch")];
const btns = [...document.querySelectorAll("nav button.c")];
const allRows = [...document.querySelectorAll("main .row")];
function runSearch() {
  const s = q.value.trim().toLowerCase();
  let hits = 0;
  chEls.forEach((ch, ci) => {
    let c = 0;
    for (const r of ch.querySelectorAll(".row")) {
      const m = !s || r.dataset.s.indexOf(s) >= 0;
      r.hidden = !m;
      if (m) c++;
    }
    hits += c;
    if (btns[ci]) btns[ci].querySelector("i").textContent = c;
    for (const grp of ch.querySelectorAll(".grp")) grp.hidden = !grp.querySelector(".row:not([hidden])");
    ch.hidden = c === 0;
  });
  count.textContent = s ? hits + " / " + allRows.length + " lines" : allRows.length + " lines";
}
q.addEventListener("input", runSearch);
for (const b of btns) b.addEventListener("click", () => {
  const t = document.getElementById(b.getAttribute("data-t"));
  if (t) t.scrollIntoView();
});
runSearch();

// ---- editing ----
const dirty = new Map();
const chByStem = new Map(DATA.chapters.map((c) => [c.stem, c]));
let toastTimer = null;
let saving = false;
function updateDirtyUi() {
  clearTimeout(toastTimer);
  status.className = "";
  for (const b of btns) b.classList.toggle("dirty", dirty.has(b.dataset.t));
  savebtn.hidden = !dirty.size;
  let n = 0;
  for (const v of dirty.values()) n += v;
  status.textContent = n ? "unsaved " + n + " change" + (n === 1 ? "" : "s") + " in " + dirty.size + " chapter" + (dirty.size === 1 ? "" : "s") : "";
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
  const ci = +row.dataset.ch, li = +row.dataset.li;
  const l = DATA.chapters[ci].lines[li];
  row.classList.remove("editing");
  row.dataset.s = haystack(l);
  row.innerHTML = '<span class="idx">' + (li + 1) + '</span><span class="meta">' + metaHtml(l) + '</span><p class="en" title="click to edit">' + esc(l.en) + '</p><p class="th" title="click to edit">' + esc(l.th) + '</p>';
}
function enterEdit(row) {
  const l = DATA.chapters[+row.dataset.ch].lines[+row.dataset.li];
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
  const ci = +row.dataset.ch, li = +row.dataset.li;
  const ch = DATA.chapters[ci], l = ch.lines[li];
  const enV = row.querySelector(".f-en").value;
  const thV = row.querySelector(".f-th").value;
  const spV = row.querySelector(".f-spk").value.trim();
  const tyV = row.querySelector(".f-ty").value.trim();
  const pv = row.querySelector(".f-part").value.trim();
  for (const el of row.querySelectorAll(".bad")) el.classList.remove("bad");
  let bad = null;
  let part;
  if (!enV.trim()) bad = row.querySelector(".f-en");
  else if (!thV.trim()) bad = row.querySelector(".f-th");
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
  markDirty(ch.stem);
  renderRow(row);
  if (oldPart !== l.part) regroup(row, ci, l.part);
  if (q.value) runSearch();
}
function regroup(row, ci, part) {
  const section = document.getElementById(DATA.chapters[ci].stem);
  const oldGrp = row.closest(".grp");
  const key = part === undefined ? "" : String(part);
  let grp = section.querySelector('.grp[data-part="' + key + '"]');
  if (!grp) {
    grp = document.createElement("div");
    grp.className = "grp";
    grp.dataset.part = key;
    const h3 = document.createElement("h3");
    h3.textContent = part === undefined ? "Opening" : "Part " + part;
    grp.appendChild(h3);
    let ref = null;
    const np = part === undefined ? -Infinity : part;
    for (const g of section.querySelectorAll(".grp")) {
      const gp = g.dataset.part === "" ? -Infinity : Number(g.dataset.part);
      if (gp > np) { ref = g; break; }
    }
    section.insertBefore(grp, ref);
  }
  const plain = section.querySelector('.grp[data-part=""]');
  if (plain && section.querySelectorAll(".grp").length > 1 && !plain.querySelector("h3")) plain.insertAdjacentHTML("afterbegin", "<h3>Opening</h3>");
  grp.appendChild(row);
  if (oldGrp && oldGrp !== grp && !oldGrp.querySelector(".row")) oldGrp.remove();
}
document.addEventListener("click", (e) => {
  const row = e.target.closest(".row");
  if (!row) return;
  if (row.classList.contains("editing")) {
    if (e.target.closest(".b-save")) saveEdit(row);
    else if (e.target.closest(".b-cancel")) cancelEdit(row);
    return;
  }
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
savebtn.addEventListener("click", saveAll);
window.addEventListener("beforeunload", (e) => {
  if (dirty.size) {
    e.preventDefault();
    e.returnValue = "";
  }
});
</script>
</body>
</html>
`;
};

// ---- save endpoint ----
const MAX_BODY = 20 * 1024 * 1024;
const lineProblem = (l, i) => {
  if (typeof l !== "object" || l === null || Array.isArray(l)) return `line ${i} is not an object`;
  for (const k of ["en", "th"]) if (typeof l[k] !== "string" || !l[k].trim()) return `line ${i}: "${k}" must be a non-empty string`;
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
  const tmp = path.join(dirAbs, `.${stem}.jsonl.tmp`);
  try {
    fs.writeFileSync(tmp, data, "utf8");
    fs.renameSync(tmp, path.join(dirAbs, `${stem}.jsonl`));
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    return { code: 500, obj: { ok: false, error: `writing ${stem}.jsonl failed: ${e.message}` } };
  }
  return { code: 200, obj: { ok: true, lines: lines.length, bytes: Buffer.byteLength(data, "utf8") } };
};
const json = (res, code, obj, extra) => {
  res.writeHead(code, Object.assign({ "Content-Type": "application/json; charset=utf-8" }, extra || {}));
  res.end(JSON.stringify(obj));
};

// ---- server ----
const server = http.createServer((req, res) => {
  let pathname = "/";
  try {
    pathname = new URL(req.url, "http://127.0.0.1").pathname;
  } catch {}
  if (pathname === "/") {
    if (req.method !== "GET") return json(res, 405, { ok: false, error: "method not allowed, use GET" }, { Allow: "GET" });
    let page;
    try {
      const pack = loadPack();
      page = html(pack.manifest, pack.chapters, pack.total);
    } catch (e) {
      return json(res, 500, { ok: false, error: e.message });
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(page);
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
    const chunks = [];
    let size = 0;
    let done = false;
    req.on("data", (c) => {
      if (done) return;
      size += c.length;
      if (size > MAX_BODY) {
        done = true;
        chunks.length = 0;
        json(res, 413, { ok: false, error: "request body is over 20 MB" });
        req.resume();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      const result = saveChapter(stem, Buffer.concat(chunks).toString("utf8"));
      json(res, result.code, result.obj);
    });
    req.on("error", () => {});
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
