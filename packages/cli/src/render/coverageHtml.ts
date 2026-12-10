/**
 * Render a self-contained interactive HTML coverage explorer from a validated
 * `CoverageBundle` and its compiled dyno IR.
 */

import {dirname, relative, resolve} from 'node:path';

import type {CoverageBundle, CoverageRef} from '@dynobox/run-schema';
import type {IrAssertion} from '@dynobox/sdk/ir';

import type {DynoCompileSuccess} from '../program/compileDynos.js';

export type CoverageTreeAssertion = {
  id: string;
  kind: string;
  code: string;
  note?: string;
  refs: readonly CoverageRef[];
};

export type CoverageTreeScenario = {
  id: string;
  name: string;
  prompt: string;
  assertions: CoverageTreeAssertion[];
};

export type CoverageTreeFile = {
  id: string;
  file: string;
  title: string;
  scenarios: CoverageTreeScenario[];
};

export type RenderCoverageHtmlInput = {
  manifestPath: string;
  bundle: CoverageBundle;
  compiled: readonly DynoCompileSuccess[];
};

/**
 * Hydrate a `CoverageBundle` against compiled dyno IR and return a single
 * self-contained HTML document.
 */
export function renderCoverageHtml(input: RenderCoverageHtmlInput): string {
  const {manifestPath, bundle, compiled} = input;
  const manifestDir = dirname(resolve(manifestPath));

  const mappingByAssertionId = new Map<
    string,
    {refs: CoverageRef[]; notes: Set<string>}
  >();
  for (const m of bundle.mappings) {
    const existing = mappingByAssertionId.get(m.compiledAssertionId);
    if (existing === undefined) {
      const notes = new Set<string>();
      if (m.note !== undefined) notes.add(m.note);
      mappingByAssertionId.set(m.compiledAssertionId, {
        refs: [...m.refs],
        notes,
      });
    } else {
      existing.refs.push(...m.refs);
      if (m.note !== undefined) existing.notes.add(m.note);
    }
  }

  const tree: CoverageTreeFile[] = [];

  for (let fIdx = 0; fIdx < compiled.length; fIdx++) {
    const entry = compiled[fIdx]!;
    const relFile =
      relative(manifestDir, resolve(entry.filePath)) || entry.filePath;
    const scenarios: CoverageTreeScenario[] = [];

    for (const scenario of entry.ir.scenarios) {
      const assertions: CoverageTreeAssertion[] = [];
      for (const assertion of scenario.assertions) {
        const mapping = mappingByAssertionId.get(assertion.id);
        if (mapping === undefined) continue;
        const note =
          mapping.notes.size > 0
            ? Array.from(mapping.notes).join(' · ')
            : undefined;
        assertions.push({
          id: assertion.id,
          kind: assertionKindBadge(assertion.type),
          code: formatAssertionSummary(assertion),
          ...(note === undefined ? {} : {note}),
          refs: mapping.refs,
        });
      }
      if (assertions.length === 0) continue;
      scenarios.push({
        id: `file-${fIdx}:${scenario.id}`,
        name: scenario.name,
        prompt: scenario.prompt,
        assertions,
      });
    }

    if (scenarios.length === 0) continue;
    tree.push({
      id: `file-${fIdx}`,
      file: relFile,
      title: entry.ir.name ?? relFile,
      scenarios,
    });
  }

  const payload = {
    title: bundle.title,
    skillName: bundle.skillName,
    docs: bundle.docs.map((d) => ({
      id: d.id,
      label: d.label,
      subtitle: d.subtitle ?? '',
      content: d.content,
    })),
    tree,
  };

  const safeJson = JSON.stringify(payload)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${escapeAttr(payload.title)} · Dynobox</title>
<style>
  :root {
    --bg: #ffffff;
    --bg-subtle: #f8fafc;
    --bg-elev: #f1f5f9;
    --border: #e2e8f0;
    --border-strong: #cbd5e1;
    --text: #0f172a;
    --text-muted: #475569;
    --text-faint: #94a3b8;
    --code-bg: #f1f5f9;
    --code-block-bg: #0f172a;
    --code-block-text: #e2e8f0;
    --cov-bg: rgba(245, 158, 11, 0.16);
    --cov-border: #d97706;
    --cov-hover: rgba(245, 158, 11, 0.30);
    --active-bg: rgba(37, 99, 235, 0.18);
    --active-border: #2563eb;
    --accent: #2563eb;
    --accent-soft: rgba(37, 99, 235, 0.10);
    --font-sans: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
    --font-mono: ui-monospace, "SFMono-Regular", Menlo, Monaco, Consolas, monospace;
  }
  [data-theme="dark"] {
    --bg: #0b0f17;
    --bg-subtle: #111827;
    --bg-elev: #1e293b;
    --border: #1f2937;
    --border-strong: #334155;
    --text: #e2e8f0;
    --text-muted: #94a3b8;
    --text-faint: #64748b;
    --code-bg: #1e293b;
    --code-block-bg: #070a10;
    --code-block-text: #e2e8f0;
    --cov-bg: rgba(245, 158, 11, 0.18);
    --cov-border: #f59e0b;
    --cov-hover: rgba(245, 158, 11, 0.34);
    --active-bg: rgba(59, 130, 246, 0.28);
    --active-border: #60a5fa;
    --accent: #60a5fa;
    --accent-soft: rgba(59, 130, 246, 0.16);
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; height: 100%; background: var(--bg); color: var(--text); font-family: var(--font-sans); font-size: 14px; line-height: 1.55; overflow: hidden; }
  .app { display: grid; grid-template-columns: 2fr 1fr; height: 100vh; width: 100vw; }
  .pane { display: flex; flex-direction: column; min-width: 0; height: 100vh; overflow: hidden; }
  .left-pane { border-right: 1px solid var(--border); }
  .right-pane { background: var(--bg-subtle); }
  .pane-header { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 10px 16px; border-bottom: 1px solid var(--border); background: var(--bg); flex-shrink: 0; flex-wrap: wrap; }
  .title-group { display: flex; align-items: center; gap: 10px; min-width: 0; }
  .title-group h1 { margin: 0; font-size: 14px; font-weight: 700; white-space: nowrap; }
  .stats-pill { font-size: 11px; color: var(--text-muted); background: var(--bg-elev); padding: 2px 8px; border-radius: 999px; white-space: nowrap; }
  .controls { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .seg { display: inline-flex; background: var(--bg-elev); border-radius: 6px; padding: 2px; border: 1px solid var(--border); }
  .seg button, .btn { border: none; background: transparent; color: var(--text-muted); font-family: inherit; font-size: 12px; font-weight: 500; padding: 4px 9px; border-radius: 4px; cursor: pointer; }
  .seg button.active { background: var(--bg); color: var(--text); box-shadow: 0 1px 2px rgba(0,0,0,0.08); }
  .btn { border: 1px solid var(--border); background: var(--bg); }
  .btn:hover { background: var(--bg-elev); color: var(--text); }
  .pane-scroll { flex: 1; overflow-y: auto; padding: 20px 28px 64px; scroll-behavior: smooth; }
  .right-pane .pane-scroll { padding: 12px 14px 48px; }
  .doc-section { max-width: 860px; margin: 0 auto 32px; }
  .doc-banner { display: flex; align-items: center; justify-content: space-between; padding: 8px 12px; margin-bottom: 14px; background: var(--bg-elev); border: 1px solid var(--border); border-radius: 8px; font-family: var(--font-mono); font-size: 12px; color: var(--text-muted); }
  .doc-banner strong { color: var(--text); }
  .md-render h1 { font-size: 24px; margin: 22px 0 10px; border-bottom: 1px solid var(--border); padding-bottom: 6px; }
  .md-render h2 { font-size: 18px; margin: 24px 0 8px; border-bottom: 1px solid var(--border); padding-bottom: 4px; }
  .md-render h3 { font-size: 15px; margin: 18px 0 6px; }
  .md-render p { margin: 8px 0; }
  .md-render ul { margin: 8px 0; padding-left: 22px; }
  .md-render li { margin: 4px 0; }
  .md-render code { font-family: var(--font-mono); font-size: 12.5px; background: var(--code-bg); padding: 1px 5px; border-radius: 4px; }
  .md-codeblock { background: var(--code-block-bg); color: var(--code-block-text); border-radius: 8px; padding: 10px 0; margin: 10px 0; overflow-x: auto; font-family: var(--font-mono); font-size: 12.5px; line-height: 1.55; }
  .md-codeblock .code-line { display: block; padding: 0 14px; white-space: pre; }
  .md-codeblock .code-line.covered { background: rgba(245,158,11,0.22); border-left: 3px solid #f59e0b; padding-left: 11px; cursor: pointer; }
  .md-codeblock .code-line.active-hit { background: rgba(59,130,246,0.38); border-left: 3px solid #60a5fa; padding-left: 11px; }
  .cov-span { background: var(--cov-bg); border-bottom: 2px solid var(--cov-border); border-radius: 3px; padding: 0 2px; cursor: pointer; }
  .cov-span:hover, .cov-span.hover-preview { background: var(--cov-hover); }
  .cov-span.active-hit { background: var(--active-bg); border-bottom-color: var(--active-border); }
  .raw-doc { font-family: var(--font-mono); font-size: 12.5px; line-height: 1.55; border: 1px solid var(--border); border-radius: 8px; overflow: hidden; background: var(--bg); }
  .raw-line { display: grid; grid-template-columns: 48px 1fr auto; align-items: baseline; padding: 0 10px 0 0; border-left: 3px solid transparent; }
  .raw-line .ln { text-align: right; padding-right: 12px; color: var(--text-faint); user-select: none; font-size: 11px; }
  .raw-line .txt { white-space: pre-wrap; word-break: break-word; }
  .raw-line .badge { font-size: 10px; padding: 0 6px; border-radius: 999px; background: rgba(217,119,6,0.18); color: var(--cov-border); margin-left: 8px; }
  .raw-line.covered { background: var(--cov-bg); border-left-color: var(--cov-border); cursor: pointer; }
  .raw-line.active-hit { background: var(--active-bg); border-left-color: var(--active-border); }
  .right-toolbar { padding: 10px 14px; border-bottom: 1px solid var(--border); background: var(--bg); display: flex; flex-direction: column; gap: 8px; flex-shrink: 0; }
  .search-input { width: 100%; padding: 6px 10px; border-radius: 6px; border: 1px solid var(--border-strong); background: var(--bg-subtle); color: var(--text); font-family: inherit; font-size: 12.5px; outline: none; }
  .filter-banner { display: none; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 10px; border-radius: 6px; background: var(--accent-soft); border: 1px solid var(--accent); font-size: 12px; }
  .filter-banner.visible { display: flex; }
  .tree-file { margin-bottom: 10px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg); overflow: hidden; }
  .tree-file-head { display: flex; align-items: center; gap: 6px; padding: 8px 10px; cursor: pointer; user-select: none; }
  .tree-file.open > .tree-file-head { border-bottom: 1px solid var(--border); }
  .tree-file-body { display: none; padding: 6px; }
  .tree-file.open > .tree-file-body { display: block; }
  .tree-scen { margin-bottom: 6px; border: 1px solid var(--border); border-radius: 6px; background: var(--bg-subtle); }
  .tree-scen-head { display: flex; align-items: center; gap: 6px; padding: 6px 8px; cursor: pointer; user-select: none; }
  .tree-scen-body { display: none; padding: 4px 6px 6px 14px; border-top: 1px solid var(--border); }
  .tree-scen.open > .tree-scen-body { display: block; }
  .chev { display: inline-block; width: 14px; text-align: center; font-size: 10px; color: var(--text-muted); }
  .open > .tree-file-head .chev, .open > .tree-scen-head .chev { transform: rotate(90deg); }
  .file-name { font-family: var(--font-mono); font-size: 12px; font-weight: 600; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .scen-name { font-size: 12.5px; font-weight: 600; flex: 1; }
  .count-pill { font-size: 10.5px; color: var(--text-muted); background: var(--bg-elev); padding: 1px 6px; border-radius: 999px; }
  .scen-prompt { font-size: 11.5px; color: var(--text-muted); margin: 2px 0 6px; padding: 5px 8px; border-left: 2px solid var(--border-strong); background: var(--bg); }
  .tree-assert { padding: 6px 8px; margin-bottom: 4px; border-radius: 5px; border: 1px solid var(--border); background: var(--bg); cursor: pointer; }
  .tree-assert:hover, .tree-assert.hover-preview { border-color: var(--cov-border); background: var(--cov-bg); }
  .tree-assert.selected { border-color: var(--active-border); background: var(--active-bg); }
  .assert-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; margin-bottom: 3px; }
  .kind-pill { font-family: var(--font-mono); font-size: 10px; font-weight: 700; padding: 1px 5px; border-radius: 4px; text-transform: uppercase; background: var(--bg-elev); color: var(--text-muted); }
  .line-refs { font-family: var(--font-mono); font-size: 10.5px; color: var(--text-muted); }
  .assert-code { font-family: var(--font-mono); font-size: 11.5px; word-break: break-word; }
  .assert-note { font-size: 11.5px; color: var(--text-muted); margin-top: 3px; }
</style>
</head>
<body>
<div class="app">
  <section class="pane left-pane">
    <header class="pane-header">
      <div class="title-group"><h1 id="pageTitle"></h1><span class="stats-pill" id="statsPill"></span></div>
      <div class="controls">
        <div class="seg"><button id="btnModeRendered" class="active" type="button">Markdown</button><button id="btnModeRaw" type="button">Raw Lines</button></div>
        <button class="btn" id="btnTheme" type="button">Theme</button>
      </div>
    </header>
    <div class="pane-scroll" id="leftScroll"></div>
  </section>
  <aside class="pane right-pane">
    <header class="pane-header">
      <div class="title-group"><h1>Dynobox Test Tree</h1></div>
      <div class="controls">
        <button class="btn" id="btnExpandAll" type="button">Expand</button>
        <button class="btn" id="btnCollapseAll" type="button">Collapse</button>
        <button class="btn" id="btnClearSel" type="button">Reset</button>
      </div>
    </header>
    <div class="right-toolbar">
      <input id="searchInput" class="search-input" type="search" placeholder="Search files, scenarios, assertions..." />
      <div id="filterBanner" class="filter-banner"><span id="filterLabel"></span><button id="btnClearFilter" class="btn" type="button">Clear</button></div>
    </div>
    <div class="pane-scroll" id="rightScroll"><div id="treeContainer"></div></div>
  </aside>
</div>
<script>
const DATA = ${safeJson};
const docById = new Map(DATA.docs.map(d => [d.id, d]));
const assertionById = new Map();
const scenarioById = new Map();
const fileById = new Map();
const lineToAssertions = new Map();
for (const f of DATA.tree) {
  fileById.set(f.id, f);
  for (const s of f.scenarios) {
    s.fileId = f.id;
    scenarioById.set(s.id, s);
    for (const a of s.assertions) {
      a.fileId = f.id;
      a.scenarioId = s.id;
      assertionById.set(a.id, a);
      for (const ref of a.refs) {
        let docLines = lineToAssertions.get(ref.doc);
        if (!docLines) { docLines = new Map(); lineToAssertions.set(ref.doc, docLines); }
        for (let ln = ref.start; ln <= ref.end; ln++) {
          let set = docLines.get(ln);
          if (!set) { set = new Set(); docLines.set(ln, set); }
          set.add(a.id);
        }
      }
    }
  }
}
const state = { mode: "rendered", selectedAssertionIds: new Set(), selectedNode: null, filterAssertionIds: null, filterSourceLabel: "", search: "", openFiles: new Set(DATA.tree.map(f => f.id)), openScenarios: new Set() };
const esc = s => String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
function renderInline(t) {
  const toks = [];
  let s = t.replace(/\`([^\`]+)\`/g, (_, c) => { toks.push("<code>"+esc(c)+"</code>"); return "\\u0000C"+(toks.length-1)+"\\u0000"; });
  s = esc(s).replace(/\\*\\*([^*]+)\\*\\*/g, "<strong>$1</strong>");
  return s.replace(/\\u0000C(\\d+)\\u0000/g, (_, i) => toks[Number(i)]);
}
function splitLines(text) {
  const norm = String(text).replace(/\\r\\n?/g, "\\n");
  return (norm.endsWith("\\n") ? norm.slice(0, -1) : norm).split("\\n");
}
function aidsFor(d, ln) { const s = lineToAssertions.get(d)?.get(ln); return s ? Array.from(s) : []; }
function wrapLine(d, ln, html) {
  const aids = aidsFor(d, ln);
  return aids.length ? '<span class="cov-span" data-doc="'+esc(d)+'" data-line="'+ln+'" data-aids="'+esc(aids.join(","))+'">'+html+"</span>" : '<span data-doc="'+esc(d)+'" data-line="'+ln+'">'+html+"</span>";
}
function renderMd(d, text) {
  const lines = splitLines(text);
  const out = ['<div class="md-render">'];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i], ln = i + 1;
    if (!line.trim()) { i++; continue; }
    if (line.trim().startsWith("\`\`\`")) {
      out.push('<div class="md-codeblock">');
      let j = i + 1;
      while (j < lines.length && !lines[j].trim().startsWith("\`\`\`")) {
        const aids = aidsFor(d, j + 1);
        out.push('<span class="'+(aids.length?"code-line covered":"code-line")+'" data-doc="'+esc(d)+'" data-line="'+(j+1)+'"'+(aids.length?' data-aids="'+esc(aids.join(","))+'"':"")+">"+(esc(lines[j])||" ")+"</span>");
        j++;
      }
      out.push("</div>");
      i = j + 1;
      continue;
    }
    const hm = line.match(/^(#{1,3})\\s+(.*)$/);
    if (hm) { out.push("<h"+hm[1].length+">"+wrapLine(d, ln, renderInline(hm[2]))+"</h"+hm[1].length+">"); i++; continue; }
    if (/^\\s*-\\s+/.test(line)) {
      out.push("<ul>");
      while (i < lines.length && /^\\s*-\\s+/.test(lines[i])) {
        out.push("<li>"+wrapLine(d, i+1, renderInline(lines[i].replace(/^\\s*-\\s+/,"")))+"</li>");
        i++;
      }
      out.push("</ul>");
      continue;
    }
    const p = [];
    while (i < lines.length && lines[i].trim() && !lines[i].trim().startsWith("\`\`\`") && !/^#{1,3}\\s+/.test(lines[i]) && !/^\\s*-\\s+/.test(lines[i])) {
      p.push(wrapLine(d, i+1, renderInline(lines[i])));
      i++;
    }
    if (p.length === 0) { i++; continue; }
    out.push("<p>"+p.join(" ")+"</p>");
  }
  out.push("</div>");
  return out.join("");
}
function renderRaw(d, text) {
  return '<div class="raw-doc">' + splitLines(text).map((l, idx) => {
    const ln = idx + 1, aids = aidsFor(d, ln);
    return '<div class="'+(aids.length?"raw-line covered":"raw-line")+'" data-doc="'+esc(d)+'" data-line="'+ln+'"'+(aids.length?' data-aids="'+esc(aids.join(","))+'"':"")+'><span class="ln">'+ln+'</span><span class="txt">'+(esc(l)||" ")+'</span>'+(aids.length?'<span class="badge">'+aids.length+"</span>":"")+"</div>";
  }).join("") + "</div>";
}
function renderDocs() {
  const left = document.getElementById("leftScroll");
  left.innerHTML = DATA.docs.map(d => {
    const n = splitLines(d.content).length;
    const cov = lineToAssertions.get(d.id)?.size || 0;
    return '<div class="doc-section"><div class="doc-banner"><span><strong>'+esc(d.label)+"</strong>"+(d.subtitle?" · "+esc(d.subtitle):"")+"</span><span>"+cov+" / "+n+" lines covered</span></div>"+(state.mode==="rendered"?renderMd(d.id,d.content):renderRaw(d.id,d.content))+"</div>";
  }).join("");
  syncLeft();
}
function syncLeft() {
  const left = document.getElementById("leftScroll");
  left.querySelectorAll(".active-hit").forEach(e => e.classList.remove("active-hit"));
  for (const aid of state.selectedAssertionIds) {
    const a = assertionById.get(aid);
    if (!a) continue;
    for (const r of a.refs) for (let ln = r.start; ln <= r.end; ln++) {
      left.querySelectorAll('[data-doc="'+CSS.escape(r.doc)+'"][data-line="'+ln+'"]').forEach(e => e.classList.add("active-hit"));
    }
  }
}
function scrollLeftTo(aids) {
  const left = document.getElementById("leftScroll");
  for (const aid of aids) {
    const a = assertionById.get(aid);
    if (!a || !a.refs.length) continue;
    for (const r of a.refs) {
      for (let ln = r.start; ln <= r.end; ln++) {
        const el = left.querySelector('[data-doc="'+CSS.escape(r.doc)+'"][data-line="'+ln+'"]');
        if (el) { el.scrollIntoView({ behavior: "smooth", block: "center" }); return; }
      }
    }
  }
}
function renderTree() {
  const banner = document.getElementById("filterBanner");
  if (state.filterAssertionIds) {
    banner.classList.add("visible");
    document.getElementById("filterLabel").textContent = state.filterSourceLabel + " · " + state.filterAssertionIds.size + " assertion(s)";
  } else banner.classList.remove("visible");
  const q = state.search.toLowerCase();
  const html = DATA.tree.map(f => {
    const scens = f.scenarios.map(s => {
      const as = s.assertions.filter(a => (!state.filterAssertionIds || state.filterAssertionIds.has(a.id)) && (!q || [f.file,s.name,a.code,a.note||""].some(x => x.toLowerCase().includes(q))));
      if (!as.length) return "";
      const open = state.openScenarios.has(s.id) || Boolean(state.filterAssertionIds) || Boolean(q);
      return '<div class="tree-scen '+(open?"open":"")+'" data-sid="'+esc(s.id)+'"><div class="tree-scen-head" data-sid="'+esc(s.id)+'"><span class="chev">▶</span><span class="scen-name">'+esc(s.name)+'</span></div><div class="tree-scen-body"><div class="scen-prompt">'+esc(s.prompt)+'</div>'+as.map(a => '<div class="tree-assert '+(state.selectedNode?.id===a.id?"selected":"")+'" data-aid="'+esc(a.id)+'"><div class="assert-top"><span class="kind-pill">'+esc(a.kind)+'</span><span class="line-refs">'+a.refs.map(r=>esc(r.doc)+":"+r.start+(r.end>r.start?"–"+r.end:"")).join(", ")+'</span></div><div class="assert-code">'+esc(a.code)+'</div>'+(a.note?'<div class="assert-note">'+esc(a.note)+'</div>':"")+"</div>").join("")+"</div></div>";
    }).filter(Boolean).join("");
    if (!scens) return "";
    const open = state.openFiles.has(f.id) || Boolean(state.filterAssertionIds) || Boolean(q);
    return '<div class="tree-file '+(open?"open":"")+'" data-fid="'+esc(f.id)+'"><div class="tree-file-head" data-fid="'+esc(f.id)+'"><span class="chev">▶</span><span class="file-name">'+esc(f.file)+'</span><span class="count-pill">'+f.scenarios.length+'s</span></div><div class="tree-file-body">'+scens+'</div></div>';
  }).filter(Boolean).join("");
  document.getElementById("treeContainer").innerHTML = html || '<div style="padding:20px;text-align:center;color:var(--text-muted)">No matches.</div>';
}
document.getElementById("leftScroll").addEventListener("click", e => {
  const t = e.target.closest("[data-aids]");
  if (!t) return;
  const aids = t.getAttribute("data-aids").split(",").filter(Boolean);
  if (aids.length === 1) {
    const a = assertionById.get(aids[0]);
    if (!a) return;
    state.filterAssertionIds = null;
    state.openFiles.add(a.fileId);
    state.openScenarios.add(a.scenarioId);
    state.selectedNode = { type: "assertion", id: a.id };
    state.selectedAssertionIds = new Set([a.id]);
    renderTree(); syncLeft();
    document.querySelector('.tree-assert[data-aid="'+CSS.escape(a.id)+'"]')?.scrollIntoView({ behavior: "smooth", block: "center" });
  } else {
    state.filterAssertionIds = new Set(aids);
    state.filterSourceLabel = (docById.get(t.getAttribute("data-doc"))?.label||"") + " L" + t.getAttribute("data-line");
    state.selectedNode = null;
    state.selectedAssertionIds = new Set(aids);
    renderTree(); syncLeft();
  }
});
document.getElementById("treeContainer").addEventListener("click", e => {
  const ae = e.target.closest(".tree-assert");
  if (ae) {
    const id = ae.getAttribute("data-aid");
    state.selectedNode = { type: "assertion", id };
    state.selectedAssertionIds = new Set([id]);
    renderTree(); syncLeft(); scrollLeftTo([id]);
    return;
  }
  const sh = e.target.closest(".tree-scen-head");
  if (sh) {
    const sid = sh.getAttribute("data-sid");
    const s = scenarioById.get(sid);
    if (!s) return;
    state.openScenarios.has(sid) ? state.openScenarios.delete(sid) : state.openScenarios.add(sid);
    state.selectedNode = { type: "scenario", id: sid };
    state.selectedAssertionIds = new Set(s.assertions.map(a => a.id));
    renderTree(); syncLeft(); scrollLeftTo(Array.from(state.selectedAssertionIds));
    return;
  }
  const fh = e.target.closest(".tree-file-head");
  if (fh) {
    const fid = fh.getAttribute("data-fid");
    state.openFiles.has(fid) ? state.openFiles.delete(fid) : state.openFiles.add(fid);
    renderTree();
  }
});
const btnModeRenderedEl = document.getElementById("btnModeRendered");
const btnModeRawEl = document.getElementById("btnModeRaw");
btnModeRenderedEl.addEventListener("click", () => { state.mode = "rendered"; btnModeRenderedEl.classList.add("active"); btnModeRawEl.classList.remove("active"); renderDocs(); });
btnModeRawEl.addEventListener("click", () => { state.mode = "raw"; btnModeRawEl.classList.add("active"); btnModeRenderedEl.classList.remove("active"); renderDocs(); });
document.getElementById("btnTheme").addEventListener("click", () => { document.documentElement.setAttribute("data-theme", document.documentElement.getAttribute("data-theme")==="dark"?"light":"dark"); });
document.getElementById("btnExpandAll").addEventListener("click", () => { for (const f of DATA.tree) { state.openFiles.add(f.id); for (const s of f.scenarios) state.openScenarios.add(s.id); } renderTree(); });
document.getElementById("btnCollapseAll").addEventListener("click", () => { state.openFiles.clear(); state.openScenarios.clear(); renderTree(); });
document.getElementById("btnClearSel").addEventListener("click", () => { state.selectedNode = null; state.selectedAssertionIds.clear(); state.filterAssertionIds = null; state.search = ""; document.getElementById("searchInput").value = ""; renderTree(); syncLeft(); });
document.getElementById("btnClearFilter").addEventListener("click", () => { state.filterAssertionIds = null; state.selectedAssertionIds.clear(); renderTree(); syncLeft(); });
document.getElementById("searchInput").addEventListener("input", e => { state.search = e.target.value.trim(); renderTree(); });
const totalCoveredLines = Array.from(lineToAssertions.values()).reduce((sum, m) => sum + m.size, 0);
document.getElementById("pageTitle").textContent = DATA.title;
document.getElementById("statsPill").textContent = DATA.tree.length + " files · " + scenarioById.size + " scenarios · " + assertionById.size + " assertions · " + totalCoveredLines + " covered lines";
renderDocs();
renderTree();
</script>
</body>
</html>
`;
}

function assertionKindBadge(type: IrAssertion['type']): string {
  if (type.startsWith('skill.')) return 'skill';
  if (type.endsWith('.notCalled')) return 'not';
  if (type.startsWith('command.')) return 'cmd';
  if (type.startsWith('sequence.')) return 'seq';
  if (type === 'anyOf') return 'anyOf';
  if (type.startsWith('tool.')) return 'tool';
  if (type.startsWith('artifact.')) return 'artifact';
  if (type.startsWith('http.')) return 'http';
  if (type.startsWith('mcp.')) return 'mcp';
  if (type.startsWith('verify.')) return 'verify';
  return 'msg';
}

function formatAssertionSummary(assertion: IrAssertion): string {
  if (assertion.label !== undefined && assertion.label.length > 0) {
    return `${assertion.type}: ${assertion.label}`;
  }
  switch (assertion.type) {
    case 'skill.referenced':
      return `skill.referenced("${assertion.skill}")`;
    case 'command.called':
    case 'command.notCalled':
      return `${assertion.type}("${assertion.executable}")`;
    case 'artifact.exists':
    case 'artifact.notExists':
    case 'artifact.unchanged':
      return `${assertion.type}("${assertion.path}")`;
    case 'artifact.contains':
      return `artifact.contains("${assertion.path}", "${assertion.text}")`;
    case 'finalMessage.contains':
    case 'transcript.contains':
      return `${assertion.type}("${assertion.text}")`;
    case 'tool.called':
    case 'tool.notCalled':
      return `${assertion.type}("${assertion.tool}")`;
    default:
      return assertion.type;
  }
}

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
