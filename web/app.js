// Timeline desk. All Timeline text is inserted with textContent, never as HTML.
"use strict";

const STAGES = ["RSD", "Estimate", "Development", "Testing", "QA", "Live"];
const STAGE_SHORT = ["RSD", "Est", "Dev", "Test", "QA", "Live"];

// The page area. Each visit to a page draws into its own container (see route): a page that is still loading
// when you move on keeps drawing into its own, now detached, container and never over the page you went to.
// Page functions take theirs once, at the start, with `const view = currentView();`.
const main = document.getElementById("view");
let pageEl = main;
const currentView = () => pageEl;
const timelineUrls = new Map(); // issue number -> its Timeline URL, learned from every API response
const cache = { jiraMine: null, jiraSupport: null, watched: new Set(), planner: null, statuses: new Map(), statusesFresh: false, boards: null, projects: null, projectTasks: new Map(), workflows: null, guard: null };

// ---- helpers --------------------------------------------------------------
function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "class") el.className = value;
    else if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else el.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

// replaceChildren, skipping null/false like h() does.
function put(el, ...children) {
  el.replaceChildren(...children.flat().filter((c) => c !== null && c !== undefined && c !== false)
    .map((c) => (c instanceof Node ? c : document.createTextNode(String(c)))));
}

async function api(path, options) {
  const response = await fetch(path, options);
  let body;
  try { body = await response.json(); } catch { body = {}; }
  if (!response.ok) throw new Error(body.error || `Request failed (HTTP ${response.status}).`);
  rememberUrls(body);
  return body;
}

function rememberUrls(data, depth = 0) {
  if (!data || typeof data !== "object" || depth > 8) return;
  if (Array.isArray(data)) { for (const item of data) rememberUrls(item, depth + 1); return; }
  const m = typeof data.url === "string" && /^https:\/\/.+\/edit\/(\d+)$/.exec(data.url);
  if (m) timelineUrls.set(m[1], data.url);
  for (const value of Object.values(data)) rememberUrls(value, depth + 1);
}

// The "open in Timeline" button that sits next to a task title. A span, not a link or button, so it can
// live inside the cards and rows that are links or buttons themselves.
function openInTimeline(issue, url) {
  const href = url || timelineUrls.get(String(issue));
  if (!href) return null;
  const open = (e) => { e.preventDefault(); e.stopPropagation(); window.open(href, "_blank", "noopener,noreferrer"); };
  return h("span", {
    class: "open-tl", role: "link", tabindex: "0", title: "Open in Timeline", "aria-label": `Open #${issue} in Timeline`,
    onclick: open, onkeydown: (e) => { if (e.key === "Enter" || e.key === " ") open(e); },
  }, "↗");
}

// The one "support" tag. `short` is the one-letter form for tight cards.
function supportBadge(short = false) {
  return h("span", { class: "badge support", title: "Support" }, short ? "S" : "support");
}

// The one "Checked 5 min ago" label; the exact time is in the tooltip.
function setStamp(el, iso, parse = (v) => v) {
  const d = new Date(parse(iso));
  el.textContent = iso ? `Checked ${ago(parse(iso))}` : "";
  el.title = Number.isNaN(d.getTime()) ? "" : d.toLocaleString("en-GB");
}

function niceDate(iso, withWeekday = true) {
  if (!iso) return "";
  const d = new Date(`${iso}T00:00:00`);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString("en-GB", withWeekday
    ? { weekday: "short", day: "numeric", month: "short" }
    : { day: "numeric", month: "short", year: "numeric" });
}

// Timeline rich text arrives as HTML. Parse it in an inert document and keep
// only the text, with line breaks where blocks ended.
function plainText(html) {
  if (!html) return "";
  const withBreaks = html.replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|li|h[1-6]|tr)>/gi, "\n");
  const doc = new DOMParser().parseFromString(withBreaks, "text/html");
  return (doc.body.textContent || "").replace(/\n{3,}/g, "\n\n").trim();
}

// A small, safe subset of markdown, built as DOM nodes: headings, list items,
// **bold**, *italic*, `code`, and images/links as plain links to absolute URLs.
function absolute(url) {
  try { return new URL(url, "https://timeline.panteon.no").href; } catch { return null; }
}

// Only Timeline's own attachments are previewed, through the local proxy.
function attachmentSrc(href) {
  const m = href.match(/^https:\/\/timeline\.panteon\.no\/storage\/attachments\/([\w-]+\.(?:jpe?g|png|gif|webp))$/i);
  return m ? `/api/attachment/${m[1]}` : null;
}

function inline(text) {
  const out = [];
  const pattern = /!\[([^\]]*)\]\(([^)\s]+)[^)]*\)|\[([^\]]+)\]\(([^)\s]+)[^)]*\)|\*\*([^*]+)\*\*|\*([^*\n]+)\*|`([^`]+)`/g;
  let last = 0;
  for (const m of text.matchAll(pattern)) {
    out.push(text.slice(last, m.index));
    last = m.index + m[0].length;
    const href = absolute(m[2] || m[4] || "");
    if (m[2] !== undefined || m[4] !== undefined) {
      const label = m[2] !== undefined ? `[image${m[1] ? `: ${m[1]}` : ""}]` : m[3];
      const preview = m[2] !== undefined && href && attachmentSrc(href);
      if (preview) {
        out.push(h("a", { class: "preview", href, target: "_blank", rel: "noopener noreferrer", title: "Open full size" },
          h("img", { src: preview, alt: m[1] || "image", loading: "lazy" })));
        continue;
      }
      out.push(href && /^https?:/.test(href)
        ? h("a", { href, target: "_blank", rel: "noopener noreferrer" }, label)
        : label);
    } else if (m[5] !== undefined) out.push(h("strong", {}, m[5]));
    else if (m[6] !== undefined) out.push(h("em", {}, m[6]));
    else out.push(h("code", {}, m[7]));
  }
  out.push(text.slice(last));
  return out;
}

const TABLE_SEPARATOR = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

function tableCells(line) {
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
}

function tableBlock(header, separator, rows) {
  const align = tableCells(separator).map((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : null));
  const cell = (tag, text, i) => h(tag, align[i] ? { style: `text-align: ${align[i]}` } : {}, inline(text));
  return h("div", { class: "md-table" }, h("table", {},
    h("thead", {}, h("tr", {}, tableCells(header).map((c, i) => cell("th", c, i)))),
    h("tbody", {}, rows.map((r) => h("tr", {}, tableCells(r).map((c, i) => cell("td", c, i)))))));
}

function richText(source) {
  return markdown(plainText(source));
}

// The same subset for text that is already plain (task docs, Claude's replies).
// `github`: also treat a block indented four spaces (after a blank line) as code and nest indented list items.
function markdown(text, { github = false } = {}) {
  const lines = String(text || "").split("\n");
  const root = h("div", { class: "body rich" });
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const heading = line.match(/^\s*(#{1,6})\s+(.*)$/);
    const item = line.match(/^\s*([-*]|\d+[.)])\s+(.*)$/);
    const fence = line.match(/^\s*(```|~~~)/);
    if (github && /^( {4}|\t)\S/.test(line) && (i === 0 || !lines[i - 1].trim())) {
      const code = [];
      let j = i;
      while (j < lines.length && (!lines[j].trim() || /^( {4}|\t)/.test(lines[j]))) code.push(lines[j++].replace(/^( {4}|\t)/, ""));
      while (code.length && !code[code.length - 1].trim()) code.pop();
      root.append(h("pre", { class: "md-code" }, code.join("\n")));
      i = j - 1;
    } else if (fence) {
      const code = [];
      for (i++; i < lines.length && !lines[i].trim().startsWith(fence[1]); i++) code.push(lines[i]);
      root.append(h("pre", { class: "md-code" }, code.join("\n")));
    } else if (line.includes("|") && i + 1 < lines.length && lines[i + 1].includes("|") && TABLE_SEPARATOR.test(lines[i + 1])) {
      const rows = [];
      let j = i + 2;
      while (j < lines.length && lines[j].includes("|") && lines[j].trim()) rows.push(lines[j++]);
      root.append(tableBlock(line, lines[i + 1], rows));
      i = j - 1;
    } else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) root.append(h("hr", {}));
    else if (/^\s*>/.test(line)) {
      const quote = [];
      for (; i < lines.length && /^\s*>/.test(lines[i]); i++) quote.push(lines[i].replace(/^\s*>\s?/, ""));
      i--;
      root.append(h("blockquote", {}, quote.map((q) => h("div", {}, q ? inline(q) : " "))));
    } else if (heading) root.append(h("strong", { class: `md-h md-h${heading[1].length}` }, inline(heading[2])));
    else if (item) {
      const depth = github ? Math.min(Math.floor(line.match(/^\s*/)[0].length / 2), 4) : 0;
      root.append(h("div", { class: "md-li", style: depth ? `margin-left: ${depth * 1.2}em` : null },
        `${/\d/.test(item[1]) ? item[1] : depth % 2 ? "◦" : "•"} `, inline(item[2])));
    }
    else root.append(h("div", {}, line ? inline(line) : " "));
  }
  return root;
}

// Avatar: initials, with the profile photo (via the local proxy) over them once it loads.
function initials(name) {
  return (name || "?").split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join("");
}

function avatar(name, photo, title) {
  const el = h("span", { class: "avatar", "aria-hidden": title ? null : "true", title }, initials(name));
  if (photo) {
    const img = h("img", { src: `/api/photo/${encodeURIComponent(photo)}`, alt: "", loading: "lazy" });
    img.addEventListener("load", () => el.classList.add("has-photo"));
    img.addEventListener("error", () => img.remove());
    el.append(img);
  }
  return el;
}

function showError(error) {
  put(currentView(), h("p", { class: "error", role: "alert" }, error.message || String(error)));
}

// A page's loading line; while one is on the page the bar under the header runs too (style.css).
function loader(text) {
  return h("p", { class: "note page-loading", role: "status" }, text);
}

function loading(text) {
  put(currentView(), loader(text));
}

// ---- stage rail -----------------------------------------------------------
function rail(status) {
  const known = status && !status.error;
  const label = known
    ? STAGES.map((s) => `${s}: ${status.stages[s]}`).join(", ")
    : "Stage progress loading";
  return h("div", { class: `rail${known ? "" : " pending"}`, role: "img", "aria-label": label, title: label },
    STAGES.map((s) => h("span", { "data-p": known ? status.stages[s] : null })));
}

function railKey() {
  return h("div", { class: "rail-key", "aria-hidden": "true" }, STAGE_SHORT.map((s) => h("span", {}, s)));
}

function legend() {
  const item = (p, text) => h("span", {}, h("i", { style: swatch(p) }), text);
  return h("p", { class: "legend" },
    item("done", "Done"), item("in progress", "In progress"), item("blocked", "Blocked"),
    item("skipped", "Skipped"), item(null, "Not started"));
}

function swatch(p) {
  const color = { done: "var(--done)", "in progress": "var(--progress)", blocked: "var(--blocked)" }[p];
  if (color) return `background:${color};border-color:${color}`;
  if (p === "skipped") return "background:repeating-linear-gradient(135deg,var(--skipped) 0 2px,transparent 2px 5px);border-color:var(--skipped)";
  return "";
}

// Stage rows, from the browser's copy, else from the server: it answers with a row any page or the scheduler read in
// the last few minutes, or asks Timeline. `again` asks the server also for rows the browser has (a page that re-reads
// itself); `fresh` makes the server ask Timeline for every row (the Refresh button sets it for its round).
async function loadStatuses(ids, { again = false, fresh = cache.statusesFresh } = {}) {
  const ask = [...new Set(ids.map(String))].filter((id) => again || fresh || !cache.statuses.has(id));
  for (let i = 0; i < ask.length; i += 100) {
    const batch = ask.slice(i, i + 100);
    const { statuses } = await api(`/api/statuses?ids=${encodeURIComponent(batch.join(","))}${fresh ? "&fresh=1" : ""}`);
    for (const s of statuses) cache.statuses.set(String(s.issue_id), s);
  }
  return ids.map((id) => cache.statuses.get(String(id)));
}

// ---- board ----------------------------------------------------------------
async function getPlanner(force) {
  if (!cache.planner || force) cache.planner = await api(force ? "/api/planner?refresh=1" : "/api/planner");
  return cache.planner;
}

function flagBadge(flag) {
  if (!flag) return null;
  return h("span", { class: `badge ${flag === "overdue" ? "overdue" : "soon"}` }, flag);
}

function taskCard(task, boards) {
  const start = workflowLink(task.issue_number, task.code, boards);
  const card = h("a", { class: "card", href: `#/task/${task.issue_number}` },
    h("div", { class: "head" },
      h("span", { class: "issue" }, `#${task.issue_number}`),
      flagBadge(task.deadline_flag),
      guardSlot(task.issue_number),
      task.support ? supportBadge() : null),
    h("p", { class: "title" }, task.title, " ", openInTimeline(task.issue_number, task.url)),
    rail(cache.statuses.get(String(task.issue_number))),
    h("div", { class: "foot" },
      h("span", { class: "stage" }, task.stage_status || "No stage"),
      h("span", {}, task.deadline ? niceDate(task.deadline) : "No deadline")));
  return start ? h("div", { class: "card-wrap" }, card, start) : card;
}

async function showPlanner(force) {
  const view = currentView();
  loading("Loading your planner…");
  const [p, boards] = await Promise.all([getPlanner(force), getBoards(), getWorkflows(force)]);
  // Stages aren't in the planner response: fetch them first so each card is drawn once, final.
  const ids = Object.values(p.periods).flatMap((period) => period.tasks.map((t) => t.issue_number));
  await loadStatuses(ids).catch(() => null); // on failure the rails stay dashed
  const columns = Object.entries(p.periods).map(([key, period]) => {
    const overdue = period.tasks.filter((t) => t.deadline_flag === "overdue").length;
    return h("section", { class: "column", "aria-labelledby": `col-${key}` },
      h("h2", { id: `col-${key}` }, period.label,
        h("span", { class: "count" }, period.tasks.length),
        overdue ? h("span", { class: "warn" }, `${overdue} overdue`) : null),
      railKey(),
      period.tasks.length
        ? period.tasks.map((t) => taskCard(t, boards))
        : h("p", { class: "note" }, "Nothing planned here."));
  });
  put(view, legend(), h("div", { class: "board" }, columns));
  trackGuard();
}

// ---- changes --------------------------------------------------------------
const PERIOD_LABEL = { now: "Now", next: "Next", commingup: "Coming up" };
const periodLabel = (p) => PERIOD_LABEL[p] || p || "—";

// What happened, in the order people care about. Colour is kept for deadlines only.
const CHANGE_KINDS = [
  { key: "added", label: "New", short: "New", icon: "M12 5v14M5 12h14" },
  { key: "removed", label: "Left the planner", short: "Left", icon: "M5 12h14" },
  { key: "moved", label: "Moved", short: "Moved", icon: "M7 4 3 8l4 4M3 8h14M17 20l4-4-4-4M21 16H7" },
  { key: "changed", label: "Changed", short: "Changed", icon: "M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" },
];

const chip = (text, tone, title) => h("span", { class: `chip ${tone || ""}`, title: title || null }, text);

// "in 2 days", "tomorrow", "3 days overdue": how far the deadline is from today.
function countdown(deadline) {
  const days = Math.round((new Date(`${deadline}T00:00:00`) - new Date(new Date().toDateString())) / 86400000);
  if (Number.isNaN(days)) return "";
  if (days === 0) return "today";
  if (days === 1) return "tomorrow";
  if (days > 1) return `in ${days} days`;
  return `${-days} day${days === -1 ? "" : "s"} overdue`;
}

function deadlineChip(task) {
  if (!task.deadline) return chip("No deadline", "muted");
  const flag = task.deadline_flag;
  return chip(`${niceDate(task.deadline)} · ${countdown(task.deadline)}`,
    flag === "overdue" ? "overdue" : flag ? "soon" : "");
}

function spanText(from, to) {
  const minutes = Math.round((new Date(to) - new Date(from)) / 60000);
  if (Number.isNaN(minutes) || minutes < 0) return "";
  if (minutes < 60) return "under an hour";
  if (minutes < 60 * 24) return `${Math.round(minutes / 60)} h`;
  const days = Math.round(minutes / 1440);
  return `${days} day${days === 1 ? "" : "s"}`;
}

const RELEASE_LABEL = { "before qa": "Before QA", "in qa": "In QA", "qa blocked": "QA blocked", "qa approved": "QA approved", live: "Live" };

// One "field: before → after" row, as pills (same look as the Jira panel's History tab).
function pairRow(name, before, after) {
  return h("div", { class: "tl-change" },
    h("span", { class: "tl-field" }, name),
    h("span", { class: "tl-pill was" }, before || "—"),
    h("span", { class: "tl-arrow", "aria-hidden": "true" }, "→"),
    h("span", { class: "tl-pill now" }, after || "—"));
}

let changeBoards = {};

// `first` puts the detection time in the left column; later cards of the same
// check leave it out. `fresh` marks entries found since the last visit.
function changeCard(task, kind, at, first, fresh) {
  let facts;
  if (kind.key === "removed") {
    facts = [h("span", { class: "note" }, `was in ${periodLabel(task.period)} · ${task.stage_status || "no stage"}`)];
  } else {
    facts = [
      chip(`${periodLabel(task.period)} · #${task.position}`, "", "Priority position in this period"),
      chip(task.stage_status || "No stage"),
      deadlineChip(task),
      task.release_state ? chip(RELEASE_LABEL[task.release_state] || task.release_state) : null,
      task.support ? supportBadge() : null,
      task.code ? chip(changeBoards[String(task.code)] || `Board ${task.code}`, "muted") : null,
    ];
  }
  // Under an hour says nothing useful, so the note starts at an hour.
  const onPlanner = task.on_planner_since ? spanText(task.on_planner_since, at) : "";
  if (onPlanner && onPlanner !== "under an hour") {
    facts.push(h("span", { class: "note" },
      `on your planner for ${task.since_tracking_start ? "at least " : ""}${onPlanner}`));
  }
  const show = (name, v) => (name === "deadline" && v ? niceDate(v) : v);
  const rows = kind.key === "changed" ? task.changes.map(([name, before, after]) => pairRow(name, show(name, before), show(name, after)))
    : kind.key === "moved" ? [pairRow("period", periodLabel(task.from), periodLabel(task.to))] : [];
  return h("li", { class: `tl-event ${kind.key}${fresh ? " fresh" : ""}`, style: taskStyle(task.issue_number) },
    first ? h("time", { class: "tl-when", datetime: at, title: niceTime(at) }, h("b", {}, clock(at)), h("small", {}, ago(at))) : null,
    h("span", { class: "tl-node", "aria-hidden": "true" }, svgIcon(kind.icon, 15)),
    h("article", { class: "tl-card" },
      h("header", {},
        h("span", { class: `tl-kindtag ${kind.key}` }, kind.short),
        h("a", { class: "tl-task", href: `#/task/${task.issue_number}`, style: taskStyle(task.issue_number), title: task.title || "" },
          h("b", {}, `#${task.issue_number}`), task.title ? h("span", {}, task.title) : null),
        task.url ? h("a", { class: "ext", href: task.url, target: "_blank", rel: "noopener noreferrer", title: "Open in Timeline" }, "↗") : null,
        fresh ? h("span", { class: "tl-new" }, "since your last visit") : null),
      rows.length ? h("div", { class: "tl-rows" }, rows) : null,
      task.stages && kind.key !== "removed" ? h("div", { class: "stages" }, rail({ stages: task.stages }), railKey()) : null,
      h("div", { class: "facts" }, facts)));
}

function ago(iso) {
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (Number.isNaN(minutes)) return "";
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 60 * 24) return `${Math.round(minutes / 60)} h ago`;
  return `${Math.round(minutes / 1440)} d ago`;
}


function dayNote(date) {
  const day = (d) => new Date(d).toDateString();
  if (day(`${date}T12:00:00`) === day(Date.now())) return "Today";
  if (day(`${date}T12:00:00`) === day(Date.now() - 86400000)) return "Yesterday";
  return "";
}

// Remembered per browser, so entries found since your last visit stand out.
// Read once per page load: a background refresh must not mark them seen.
let changesSeenAt = "";
try { changesSeenAt = localStorage.getItem("changesSeenAt") || ""; } catch { /* storage blocked */ }
// Filter choices survive a reload (per browser). Unreadable or blocked storage just means the defaults.
const PREF_PREFIX = "timeline-desk.pref.";
function loadPref(name, fallback) {
  try {
    const raw = localStorage.getItem(PREF_PREFIX + name);
    return raw === null ? fallback : JSON.parse(raw);
  } catch { return fallback; }
}
function savePref(name, value) {
  try { localStorage.setItem(PREF_PREFIX + name, JSON.stringify(value)); } catch { /* storage blocked: not remembered */ }
}
let changesFilter = loadPref("changes.filter", "all");
if (!CHANGE_KINDS.some((k) => k.key === changesFilter)) changesFilter = "all";

function niceTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" })}, ${d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`;
}

const CHANGES_REFRESH_MS = 60 * 1000;
let changesTimer = null;

const recordSnapshot = () => api("/api/snapshot", { method: "POST", headers: { "X-Timeline-Desk": "1" } });

// `check` fetches the planner from Timeline first, so a task added a minute
// ago shows up; otherwise this only reads what the background check stored.
async function showChanges(quiet = false, check = false) {
  const view = currentView();
  clearTimeout(changesTimer);
  if (!quiet) loading(check ? "Checking the planner…" : "Loading planner history…");
  let checkError = "";
  if (check) {
    try { await recordSnapshot(); } catch (error) { checkError = error.message; }
  }
  const [history, boards] = await Promise.all([api("/api/changes"), getBoards()]);
  changeBoards = boards || {};

  // Totals for the last 24 hours double as the counts on the filters.
  const dayAgo = Date.now() - 24 * 3600 * 1000;
  const recent = history.changes.filter((e) => new Date(e.taken_at).getTime() >= dayAgo);
  const total = (list, key) => list.reduce((n, e) => n + e.diff[key].length, 0);
  const recentTotal = CHANGE_KINDS.reduce((n, k) => n + total(recent, k.key), 0);

  const tile = (value, label, sub) => h("div", { class: "tl-tile" }, h("b", {}, value), h("span", {}, label), sub ? h("small", {}, sub) : null);
  const summary = h("section", { class: "tl-summary", "aria-label": "Summary" },
    tile(recentTotal, "changes in 24 h"),
    tile(history.tracking_since ? niceDate(history.tracking_since.slice(0, 10)) : "—", "tracking since",
      history.tracking_since ? clock(history.tracking_since) : "press Refresh"),
    tile(history.last_checked ? clock(history.last_checked) : "—", "last checked", history.last_checked ? ago(history.last_checked) : ""),
    checkError ? h("div", { class: "tl-tile bad" }, h("b", {}, "!"), h("span", {}, checkError)) : null);

  const pick = (key) => { changesFilter = key; savePref("changes.filter", key); showChanges(true); };
  const filters = h("div", { class: "tl-kinds", role: "group", "aria-label": "Filter changes" },
    h("button", { type: "button", class: "tl-kind", "aria-pressed": String(changesFilter === "all"), onclick: () => pick("all") }, "All"),
    CHANGE_KINDS.map((k) => h("button", { type: "button", class: `tl-kind ${k.key}`, "aria-pressed": String(changesFilter === k.key),
      title: "Counts are for the last 24 hours", onclick: () => pick(changesFilter === k.key ? "all" : k.key) },
      svgIcon(k.icon, 14), k.label, h("span", { class: "tl-n" }, total(recent, k.key)))));

  const unseen = (e) => Boolean(changesSeenAt) && e.taken_at > changesSeenAt;
  // One section per day; inside it, one card per task, the time on the first card of each check.
  const feed = h("ol", { class: "tl-feed" });
  let day = null, any = false;
  for (const entry of history.changes) {
    const items = CHANGE_KINDS
      .filter((k) => changesFilter === "all" || changesFilter === k.key)
      .flatMap((k) => entry.diff[k.key].map((t) => ({ task: t, kind: k })));
    if (!items.length) continue;
    any = true;
    const date = entry.taken_at.slice(0, 10);
    if (date !== day) {
      day = date;
      const count = history.changes.filter((e) => e.taken_at.startsWith(date))
        .reduce((n, e) => n + CHANGE_KINDS.filter((k) => changesFilter === "all" || changesFilter === k.key)
          .reduce((m, k) => m + e.diff[k.key].length, 0), 0);
      feed.append(h("li", { class: "tl-day" }, h("h2", {}, niceDate(date), dayNote(date) ? h("em", {}, dayNote(date)) : null),
        h("span", { class: "tl-count" }, `${count} change${count === 1 ? "" : "s"}`)));
    }
    items.forEach(({ task, kind }, i) => feed.append(changeCard(task, kind, entry.taken_at, i === 0, unseen(entry))));
  }

  let intro = null;
  if (!history.tracking_since) intro = "No snapshots yet. Press Refresh to start tracking.";
  else if (!history.changes.length) intro = `Tracking since ${niceTime(history.tracking_since)}. Nothing has changed yet; the planner is checked every few minutes.`;
  else if (!any) intro = "No changes of this kind. Pick another filter.";
  put(view, h("div", { class: "tl-page" }, summary,
    history.changes.length ? h("div", { class: "tl-controls" }, filters) : null,
    intro ? h("p", { class: "note" }, intro) : null,
    any ? feed : null));
  if (history.changes.length) {
    try { localStorage.setItem("changesSeenAt", history.changes[0].taken_at); } catch { /* storage blocked */ }
  }
  if (!view.isConnected) return;  // you moved on while this loaded
  // The dashboard checks the planner in the background; pick up what it found.
  changesTimer = setTimeout(() => {
    if (location.hash === "#/changes") showChanges(true).catch(() => {});
  }, CHANGES_REFRESH_MS);
}

// ---- watched tasks and their events ------------------------------------------
const writeHeaders = { "X-Timeline-Desk": "1" };
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

async function loadWatched() {
  try {
    const { watchlist } = await api("/api/watchlist");
    cache.watched = new Set(watchlist.filter((w) => w.active).map((w) => String(w.issue_number)));
  } catch { /* the button then offers Watch; the server decides */ }
}

// Watch / Unwatch toggle. Only your own open tasks can be watched (the server checks).
function watchButton(issue) {
  const id = String(issue);
  const button = h("button", { type: "button", class: "watch" });
  const draw = () => {
    const on = cache.watched.has(id);
    button.textContent = on ? "★" : "☆";
    button.setAttribute("aria-pressed", String(on));
    button.setAttribute("aria-label", `${on ? "Stop watching" : "Watch"} #${id}`);
    button.title = on ? "Watching: its history is copied into the desk. Click to stop." : "Copy this task's history into the desk";
  };
  draw();
  button.addEventListener("click", async (event) => {
    event.preventDefault();
    event.stopPropagation();
    button.disabled = true;
    try {
      if (cache.watched.has(id)) {
        const r = await api(`/api/watchlist/${id}`, { method: "DELETE", headers: writeHeaders });
        cache.watched.delete(id);
        toast(`Stopped watching #${id}. ${plural(r.deleted_events || 0, "event")} deleted.`);
      } else {
        const r = await api("/api/watchlist", { method: "POST", headers: { ...writeHeaders, "Content-Type": "application/json" }, body: JSON.stringify({ issue: id }) });
        cache.watched.add(id);
        toast(`Watching #${id}. ${plural((r.sync && r.sync.new_events) || 0, "event")} added.`);
      }
    } catch (error) { toast(error.message, true); }
    button.disabled = false;
    draw();
  });
  return button;
}

// Event kinds: label, verb on the card, and the icon on the rail.
const EVENT_KINDS = {
  created: { label: "Created", verb: "created the task", icon: "M12 5v14M5 12h14" },
  comment: { label: "Comments", verb: "commented", icon: "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" },
  status: { label: "Status", verb: "changed the status", icon: "M5 12h14M13 6l6 6-6 6" },
  field: { label: "Fields", verb: "updated", icon: "M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" },
  commit: { label: "Commits", verb: "committed", icon: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM3 12h6M15 12h6" },
};
// The event types chosen in the Jira panel's History tab survive a reload (per browser).
const FILTERS_KEY = "timeline-desk.timeline-filters";
function loadFilters() {
  const state = { kinds: new Set(["created", "comment", "status", "field"]) };
  try {
    const saved = JSON.parse(localStorage.getItem(FILTERS_KEY) || "null");
    if (saved && Array.isArray(saved.kinds)) state.kinds = new Set(saved.kinds.filter((k) => k in EVENT_KINDS).concat(saved.kinds.includes("comment") ? ["created"] : []));
  } catch (error) { /* storage blocked or unreadable: use the defaults */ }
  return state;
}
function saveFilters() {
  try {
    localStorage.setItem(FILTERS_KEY, JSON.stringify({ kinds: [...eventsState.kinds] }));
  } catch (error) { /* storage blocked: the choice just won't be remembered */ }
}
const eventsState = loadFilters();

function svgIcon(path, size = 16) {
  return new DOMParser().parseFromString(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`,
    "image/svg+xml").documentElement;
}

// Each task gets its own hue, so a task is recognisable at a glance down the feed.
const taskHue = (issue) => (Number(issue) * 137) % 360;
const taskStyle = (issue) => `--hue: ${taskHue(issue)}`;

function valueTone(text) {
  if (/block|fail|reject/i.test(text)) return "bad";
  if (/done|approved|live|complete|finish/i.test(text)) return "good";
  if (/progress|testing|working/i.test(text)) return "warn";
  return "";
}

function changePills(e, label = true) {
  const dated = /deadline|date/i.test(e.field_name);
  const show = (v) => (v ? (dated ? niceDate(v, false) : v) : "—");
  const status = e.kind === "status";
  return h("div", { class: "tl-change" },
    status || !label ? null : h("span", { class: "tl-field" }, e.field_name),
    h("span", { class: `tl-pill was ${status ? valueTone(e.old_value || "") : ""}` }, show(e.old_value)),
    h("span", { class: "tl-arrow", "aria-hidden": "true" }, "→"),
    h("span", { class: `tl-pill now ${status ? valueTone(e.new_value || "") : ""}` }, show(e.new_value)));
}

function commentBody(e) {
  const text = plainText(e.body);
  if (!text) return h("p", { class: "note" }, "(no text)");
  const box = h("div", { class: "tl-bubble clamped" }, richText(e.body));
  const long = text.length > 320 || text.split("\n").length > 6;
  if (!long) box.classList.remove("clamped");
  const more = long ? h("button", { type: "button", class: "tl-more", "aria-expanded": "false",
    onclick: () => {
      const open = box.classList.toggle("clamped") === false;
      more.textContent = open ? "Show less" : "Show more";
      more.setAttribute("aria-expanded", String(open));
    } }, "Show more") : null;
  return h("div", {}, box, more);
}

function commitLine(e) {
  const sha = e.url && (e.url.match(/\/commit\/([0-9a-f]{7,40})/i) || [])[1];
  const message = plainText(e.body).replace(/^TL\s*#\d+\s*/i, "") || "Commit";
  const safe = e.url && /^https:\/\//.test(e.url);
  const code = sha ? h("code", { class: "tl-sha" }, sha.slice(0, 7)) : null;
  return h("div", { class: "tl-commit" },
    safe && code ? h("a", { href: e.url, target: "_blank", rel: "noopener noreferrer", title: "Open commit" }, code) : code,
    h("span", { class: "tl-commit-msg" }, message));
}

function eventCard(e) {
  const kind = EVENT_KINDS[e.kind] || EVENT_KINDS.field;
  const compact = e.kind === "commit" || e.kind === "field";
  return h("li", { class: `tl-event ${e.kind}${compact ? " compact" : ""}`, style: taskStyle(e.issue_number) },
    h("time", { class: "tl-when", datetime: e.occurred_at, title: niceTime(e.occurred_at) },
      h("b", {}, e.occurred_at.slice(11, 16)), h("small", {}, ago(e.occurred_at))),
    h("span", { class: "tl-node", "aria-hidden": "true" }, svgIcon(kind.icon, 15)),
    h("article", { class: "tl-card" },
      h("header", {},
        avatar(e.employee, e.photo, e.employee),
        h("span", { class: "tl-who" }, h("strong", {}, e.employee || "Someone"), ` ${kind.verb}`,
          e.kind === "field" ? [" ", h("strong", {}, e.field_name)] : null)),
      e.kind === "comment" || e.kind === "created" ? commentBody(e) : e.kind === "commit" ? commitLine(e) : changePills(e)));
}

// ---- small shared helpers ------------------------------------------------------
function parseIds(text) {
  return [...new Set((text.match(/\/edit\/(\d+)|\b\d{2,}\b/g) || []).map((m) => m.replace("/edit/", "")))];
}

function clock(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}

// ---- PR guard: does each ticket's stage match its pull requests? ---------------
// QA in progress needs a PR into qa-release; QA done / live pending one into master; live only shows a PR
// that is still open. Shown as badges on planner cards and as the Pull requests box (see release_check.pr_guard).
const GUARD_STALE_MS = 30 * 60 * 1000;
const GUARD_RETRY_MS = 10 * 60 * 1000;
const GUARD_BADGE = { ok: ["PRs ok", "ok"], warn: ["Check PR", "soon"], missing: ["No PR", "overdue"] };
const guardState = { busy: false, failedAt: 0 };

async function getGuard() {
  try {
    const r = await api("/api/pr-guard");
    cache.guard = r.guard ? { rows: new Map(r.guard.rows.map((row) => [row.issue_id, row])), at: r.generated_at, prs: r.prs || {} } : null;
  } catch {
    cache.guard = null;
  }
  return cache.guard;
}

const guardSlot = (issue) => h("span", { class: "pr-slot", "data-issue": String(issue) });
const guardBox = (issue, title) => h("section", { class: "wf pr-box", "data-issue": String(issue), "data-title": title || "", hidden: true });

// The row with the live list of open PRs applied, so a PR made after the last guard report counts at once.
const LEVEL_RANK = { ok: 0, warn: 1, missing: 2 };
function withLivePrs(row) {
  if (!openPrs.loaded || (!openPrs.map.size && !openPrs.merged.size && !openPrs.closed.size)) return row;
  let changed = false;
  const sections = row.sections.map((section) => {
    const checks = section.checks.map((check) => {
      const key = openPrKey(check.repo, row.issue_id, check.base);
      const merged = openPrs.merged.get(key);
      if (merged && (!check.pr || check.pr.number === merged.number || check.pr.state === "open")) {
        changed = true;
        return { ...check, level: "ok", can_create: false, pr: { number: merged.number, url: merged.url, state: "merged" } };
      }
      if (openPrs.closed.has(key) && check.pr && check.pr.state === "open") {
        changed = true;
        return { ...check, level: "missing", can_create: !check.no_branch, pr: null };
      }
      const live = !check.pr && openPrs.map.get(key);
      if (!live) return check;
      changed = true;
      return { ...check, level: "warn", can_create: false, pr: { number: live.number, url: live.url, state: "open" } };
    });
    const level = checks.length && section.level in LEVEL_RANK ? checks.reduce((w, c) => (LEVEL_RANK[c.level] > LEVEL_RANK[w] ? c.level : w), "ok") : section.level;
    return { ...section, checks, level };
  });
  if (!changed) return row;
  const level = sections.filter((x) => x.level in LEVEL_RANK).reduce((w, x) => (LEVEL_RANK[x.level] > LEVEL_RANK[w] ? x.level : w), "ok");
  const problems = sections.flatMap((x) => x.checks.filter((c) => c.level !== "ok").map((c) => `${x.repo}: ${c.pr ? `PR #${c.pr.number} into ${c.base} is open, not merged yet` : c.message}`));
  return { ...row, sections, level, summary: problems.length ? problems.join("; ") : "PRs in place" };
}

function guardBadge(row) {
  const [text, tone] = GUARD_BADGE[row.level];
  const checked = cache.guard && cache.guard.at ? ` · checked ${ago(cache.guard.at)}` : "";
  return h("a", { class: `badge ${tone}`, href: `#/task/${row.issue_id}`, title: `${row.summary}${checked}` }, text);
}

function fillGuardSlots() {
  document.dispatchEvent(new CustomEvent("pr-guard"));
  for (const slot of document.querySelectorAll(".pr-slot")) {
    const row = cache.guard && cache.guard.rows.get(slot.dataset.issue);
    put(slot, row ? guardBadge(withLivePrs(row)) : null);
  }
  for (const box of document.querySelectorAll(".pr-box")) {
    const row = cache.guard && cache.guard.rows.get(box.dataset.issue);
    box.hidden = !row;
    put(box, row ? [h("h3", {}, "Pull requests"), guardRows([withLivePrs(row)], box.dataset.title, () => refreshGuard())] : null);
  }
}

// Shows the cached guard on the page at once; when it is old (or missing) rebuilds it once in the background.
async function trackGuard() {
  await getGuard();
  fillGuardSlots();
  refreshOpenPrs();
  const age = cache.guard && cache.guard.at ? Date.now() - new Date(cache.guard.at) : Infinity;
  if (age < GUARD_STALE_MS || guardState.busy || Date.now() - guardState.failedAt < GUARD_RETRY_MS) return;
  await refreshGuard(true);
}

async function refreshGuard(quiet) {
  if (guardState.busy) return;
  guardState.busy = true;
  try {
    await api("/api/pr-guard", { method: "POST", headers: { "X-Timeline-Desk": "1" } });
    await getGuard();
    fillGuardSlots();
  } catch (error) {
    guardState.failedAt = Date.now();
    if (!quiet) toast(error.message, true);
  } finally {
    guardState.busy = false;
  }
}

// ---- the readiness table ----------------------------------------------------
// One row per ticket, one cell per repository. Each line in a cell is "QA" or "Production" and what is
// there (merged, open, missing). Plain words: qa-release is shown as QA, master as Production.
const ENV_LABEL = { "qa-release": "QA", master: "Production", "prod-release": "Production" };
const LEVEL_ICON = { ok: ["✓", "Fine"], warn: ["!", "Check"], missing: ["✕", "Missing"], none: ["–", "Not used here"], unknown: ["?", "Not checked"] };

const prIcon = (level) => h("span", { class: `pr-ico ${level}`, role: "img", "aria-label": LEVEL_ICON[level][1], title: LEVEL_ICON[level][1] }, LEVEL_ICON[level][0]);

function checkLine(row, check, title, onChange) {
  // The guard report can be up to half an hour old; the live list of open PRs wins over its "no PR yet".
  const key = openPrKey(check.repo, row.issue_id, check.base);
  const merged = openPrs.merged.get(key);
  if (merged && (!check.pr || check.pr.number === merged.number || check.pr.state === "open")) {
    check = { ...check, level: "ok", can_create: false, pr: { number: merged.number, url: merged.url, state: "merged" } };
  } else if (openPrs.closed.has(key) && check.pr && check.pr.state === "open") {
    check = { ...check, level: "missing", can_create: !check.no_branch, pr: null };
  } else {
    const live = !check.pr && openPrs.map.get(key);
    if (live) check = { ...check, level: "warn", can_create: false, pr: { number: live.number, url: live.url, state: "open" } };
  }
  const pr = check.pr;
  const link = pr && pr.url && /^https:\/\//.test(pr.url) ? h("a", { href: pr.url, target: "_blank", rel: "noopener noreferrer" }, `PR ${pr.number} ↗`) : null;
  let text;
  if (pr) text = pr.state === "merged" ? "merged" : "open, not merged yet";
  else if (check.level !== "missing") text = check.message.charAt(0).toLowerCase() + check.message.slice(1);
  else text = check.no_branch ? "no PR, and no branch yet" : "no PR yet";
  const create = check.can_create && !openPrs.loaded
    ? h("span", { class: "pr-checking", "aria-busy": "true", title: "Checking GitHub for an open PR…" }, spinner(), " Checking PRs…")
    : check.can_create
    ? h("button", { type: "button", class: "btn small", title: `Create a PR in ${check.repo} into ${check.base}`, onclick: async (e) => {
      e.target.disabled = true;
      const made = await createPr(check.repo, row.issue_id, title || row.title, check.base);
      e.target.disabled = false;
      if (made) { await refreshOpenPrs(); await onChange(); }
    } }, "Create PR")
    : null;
  const busy = openPrs.refreshing.has(key);
  const refresh = pr && pr.state === "open" && pr.number
    ? h("button", { type: "button", class: "pr-refresh", disabled: busy,
      "aria-label": `Refresh PR #${pr.number} status`,
      "aria-busy": busy ? "true" : null,
      title: `Refresh PR #${pr.number} status from GitHub`,
      onclick: () => refreshPrStatus(check.repo, row.issue_id, check.base, pr.number) },
      busy ? spinner() : h("span", { "aria-hidden": "true" }, "↻"))
    : null;
  return h("li", { class: `pr-line ${check.level}`, title: `${check.repo}: ${check.message}` },
    prIcon(check.level),
    h("span", { class: "pr-line-text" }, h("strong", {}, ENV_LABEL[check.base] || check.base), " ", h("span", { class: "pr-base", title: `${check.repo}: PRs are checked against the ${check.base} branch` }, h("span", { "aria-hidden": "true" }, "→ "), h("code", { class: "br-chip into" }, check.base)), " ", text, link ? " · " : null, link),
    refresh,
    create);
}

function guardCell(row, section, title, onChange) {
  const nowhere = section.level === "missing" && !section.checks.length;
  let body;
  if (section.level === "none" || section.level === "unknown") {
    const text = section.level === "unknown" ? "Couldn't check" : section.present ? "Nothing to check yet" : "Not used here";
    body = h("p", { class: "pr-cell-note", title: section.note }, prIcon(section.level), text);
  } else if (nowhere) {
    body = h("p", { class: "pr-line missing" }, prIcon("missing"), h("span", { class: "pr-line-text" }, "No branch or PR yet"));
  } else {
    body = h("ul", { class: "pr-lines" }, section.checks.map((check) => checkLine(row, check, title, onChange)));
  }
  const extra = section.branches.length - 1;
  return h("section", { class: `pr-cell ${section.level}`, "aria-label": section.repo },
    h("div", { class: "pr-cell-head" },
      h("strong", {}, section.repo),
      section.branches.length ? h("span", { class: "pr-branch", title: section.branches.join("\n") }, h("span", { class: "pr-branch-label" }, "branch"), h("code", { class: "br-chip from" }, section.branches[0]), extra > 0 ? h("span", { class: "note" }, `+${extra}`) : null) : null),
    body);
}

function guardRows(rows, title, onChange) {
  return h("ul", { class: "pr-rows" }, rows.map((row) => {
    const nowhere = row.sections.every((section) => section.level === "missing" && !section.checks.length);
    return h("li", { class: `pr-row ${row.level}` },
      h("div", { class: "pr-ticket" },
        h("a", { class: "issue", href: `#/task/${row.issue_id}` }, `#${row.issue_id}`),
        h("span", { class: "pr-row-title" }, row.title),
        h("span", { class: "chip muted" }, row.stage_status || RELEASE_LABEL[row.release_state] || row.release_state)),
      h("div", { class: "pr-cells" }, row.sections.map((section) => guardCell(row, section, title, onChange))),
      nowhere ? h("p", { class: "pr-hint" }, `Push a branch with ${row.issue_id} in its name to duell-admin or duell-pos, then press Check again.`) : null);
  }));
}

// One Create PR at a time: preparing the draft takes a few seconds (git fetch and GitHub lookups), and a click on
// another Create PR meanwhile would start a second one. While one runs, the others are dimmed (body.pr-busy).
let prBusy = null;
async function createPr(repo, issue, title, base) {
  if (prBusy) {
    toast(`Still preparing the PR for #${prBusy}. Wait for its dialog.`, true);
    return false;
  }
  prBusy = issue;
  document.body.classList.add("pr-busy");
  toast(`Preparing the PR for #${issue} into ${repo} ${base}: fetching the branch and reading its earlier PRs on GitHub…`);
  try {
    return await openPr(repo, issue, title, base);
  } finally {
    prBusy = null;
    document.body.classList.remove("pr-busy");
  }
}

async function openPr(repo, issue, title, base) {
  let draft;
  try {
    draft = await api(`/api/pr/draft?repo=${encodeURIComponent(repo)}&issue=${encodeURIComponent(issue)}&base=${encodeURIComponent(base)}&title=${encodeURIComponent(title || "")}`);
  } catch (error) {
    toast(error.message, true);
    return false;
  }
  if (draft.existing.length) {
    toast(`PR #${draft.existing[0].number} into ${repo} ${base} is already open. Check again to update this page.`, true);
    return false;
  }
  if (!draft.branches.length) {
    toast(`No branch for #${issue} in ${repo} on GitHub yet. Push it first (the desk never pushes), then try again.`, true);
    return false;
  }
  const values = await prDialog({ ...draft, ticket_title: title || "" });
  if (!values) return false;
  try {
    const made = await api("/api/pr/create", {
      method: "POST",
      headers: { "X-Timeline-Desk": "1", "Content-Type": "application/json" },
      body: JSON.stringify({ repo, issue: String(issue), base, ...values }),
    });
    toast(`Created PR ${made.number} into ${repo} ${base}${made.label ? ` with the ${made.label} label` : ""}.`);
    for (const warning of made.warnings || []) toast(warning, true);
    return true;
  } catch (error) {
    toast(error.message, true);
    return false;
  }
}

const PR_SOURCE_TEXT = { commits: "Drafted from the branch's commit messages.", title: "Only the heading is drafted: add what changed." };

// The create-PR dialog: title, branch and description are yours to edit. Resolves {head, title, body}, or null.
function prDialog(draft) {
  return new Promise((resolve) => {
    let result = null;
    const dialog = h("dialog", { class: "tl-dialog tl-modal pr-dialog", "aria-label": `Create a PR into ${draft.repo} ${draft.base}` });
    const title = h("input", { id: "pr-title", type: "text", value: draft.title, maxlength: "250", "aria-label": "PR title" });
    const body = h("textarea", { id: "pr-desc", rows: "16", spellcheck: "false", "aria-label": "PR description" }, draft.body);
    const branch = h("select", { id: "pr-branch", "aria-label": "Branch" }, draft.branches.map((b) => h("option", { value: b, selected: b === draft.head }, b)));
    const problem = h("p", { class: "tl-modal-problem", role: "alert", hidden: true });
    const cancel = () => dialog.close();
    const introBase = `Opens a pull request on GitHub in ${draft.repo} for #${draft.issue_id}. Nothing is pushed or merged.`;
    const intro = h("p", { class: "tl-modal-text pr-intro" }, `${introBase} ${PR_SOURCE_TEXT[draft.source] || `Description taken from ${draft.source}.`}`);
    const preview = h("div", { class: "pr-preview", hidden: true });
    const tabWrite = h("button", { type: "button", class: "pr-tab", role: "tab", "aria-selected": "true" }, "Write");
    const tabPreview = h("button", { type: "button", class: "pr-tab", role: "tab", "aria-selected": "false" }, "Preview");
    const showTab = (previewing) => {
      tabWrite.setAttribute("aria-selected", String(!previewing));
      tabPreview.setAttribute("aria-selected", String(previewing));
      body.hidden = previewing;
      preview.hidden = !previewing;
      aiBar.hidden = previewing;
      tools.hidden = previewing;
      if (previewing) put(preview, body.value.trim() ? markdown(body.value, { github: true }) : h("p", { class: "note" }, "Nothing to preview."));
      else body.focus();
    };
    // Formatting buttons act on the textarea's selection, like GitHub's: wrap it, or prefix each selected line.
    const edit = (fn) => {
      const { selectionStart: a, selectionEnd: b, value } = body;
      const [text, from, to] = fn(value.slice(a, b), value.slice(0, a), value.slice(b));
      body.focus();
      body.setRangeText(text, a, b, "end");
      body.setSelectionRange(a + from, a + to);
    };
    const wrap = (left, right = left, fallback = "text") => () => edit((sel) => [left + (sel || fallback) + right, left.length, left.length + (sel || fallback).length]);
    // List, quote and heading buttons work on whole lines: the ones the selection touches (or the cursor's line).
    const lines = (prefix, marker) => () => {
      const { selectionStart: a, selectionEnd: b, value } = body;
      const from = value.lastIndexOf("\n", a - 1) + 1;
      const end = value.indexOf("\n", b);
      const to = end === -1 ? value.length : end;
      const rows = value.slice(from, to).split("\n");
      const label = (i) => (typeof prefix === "function" ? prefix(i) : prefix);
      const done = rows.every((r) => marker.test(r)); // pressed again: take the marker off
      const next = rows.map((r, i) => (done ? r.replace(marker, "") : label(i) + r.replace(marker, ""))).join("\n");
      body.focus();
      body.setRangeText(next, from, to, "end");
      body.setSelectionRange(rows.length === 1 ? from + next.length : from, from + next.length);
    };
    const link = () => edit((sel) => {
      const label = sel || "text";
      return [`[${label}](url)`, label.length + 3, label.length + 6];
    });
    const TOOLS = [
      ["H", "Heading", lines("### ", /^#{1,6}\s+/)], ["B", "Bold", wrap("**")], ["I", "Italic", wrap("_")],
      ["❝", "Quote", lines("> ", /^>\s?/)], ["</>", "Code", () => edit((sel) => (sel.includes("\n")
        ? [`\`\`\`\n${sel}\n\`\`\``, 4, 4 + sel.length] : [`\`${sel || "code"}\``, 1, 1 + (sel || "code").length]))],
      ["🔗", "Link", link], ["•", "Bulleted list", lines("- ", /^[-*]\s+(\[[ x]\]\s+)?/)], ["1.", "Numbered list", lines((i) => `${i + 1}. `, /^\d+[.)]\s+/)], ["☑", "Task list", lines("- [ ] ", /^[-*]\s+(\[[ x]\]\s+)?/)],
    ];
    const tools = h("div", { class: "pr-tools", role: "toolbar", "aria-label": "Formatting" },
      TOOLS.map(([glyph, name, run]) => h("button", { type: "button", class: "pr-tool", title: name, "aria-label": name, onclick: run }, glyph)));
    tabWrite.addEventListener("click", () => showTab(false));
    tabPreview.addEventListener("click", () => showTab(true));
    // Two ways to have Claude (claude -p, no tools) word the description: the whole ticket (task text, conversation
    // and every commit of it in both repositories, released or not) or only the commits this PR brings.
    const AI_SCOPES = {
      full: { label: "✨ Full task", count: "total",
        title: "The whole ticket: the task description, its conversation and every commit of it in both repositories, released or not" },
      unreleased: { label: "✨ Unreleased only", count: "this_pr",
        title: "Only this PR's commits, the ones not on the target branch yet (the task text is background)" },
    };
    const ai = Object.fromEntries(Object.entries(AI_SCOPES).map(([scope, s]) => [scope, h("button", { type: "button", class: "btn ghost small", title: s.title }, s.label)]));
    const aiBar = h("div", { class: "pr-ai" }, ai.full, ai.unreleased);
    // What the branch changes against the base: .env.dist variables (added to the description with empty
    // values) and Doctrine entities (the AI writes their SQL).
    const findings = h("div", { class: "pr-findings", hidden: true });
    const showFindings = (analysis, warnings, sql, notesFrom) => {
      const lines = [];
      const carried = (notesFrom || []).map((n) => `#${n}`).join(", ");
      if (carried) lines.push(`Before release notes carried over from PR ${carried} (SQL, environment variables): check they still apply.`);
      if (analysis) {
        const vars = [...analysis.env.added, ...analysis.env.changed];
        if (vars.length) lines.push(h("div", { class: "pr-vars" },
          h("p", {}, `.env.dist: ${vars.length} new or changed variable${vars.length === 1 ? "" : "s"}, added under "Before release" with empty values to fill in.`),
          h("div", { class: "pr-var-list" }, vars.map((v) => h("code", { class: "pr-var" }, v)))));
        if (analysis.env.removed.length) lines.push(`.env.dist: removed ${analysis.env.removed.join(", ")}.`);
        if (analysis.entities.length) {
          const names = analysis.entities.map((e) => `${e.path.split("/").pop().replace(/\.php$/, "")} (table ${e.table}, ${e.db})`).join(", ");
          lines.push(sql ? `Entity changes: ${names}. SQL added below (${sql} statement${sql === 1 ? "" : "s"}): check it.`
            : carried ? `Entity changes: ${names}. Check the carried-over SQL covers them, or press Write with AI to write the SQL for all of them.`
              : `Entity changes: ${names}. Press Write with AI to add the SQL.`);
        }
      }
      for (const w of warnings || []) lines.push(w);
      put(findings, h("h3", {}, "What this branch changes"), lines.map((line) => (typeof line === "string" ? h("p", {}, line) : line)));
      findings.hidden = !lines.length;
    };
    showFindings(draft.analysis, draft.warnings, 0, draft.notes_from);
    // Every commit of the ticket, marked by where it is against this PR's target: what each AI button writes from.
    const STATE_TEXT = { this_pr: "In this PR", pending: "Not released", released: "Released", unknown: "Unknown" };
    const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
    const portionBox = h("div", { class: "pr-findings pr-portions" });
    let portion = null;
    let loads = 0;
    let writing = false;
    const labelButtons = () => {
      for (const [scope, s] of Object.entries(AI_SCOPES)) {
        const n = portion ? portion.counts[s.count] : null;
        ai[scope].textContent = n === null ? s.label : `${s.label} · ${plural(n, "commit")}`;
        ai[scope].disabled = writing || n === 0 || (scope === "full" && portion !== null && portion.comments === null);
        ai[scope].title = n === 0 && scope === "unreleased" ? `This PR brings no commits of #${draft.issue_id}` : s.title;
      }
    };
    // Where a not-released commit is: "tr-2213", or "duell-admin 5374-x" when it is in the other repository.
    const holders = (cm) => (cm.branches || []).slice(0, 3).map((b) => (cm.repo === draft.repo ? b : `${cm.repo} ${b}`));
    const showPortions = (p) => {
      portion = p;
      labelButtons();
      const c = p.counts;
      const stages = [...new Set(Object.keys(c.repos).map((name) => p.stages[name]).filter(Boolean))].join(" / ");
      const elsewhere = [...new Set(p.commits.filter((cm) => cm.state === "pending").flatMap(holders))];
      const meaning = {
        this_pr: `in this PR, not on ${draft.base} yet`,
        pending: `not released and not in this PR${elsewhere.length ? `: on ${elsewhere.join(", ")}` : ""}`,
        released: draft.base === "qa-release" ? "already on qa-release or production" : `already on ${stages || draft.base}`,
        unknown: "repository not read",
      };
      const repos = Object.entries(c.repos).map(([name, n]) => `${name} ${n}`).join(" · ");
      put(portionBox,
        h("h3", {}, `Commits of #${draft.issue_id}`),
        h("p", {}, `${plural(c.total, "commit")}${repos ? ` (${repos})` : ""}${p.comments === null ? "" : `, ${plural(p.comments, "comment")} on the task`}.`),
        p.ahead === 0 ? h("p", { class: "pr-warn" }, `${branch.value} is already fully in ${draft.base}, so a PR from it would be empty.`
          + (c.pending ? ` ${c.pending === 1 ? "The commit that is not released is" : "The commits that are not released are"} on another branch: that branch needs its own merge or PR.` : "")) : null,
        h("ul", { class: "pr-portion-list" }, Object.keys(STATE_TEXT).filter((state) => c[state]).map((state) =>
          h("li", {}, h("span", { class: `pr-state ${state}` }, `${c[state]} ${STATE_TEXT[state]}`), ` ${meaning[state]}`))),
        h("p", { class: "note" }, `Full task writes from all ${plural(c.total, "commit")}; Unreleased only from the ${c.this_pr} in this PR.`),
        p.comments === null ? h("p", { class: "note" }, "Full task needs the task from Timeline.") : null,
        (p.warnings || []).map((w) => h("p", { class: "note" }, w)),
        p.commits.length ? h("details", { class: "pr-commits" }, h("summary", {}, "Show the commits"),
          h("ol", {}, p.commits.map((cm) => h("li", {},
            h("span", { class: `pr-state ${cm.state}` }, STATE_TEXT[cm.state]),
            h("span", { class: "pr-commit-repo" }, cm.repo),
            h("span", { class: "pr-commit-subject", title: cm.date || null }, cm.subject,
              holders(cm).length ? h("span", { class: "pr-commit-where" }, ` on ${holders(cm).join(", ")}`) : null))))) : null);
    };
    const loadPortions = async () => {
      const mine = ++loads;  // a branch picked while the last one loads wins
      portion = null;
      labelButtons();
      put(portionBox, h("p", { class: "pr-checking" }, h("span", { class: "cov-spin" }), "Reading the ticket's commits…"));
      try {
        const p = await api(`/api/pr/commits?repo=${encodeURIComponent(draft.repo)}&issue=${encodeURIComponent(draft.issue_id)}&base=${encodeURIComponent(draft.base)}&head=${encodeURIComponent(branch.value)}`);
        if (mine === loads) showPortions(p);
      } catch (error) {
        if (mine === loads) put(portionBox, h("p", { class: "error" }, `Couldn't read the ticket's commits: ${error.message}`));
      }
    };
    branch.addEventListener("change", loadPortions);
    const write = async (scope) => {
      writing = true;
      labelButtons();
      ai[scope].textContent = "Writing… (up to a minute)";
      problem.hidden = true;
      try {
        const r = await api("/api/pr/describe", {
          method: "POST",
          headers: { "X-Timeline-Desk": "1", "Content-Type": "application/json" },
          body: JSON.stringify({ repo: draft.repo, issue: draft.issue_id, base: draft.base, head: branch.value, title: draft.ticket_title, scope }),
        });
        body.value = r.body;
        showFindings(r.analysis, r.warnings, r.sql);
        const from = scope === "full"
          ? `the full task: ${plural(r.commits, "commit")} in ${Object.keys(r.counts.repos).length === 1 ? "1 repository" : `${Object.keys(r.counts.repos).length} repositories`} and ${plural(r.comments, "comment")}`
          : `the unreleased part: this PR's ${plural(r.commits, "commit")}`;
        intro.textContent = `${introBase} Written by AI from ${from}.`;
        toast(`Description written from ${from}. Check it before creating.`);
      } catch (error) {
        problem.textContent = error.message;
        problem.hidden = false;
      } finally {
        writing = false;
        labelButtons();
      }
    };
    ai.full.addEventListener("click", () => write("full"));
    ai.unreleased.addEventListener("click", () => write("unreleased"));
    loadPortions();
    const form = h("form", { method: "dialog", onsubmit: (ev) => {
      ev.preventDefault();
      if (!title.value.trim()) { problem.textContent = "Give the PR a title."; problem.hidden = false; title.focus(); return; }
      if (!new RegExp(`^\\s*-\\s*#?${draft.issue_id}\\s*-\\s*\\S`, "m").test(body.value)) {
        problem.textContent = `The description needs a "- #${draft.issue_id} - <title>" line.`; problem.hidden = false; body.focus(); return;
      }
      result = { head: branch.value, title: title.value.trim(), body: body.value };
      dialog.close();
    } },
    h("header", {},
      h("div", { class: "pr-heading" },
        h("h2", {}, "Create a pull request"),
        h("span", { class: "pr-chip repo" }, draft.repo),
        h("span", { class: "pr-chip issue" }, `#${draft.issue_id}`)),
      h("button", { type: "button", class: "tl-dialog-x", "aria-label": "Close", onclick: cancel }, "×")),
    intro,
    h("div", { class: "pr-route" },
      h("div", { class: "pr-route-from" }, h("label", { for: "pr-branch" }, "From branch"), branch),
      h("span", { class: "pr-route-arrow", "aria-hidden": "true" }, "→"),
      h("div", { class: "pr-route-to" }, h("label", {}, "Into branch"), h("code", { class: "br-chip into", title: `${draft.repo}: the PR goes into ${draft.base}` }, draft.base)),
      draft.label ? h("div", { class: "pr-route-to pr-route-label" }, h("label", {}, "Label"),
        h("span", { class: "br-chip label", title: `The PR gets ${draft.repo}'s existing ${draft.label} label` }, draft.label)) : null),
    h("div", { class: "pr-grid" },
    h("div", { class: "pr-side" },
    h("div", { class: "pr-desc-head" }, h("label", { for: "pr-title" }, "Title")),
    title,
    portionBox,
    findings),
    h("div", { class: "pr-main" },
      h("div", { class: "pr-desc-head" },
        h("label", { for: "pr-desc" }, "Description"),
        aiBar),
      h("div", { class: "pr-editor" },
        h("div", { class: "pr-bar" },
          h("div", { class: "pr-tabs", role: "tablist", "aria-label": "Description editor" }, tabWrite, tabPreview),
          tools),
        body,
        preview),
      h("p", { class: "note pr-ai-note" }, "Write with AI uses your Claude. Full task gets the task description, its conversation and every commit "
        + "of the ticket in both repositories; Unreleased only gets this PR's commits, with the task text as background."
        + " Both also get the mapping of changed entity files, with each one's table, for the SQL."))),
    problem,
    h("footer", {},
      h("span", { class: "pr-hint" }, "Ctrl + Enter creates the PR"),
      h("button", { type: "button", class: "btn ghost", onclick: cancel }, "Cancel"),
      h("button", { type: "submit", class: "btn" }, `Create PR into ${draft.base}`)));
    body.addEventListener("keydown", (ev) => { if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) form.requestSubmit(); });
    let pressed = null;
    dialog.addEventListener("pointerdown", (ev) => { pressed = ev.target; });
    dialog.addEventListener("click", (ev) => { if (ev.target === dialog && pressed === dialog) cancel(); });
    const scrollWas = document.body.style.overflow;
    dialog.addEventListener("close", () => { document.body.style.overflow = scrollWas; dialog.remove(); resolve(result); });
    dialog.append(form);
    document.body.append(dialog);
    document.body.style.overflow = "hidden";  // the page behind must not scroll with the dialog
    dialog.showModal();
  });
}

// ---- worktrees -------------------------------------------------------------
// Each workflow works in its own git worktree of the task's repo.
async function getBoards() {
  if (!cache.boards) cache.boards = (await api("/api/work/config").catch(() => ({ boards: {} }))).boards;
  return cache.boards;
}

function toast(text, isError) {
  let stack = document.querySelector(".toasts");
  if (!stack) { stack = h("div", { class: "toasts", "aria-live": "polite" }); document.body.append(stack); }
  const el = h("div", { class: `toast${isError ? " bad" : ""}`, role: isError ? "alert" : "status" }, text);
  stack.append(el);
  setTimeout(() => el.remove(), isError ? 9000 : 6000);
}

// The desk's own dialog, used everywhere instead of window.confirm / prompt.
// confirmDialog resolves true or false; askDialog resolves the trimmed text,
// or null when cancelled (a `required` message refuses an empty answer).
// Esc, ×, Cancel and a click on the backdrop cancel; Ctrl+Enter sends.
function modalDialog({ title, text, ok = "OK", danger = false, field = null }) {
  return new Promise((resolve) => {
    let result = field ? null : false;
    const dialog = h("dialog", { class: "tl-dialog tl-modal", "aria-label": title });
    const input = field ? h("textarea", { rows: "3", placeholder: field.placeholder || null, autofocus: true }) : null;
    const problem = h("p", { class: "tl-modal-problem", role: "alert", hidden: true });
    const cancel = () => dialog.close();
    const form = h("form", { method: "dialog", onsubmit: (ev) => {
      ev.preventDefault();
      if (input) {
        const value = input.value.trim();
        if (!value && field.required) { problem.textContent = field.required; problem.hidden = false; input.focus(); return; }
        result = value;
      } else result = true;
      dialog.close();
    } },
    h("header", {}, h("h2", {}, title), h("button", { type: "button", class: "tl-dialog-x", "aria-label": "Close", onclick: cancel }, "×")),
    text ? h("p", { class: "tl-modal-text" }, text) : null,
    input ? h("label", {}, field.label || "Your answer", input) : null,
    problem,
    h("footer", {},
      h("button", { type: "button", class: "btn ghost", onclick: cancel, autofocus: !input && danger }, "Cancel"),
      h("button", { type: "submit", class: `btn${danger ? " danger" : ""}`, autofocus: !input && !danger }, ok)));
    if (input) input.addEventListener("keydown", (ev) => { if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) form.requestSubmit(); });
    // Only a press that starts and ends on the backdrop cancels, so selecting
    // text in the field and letting go outside doesn't lose what you typed.
    let pressed = null;
    dialog.addEventListener("pointerdown", (ev) => { pressed = ev.target; });
    dialog.addEventListener("click", (ev) => { if (ev.target === dialog && pressed === dialog) cancel(); });
    dialog.addEventListener("close", () => { dialog.remove(); resolve(result); });
    dialog.append(form);
    document.body.append(dialog);
    dialog.showModal();
  });
}

const confirmDialog = (options) => modalDialog(options);
const askDialog = ({ label, placeholder, required, ...options }) => modalDialog({ ...options, field: { label, placeholder, required } });

// The workflow badge on a board card or task row: where the task's workflow
// stands (from /api/workflows), linking to the Workflows page, the only place
// a workflow is started, run or completed.
async function getWorkflows(force) {
  if (!cache.workflows || force) {
    const r = await api("/api/workflows").catch(() => ({ workflows: [] }));
    cache.workflows = new Map(r.workflows.map((w) => [String(w.issue), w]));
  }
  return cache.workflows;
}

// The board a link knows for a task, handed to the Workflows page (it finds the board itself otherwise).
const flowCodes = new Map();
const workflowHref = (issue, code) => { if (code) flowCodes.set(String(issue), String(code)); return `#/workflows/${issue}`; };

function workflowLink(issue, code, boards) {
  const flow = cache.workflows && cache.workflows.get(String(issue));
  if (!flow && (!code || !boards[String(code)])) return null;
  return h("a", {
    class: `start wf-${flow ? flow.status.code : "none"}`,
    href: workflowHref(issue, code),
    title: flow ? `Workflow: ${flow.status.label}` : `No workflow yet · ${boards[String(code)]}. Opens the Workflows page.`,
  }, flow ? flow.status.short : "+ Workflow");
}

// A plain link to a task's workflow on the Workflows page (Task page, Jira panel): its status, or Start workflow.
function workflowNav(issue, code) {
  const flow = cache.workflows && cache.workflows.get(String(issue));
  return h("a", { class: `wf-nav ${flow ? flow.status.code : "none"}`, href: workflowHref(issue, code),
    title: "Open this task on the Workflows page" },
  flow ? `Workflow: ${flow.status.label}` : "Start workflow", " →");
}

// ---- my tasks (project list) ----------------------------------------------
const listState = { project: null, tab: null, q: "", tag: "", stage: "", all: false, closed: new Set() };
const LIST_PREFS = ["project", "tab", "q", "tag", "stage", "all"];
Object.assign(listState, Object.fromEntries(Object.entries(loadPref("list", {})).filter(([k]) => LIST_PREFS.includes(k))));
const saveList = () => savePref("list", Object.fromEntries(LIST_PREFS.map((k) => [k, listState[k]])));
let listToken = 0;
const TAG_COLOR = /^#[0-9a-f]{3,8}$/i;

async function getProjects() {
  if (!cache.projects) cache.projects = (await api("/api/work/config").catch(() => ({ projects: [] }))).projects || [];
  return cache.projects;
}

// Timeline's Support list isn't one of the project's tabs: it is asked for with its own flag.
const SUPPORT_TAB = "Support";

// With `everyone` the tab holds every open task, also those you are not subscribed to.
async function getProjectTasks(project, tab, refresh, everyone = false) {
  const key = `${project.id}|${tab || ""}|${everyone ? "all" : "mine"}`;
  if (refresh || !cache.projectTasks.has(key)) {
    const params = new URLSearchParams(tab === SUPPORT_TAB ? { support: "1" } : tab ? { tab } : {});
    if (everyone) params.set("all", "1");
    const query = params.toString();
    cache.projectTasks.set(key, await api(`/api/project/${project.id}/tasks${query ? `?${query}` : ""}`));
  }
  return cache.projectTasks.get(key);
}

function tagChip(tag) {
  const style = TAG_COLOR.test(tag.color || "") ? `--tag: ${tag.color}` : null;
  return h("span", { class: "tag", style }, tag.name);
}

function hoursText(t) {
  const fmt = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(1));
  const spent = Number(t.hours_spent) || 0;
  const estimate = parseFloat(String(t.hours_estimated ?? "").replace(",", "."));
  if (!spent && !(estimate > 0)) return "–";
  return estimate > 0 ? `${fmt(spent)} / ${fmt(estimate)}h` : `${fmt(spent)}h`;
}

// The first few faces, then "+N" naming the rest, so a busy task can't spill into the next column.
const MAX_FACES = 6;
function people(subscribers) {
  const shown = subscribers.slice(0, MAX_FACES), rest = subscribers.slice(MAX_FACES);
  return h("span", { class: "people" },
    shown.map((p) => avatar(p.name, p.photo, p.name)),
    rest.length ? h("span", { class: "avatar more", title: rest.map((p) => p.name).join(", ") }, `+${rest.length}`) : null);
}

let jiraStatuses = new Map();  // issue number -> column on the Jira board
let jiraColumns = [];          // the board's columns, in order
let jiraPrCreated = new Set(); // issue numbers whose card is marked "PR created" (only in a jiraPrColumns column)
let jiraPrColumns = [];        // the columns whose cards can carry that flag: Ready for QA, Ready for Release
const jiraStatus = (t) => jiraStatuses.get(String(t.issue_number)) || "";
const jiraPr = (issue) => jiraPrCreated.has(String(issue)) && jiraPrColumns.includes(jiraStatuses.get(String(issue)));

// The shared Jira cell's copy of the board (/api/jira/board; null when it could not be read).
function useJiraBoard(board) {
  const cards = board ? board.cards : [];
  jiraStatuses = new Map(cards.map((c) => [String(c.issue_number), c.status]));
  jiraPrCreated = new Set(cards.filter((c) => c.pr_created).map((c) => String(c.issue_number)));
  jiraColumns = board ? board.statuses : [];
  jiraPrColumns = board ? board.pr_statuses || [] : [];
}

const JIRA_HUES = [215, 40, 185, 270, 320, 5, 75, 140];  // spread apart so neighbouring columns never look alike
const jiraHue = (status, columns) => { const i = columns.indexOf(status); return i < JIRA_HUES.length ? JIRA_HUES[i] : (i * 47) % 360; };

const PENCIL = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>';

let jiraMenu = null;
function closeJiraMenu() {
  if (jiraMenu) { jiraMenu.remove(); jiraMenu = null; }
  for (const el of document.querySelectorAll(".jira-edit[aria-expanded]")) el.removeAttribute("aria-expanded");
}
document.addEventListener("click", (e) => { if (jiraMenu && !jiraMenu.contains(e.target)) closeJiraMenu(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeJiraMenu(); });
window.addEventListener("resize", closeJiraMenu);
window.addEventListener("hashchange", closeJiraMenu);

// The "Move to" / "Add to board in" menu under a pencil button; onPick gets the chosen column and whether the card is
// marked "PR created". A column that can carry that flag (Ready for QA, Ready for Release) comes twice, side by side:
// plain, and with "✓ PR created" (the same flag as the "PR created" pane on the Jira page).
function openJiraMenu(anchor, issue, current, columns, onPick, currentPr = false, prColumns = []) {
  const options = columns.flatMap((c) => (prColumns.includes(c) ? [[c, false], [c, true]] : [[c, false]]));
  jiraMenu = h("div", { class: "jira-menu", role: "menu", "data-issue": issue },
    h("p", { class: "note" }, current ? "Move to" : "Add to board in"),
    options.map(([c, pr]) => h("button", {
      type: "button", role: "menuitem",
      class: `${c === current && pr === Boolean(currentPr) ? "current" : ""}${prColumns.includes(c) ? (pr ? " pr-col with-pr" : " pr-col") : ""}`,
      style: `--sc:${jiraHue(c, columns)}`, title: pr ? `${c}, with the PR created` : c,
      onclick: (e) => { e.preventDefault(); e.stopPropagation(); onPick(c, pr); },
    }, pr ? h("span", { class: "jira-opt" }, c, h("small", {}, "✓ PR created")) : c)));
  anchor.setAttribute("aria-expanded", "true");
  document.body.appendChild(jiraMenu);
  const box = anchor.getBoundingClientRect();
  const mh = jiraMenu.offsetHeight;
  jiraMenu.style.left = `${Math.max(8, Math.min(box.left, window.innerWidth - jiraMenu.offsetWidth - 8))}px`;
  jiraMenu.style.top = `${box.bottom + mh + 8 > window.innerHeight ? Math.max(8, box.top - mh - 4) : box.bottom + 4}px`;
}

// The Status cell of a task row: the Jira column as a coloured chip (a dash when the task is not on the board)
// and a pencil that moves the card, or adds the task to the board in the column you pick.
function jiraStatusCell(t) {
  const issue = String(t.issue_number);
  const cell = h("span", { class: "stage jira-cell", "data-issue": issue });
  const draw = () => {
    const status = jiraStatus(t);
    const edit = h("button", {
      type: "button", class: "jira-edit", title: status ? "Change the Jira status" : "Add to the Jira board",
      "aria-label": status ? "Change the Jira status" : "Add to the Jira board",
      onclick: (e) => {
        e.preventDefault(); e.stopPropagation();
        const reopen = jiraMenu && jiraMenu.dataset.issue === issue;
        closeJiraMenu();
        if (!reopen) openMenu(e.currentTarget);
      },
    });
    if (status) {
      const pr = jiraPr(issue);
      edit.appendChild(new DOMParser().parseFromString(PENCIL, "image/svg+xml").documentElement);
      put(cell, h("span", { class: `pill status${pr ? " with-pr" : ""}`, style: `--sc:${jiraHue(status, jiraColumns)}`, title: pr ? `${status}, PR created` : status },
        status, pr ? h("span", { class: "pill-pr" }, "✓ PR") : null), edit);
    } else {
      edit.classList.add("jira-addchip");  // a dash until the row is hovered, then a dashed "+ Add" chip
      put(edit, h("span", { class: "dash" }, "–"), h("span", { class: "add" }, "+ Add"));
      put(cell, edit);
    }
  };
  // A move says pr_created both ways, so picking plain Ready for QA on a card marked "PR created" clears the flag.
  // Only the column change goes to the Jira bot; the flag is a local note.
  const choose = async (status, pr = false) => {
    closeJiraMenu();
    const current = jiraStatus(t);
    if (status === current && pr === jiraPr(issue)) return;
    try {
      if (current) await postJson(`/api/jira/cards/${encodeURIComponent(issue)}/move`, { status, pr_created: pr });
      else {
        await postJson("/api/jira/cards", { issues: [issue], status });
        if (pr) await postJson(`/api/jira/cards/${encodeURIComponent(issue)}/move`, { status, pr_created: true });
      }
      jiraStatuses.set(issue, status);
      if (pr) jiraPrCreated.add(issue); else jiraPrCreated.delete(issue);
      draw();
      for (const other of document.querySelectorAll(".jira-cell")) if (other !== cell && other.dataset.issue === issue && other.redraw) other.redraw();
      document.dispatchEvent(new CustomEvent("jira-status", { detail: { issue, status, pr } }));
    } catch (err) {
      toast(err.message, true);
    }
  };
  const openMenu = (anchor) => openJiraMenu(anchor, issue, jiraStatus(t), jiraColumns, choose, jiraPr(issue), jiraPrColumns);
  cell.redraw = draw;
  draw();
  return cell;
}

function taskRow(t, boards, support = false) {
  return h("a", { class: `trow${support ? " support" : ""}`, href: `#/task/${t.issue_number}` },
    watchButton(t.issue_number),
    h("span", { class: "issue" }, `#${t.issue_number}`),
    h("div", { class: "ttitle" },
      h("span", { class: "tname" }, t.title, openInTimeline(t.issue_number, t.url), support ? supportBadge() : null),
      t.tags.length ? h("span", { class: "tags" }, t.tags.map(tagChip)) : null),
    rail(t),
    jiraStatusCell(t),
    h("span", { class: "tdue" }, t.deadline ? niceDate(t.deadline, false) : "–", flagBadge(t.deadline_flag)),
    h("span", { class: "thours" }, hoursText(t)),
    people(t.subscribers),
    h("span", { class: "tact" }, workflowLink(t.issue_number, t.code, boards)));
}

async function showTaskList(refresh) {
  const view = currentView();
  const projects = await getProjects();
  if (!projects.length) {
    put(view, h("p", { class: "note" }, 'No project set up. Add an "id" (the API project id) to a repo in timeline-desk.json.'));
    return;
  }
  const project = projects.find((p) => p.id === listState.project) || projects[0];
  listState.project = project.id;
  const boards = await getBoards();
  await Promise.all([loadWatched(), getWorkflows(refresh)]);
  useJiraBoard(await api("/api/jira/board").catch(() => null));
  const body = h("div", { class: "mytasks" });
  put(view, body);
  const token = ++listToken;
  const outside = new Map(); // issue id -> task fetched by ID that is not in any of my tabs (or an error)
  let otherTabsLoaded = false;

  const draw = (data, baseTabs, support) => {
    const supportIds = new Set(support ? support.groups.flatMap((g) => g.tasks.map((t) => t.issue_number)) : []);
    const tabs = [...baseTabs];
    if (support && !tabs.some((t) => t.name === SUPPORT_TAB)) {
      tabs.push({ name: SUPPORT_TAB, count: support.tabs.find((t) => t.name === SUPPORT_TAB)?.count ?? supportIds.size });
    }
    const all = data.groups.flatMap((g) => g.tasks);
    const tagNames = [...new Set(all.flatMap((t) => t.tags.map((x) => x.name)))].sort();
    const stageNames = [...new Set(all.map(jiraStatus).filter(Boolean))].sort();
    if (listState.tag && !tagNames.includes(listState.tag)) { listState.tag = ""; saveList(); }
    if (listState.stage && !stageNames.includes(listState.stage)) { listState.stage = ""; saveList(); }

    const select = (label, options, key) => {
      const el = h("select", { "aria-label": label }, h("option", { value: "" }, label), options.map((o) => h("option", { value: o }, o)));
      el.value = listState[key];
      el.addEventListener("change", () => { listState[key] = el.value; saveList(); renderList(); });
      return el;
    };
    const search = h("input", { type: "text", placeholder: "Filter tasks or enter an ID…", "aria-label": "Filter tasks or enter an ID", value: listState.q, size: "22" });
    const clearSearch = h("button", {
      type: "button", class: "clear-x", "aria-label": "Clear filter", title: "Clear", hidden: !listState.q,
      onclick: () => { search.value = ""; search.dispatchEvent(new Event("input")); search.focus(); },
    }, "×");
    search.addEventListener("input", () => { listState.q = search.value; clearSearch.hidden = !search.value; saveList(); renderList(); });
    search.addEventListener("keydown", (e) => { if (e.key === "Escape" && search.value) clearSearch.click(); });
    const projectPicker = projects.length > 1
      ? h("select", { "aria-label": "Project", onchange: (e) => { listState.project = Number(e.target.value); listState.tab = null; saveList(); showTaskList(); } },
        projects.map((p) => h("option", { value: p.id, selected: p.id === project.id }, p.name)))
      : null;
    const summary = h("span", { class: "note" });
    // All tasks: this tab's every open task, also those you are not subscribed to (asked from Timeline, not merged from other tabs).
    const allBox = h("input", { type: "checkbox" });
    allBox.checked = listState.all;
    allBox.addEventListener("change", () => { listState.all = allBox.checked; saveList(); load(data.tab); });
    const listEl = h("div", { class: "tlist" });

    const renderList = () => {
      const q = listState.q.trim().toLowerCase();
      const keep = (t) => (!q || `#${t.issue_number} ${t.title} ${t.tags.map((x) => x.name).join(" ")}`.toLowerCase().includes(q))
        && (!listState.tag || t.tags.some((x) => x.name === listState.tag))
        && (!listState.stage || jiraStatus(t) === listState.stage);
      const groups = data.groups.map((g) => ({ name: g.name, tasks: g.tasks.filter(keep) })).filter((g) => g.tasks.length);
      const shown = groups.reduce((n, g) => n + g.tasks.length, 0);
      // A typed filter also searches my other tabs, and an ID that is in none of them is looked up in Timeline.
      const seen = new Set(all.map((t) => t.issue_number));
      const others = [];
      if (q) {
        for (const [key, d] of cache.projectTasks) {
          if (!key.startsWith(`${project.id}|`) || !key.endsWith("|mine") || !d.groups || d.tab === data.tab || d.tab === SUPPORT_TAB) continue;
          for (const g of d.groups) {
            const tasks = g.tasks.filter((t) => !seen.has(t.issue_number) && keep(t));
            tasks.forEach((t) => seen.add(t.issue_number));
            if (tasks.length) others.push({ name: `${d.tab} · ${g.name}`, tasks });
          }
        }
        if (!otherTabsLoaded) {
          otherTabsLoaded = true;
          Promise.all(baseTabs.filter((t) => t.name !== data.tab && t.name !== SUPPORT_TAB)
            .map((t) => getProjectTasks(project, t.name).catch(() => null))).then(() => { if (token === listToken) renderList(); });
        }
      }
      const lookupId = q && !others.length && !shown && /^#?\d{2,}$|\/edit\/\d+/.test(q) ? parseIds(q)[0] : null;
      let outsideRow = null;
      if (lookupId) {
        const got = outside.get(lookupId);
        if (got === undefined) {
          outside.set(lookupId, null);
          api(`/api/task/${encodeURIComponent(lookupId)}`).then((task) => outside.set(lookupId, { task }), (error) => outside.set(lookupId, { error: error.message }))
            .then(() => { if (token === listToken && parseIds(listState.q)[0] === lookupId) renderList(); });
        } else if (got) {
          outsideRow = got.task
            ? h("a", { class: "trow", href: `#/task/${got.task.issue_id}` }, got.task.status === "closed" ? h("span") : watchButton(got.task.issue_id),
              h("span", { class: "issue" }, `#${got.task.issue_id}`),
              h("div", { class: "ttitle" }, h("span", { class: "tname" }, got.task.title, openInTimeline(got.task.issue_id, got.task.url))),
              h("span"), h("span", {}, got.task.status || ""), h("span"), h("span"), h("span"), h("span"))
            : h("p", { class: "note" }, `#${lookupId}: ${got.error}`);
        } else {
          outsideRow = h("p", { class: "note" }, `Looking up #${lookupId} in Timeline…`);
        }
      }
      const late = all.filter((t) => t.deadline_flag === "overdue").length;
      summary.textContent = `${shown} of ${all.length} task${all.length === 1 ? "" : "s"}${listState.all ? " · everyone's" : ""}${late ? ` · ${late} overdue` : ""}`;
      put(listEl,
        shown ? h("div", { class: "trow thead", "aria-hidden": "true" },
          h("span"), h("span"), h("span", {}, "Task"), railKey(), h("span", {}, "Status"), h("span", {}, "Due"), h("span", {}, "Hours"), h("span", {}, "People"), h("span")) : null,
        groups.map((g) => {
          const id = `${data.tab}|${g.name}`;
          const details = h("details", { class: "tgroup", open: !listState.closed.has(id) },
            h("summary", {}, h("span", { class: "gname" }, g.name), h("span", { class: "count" }, g.tasks.length)),
            g.tasks.map((t) => taskRow(t, boards, supportIds.has(t.issue_number))));
          details.addEventListener("toggle", () => {
            if (details.open) listState.closed.delete(id); else listState.closed.add(id);
          });
          return details;
        }),
        others.length ? h("h3", { class: "list-section" }, "In my other tabs") : null,
        others.map((g) => h("details", { class: "tgroup other", open: true },
          h("summary", {}, h("span", { class: "gname" }, g.name), h("span", { class: "count" }, g.tasks.length)),
          g.tasks.map((t) => taskRow(t, boards, supportIds.has(t.issue_number))))),
        outsideRow ? h("h3", { class: "list-section" }, "Not in my list") : null,
        outsideRow,
        shown || others.length || lookupId ? null : h("p", { class: "note" }, "No tasks match."));
    };

    put(body,
      h("div", { class: "list-head" },
        h("div", { class: "list-title" }, h("h2", {}, listState.all ? "All tasks" : "My tasks"),
          sourceIcons(["live"]),
          projectPicker, summary),
        h("nav", { class: "subtabs", "aria-label": "Task tabs" }, tabs.map((t) => h("button", {
          type: "button", class: `subtab${t.name === SUPPORT_TAB ? " support" : ""}`, "aria-current": t.name === data.tab ? "page" : null, onclick: () => load(t.name),
        }, t.name, h("span", { class: "count" }, t.count)))),
        h("div", { class: "list-tools" },
          h("div", { class: "filters" }, h("span", { class: "clearable" }, search, clearSearch), select("All tags", tagNames, "tag"), select("All statuses", stageNames, "stage"),
            h("label", { class: "check", title: "Every open task in this tab, also those you are not subscribed to" }, allBox, " All tasks")))),
      listEl);
    renderList();
  };

  const load = async (tab, force) => {
    const everyone = listState.all;
    put(body, loader(everyone ? "Loading all tasks…" : "Loading your tasks…"));
    let data, base, support;
    try {
      data = await getProjectTasks(project, tab, force, everyone);
      // The project's own tabs, and the support list (its count, and which tasks to highlight).
      base = tab === SUPPORT_TAB ? await getProjectTasks(project, null, force, everyone) : data;
      support = tab === SUPPORT_TAB ? data : await getProjectTasks(project, SUPPORT_TAB, force, everyone).catch(() => null);
    } catch (error) {
      if (token === listToken && everyone === listState.all) put(body, h("p", { class: "error", role: "alert" }, error.message));
      return;
    }
    if (token !== listToken || everyone !== listState.all) return;  // the checkbox changed while this loaded
    listState.tab = data.tab;
    saveList();
    draw(data, base.tabs, support);
  };
  await load(listState.tab, refresh);
}

// ---- task -----------------------------------------------------------------
async function showTask(issue, force) {
  const view = currentView();
  const input = h("input", { type: "text", id: "task-id", value: issue || "", "aria-label": "Issue ID or task URL", placeholder: "Issue ID or task URL", size: "34" });
  const open = () => {
    const id = parseIds(input.value)[0] || input.value.trim();
    if (id) location.hash = `#/task/${id}`;
  };
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") open(); });
  const toolbar = h("div", { class: "toolbar" }, input, h("button", { type: "button", class: "btn", onclick: open }, "Open task"),
    issue ? h("a", { href: "#/task", class: "back" }, "← My tasks") : null);
  if (!issue) {
    await showTaskList(force);
    return;
  }
  put(view, toolbar, loader(`Loading #${issue}…`));
  let task;
  try {
    task = await api(`/api/task/${encodeURIComponent(issue)}`);
  } catch (error) {
    put(view, toolbar, h("p", { class: "error", role: "alert" }, error.message));
    return;
  }
  const status = (await loadStatuses([task.issue_id]).catch(() => [null]))[0];
  await getPlanner().catch(() => null); // for the Timeline link of planner tasks
  const jiraBoard = await api("/api/jira/board").catch(() => null);
  const jiraCard = jiraBoard && jiraBoard.cards.find((c) => String(c.issue_number) === String(task.issue_id));
  if (jiraBoard) useJiraBoard(jiraBoard);  // the shared Jira cell reads these
  const planned = cache.planner && Object.values(cache.planner.periods).flatMap((p) => p.tasks)
    .find((t) => String(t.issue_number) === String(task.issue_id));
  const link = planned && planned.url;
  const flowSlot = h("span", { class: "flow-slot" });  // filled with the Workflows page link below
  const head = h("section", { class: "task-head" },
    h("div", { class: "head-info" },
    h("div", { class: "title-line" },
      h("span", { class: "issue" }, `#${task.issue_id}`),
      // The ↗ sits inside the title so it follows its last word instead of wrapping onto a line of its own.
      h("h2", {}, task.title || "(no title)", openInTimeline(task.issue_id, link || task.url))),
    h("div", { class: "facts" },
      flowSlot,
      jiraBoard ? h("span", { class: "jira-head", title: "Status on your Jira board. The pencil moves the card or adds the task to the board." },
        jiraCard ? null : h("span", { class: "chip" }, "Not on Jira board"),
        jiraStatusCell({ issue_number: task.issue_id })) : null,
      task.creator ? h("span", {}, `Created by ${task.creator}`) : null,
      task.created_date ? h("span", {}, niceDate(task.created_date, false)) : null,
      task.tags.length ? h("span", {}, `Tags: ${task.tags.join(", ")}`) : null,
      link ? h("a", { href: link, target: "_blank", rel: "noopener noreferrer" }, "Open in Timeline ↗") : null)),
    h("div", { class: "head-stages" },
      toolbar,
      railKey(),
      rail(status && !status.error ? status : null)));
  const description = plainText(task.description);
  const copyIcon = () => new DOMParser().parseFromString(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/></svg>',
    "image/svg+xml").documentElement;
  const copyText = async (text) => {
    try { await navigator.clipboard.writeText(text); toast("Copied to clipboard."); }
    catch { toast("Couldn't copy — clipboard not available.", true); }
  };
  const photos = new Map(task.comments.filter((c) => c.photo).map((c) => [c.author, c.photo]));
  const post = (author, date, content, label, text, photo) => h("li", { class: "post" },
    avatar(author, photo),
    h("div", { class: "post-card" },
      h("div", { class: "post-head" },
        h("strong", {}, author || "Unknown"),
        h("button", { type: "button", class: "icon-btn", title: "Copy text", "aria-label": "Copy text", onclick: () => copyText(text || "") }, copyIcon()),
        label ? h("span", { class: "creator" }, label) : null,
        h("small", {}, date || "")),
      content));
  const comments = task.comments.map((c) => post(c.author, c.created_at,
    plainText(c.description) ? richText(c.description) : h("p", { class: "note" }, "(no text)"),
    c.author && c.author === task.creator ? "task creator" : null, plainText(c.description), c.photo));
  const commits = task.commits || [];
  const changes = task.changes || [];
  // Commits and field changes sit between the comments, by time (Timeline's `dd.mm.yyyy HH:MM`); on a tie the
  // comment comes first, then Timeline's own order (event id).
  const stamp = (text) => { const m = /^(\d+)\.(\d+)\.(\d+)\s+(\d+):(\d+)/.exec(text || ""); return m ? Date.UTC(+m[3], +m[2] - 1, +m[1], +m[4], +m[5]) : 0; };
  const conversation = [...comments.map((el, i) => ({ el, at: stamp(task.comments[i].created_at), order: 0 })),
    ...commits.map((c) => ({ el: commitEntry(c, photos.get(c.author)), at: stamp(c.created_at), order: 1, id: c.id })),
    ...changes.map((c) => ({ el: changeEntry(c, c.photo || photos.get(c.author)), at: stamp(c.created_at), order: 1, id: c.id }))]
    .sort((x, y) => x.at - y.at || x.order - y.order || (x.id || 0) - (y.id || 0)).map((x) => x.el);
  const listed = [...cache.projectTasks.values()].flatMap((d) => d.groups.flatMap((g) => g.tasks))
    .find((t) => String(t.issue_number) === String(task.issue_id));
  // The workflow lives on the Workflows page only: the header links there (see flowSlot above).
  const flowCode = (planned && planned.code) || (listed && listed.code) || null;
  getWorkflows().then(() => { if (flowSlot.isConnected) put(flowSlot, workflowNav(task.issue_id, flowCode)); });
  put(view,
    head,
    guardBox(task.issue_id, task.title),
    foldBox("task.commits", "Commits", h("span", { class: "pill" }, commits.length),
      h("div", { class: "fold-body" }, commits.length ? h("ul", { class: "commit-list" }, commits.map(commitRow))
        : h("p", { class: "note" }, "No commits linked to this task."))),
    h("h3", { class: "task-section" }, "Description"),
    h("ol", { class: "comments" }, post(task.creator, task.created_date ? niceDate(task.created_date, false) : "",
      description ? richText(task.description) : h("p", { class: "note" }, "No description."), "task creator", description, photos.get(task.creator))),
    h("h3", { class: "task-section" }, `Conversation (${task.comments.length})`),
    conversation.length ? h("ol", { class: "comments" }, conversation) : h("p", { class: "note" }, "No comments yet."));
  trackGuard();
}

// A box on the Task page that folds away: hidden by default, Show / Hide remembered per browser under `pref`.
function foldBox(pref, title, badge, body) {
  const box = h("details", { class: "wf-fold", open: loadPref(pref, false) }, h("summary", {}, title, badge), body);
  box.addEventListener("toggle", () => savePref(pref, box.open));
  return box;
}

function commitEntry(c, photo) {
  const sha = c.url && (c.url.match(/\/commit\/([0-9a-f]{7,40})/i) || [])[1];
  const code = sha ? h("code", { class: "tl-sha" }, sha.slice(0, 7)) : null;
  const safe = c.url && /^https:\/\//.test(c.url);
  return h("li", { class: "post commit-entry" },
    avatar(c.author, photo),
    h("div", { class: "commit-body" },
      h("div", { class: "commit-title" }, "Commit Added", safe && code ? h("a", { href: c.url, target: "_blank", rel: "noopener noreferrer", title: "Open commit" }, code) : code),
      h("p", {}, plainText(c.message) || "(no message)"),
      h("small", {}, [c.created_at, c.author && `by ${c.author}`].filter(Boolean).join(" "))));
}

// A field change (status, group, tab, deadline, …) between the comments, the way Timeline shows it:
// "Changed Group", the old and new value, when and by whom.
function changeEntry(c, photo) {
  return h("li", { class: "post commit-entry change-entry" },
    avatar(c.author, photo),
    h("div", { class: "commit-body" },
      h("div", { class: "commit-title" }, `Changed ${c.field}`),
      changePills({ kind: c.kind, field_name: c.field, old_value: c.old, new_value: c.new }, false),
      h("small", {}, [c.created_at, c.author && `by ${c.author}`].filter(Boolean).join(" "))));
}

function commitRow(c) {
  const sha = c.url && (c.url.match(/\/commit\/([0-9a-f]{7,40})/i) || [])[1];
  const code = sha ? h("code", { class: "tl-sha" }, sha.slice(0, 7)) : null;
  const safe = c.url && /^https:\/\//.test(c.url);
  return h("li", { class: "commit-row" },
    safe && code ? h("a", { href: c.url, target: "_blank", rel: "noopener noreferrer", title: "Open commit" }, code) : code,
    h("small", { class: "note" }, [c.author, c.created_at].filter(Boolean).join(" · ")),
    h("span", { class: "commit-msg" }, plainText(c.message) || "(no message)"),
    safe ? h("a", { class: "ext", href: c.url, target: "_blank", rel: "noopener noreferrer", title: "Open commit" }, "↗") : null);
}

// ---- task workflow ---------------------------------------------------------
// Four buttons in no fixed order (workflow.py): Init, Estimate, Start / Continue
// working and Close. Each chat button opens Claude in a terminal; the status
// comes from what exists (task docs, the task's branches, the chats), read by
// /api/workflow/<id>, which also says which buttons apply now. The page shows
// exactly those; the server refuses anything else.
const flowRepos = new Map();  // issue → repo names ticked here, sent with the next button

function when(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

function flowPost(issue, path, body) {
  return api(`/api/workflow/${encodeURIComponent(issue)}/${path}`, {
    method: "POST",
    headers: { "X-Timeline-Desk": "1", "Content-Type": "application/json" },
    body: JSON.stringify(body || {}),
  });
}

function rememberFlow(issue, v) {
  if (!cache.workflows) return;  // keep the badges elsewhere in step
  if (v.workflow) cache.workflows.set(issue, { issue, code: v.workflow.code, title: v.title, state: v.workflow.state, status: v.status });
  else cache.workflows.delete(issue);
}

async function loadWorkflow(el, issue, code) {
  const token = el._wfToken = (el._wfToken || 0) + 1;  // per panel
  clearTimeout(el._wfTimer);
  let v;
  try {
    v = await api(`/api/workflow/${encodeURIComponent(issue)}${code ? `?code=${encodeURIComponent(code)}` : ""}`);
  } catch (error) {
    put(el, h("p", { class: "error", role: "alert" }, `Workflow: ${error.message}`));
    return;
  }
  if (token !== el._wfToken || !el.isConnected) return null;
  showWorkflowView(el, v, code || v.code || null);
  return v;
}

// Draws a view and, while one of its chats is open, reads it again every 10 s: the chat line follows Claude's session.
function showWorkflowView(el, v, code) {
  clearTimeout(el._wfTimer);
  renderWorkflow(el, v, code);
  rememberFlow(v.issue, v);
  if (v.chats.some((c) => c.open || c.preparing)) {
    const wait = v.chats.some((c) => c.preparing) ? 3000 : 10000;  // a Desktop handover takes a few seconds
    el._wfTimer = setTimeout(() => { if (el.isConnected) loadWorkflow(el, v.issue, code); }, wait);
  }
}

function factList(rows) {
  return h("dl", { class: "wf-facts" }, rows.filter(([, value]) => value && (!Array.isArray(value) || value.length))
    .flatMap(([label, value]) => [h("dt", {}, label),
      h("dd", {}, Array.isArray(value) ? h("ul", {}, value.map((x) => h("li", {}, x))) : value)]));
}

function agoSeconds(seconds) {
  if (seconds === null || seconds === undefined) return "";
  if (seconds < 10) return "just now";
  if (seconds < 90) return `${seconds} s ago`;
  if (seconds < 5400) return `${Math.round(seconds / 60)} min ago`;
  return `${Math.round(seconds / 3600)} h ago`;
}

// ---- the workflow panel ------------------------------------------------------
// One task's workflow (workflow.py `workflow_view`): a header with the overall
// state and the next step, the flowchart of stations (Init → Estimate →
// Re-estimate, Init / Estimate → work, work → Complete), a row of numbers, and
// below them one activity feed beside the estimate, the working tree, the
// commits, the task docs and the chats. Node states and buttons come from the
// server (`v.flow`, built from the same `actions` every POST is checked
// against); the page only lays them out.
const SVG_NS = "http://www.w3.org/2000/svg";
function svgEl(tag, attrs, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, val] of Object.entries(attrs || {})) if (val !== null && val !== undefined) el.setAttribute(k, val);
  for (const c of children.flat()) if (c) el.append(c);
  return el;
}
const FLOW_ICONS = {
  init: ["M3 7.5A2.5 2.5 0 0 1 5.5 5h3.6l2 2h7.4A2.5 2.5 0 0 1 21 9.5v8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z", "M12 10.5v5.5M9.25 13.25h5.5"],
  estimate: ["M12 21a8 8 0 1 0 0-16 8 8 0 0 0 0 16z", "M12 9v4.2l2.6 1.8", "M9.5 2.5h5"],
  reestimate: ["M19.5 12.5a7.5 7.5 0 1 1-2.3-6", "M19.8 3.8v4.5h-4.5", "M12 9v3.6l2.2 1.5"],
  work: ["M8.5 7.5 4 12l4.5 4.5", "M15.5 7.5 20 12l-4.5 4.5", "M13.4 4.8l-2.8 14.4"],
  end: ["M5.5 21V3.8", "M5.5 4.5h12l-2.4 4.25 2.4 4.25h-12"],
  done: ["M5 12.5l4.2 4.2L19 7"],
  file: ["M7 3h7l5 5v11a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z", "M14 3v5h5"],
  chat: ["M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v9a1.5 1.5 0 0 1-1.5 1.5H9l-5 4z"],
  commit: ["M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z", "M3 12h6M15 12h6"],
  log: ["M9 6h11M9 12h11M9 18h11", "M4.5 6h.01M4.5 12h.01M4.5 18h.01"],
  play: ["M8 5v14l11-7z"],
  folder: ["M3 7.5A2.5 2.5 0 0 1 5.5 5h3.6l2 2h7.4A2.5 2.5 0 0 1 21 9.5v8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z"],
  branch: ["M6 3v12", "M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6z", "M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6z", "M18 9a9 9 0 0 1-9 9"],
};
function wfIcon(name, size = 18) {
  return svgEl("svg", { class: "wf-icon", viewBox: "0 0 24 24", width: size, height: size, fill: "none", stroke: "currentColor",
    "stroke-width": "1.9", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" },
  (FLOW_ICONS[name] || []).map((d) => svgEl("path", { d })));
}

const FLOW_NODES = [
  { key: "init", title: "Init", what: "Creates the task's timeline folder: task.md, analysis.md and progress.md. No branch, no code." },
  { key: "estimate", title: "Estimate", what: "Sizes the work from the docs and the code, and writes estimate.md." },
  { key: "reestimate", title: "Re-estimate", what: "Reads the task again for new requirements and comments, then recalculates estimate.md." },
  { key: "work", title: "Working", what: "Checks out the task's branch and implements the task in one chat. Stops when the code is written: no commit, checks or release." },
  { key: "end", title: "Complete", what: "Ends the workflow. Nothing changes in Timeline; docs, branches and chats stay." },
];
const FLOW_EDGES = [["init", "estimate"], ["init", "work"], ["estimate", "reestimate"], ["estimate", "work"], ["reestimate", "work"], ["work", "end"]];
const FLOW_STATE_TEXT = { done: "Done", running: "Claude working", waiting: "Waiting for you", started: "In progress",
  ready: "Available", locked: "After Estimate", off: "Workflow complete" };
let flowArrowIds = 0;

const hoursOf = (text) => { const m = /([\d.]+)\s*h\b/.exec(text || ""); return m ? parseFloat(m[1]) : null; };

function flowComplete(n) {
  return ["done", "started"].includes(n.state) || (n.key === "reestimate" && Boolean(n.chat));
}

function flowStateText(n) {
  if (n.state === "ready" && n.actions.some((a) => a.primary && !a.blocked)) return "Next step";
  if (n.state === "locked" && n.key === "end") return "Starts with the first button";
  return FLOW_STATE_TEXT[n.state] || n.state;
}

// What one station says under its title, in a line or two.
function stationMeta(n, v) {
  if (n.key === "init") {
    return h("span", { class: "wfs-files" }, n.files.map((f) => h("span", { class: `wfs-file${f.present ? " ok" : ""}`, title: f.present ? `${f.name} · ${when(f.modified)}` : `${f.name}: not yet` },
      f.present ? "✓ " : "", f.name.replace(".md", ""))));
  }
  if (n.key === "estimate") {
    const e = v.estimate;
    if (!e) return h("span", {}, "estimate.md not yet");
    return h("span", {}, h("strong", {}, e.total || "estimate.md"), e.ai ? ` · AI ${e.ai.split("(")[0].trim()}` : "");
  }
  if (n.key === "reestimate") {
    if (n.state === "locked") return h("span", {}, "Once estimate.md exists");
    return h("span", {}, n.chat ? `Last ${when(n.chat.started_at)}` : "For new requirements");
  }
  if (n.key === "work") {
    const facts = v.code_facts.filter((f) => f.branch);
    if (!facts.length) return h("span", {}, `New ${v.issue}-… branch`);
    const read = facts.filter((f) => f.dirty !== null && f.dirty !== undefined);
    const ahead = facts.reduce((sum, f) => sum + (f.ahead || 0), 0);
    return h("span", {}, [read.length ? plural(read.reduce((sum, f) => sum + f.dirty, 0), "change") : "not checked out", plural(ahead, "commit")].join(" · "));
  }
  if (n.key === "end") {
    const w = v.workflow;
    return h("span", {}, w && w.closed_at ? `Completed ${when(w.closed_at)}` : "Ends the workflow");
  }
  return null;
}

function station(el, v, code, spec) {
  const n = v.flow[spec.key];
  const next = n.state === "ready" && n.actions.some((a) => a.primary && !a.blocked);
  const buttons = n.actions.map((a) => {
    const button = h("button", {
      type: "button",
      class: `btn small${a.primary ? "" : " ghost"}`,
      title: a.blocked || a.help,
      disabled: a.blocked ? true : null,
    }, a.label);
    button.addEventListener("click", async () => {
      button.disabled = true;
      await act(el, v, code, a);
      button.disabled = false;
    });
    return button;
  });
  return h("div", { class: `wfs ${n.state}${next ? " next" : ""}`, "data-node": spec.key, style: `grid-area: ${spec.key}`, title: spec.what },
    h("div", { class: "wfs-dot" }, wfIcon(n.state === "done" ? "done" : spec.key, 18),
      ["running", "waiting"].includes(n.state) ? h("span", { class: "wfs-halo", "aria-hidden": "true" }) : null),
    h("div", { class: "wfs-head" },
      h("div", { class: "wfs-title" }, spec.title),
      h("div", { class: "wfs-state" }, flowStateText(n))),
    h("div", { class: "wfs-meta" }, stationMeta(n, v)),
    stationChat(n.chat),
    buttons.length ? h("div", { class: "wfs-actions" }, buttons) : null);
}

// Where a chat is now: the app that has it open, else where the desk opened it.
const inDesktop = (c) => c.held_by === "desktop" || (c.app === "desktop" && c.held_by !== "terminal");

// A step's chat in one line: being prepared for or active in Claude Desktop, open in a terminal, or a failed handover.
function stationChat(c) {
  if (!c) return null;
  if (c.preparing) return h("div", { class: "wfs-chat" }, h("span", { class: "wf-live-dot", "aria-hidden": "true" }), "Opening in Claude Desktop…");
  if (c.error) return h("div", { class: "wfs-chat bad", title: c.error }, "Handover to Desktop failed");
  if (!c.open) return null;
  return h("div", { class: "wfs-chat" }, h("span", { class: "wf-live-dot", "aria-hidden": "true" }),
    inDesktop(c) ? (c.held_by === "desktop" ? "Open in Claude Desktop" : "Active in Claude Desktop") : "Open in a terminal");
}

// The lines between the steps, as in a CI pipeline graph: out of a box's right side, through the gap after its
// column (turning with rounded corners), into the next box's left side. Drawn in an SVG behind the boxes, again
// whenever the size changes; under 900 px the boxes stack and the SVG is hidden.
function drawFlowEdges(box, v) {
  const svg = box.querySelector("svg.wf-edges");
  const grid = box.querySelector(".wf-stations");
  if (!svg || !grid || !box.isConnected) return;
  const stacked = box.clientWidth < 900;
  box.classList.toggle("stacked", stacked);
  while (svg.lastChild && svg.lastChild.nodeName !== "defs") svg.lastChild.remove();
  if (stacked) return;
  const origin = box.getBoundingClientRect();
  svg.setAttribute("width", box.clientWidth);
  svg.setAttribute("height", box.clientHeight);
  const gap = parseFloat(getComputedStyle(grid).columnGap) || 40;
  const rect = (key) => {
    const r = box.querySelector(`[data-node="${key}"]`).getBoundingClientRect();
    return { l: r.left - origin.left, r: r.right - origin.left, y: r.top - origin.top + r.height / 2 };
  };
  const edges = FLOW_EDGES.map(([from, to]) => {
    const s = rect(from), t = rect(to);
    const x0 = s.r, x3 = t.l - 7, sy = s.y, ty = t.y;
    let d;
    if (Math.abs(ty - sy) < 2) d = `M ${x0} ${sy} L ${x3} ${ty}`;
    else {
      const xm = x0 + gap / 2, dir = ty > sy ? 1 : -1, rr = Math.min(12, Math.abs(ty - sy) / 2, gap / 2 - 2);
      d = `M ${x0} ${sy} L ${xm - rr} ${sy} Q ${xm} ${sy} ${xm} ${sy + dir * rr} L ${xm} ${ty - dir * rr} Q ${xm} ${ty} ${xm + rr} ${ty} L ${x3} ${ty}`;
    }
    const a = v.flow[from], b = v.flow[to];
    const cls = flowComplete(a) && flowComplete(b) ? "done"
      : flowComplete(a) && ["ready", "running", "waiting"].includes(b.state) ? "next" : "idle";
    return { d, cls, x0, sy };
  });
  // Idle lines first, so a done or next line that shares a stretch is drawn on top of it.
  const rank = { idle: 0, next: 1, done: 2 };
  for (const e of edges.sort((a, b) => rank[a.cls] - rank[b.cls])) {
    svg.append(svgEl("path", { d: e.d, class: `edge ${e.cls}`, "marker-end": `url(#${svg.dataset.arrows}-${e.cls})` }));
    svg.append(svgEl("circle", { cx: e.x0, cy: e.sy, r: 3.5, class: `port ${e.cls}` }));
  }
}

function flowChart(el, v, code) {
  const id = `wf-arrow-${++flowArrowIds}`;
  const svg = svgEl("svg", { class: "wf-edges", "aria-hidden": "true" },
    svgEl("defs", {}, ["done", "next", "idle"].map((cls) => svgEl("marker", { id: `${id}-${cls}`, viewBox: "0 0 10 10", refX: "4", refY: "5",
      markerWidth: "7", markerHeight: "7", orient: "auto-start-reverse" }, svgEl("path", { d: "M 0 1 L 9 5 L 0 9 z", class: `tip ${cls}` })))));
  svg.dataset.arrows = id;
  const box = h("div", { class: "wf-flow" }, svg,
    h("div", { class: "wf-stations" },
      h("div", { class: "wf-lane", style: "grid-area: lane" }, h("strong", {}, "Estimation"), h("span", {}, "optional · before or during the work")),
      h("div", { class: "wf-trunk-label", style: "grid-area: trunk" }, "or straight to work"),
      FLOW_NODES.map((spec) => station(el, v, code, spec))));
  if (el._wfResize) el._wfResize.disconnect();
  el._wfResize = new ResizeObserver(() => {
    drawFlowEdges(box, v);
    const panel = el.querySelector(".wfp");
    if (panel) panel.classList.toggle("narrow", panel.clientWidth < 980);
  });
  el._wfResize.observe(box);
  requestAnimationFrame(() => drawFlowEdges(box, v));
  return box;
}

// ---- the header: how far it is, what's happening, and the next step ----------------
function progressRing(v) {
  const f = v.flow;
  if (v.workflow && v.workflow.state === "closed") {
    return h("div", { class: "wf-ring complete", title: "The workflow is complete" },
      h("div", { class: "wf-ring-in" }, wfIcon("done", 26), h("small", {}, "complete")));
  }
  const parts = [f.init, f.estimate.state === "done" || f.reestimate.chat ? { state: "done" } : f.estimate, f.work, f.end];
  const color = (n) => (n.state === "done" ? "var(--done)" : n.state === "started" || n.state === "running" ? "var(--progress)"
    : n.state === "waiting" ? "var(--accent)" : "var(--line)");
  const stops = parts.map((n, i) => `${color(n)} ${i * 25 + 1.5}% ${i * 25 + 23.5}%, transparent ${i * 25 + 23.5}% ${(i + 1) * 25 + 1.5}%`).join(", ");
  const done = parts.filter((n) => n.state === "done").length + parts.filter((n) => n.state === "started").length * 0.5;
  return h("div", { class: "wf-ring", style: `background: conic-gradient(from -90deg, ${stops})`, title: "Init · Estimate · Working · Complete" },
    h("div", { class: "wf-ring-in" }, h("strong", {}, `${Math.round((done / 4) * 100)}%`), h("small", {}, "done")));
}

function nextAction(v) {
  const usable = v.actions.filter((a) => !a.blocked && !["work_new", "close"].includes(a.kind));
  return usable.find((a) => a.primary) || usable.find((a) => a.kind === "work") || usable[0] || null;
}

function heroLine(v) {
  const preparing = v.chats.find((c) => c.preparing);
  if (preparing) {
    return h("p", { class: "wf-hero-line live" }, h("span", { class: "wf-live-dot", "aria-hidden": "true" }),
      h("strong", {}, `Sending ${preparing.title} to the task's chat`), " — it opens in Claude Desktop in a few seconds. Say go there to start.");
  }
  const failed = v.chats.find((c) => c.error);
  if (failed) return h("p", { class: "wf-hero-line warn" }, `The task's chat couldn't be handed to Claude Desktop (${failed.title}): ${failed.error}`);
  const open = v.history.find((c) => c.open && c.activity);
  if (open) {
    const a = open.activity;
    return h("p", { class: `wf-hero-line live ${a.state}` }, h("span", { class: "wf-live-dot", "aria-hidden": "true" }),
      h("strong", {}, `${open.title} chat${inDesktop(open) ? " in Claude Desktop" : ""} · ${a.label}`),
      a.detail ? ` — ${inDesktop(open) ? a.detail.replace("in the terminal", "in Claude Desktop") : a.detail}` : "",
      a.idle !== null && a.idle !== undefined ? h("small", {}, ` · ${agoSeconds(a.idle)}`) : null);
  }
  const next = nextAction(v);
  const blocked = v.actions.find((a) => a.blocked && a.blocked !== OPEN_CHAT_TEXT);
  if (blocked) return h("p", { class: "wf-hero-line warn" }, blocked.blocked);
  return h("p", { class: "wf-hero-line" }, v.workflow && v.workflow.state === "closed" ? "This workflow is complete. Reopen it to carry on."
    : next ? [`Next: `, h("strong", {}, next.label), ` — ${next.help}`] : "Nothing to do here right now.");
}
const OPEN_CHAT_TEXT = "This chat is still open in a terminal: carry on there, or close that terminal first.";

// Which repos the task's code is in: toggles, saved with the next button. Only shown when there is a choice.
function repoToggles(issue, v) {
  const available = v.repos.available;
  const ticked = new Set(flowRepos.get(issue) || v.repos.chosen);
  if (available.length < 2) return h("div", { class: "wf-repo-toggles" }, available.map((n) => h("span", { class: "wf-repo-toggle on static" }, n)));
  return h("div", { class: "wf-repo-toggles", role: "group", "aria-label": "The task's code is in" },
    available.map((name) => {
      const b = h("button", { type: "button", class: `wf-repo-toggle${ticked.has(name) ? " on" : ""}`, "aria-pressed": ticked.has(name) ? "true" : "false",
        title: v.repos.saved ? "Saved with the next button you press" : "Suggested; saved with the first button you press" },
      wfIcon("branch", 13), name, name === v.repos.home ? h("small", {}, "docs") : null);
      b.addEventListener("click", () => {
        if (ticked.has(name)) ticked.delete(name); else ticked.add(name);
        b.classList.toggle("on", ticked.has(name));
        b.setAttribute("aria-pressed", ticked.has(name) ? "true" : "false");
        flowRepos.set(issue, available.filter((n) => ticked.has(n)));
      });
      return b;
    }));
}

function hero(el, v, code) {
  const w = v.workflow;
  const next = nextAction(v);
  let cta = null;
  if (next) {
    cta = h("button", { type: "button", class: "btn wf-cta", title: next.help }, wfIcon(next.kind === "reopen" ? "play" : CTA_ICON[next.kind] || "play", 16), next.label);
    cta.addEventListener("click", async () => { cta.disabled = true; await act(el, v, code, next); cta.disabled = false; });
  }
  return h("header", { class: "wf-hero" },
    progressRing(v),
    h("div", { class: "wf-hero-main" },
      h("div", { class: "wf-hero-top" },
        h("h3", {}, v.status.label),
        h("span", { class: "note" }, w ? `started ${when(w.started_at)} · ${ago(w.started_at)}` : "No workflow yet: the first button starts it"),
        h("span", { class: "wf-app-badge", title: "Set \"chats\" in timeline-desk.json: desktop or terminal" },
          v.chats_in === "desktop" ? "chats open in Claude Desktop" : "chats open in a terminal")),
      heroLine(v),
      repoToggles(v.issue, v)),
    cta ? h("div", { class: "wf-hero-cta" }, cta, h("small", {}, "next step")) : null);
}
const CTA_ICON = { init: "init", estimate: "estimate", reestimate: "reestimate", work: "work", work_new: "work", close: "end" };

// ---- numbers ---------------------------------------------------------------------
function kpis(v) {
  const e = v.estimate;
  const branchFacts = v.code_facts.filter((f) => f.branch);
  const read = branchFacts.filter((f) => f.dirty !== null && f.dirty !== undefined);  // checked out: its working tree is on disk
  const dirty = read.reduce((sum, f) => sum + f.dirty, 0);
  const ahead = branchFacts.reduce((sum, f) => sum + (f.ahead || 0), 0);
  const p = v.progress;
  const open = v.history.filter((c) => c.open).length;
  const w = v.workflow;
  const days = w ? Math.max(0, Math.round((Date.now() - new Date(w.started_at).getTime()) / 86400000)) : null;
  const latest = [...v.history.map((c) => c.last_opened_at), ...v.docs.map((d) => d.modified),
    ...v.code_facts.flatMap((f) => f.commits.map((c) => c.at))].filter(Boolean).sort().pop();
  const tile = (kind, label, value, sub) => h("div", { class: `wf-kpi ${kind}` },
    h("span", { class: "wf-kpi-label" }, label), h("strong", {}, value), h("small", {}, sub));
  return h("div", { class: "wf-kpis" },
    tile("estimate", "Estimate", e && hoursOf(e.total) !== null ? `${hoursOf(e.total)}h` : "–",
      e ? (e.ai ? `AI-assisted ${hoursOf(e.ai) !== null ? `${hoursOf(e.ai)}h` : e.ai}` : "manual") : "not estimated"),
    tile("changes", "Uncommitted", read.length ? String(dirty) : "–",
      read.length ? `files in ${plural(read.length, "repo")}` : branchFacts.length ? "branch not checked out" : "no task branch"),
    tile("commits", "Commits", branchFacts.length ? String(ahead) : "–", branchFacts.length ? `not on ${branchFacts.map((f) => f.base).join(" / ")}` : "no task branch"),
    tile("progress", "Progress log", p ? String(p.count) : "–", p && p.rows[0] ? `last ${p.rows[0].date}` : "no progress.md"),
    tile("chats", "Chats", String(v.history.length), open ? `${open} open now` : "none open"),
    tile("age", "Age", days === null ? "–" : `${days}d`, latest ? `last activity ${ago(latest)}` : "no activity yet"));
}

// ---- activity: everything that happened, newest first --------------------------------
function workflowEvents(v) {
  const ev = [];
  const w = v.workflow;
  if (w) ev.push({ at: w.started_at, kind: "flow", icon: "play", text: "Workflow started", sub: (w.repos || []).join(" + ") });
  if (w && w.closed_at) ev.push({ at: w.closed_at, kind: "flow", icon: "end", text: "Workflow completed" });
  for (const c of v.history) {
    const where = `${c.app === "desktop" ? "Claude Desktop" : "terminal"} · session ${c.session_id.slice(0, 8)}`;
    (c.steps || []).forEach((st, i) => {
      ev.push({ at: st.at, kind: "chat", icon: "chat", text: i === 0 ? `Task chat started with ${st.title}` : `${st.title} sent to the task chat`, sub: where });
      if (st.opened && st.opened !== st.at) ev.push({ at: st.opened, kind: "chat", icon: "chat", text: `Task chat reopened for ${st.title}`, sub: where });
    });
  }
  for (const d of v.docs) ev.push({ at: d.modified, kind: "doc", icon: "file", text: `${d.name} saved`, sub: d.repo, doc: d });
  for (const f of v.code_facts) for (const c of f.commits) ev.push({ at: c.at, kind: "commit", icon: "commit", text: c.subject, sub: `${f.repo} · ${c.sha} · ${c.author}` });
  if (v.progress) for (const r of v.progress.rows) {
    if (/^\d{4}-\d\d-\d\d$/.test(r.date)) ev.push({ at: `${r.date}T12:00:00`, dateOnly: true, kind: "log", icon: "log", text: `#${r.n} ${r.what}`, sub: [r.phase, r.files].filter(Boolean).join(" · ") });
  }
  return ev.filter((e) => e.at && !Number.isNaN(new Date(e.at).getTime()))
    .sort((a, b) => new Date(b.at) - new Date(a.at));
}

function dayLabel(iso) {
  const d = new Date(iso), today = new Date();
  const key = (x) => x.toDateString();
  if (key(d) === key(today)) return "Today";
  if (key(d) === key(new Date(today.getTime() - 86400000))) return "Yesterday";
  return d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: d.getFullYear() === today.getFullYear() ? undefined : "numeric" });
}

function activityFeed(issue, v) {
  const events = workflowEvents(v);
  const list = h("div", { class: "wf-feed-list" });
  let limit = 18;
  const draw = () => {
    const shown = events.slice(0, limit);
    const groups = [];
    for (const e of shown) {
      const label = dayLabel(e.at);
      if (!groups.length || groups[groups.length - 1].label !== label) groups.push({ label, items: [] });
      groups[groups.length - 1].items.push(e);
    }
    put(list, groups.map((g) => h("section", { class: "wf-day" },
      h("h5", {}, g.label),
      h("ol", {}, g.items.map((e) => h("li", { class: `wf-ev ${e.kind}` },
        h("span", { class: "wf-ev-dot" }, wfIcon(e.icon, 13)),
        h("div", { class: "wf-ev-body" },
          e.doc ? h("button", { type: "button", class: "linkish wf-ev-text", onclick: () => openDoc(issue, e.doc) }, e.text) : h("div", { class: "wf-ev-text", title: e.text }, e.text),
          e.sub ? h("small", { class: "wf-ev-sub", title: e.sub }, e.sub) : null),
        h("time", { datetime: e.at, title: niceTime(e.at) }, e.dateOnly ? "" : new Date(e.at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }))))))),
    events.length > limit ? h("button", { type: "button", class: "btn ghost small wf-more-btn", onclick: () => { limit += 30; draw(); } },
      `Show ${Math.min(30, events.length - limit)} more`) : null);
  };
  draw();
  return h("section", { class: "wf-feed" },
    h("div", { class: "wf-sec-head" }, h("h4", {}, "Activity"), h("small", {}, events.length ? `${plural(events.length, "event")} · docs, chats, commits, progress` : "")),
    events.length ? list : h("p", { class: "wf-empty" }, "Nothing has happened yet. Init starts the task's timeline folder."));
}

// ---- the side column ----------------------------------------------------------------
function sideSection(title, sub, ...body) {
  return h("section", { class: "wf-side-sec" }, h("div", { class: "wf-sec-head" }, h("h4", {}, title), sub ? h("small", {}, sub) : null), ...body);
}

function estimateSection(v) {
  const e = v.estimate;
  if (!e) return sideSection("Estimate", null, h("p", { class: "wf-empty" }, "No estimate yet. Estimate writes estimate.md with the points and hours."));
  const hours = e.points.map((p) => parseFloat(p.hours) || 0);
  const max = Math.max(1, ...hours);
  const manual = hoursOf(e.manual) ?? hoursOf(e.total);
  const ai = hoursOf(e.ai);
  const top = Math.max(manual || 0, ai || 0, 1);
  return sideSection("Estimate", `estimate.md · ${when(e.modified)}`,
    e.points.length ? h("ul", { class: "wf-bars" }, e.points.map((p, i) => h("li", {},
      h("span", { class: "wf-bar-label", title: p.text }, p.text),
      h("span", { class: "wf-bar-track" }, h("span", { class: "wf-bar-fill", style: `width: ${Math.max(3, (hours[i] / max) * 100)}%` })),
      h("span", { class: "wf-bar-value" }, `${p.hours}h`)))) : null,
    manual !== null || ai !== null ? h("div", { class: "wf-compare" },
      manual !== null ? h("div", { class: "wf-compare-row manual" }, h("span", {}, "Manual"),
        h("span", { class: "wf-bar-track" }, h("span", { class: "wf-bar-fill", style: `width: ${(manual / top) * 100}%` })), h("strong", {}, `${manual}h`)) : null,
      ai !== null ? h("div", { class: "wf-compare-row ai" }, h("span", {}, "AI-assisted"),
        h("span", { class: "wf-bar-track" }, h("span", { class: "wf-bar-fill", style: `width: ${(ai / top) * 100}%` })), h("strong", {}, `${ai}h`)) : null) : null,
    e.buffers ? h("p", { class: "wf-fine" }, `With risk buffers: ${e.buffers}`) : null,
    e.previous ? h("p", { class: "wf-fine" }, e.previous) : null);
}

// Where the task's code is: its branch and the workspace it runs in (timeline-desk.json "workspace"), per repo.
const shortPath = (path) => String(path || "").replace(/^\/home\/[^/]+/, "~");

function workspaceSection(v) {
  const facts = v.code_facts.filter((f) => f.branch || v.repos.chosen.includes(f.repo));
  return sideSection("Workspace", null, h("dl", { class: "wf-ws" }, facts.flatMap((f) => {
    const worktree = f.workspace === "worktree";
    const folder = worktree ? (f.checked_out && f.checked_out !== f.path ? f.checked_out : null) : f.path;
    const where = h("span", { class: "wf-ws-space", title: folder || "" },
      worktree ? "Own worktree" : "Shared main checkout", folder ? ` · ${shortPath(folder)}` : "");
    let body;
    if (f.error) body = [where, h("span", { class: "warn-text" }, f.error)];
    else if (!f.branch) {
      body = [h("span", { class: "note" }, "No branch yet"), where,
        h("span", { class: "wf-ws-hint" }, `Start working creates ${v.issue}-… from ${f.base}.`)];
    } else {
      const active = Boolean(f.checked_out);
      body = [h("span", { class: "wf-ws-line" }, h("span", { class: "wf-branch" }, wfIcon("branch", 12), f.branch),
        h("span", { class: `wf-ws-state ${active ? "on" : ""}` }, active ? "Active here" : "Not active")),
      where,
      active ? null : h("span", { class: "wf-ws-hint" }, worktree ? "Continue working opens its worktree." : "Continue working switches the checkout to this branch.")];
    }
    return [h("dt", {}, f.repo), h("dd", {}, body)];
  })));
}

// The task's commits per project: each repo has its own branch, base and history, so each gets its own group.
function commitsSection(v) {
  const facts = v.code_facts.filter((f) => f.branch);
  if (!facts.length) return null;
  const total = facts.reduce((sum, f) => sum + (f.ahead || 0), 0);
  return sideSection("Commits", `${plural(total, "commit")} across ${plural(facts.length, "project")}`, facts.map((f) => {
    const head = h("div", { class: "wf-commit-head" },
      h("strong", {}, f.repo),
      h("span", { class: "wf-branch" }, wfIcon("branch", 12), f.branch),
      h("span", { class: "wf-commit-count" }, f.ahead === null ? "not compared" : `${plural(f.ahead, "commit")} not on ${f.base}`));
    let body;
    if (f.ahead === null) body = h("p", { class: "wf-fine" }, `Couldn't compare the branch with origin/${f.base}.`);
    else if (!f.ahead) body = h("p", { class: "wf-fine" }, `No commits of its own yet: the branch still matches origin/${f.base}.`);
    else {
      body = [h("ol", {}, f.commits.map((c) => h("li", {},
        h("span", { class: "wf-graph-dot", "aria-hidden": "true" }),
        h("div", {}, h("div", { class: "wf-graph-subject", title: c.subject }, c.subject),
          h("small", { title: niceTime(c.at) }, h("code", { class: "tl-sha" }, c.sha), ` ${c.author} · ${when(c.at)} · ${ago(c.at)}`))))),
      f.ahead > f.commits.length ? h("p", { class: "wf-fine" }, `… and ${f.ahead - f.commits.length} older`) : null];
    }
    return h("div", { class: "wf-graph" }, head, body);
  }));
}

function docsSection(issue, v) {
  return sideSection("Task docs", `timeline/${issue}/`,
    v.docs.length ? h("div", { class: "wf-doc-tiles" }, v.docs.map((d) => h("button", { type: "button", class: "wf-doc-tile", onclick: () => openDoc(issue, d), title: `Open ${d.name}` },
      wfIcon("file", 18),
      h("span", { class: "wf-doc-name" }, d.name),
      h("small", {}, `${Math.max(1, Math.round(d.size / 1024))} KB · ${ago(d.modified)}`),
      d.repo !== v.repos.home ? h("small", { class: "wf-doc-repo" }, d.repo) : null)))
      : h("p", { class: "wf-empty" }, `None yet. Init writes them in ${v.repos.home || "the task's repo"}.`));
}

function chatsSection(v) {
  if (!v.history.length) return null;
  const copy = (c) => {
    const b = h("button", { type: "button", class: "btn ghost small", title: `Copy the command that opens this chat in Claude Desktop:\n${c.command}` }, "Copy command");
    b.addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(c.command); toast("Copied. Run it in a terminal to open the chat in Claude Desktop."); }
      catch { toast("Couldn't copy — clipboard not available.", true); }
    });
    return b;
  };
  return sideSection("Chats", v.history.length === 1 ? "one chat holds every step" : `${plural(v.history.length, "chat")}; steps go into the newest`, h("ul", { class: "wf-chat-list" }, v.history.map((c) => h("li", { class: c.open || c.preparing ? "open" : c.error ? "bad" : "" },
    h("span", { class: "wf-chat-dot", "aria-hidden": "true" }),
    h("div", {},
      h("div", {}, h("strong", {}, "Task chat"), h("span", { class: `wf-app-tag ${inDesktop(c) ? "desktop" : "terminal"}` }, inDesktop(c) ? "Desktop" : "Terminal"),
        c.preparing ? h("span", { class: "wf-chat-live" }, "preparing") : c.open ? h("span", { class: "wf-chat-live" }, c.activity ? c.activity.label : "open") : null),
      h("small", {}, `started ${when(c.started_at)}${c.last_opened_at !== c.started_at ? ` · reopened ${when(c.last_opened_at)}` : ""}`),
      c.steps && c.steps.length ? h("span", { class: "wf-chat-steps" }, c.steps.map((st) => h("span", { title: `sent ${when(st.at)}` }, st.title))) : null,
      c.error ? h("small", { class: "wf-chat-error" }, c.error) : null,
      h("code", { class: "wf-chat-id", title: c.resumable ? "Session id" : "Session id (no session log on this computer yet)" }, c.session_id)),
    c.resumable ? copy(c) : null))));
}

// The task's chat is open in Claude Desktop, so the desk can't add the step itself: the chat comes to the front, and
// this gives you the step's message to paste there.
function pasteDialog(issue, label, text) {
  const dialog = h("dialog", { class: "tl-dialog wf-doc-dialog", "aria-label": `Paste ${label}` });
  const copy = h("button", { type: "button", class: "btn" }, "Copy message");
  const doCopy = async () => {
    try { await navigator.clipboard.writeText(text); copy.textContent = "Copied"; toast("Copied. Paste it into the task's chat in Claude Desktop and send it."); }
    catch { toast("Couldn't copy — select the text and copy it by hand.", true); }
  };
  copy.addEventListener("click", doCopy);
  dialog.append(
    h("header", {}, h("div", {}, h("h2", {}, `${label}: paste this into the chat`),
      h("small", { class: "note" }, `#${issue}'s chat is open in Claude Desktop, so the desk can't add the step itself. The chat is coming to the front: paste this message there and send it.`)),
      h("div", { class: "wf-doc-tools" }, copy, h("button", { type: "button", class: "tl-dialog-x", "aria-label": "Close", onclick: () => dialog.close() }, "×"))),
    h("div", { class: "wf-doc-body" }, h("pre", { class: "md-code wf-paste" }, text)));
  dialog.addEventListener("click", (ev) => { if (ev.target === dialog) dialog.close(); });
  const scrollWas = document.body.style.overflow;
  dialog.addEventListener("close", () => { document.body.style.overflow = scrollWas; dialog.remove(); });
  document.body.append(dialog);
  document.body.style.overflow = "hidden";
  dialog.showModal();
  doCopy();  // usually allowed right after the click; the button is there when it isn't
}

// A task doc in a reading dialog.
async function openDoc(issue, d) {
  const body = h("div", { class: "wf-doc-body" }, h("p", { class: "note" }, `Loading ${d.name}…`));
  const dialog = h("dialog", { class: "tl-dialog wf-doc-dialog", "aria-label": d.name });
  const copy = h("button", { type: "button", class: "btn ghost small", disabled: true }, "Copy");
  dialog.append(h("header", {}, h("div", {}, h("h2", {}, d.name), h("small", { class: "note" }, `${d.repo} · timeline/${issue}/ · changed ${when(d.modified)}`)),
    h("div", { class: "wf-doc-tools" }, copy, h("button", { type: "button", class: "tl-dialog-x", "aria-label": "Close", onclick: () => dialog.close() }, "×"))), body);
  dialog.addEventListener("click", (ev) => { if (ev.target === dialog) dialog.close(); });
  const scrollWas = document.body.style.overflow;
  dialog.addEventListener("close", () => { document.body.style.overflow = scrollWas; dialog.remove(); });
  document.body.append(dialog);
  document.body.style.overflow = "hidden";
  dialog.showModal();
  try {
    const doc = await api(`/api/workflow/${encodeURIComponent(issue)}/doc/${encodeURIComponent(d.name)}?repo=${encodeURIComponent(d.repo)}`);
    copy.disabled = false;
    copy.addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(doc.text); toast(`Copied ${doc.name}.`); }
      catch { toast("Couldn't copy — clipboard not available.", true); }
    });
    put(body, /\.md$/.test(doc.name) ? markdown(doc.text) : h("pre", { class: "md-code" }, doc.text));
  } catch (error) {
    put(body, h("p", { class: "error" }, error.message));
  }
}

async function act(el, v, code, action) {
  const issue = v.issue;
  const repos = flowRepos.get(issue) || v.repos.chosen;
  if (["init", "estimate", "reestimate", "work", "work_new"].includes(action.kind) && !repos.length) { toast("Pick at least one repo.", true); return; }
  if ((action.kind === "work" && !action.resume) || action.kind === "work_new") {
    const facts = v.code_facts.filter((f) => repos.includes(f.repo));
    const where = facts.map((f) => `${f.repo}: ${f.branch ? `branch ${f.branch}` : `a new ${issue}-… branch from origin/${f.base}`}`
      + (f.workspace === "worktree" ? " in its own worktree" : " in the main checkout")).join("; ");
    if (!await confirmDialog({ title: `${action.label} on #${issue}?`, ok: action.label,
      text: `${where}. Claude opens in ${v.chats_in === "desktop" ? "Claude Desktop (after a short briefing turn: say go there)" : "a terminal"}, implements the task and waits there: it doesn't commit, run checks or release.` })) return;
  } else if (action.kind === "close") {
    if (!await confirmDialog({ title: `Complete the workflow of #${issue}?`, text: action.help, ok: "Complete workflow" })) return;
  }
  try {
    const r = await flowPost(issue, "action", { kind: action.kind, repos, code });
    flowRepos.delete(issue);
    document.dispatchEvent(new CustomEvent("workflow-changed", { detail: issue }));  // the Workflows list redraws at once
    const done = r.done || {};
    if (done.paste) pasteDialog(issue, action.label, done.paste);
    else if (done.session_id) {
      const step = action.label.replace(/^Continue /, "");
      const text = done.app === "desktop"
        ? { new: "Preparing the task's chat: it opens in Claude Desktop with the task's header in a few seconds. Say go there.",
          add: `Adding ${step} to the task's chat: it opens in Claude Desktop in a few seconds. Say go there.`,
          resume: done.focused ? "The task's chat is already open in Claude Desktop: bringing it to the front." : "Opening the task's chat in Claude Desktop…" }[done.mode]
        : { new: "Claude opened in a terminal.", add: `The task's chat reopened in a terminal with ${step} as its next message.`,
          resume: "The task's chat reopened in a terminal." }[done.mode];
      toast(`${text}${done.note ? ` ${done.note}` : ""}`, Boolean(done.note));
    }
    if (el.isConnected) showWorkflowView(el, r, code || r.code || null);
  } catch (error) {
    toast(error.message, true);
    await loadWorkflow(el, issue, code);
  }
}

function renderWorkflow(el, v, code) {
  if (!v.configured) {
    put(el, h("div", { class: "wf-head" }, h("h3", {}, "Workflow")),
      h("p", { class: "note" }, "No code repos in timeline-desk.json yet, so the desk has nowhere to open Claude. Add the task's repo there (see timeline-desk.example.json)."));
    return;
  }
  const panel = h("div", { class: "wfp" },
    hero(el, v, code),
    v.timeline_error ? h("p", { class: "warn-text" }, `Couldn't read the task from Timeline: ${v.timeline_error}`) : null,
    flowChart(el, v, code),
    kpis(v),
    h("div", { class: "wf-body" },
      activityFeed(v.issue, v),
      h("aside", { class: "wf-side" }, estimateSection(v), workspaceSection(v), commitsSection(v), docsSection(v.issue, v), chatsSection(v))));
  put(el, panel);
  requestAnimationFrame(() => panel.classList.toggle("narrow", panel.clientWidth < 980));
}

// ---- workflows overview -----------------------------------------------------
// Every task workflow, grouped by what it needs: you, Claude, nothing yet, or completed.
const FLOW_GROUPS = [
  { key: "you", label: "Waiting for you", codes: ["needs_you"] },
  { key: "running", label: "Claude working", codes: ["running"] },
  { key: "open", label: "Open", codes: ["in_progress", "estimated", "initialized", "not_started"] },
  { key: "closed", label: "Completed", codes: ["closed"] },
];

let flowListTimer = null;

// The flowchart in one line, for the list: a small track with a dot per step.
function flowSteps(w) {
  const s = w.steps || {};
  const steps = [["init", "Init"], ["estimate", "Estimate"], ["work", "Working"], ["end", "Complete"]];
  const current = steps.find(([k]) => !s[k]);
  return h("span", { class: "wfl-track", title: steps.map(([k, label]) => `${label}: ${s[k] ? "done" : "not yet"}`).join(" · ") },
    steps.map(([k, label]) => h("span", { class: `wfl-stop${s[k] ? " done" : ""}${current && current[0] === k ? " cur" : ""}` },
      h("i", { "aria-hidden": "true" }), h("span", {}, label))));
}

async function showWorkflows(arg) {
  const view = currentView();
  clearTimeout(flowListTimer);
  loading("Loading workflows…");
  let { workflows } = await api("/api/workflows");
  cache.workflows = new Map(workflows.map((w) => [String(w.issue), w]));
  // The same facts as a planner card (stage rail, stage, deadline, flag, support), where the task is on the planner.
  const p = await getPlanner().catch(() => null);
  const planned = new Map();
  if (p) for (const period of Object.values(p.periods)) for (const t of period.tasks) if (!planned.has(String(t.issue_number))) planned.set(String(t.issue_number), { ...t, period: period.label });
  const wanted = /^\d{1,7}$/.test(String(arg || "")) ? String(arg) : "";
  await loadStatuses([...workflows.map((w) => w.issue), ...(wanted ? [wanted] : [])]).catch(() => null);

  const order = (list) => FLOW_GROUPS.flatMap((g) => list.filter((w) => g.codes.includes(w.status.code)));
  // A task opened here without a workflow yet (from a + Workflow badge, a Workflow link or the box below) gets its
  // own entry at the top until its first button creates the workflow.
  const draftOf = (id) => {
    const t = planned.get(id);
    return { issue: id, draft: true, title: (t && t.title) || "", code: flowCodes.get(id) || (t && t.code) || null,
      url: (t && t.url) || null, repos: [], docs: [], steps: {}, status: { code: "none", label: "No workflow yet", short: "New" } };
  };
  let selected = wanted || (workflows.length ? String(order(workflows)[0].issue) : "");
  let draft = selected && !workflows.some((w) => String(w.issue) === selected) ? draftOf(selected) : null;
  const entry = (id) => workflows.find((x) => String(x.issue) === id) || (draft && draft.issue === id ? draft : null);

  const list = h("nav", { class: "wfl-list", "aria-label": "Workflows" });
  const detail = h("div", { class: "wfd" });

  // Open any task here by its issue number: the way to start a workflow for a task that has no badge on screen.
  const opener = (() => {
    const input = h("input", { type: "text", inputmode: "numeric", placeholder: "Issue number, e.g. 6445", "aria-label": "Issue number", maxlength: "7" });
    const form = h("form", { class: "wfl-open" }, input, h("button", { type: "submit", class: "btn small" }, "Open"));
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const id = input.value.trim().replace(/^#/, "");
      if (!/^\d{1,7}$/.test(id)) { toast("Type an issue number.", true); input.focus(); return; }
      location.hash = `#/workflows/${id}`;
    });
    return form;
  })();

  const facts = (w) => {
    const t = planned.get(String(w.issue));
    return h("span", { class: "wf-meta" },
      flagBadge(t && t.deadline_flag),
      t && t.support ? supportBadge() : null,
      t ? chip(t.period, "muted") : null,
      chip((t && t.stage_status) || "Not on planner", "muted"),
      t ? deadlineChip(t) : null,
      w.repos.map((r) => chip(r, "muted")));
  };

  const item = (w) => {
    const id = String(w.issue);
    const t = planned.get(id);
    const a = h("a", { class: `wfl${w.draft ? " draft" : ""}`, href: `#/workflows/${id}`, "aria-current": id === selected ? "true" : null },
      h("span", { class: "wfl-top" }, h("span", { class: "issue" }, `#${id}`),
        h("span", { class: `pill ${w.status.code}` }, w.status.label.length > 40 ? w.status.short : w.status.label)),
      h("span", { class: "wfl-title" }, w.title || (t && t.title) || (w.draft ? "Loading…" : "(no title)"), " ", openInTimeline(id, w.url)),
      w.draft ? h("small", { class: "note" }, "Press Init, Estimate or Start working on the right to start its workflow.") : flowSteps(w),
      w.draft ? null : h("small", { class: "note" }, [w.repos.join(" + "), w.docs.length ? w.docs.join(", ") : "no docs", `since ${when(w.started_at)}`].join(" · ")),
      rail(cache.statuses.get(id)));
    a.addEventListener("click", (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey) return;
      e.preventDefault();
      selected = id;
      if (draft && draft.issue !== id) draft = null;  // leaving a task without a workflow drops its entry
      history.replaceState(null, "", `#/workflows/${id}`);  // no hashchange: only the right side reloads
      drawList();
      drawDetail();
    });
    return a;
  };

  const drawList = () => put(list, opener,
    draft ? h("section", { class: "wfl-group" }, h("h3", {}, "New"), item(draft)) : null,
    !workflows.length && !draft ? h("p", { class: "note wfl-empty" }, "No workflows yet. Open a task above, or use a task's + Workflow badge (Planner, Task list) or its Workflow link (Task page, Jira panel).") : null,
    ...FLOW_GROUPS.map((g) => {
      const items = workflows.filter((w) => g.codes.includes(w.status.code));
      if (!items.length) return null;
      const section = h("section", { class: "wfl-group" }, h("h3", {}, `${g.label} (${items.length})`), items.map(item));
      return g.key === "closed" && !items.some((w) => String(w.issue) === selected)
        ? h("details", { class: "wfl-group" }, h("summary", {}, `${g.label} (${items.length})`), items.map(item)) : section;
    }));

  const drawDetail = () => {
    const w = entry(selected);
    if (!w) { put(detail, h("p", { class: "note" }, "Pick a workflow on the left, or open a task by its issue number.")); return; }
    const panel = h("section", { class: "wf", "aria-label": `Workflow #${selected}` }, h("p", { class: "note" }, "Loading the workflow…"));
    const titleEl = h("h2", {}, w.title || (w.draft ? "Loading…" : "(no title)"));
    put(detail,
      h("header", { class: "wfd-head" },
        h("div", { class: "wfd-title" },
          h("span", { class: "issue" }, `#${selected}`),
          titleEl,
          openInTimeline(selected, w.url),
          h("a", { class: "btn ghost", href: `#/task/${selected}` }, "Open task page")),
        facts(w),
        rail(cache.statuses.get(selected))),
      panel);
    loadWorkflow(panel, selected, w.code || null).then((v) => {
      if (!v || w.title) return;
      put(titleEl, v.title || "(no title)");  // a task without a workflow: its title comes with the view
      if (w.draft) { w.title = v.title || ""; w.url = v.url || w.url; drawList(); }
    });
  };

  drawList();
  put(view, h("div", { class: "wfl-layout" }, list, detail));
  drawDetail();

  // Keep the list's statuses current (the open panel refreshes itself); a button that created or changed a
  // workflow redraws it at once.
  const refreshList = async () => {
    if (!list.isConnected) return;
    try {
      workflows = (await api("/api/workflows")).workflows;
      cache.workflows = new Map(workflows.map((x) => [String(x.issue), x]));
      if (draft && workflows.some((x) => String(x.issue) === draft.issue)) draft = null;  // its first button started it
      drawList();
    } catch { /* next time */ }
  };
  const tick = async () => { await refreshList(); if (list.isConnected) flowListTimer = setTimeout(tick, 15000); };
  const changed = () => { if (!list.isConnected) { document.removeEventListener("workflow-changed", changed); return; } refreshList(); };
  document.addEventListener("workflow-changed", changed);
  if (list.isConnected) flowListTimer = setTimeout(tick, 15000);
}

// ---- jira board (cards are stored in SQLite; you add them from your assigned tasks) ----
async function postJson(path, body) {
  return api(path, { method: "POST", headers: { "Content-Type": "application/json", "X-Timeline-Desk": "1" }, body: JSON.stringify(body) });
}

async function showJira() {
  const view = currentView();
  loading("Loading the board…");
  const [data] = await Promise.all([api("/api/jira/board"), loadWatched()]);  // watched: the star in the task panel
  jiraColumns = data.statuses;
  const cards = data.cards;
  const boardPrefs = loadPref("board", {});
  let query = typeof boardPrefs.query === "string" ? boardPrefs.query : "";
  let kind = ["all", "task", "support"].includes(boardPrefs.kind) ? boardPrefs.kind : "all";  // all | task | support
  let focus = typeof boardPrefs.focus === "string" && data.statuses.includes(boardPrefs.focus) ? boardPrefs.focus : "";  // a column picked on the status bar
  const saveBoard = () => savePref("board", { query, kind, focus });
  let selected = "";      // the card shown in the detail panel
  const recent = [];      // moves made on this page, newest first: {at, card, from, to, fromPr, fromBefore}
  let dragging = null;
  let grab = { x: 0, y: 0 };  // where on the dragged card the pointer took hold, so the card can land from where it was let go
  let lift = { issue: "", height: 0 };  // the dragged card, for the box that opens where it would land
  let slot = null, leaving = null;  // that box ({el, list, before, rest}) and the timer that closes it after a dragleave
  const MOTION = { slot: 340, move: 520, land: 620, easing: "cubic-bezier(0.22, 0.61, 0.36, 1)" };  // ms
  const still = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
  const error = h("p", { class: "error", role: "alert", hidden: true });
  const fail = (e) => { error.textContent = e.message; error.hidden = false; };
  const board = h("div", { class: "jira-board", style: `--cols:${data.statuses.length}; grid-template-columns:${
    data.statuses.map((st) => ((data.pr_statuses || []).includes(st) ? "minmax(176px, 1.35fr)" : "minmax(130px, 1fr)")).join(" ")}` });

  // The picker: all your assigned tasks that are not on the board yet.
  const picker = h("dialog", { class: "jira-picker" });
  const openPicker = async (status) => {
    const list = h("ul", { class: "jira-pick-list" });
    const note = h("p", { class: "note" }, "Loading your tasks…");
    const selected = new Set();  // stays selected while you filter
    let mine = [];
    let support = [];
    let loaded = false;
    const addButton = h("button", { type: "button", class: "btn", disabled: true }, "Add");
    const refreshAdd = () => {
      addButton.disabled = !selected.size;
      addButton.textContent = selected.size ? `Add ${selected.size} to ${status}` : "Add";
    };
    const drawList = (q) => {
      const onBoard = new Set(cards.map((c) => c.issue_number));
      const keep = (t) => !onBoard.has(t.issue_number) && (!q || `${t.issue_number} ${t.title}`.toLowerCase().includes(q));
      const supportIds = new Set(support.map((t) => t.issue_number));
      const groups = [
        { name: "My tasks", tasks: mine.filter((t) => !supportIds.has(t.issue_number) && keep(t)), support: false },
        { name: "Support tasks", tasks: support.filter(keep), support: true },
      ];
      const row = (t, isSupport) => {
        const on = selected.has(t.issue_number);
        return h("li", {}, h("button", {
          type: "button", class: `jira-pick${on ? " selected" : ""}${isSupport ? " support" : ""}`, "aria-pressed": on ? "true" : "false",
          onclick: (e) => {
            if (selected.delete(t.issue_number)) { e.currentTarget.classList.remove("selected"); e.currentTarget.setAttribute("aria-pressed", "false"); }
            else { selected.add(t.issue_number); e.currentTarget.classList.add("selected"); e.currentTarget.setAttribute("aria-pressed", "true"); }
            refreshAdd();
          },
        }, h("span", { class: "issue" }, `#${t.issue_number}`), " ", t.title, " ", openInTimeline(t.issue_number, t.url),
        isSupport ? supportBadge() : null));
      };
      put(list, groups.filter((g) => g.tasks.length).flatMap((g) => [
        h("li", { class: `jira-pick-section${g.support ? " support" : ""}` }, g.name, h("span", { class: "pill" }, String(g.tasks.length))),
        ...g.tasks.map((t) => row(t, g.support)),
      ]));
      if (loaded) note.textContent = groups.some((g) => g.tasks.length) ? "" : "No tasks to add.";
    };
    addButton.addEventListener("click", async () => {
      addButton.disabled = true;
      try {
        const { cards: added } = await postJson("/api/jira/cards", { issues: [...selected], status });
        cards.push(...added);
        picker.close();
        draw();
      } catch (err) {
        note.textContent = err.message;
        refreshAdd();
      }
    });
    const search = h("input", { type: "search", placeholder: "Filter tasks…", "aria-label": "Filter tasks", oninput: () => drawList(search.value.trim().toLowerCase()) });
    put(picker,
      h("div", { class: "jira-pick-head" }, h("h2", {}, `Add to ${status}`),
        h("button", { type: "button", class: "btn ghost small", onclick: () => picker.close() }, "Close")),
      search, note, list,
      h("div", { class: "jira-pick-foot" }, h("span", { class: "note" }, "Click tasks to select several."), addButton));
    picker.showModal();
    search.focus();
    try {
      if (!cache.jiraMine || !cache.jiraSupport) {
        [cache.jiraMine, cache.jiraSupport] = (await Promise.all([api("/api/jira/my-tasks"), api("/api/jira/support-tasks")])).map((r) => r.tasks);
      }
      mine = cache.jiraMine;
      support = cache.jiraSupport;
      loaded = true;
      drawList("");
    } catch (e) {
      note.textContent = e.message;
    }
  };
  picker.addEventListener("click", (e) => { if (e.target === picker) picker.close(); });  // the backdrop

  const sectionColor = (status) => `--sc:${jiraHue(status, data.statuses)}`;

  const card = (c) => h("div", {
    style: sectionColor(c.status),
    class: `card jira-card${c.support ? " support" : " task"}${String(c.issue_number) === selected ? " sel" : ""}`,
    "data-issue": c.issue_number,
    onclick: (e) => { if (!e.target.closest("a")) { selected = String(c.issue_number); draw(); } },
    draggable: "true",
    ondragstart: (e) => {
      dragging = c;
      const r = e.currentTarget.getBoundingClientRect();
      grab = { x: e.clientX - r.left, y: e.clientY - r.top };
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", c.issue_number);  // Firefox needs data to start a drag
      const el = e.currentTarget;
      el.classList.add("dragging");
      lift = { issue: String(c.issue_number), height: r.height };
      // The skeleton only after the browser has taken its picture of the card for the drag image.
      setTimeout(() => { if (dragging === c) el.classList.add("skeleton"); });
    },
    ondragend: (e) => {
      dragging = null;
      e.currentTarget.classList.remove("dragging", "skeleton");
      for (const el of view.querySelectorAll(".drop")) el.classList.remove("drop");
      closeSlot();
    },
  },
    h("div", { class: "head" },
      h("a", { class: "issue", href: `#/task/${c.issue_number}`, draggable: "false" }, `#${c.issue_number}`),
      c.support ? supportBadge(true) : null,
      c.closed ? h("span", { class: "badge closed" }, "closed") : null,
      c.url ? h("a", { class: "ext", href: c.url, target: "_blank", rel: "noopener noreferrer", draggable: "false", title: "Open in Timeline" }, "↗") : null),
    h("div", { class: "title" }, c.title));

  const visible = (c) => (!query || `${c.issue_number} ${c.title}`.toLowerCase().includes(query))
    && (kind === "all" || (kind === "support") === !!c.support);
  const prStatuses = data.pr_statuses || [];
  // Dropping on a column (or on one of the two halves of a PR column: pr = false / true), in front of the
  // card `before` (its issue number) or at the bottom (null). `letGo` is where the card was let go (a rect).
  const dropOn = async (status, pr, before, letGo) => {
    const moved = dragging;
    if (!moved) return;
    if (moved.task) {  // from the task list: put it on the board
      error.hidden = true;
      try {
        const { cards: added } = await postJson("/api/jira/cards", { issues: [moved.task.issue_number], status });
        cards.push(...added);
        if (pr || before) await moveCard(added[0], status, false, pr, before);
        else draw();
      } catch (err) {
        fail(err);
      }
      return;
    }
    moveCard(moved, status, true, pr, before, letGo);
  };
  // The pointer decides where a dropped card goes: in front of the first card whose middle is below it, else at
  // the bottom. A split column's free space counts as its upper list. The dragged card itself is skipped.
  const listOf = (target) => (target.classList.contains("split") ? target.querySelector(".jira-main") : target);
  const dropPoint = (target, y) => {
    const list = listOf(target);
    const all = [...list.querySelectorAll(":scope > .jira-card")];
    const others = all.filter((el) => !el.classList.contains("dragging"));
    const before = others.find((el) => { const r = el.getBoundingClientRect(); return y < r.top + r.height / 2; }) || null;
    const own = all.findIndex((el) => el.classList.contains("dragging"));
    return { others, before, stays: own >= 0 && (all[own + 1] || null) === before };  // stays: dropped where it is
  };
  // Where the drop would land, a box the size of the dragged card opens (it grows in, and shrinks away when the
  // pointer moves on); the card's own place keeps its skeleton until the drop. The box takes no pointer events,
  // so the list under it stays the drop target. A box that opens where an empty PR pane shows its note starts at
  // the note's height (`rest`) and ends there again, so nothing jumps.
  const openSlot = (list, before) => {
    clearTimeout(leaving);
    if (slot && slot.list === list && slot.before === before) return;
    closeSlot();
    const note = list.querySelector(":scope > .jira-empty");
    const rest = note ? { height: `${note.offsetHeight}px`, marginBottom: "0px", opacity: 1 } : { height: "0px", marginBottom: "-8px", opacity: 0 };
    const el = h("div", { class: "jira-slot", "aria-hidden": "true" }, `#${lift.issue}`);
    list.insertBefore(el, before);
    el.animate([rest, { height: `${lift.height}px`, marginBottom: "10px", opacity: 1 }],
      { duration: still() ? 0 : MOTION.slot, easing: MOTION.easing, fill: "forwards" });
    slot = { el, list, before, rest };
  };
  function closeSlot() {
    clearTimeout(leaving);
    if (!slot) return;
    const { el, rest } = slot;
    slot = null;
    const now = getComputedStyle(el);
    el.animate([{ height: now.height, marginBottom: now.marginBottom, opacity: now.opacity }, rest],
      { duration: still() ? 0 : MOTION.slot, easing: MOTION.easing, fill: "forwards" }).onfinish = () => el.remove();
  }
  const dropTarget = (status, pr) => ({
    ondragover: (e) => {
      if (!dragging) return;
      e.preventDefault(); e.stopPropagation(); e.dataTransfer.dropEffect = "move";
      e.currentTarget.classList.add("drop");
      const { before, stays } = dropPoint(e.currentTarget, e.clientY);
      if (stays) closeSlot();  // its skeleton already shows the spot
      else openSlot(listOf(e.currentTarget), before);
    },
    ondragleave: (e) => {
      if (e.currentTarget.contains(e.relatedTarget)) return;
      e.currentTarget.classList.remove("drop");
      clearTimeout(leaving);
      leaving = setTimeout(closeSlot, 80);  // the next target's dragover keeps the box if it is the same spot
    },
    ondrop: (e) => {
      e.preventDefault(); e.stopPropagation();
      const { before } = dropPoint(e.currentTarget, e.clientY);
      closeSlot();  // still full size now: the redraw puts the card where the box was
      dropOn(status, pr, before ? before.dataset.issue : null, { left: e.clientX - grab.x, top: e.clientY - grab.y });
    },
  });
  const column = (status) => {
    const items = cards.filter((c) => c.status === status && visible(c));
    const split = prStatuses.includes(status);
    // A PR column keeps its cards in the usual list and adds a "PR created" pane below it.
    const open = items.filter((c) => !c.pr_created), created = items.filter((c) => c.pr_created);
    return h("section", {
      class: `jira-col${split ? " split" : ""}${focus && focus !== status ? " dim" : ""}`,
      style: sectionColor(status),
      ...dropTarget(status, false),  // a PR column also takes a drop on its free space: no PR
    },
      h("h2", {}, h("span", { class: "jira-col-name" }, status), h("span", { class: "pill" }, String(items.length)),
        h("button", { type: "button", class: "jira-add", title: `Add a task to ${status}`, "aria-label": `Add a task to ${status}`,
          onclick: () => openPicker(status) }, "+")),
      split
        ? [h("div", { class: "jira-main", ...dropTarget(status, false) }, open.map(card)),
          h("div", { class: "jira-sub pr", ...dropTarget(status, true) },
            h("h3", {}, "PR created", h("span", { class: "pill" }, String(created.length))),
            created.length ? created.map(card) : h("div", { class: "jira-empty" }, "Drop here once the PR is created"))]
        : items.map(card));
  };

  async function removeCard(c) {
    error.hidden = true;
    try {
      await api(`/api/jira/cards/${c.issue_number}`, { method: "DELETE", headers: { "X-Timeline-Desk": "1" } });
      cards.splice(cards.indexOf(c), 1);
      if (selected === String(c.issue_number)) selected = "";
      draw();
    } catch (err) {
      fail(err);
    }
  }

  // Smooth moves: remember where every card is, redraw, then let each card glide from its old place to its new
  // one (the dropped card from where it was let go: `landing` = {issue, rect}).
  const cardRects = () => new Map([...board.querySelectorAll(".jira-card")].map((el) => [el.dataset.issue, el.getBoundingClientRect()]));
  function glide(first, landing) {
    if (still()) return;
    for (const el of board.querySelectorAll(".jira-card")) {
      const lands = landing && landing.issue === el.dataset.issue;
      const was = lands ? landing.rect : first.get(el.dataset.issue);
      if (!was) continue;
      const now = el.getBoundingClientRect();
      const dx = was.left - now.left, dy = was.top - now.top;
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
      el.animate(lands
        ? [{ transform: `translate(${dx}px, ${dy}px) scale(1.04)`, boxShadow: "0 10px 24px rgb(0 0 0 / 0.35)" }, { transform: "none" }]
        : [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }],
      { duration: lands ? MOTION.land : MOTION.move, easing: MOTION.easing });
    }
  }

  // Moves a card at once and undoes it if the server refuses (drag and drop, the detail panel and Undo come here).
  // `before` places it: in front of that card (issue number) or at the bottom (null); left out (undefined), it
  // keeps its place in its own column and goes to the bottom of another. Columns show `cards` in list order, so
  // the card is moved in the list the same way the server orders the column. `letGo` (a drop) is where the card
  // was let go, so it glides into its slot from there.
  async function moveCard(c, status, log = true, pr = false, before, letGo) {
    closeJiraMenu();
    if (!c) return;
    const sameColumn = c.status === status;
    const flag = prStatuses.includes(status) && pr;
    const at = cards.indexOf(c);
    const order = cards.filter((x) => x !== c);
    if (before === undefined && sameColumn) order.splice(at, 0, c);
    else {
      const i = before == null ? -1 : order.findIndex((x) => String(x.issue_number) === String(before) && x.status === status);
      order.splice(i < 0 ? order.length : i, 0, c);
    }
    const landing = letGo && { issue: String(c.issue_number), rect: letGo };
    const inColumn = (list) => list.filter((x) => x.status === status);  // the list mixes columns; only this one's order counts
    const current = inColumn(cards);
    if (sameColumn && !!c.pr_created === flag && inColumn(order).every((x, i) => x === current[i])) {
      glide(new Map(), landing);  // dropped where it was: it settles back
      return;
    }
    const from = c.status, fromPr = !!c.pr_created;
    const next = cards.slice(at + 1).find((x) => x.status === from);  // where Undo puts it back
    c.status = status;
    c.pr_created = flag;
    cards.splice(0, cards.length, ...order);
    error.hidden = true;
    if (log && !sameColumn) {
      recent.unshift({ at: new Date(), card: c, from, to: status, fromPr, fromBefore: next ? String(next.issue_number) : null });
      recent.length = Math.min(recent.length, 5);
    }
    const first = cardRects();
    draw();
    glide(first, landing);
    try {
      await postJson(`/api/jira/cards/${c.issue_number}/move`,
        { status, pr_created: c.pr_created, ...(before === undefined ? {} : { before }) });
    } catch (err) {
      c.status = from;
      c.pr_created = fromPr;
      cards.splice(cards.indexOf(c), 1);
      cards.splice(Math.min(at, cards.length), 0, c);
      if (log && !sameColumn) recent.shift();
      fail(err);
      const shown = cardRects();
      draw();
      glide(shown);
    }
  }

  // The status bar: one segment per column, as wide as its cards. Click one to focus that column.
  const flow = h("div", { class: "jira-flow" });
  const flowNote = h("p", { class: "note" });
  function drawFlow() {
    const segs = data.statuses.map((status) => {
      const n = cards.filter((c) => c.status === status && visible(c)).length;
      return { status, n };
    }).filter((x) => x.n || x.status === focus);
    put(flow, segs.map(({ status, n }) => h("button", {
      type: "button", class: status === focus ? "on" : "", style: `${sectionColor(status)}; flex: ${Math.max(n, 1)} 1 0`,
      title: `${status}: ${n}`,
      onclick: () => { focus = focus === status ? "" : status; saveBoard(); draw(); },
    }, `${status} ${n}`)));
    const total = cards.filter(visible).length;
    flowNote.textContent = `${total} task${total === 1 ? "" : "s"} on the board${focus ? ` · focused on ${focus} (click it again to clear)` : ""}`;
  }

  // The task panel: the selected card with everything about the task (status, details, history), so the
  // task page doesn't need opening. One backend call per task (/api/jira/task), remembered for a minute.
  const detail = h("div", { class: "jira-detail" });
  const overviews = new Map();  // issue -> {at, data}

  async function loadOverview(issue, force) {
    const hit = overviews.get(issue);
    if (!force && hit && Date.now() - hit.at < 60000) return hit.data;
    const data = await api(`/api/jira/task/${encodeURIComponent(issue)}`);
    overviews.set(issue, { at: Date.now(), data });
    return data;
  }

  // "3 d" in the column; amber after 5 days, red after 10.
  const since = (iso) => {
    const days = Math.floor((Date.now() - new Date(iso).getTime()) / 86400000);
    return days < 1 ? "today" : `${days} d`;
  };
  const staleClass = (iso) => {
    const days = (Date.now() - new Date(iso).getTime()) / 86400000;
    return days >= 10 ? "bad" : days >= 5 ? "warn" : "";
  };

  // Overview: the same cards, fact lists and stage rail as the task page.
  function statusBlock(o, c) {
    return h("section", { class: "wf" }, h("h3", {}, "Status"),
      factList([
        ["Jira", c.since ? h("span", { class: `jd-since ${staleClass(c.since)}`, title: `In this column since ${c.since.replace("T", " ")}` }, `${c.status}, for ${since(c.since)}`) : c.status],
        ["Pull requests", cache.guard && cache.guard.rows.has(String(c.issue_number)) ? guardSlot(c.issue_number) : "not checked"],
        ["Workflow", workflowNav(c.issue_number, (/\/list\/(\d+)\//.exec(c.url || "") || [])[1] || null)],
        ["Release", o.release_state],
        ["Timeline", o.stage_status || o.task_status || "–"],
        ["Deadline", h("span", {}, o.deadline ? niceDate(o.deadline, false) : "none", " ", flagBadge(o.deadline_flag))],
        ["Hours", hoursText({ hours_spent: o.hours_spent, hours_estimated: o.hours_estimated })],
      ]));
  }

  function detailsBlock(o) {
    return h("section", { class: "wf" }, h("h3", {}, "Details"),
      factList([
        ["Created", `${o.created ? niceDate(o.created, false) : "–"}${o.creator ? ` by ${o.creator}` : ""}`],
        ["Tags", o.tags.length ? o.tags.join(", ") : null],
        ["Task", `#${o.issue_id} · Timeline id ${o.task_id}`],
      ]),
      plainText(o.description) ? h("div", { class: "jd-desc" }, richText(o.description)) : h("p", { class: "note" }, "No description."));
  }

  // History: this task's events as cards, with an event-type filter.
  function historyTab(o) {
    const kinds = Object.entries(EVENT_KINDS).filter(([key]) => key !== "created");
    const feed = h("ol", { class: "tl-feed" });
    const draw = () => {
      const shown = o.events.map((e) => ({
        id: e.id, kind: e.kind, issue_number: o.issue_id, occurred_at: e.at, employee: e.by, photo: e.photo,
        field_name: e.field || "", old_value: e.old, new_value: e.new, body: e.body, url: e.url,
      })).filter((e) => eventsState.kinds.has(e.kind === "created" ? "comment" : e.kind));
      let day = null;
      put(feed, shown.length ? shown.flatMap((e) => {
        const date = e.occurred_at.slice(0, 10);
        const head = date !== day ? h("li", { class: "tl-day" }, h("h2", {}, niceDate(date), dayNote(date) ? h("em", {}, dayNote(date)) : null)) : null;
        day = date;
        return [head, eventCard(e)];
      }) : h("li", { class: "note" }, "No events match these filters."));
    };
    const filters = h("div", { class: "tl-kinds", role: "group", "aria-label": "Event types" }, kinds.map(([key, k]) => h("button", {
      type: "button", class: `tl-kind ${key}`, "aria-pressed": String(eventsState.kinds.has(key)),
      onclick: (e) => {
        if (eventsState.kinds.has(key)) eventsState.kinds.delete(key); else eventsState.kinds.add(key);
        if (key === "comment") { if (eventsState.kinds.has(key)) eventsState.kinds.add("created"); else eventsState.kinds.delete("created"); }
        saveFilters();
        e.currentTarget.setAttribute("aria-pressed", String(eventsState.kinds.has(key)));
        draw();
      } }, svgIcon(k.icon, 14), k.label)));
    draw();
    return h("div", {}, h("div", { class: "toolbar" }, filters,
      o.events.length >= 150 ? h("span", { class: "note" }, "Showing the newest 150 events.") : null), feed);
  }

  // ---- the other tabs of the panel: whole conversation, commits, workflow, pull requests ----
  const stamp = (text) => { const m = /^(\d+)\.(\d+)\.(\d+)\s+(\d+):(\d+)/.exec(text || ""); return m ? Date.UTC(+m[3], +m[2] - 1, +m[1], +m[4], +m[5]) : 0; };
  const copyText = async (text) => {
    try { await navigator.clipboard.writeText(text); toast("Copied to clipboard."); }
    catch { toast("Couldn't copy: clipboard not available.", true); }
  };
  const post = (author, date, content, label, text, photo) => h("li", { class: "post" },
    avatar(author, photo),
    h("div", { class: "post-card" },
      h("div", { class: "post-head" },
        h("strong", {}, author || "Unknown"),
        h("button", { type: "button", class: "icon-btn", title: "Copy text", "aria-label": "Copy text", onclick: () => copyText(text || "") }, "⧉"),
        label ? h("span", { class: "creator" }, label) : null,
        h("small", {}, date || "")),
      content));

  function conversationTab(o) {
    const photos = new Map(o.comments.filter((x) => x.photo).map((x) => [x.author, x.photo]));
    const desc = plainText(o.description);
    const items = [
      ...o.comments.map((x) => ({ at: stamp(x.created_at), order: 0, el: post(x.author, x.created_at,
        plainText(x.description) ? richText(x.description) : h("p", { class: "note" }, "(no text)"),
        x.author && x.author === o.creator ? "task creator" : null, plainText(x.description), x.photo) })),
      ...o.commits.map((x) => ({ at: stamp(x.created_at), order: 1, id: x.id, el: commitEntry(x, photos.get(x.author)) })),
      ...(o.changes || []).map((x) => ({ at: stamp(x.created_at), order: 1, id: x.id, el: changeEntry(x, x.photo || photos.get(x.author)) })),
    ].sort((x, y) => x.at - y.at || x.order - y.order || (x.id || 0) - (y.id || 0)).map((x) => x.el);
    return h("div", {},
      h("h3", { class: "task-section" }, "Description"),
      h("ol", { class: "comments" }, post(o.creator, o.created ? niceDate(o.created, false) : "",
        desc ? richText(o.description) : h("p", { class: "note" }, "No description."), "task creator", desc, photos.get(o.creator))),
      h("h3", { class: "task-section" }, `Conversation (${o.comments.length})`),
      items.length ? h("ol", { class: "comments" }, items) : h("p", { class: "note" }, "No comments yet."));
  }

  const commitsTab = (o) => h("div", {},
    o.commits.length ? h("ul", { class: "commit-list" }, o.commits.map(commitRow)) : h("p", { class: "note" }, "No commits linked to this task."));

  function pullRequestsTab(c) {
    return h("div", {}, guardBox(c.issue_number, c.title),
      h("p", { class: "note jd-nobox" }, "No PR check for this task: it is still in development without an open PR, live without an open PR, or not one of your duell-admin or duell-pos tasks (planner, watchlist, workflows)."));
  }

  const PANEL_TABS = [
    ["overview", "Overview", () => null],
    ["history", "History", (o) => o && o.events.length],
    ["conversation", "Conversation", (o) => o && o.comments.length],
    ["prs", "Pull requests", () => null],
    ["commits", "Commits", (o) => o && o.commits.length],
  ];
  let panelTab = "overview";

  function panelTabs(c, o, redraw) {
    return h("nav", { class: "subtabs", "aria-label": "Task sections" }, PANEL_TABS.map(([key, label, count]) => {
      const n = count(o);
      return h("button", { type: "button", class: "subtab", "aria-current": key === panelTab ? "page" : null,
        onclick: () => { panelTab = key; redraw(); } }, label, n ? h("span", { class: "count" }, String(n)) : null);
    }));
  }

  function overviewTab(o, c) {
    return h("div", { class: "jd-cols" }, statusBlock(o, c), detailsBlock(o));
  }

  function drawDetail() {
    const c = cards.find((x) => String(x.issue_number) === selected);
    if (!c) { put(detail, h("p", { class: "note" }, "Select a card to see and handle the whole task here.")); return; }
    const issue = String(c.issue_number);
    const body = h("div", { class: "jd-body" });
    const tabs = h("div", {});
    let loaded = null;  // the overview, once it arrived
    let failure = null; // or why it didn't
    // Pull requests doesn't need the overview, so that tab works while it loads or if Timeline can't be read.
    const show = () => {
      const o = loaded;
      put(tabs, panelTabs(c, o, show));
      let content;
      if (panelTab === "prs") content = pullRequestsTab(c);
      else if (failure) content = h("p", { class: "error", role: "alert" }, failure.message, " ",
        h("button", { type: "button", class: "btn ghost small", onclick: () => { overviews.delete(issue); drawDetail(); } }, "Try again"));
      else if (!o) content = h("p", { class: "note" }, "Loading the task…");
      else content = { overview: () => overviewTab(o, c), history: () => historyTab(o), conversation: () => conversationTab(o), commits: () => commitsTab(o) }[panelTab]();
      put(body, content);
      fillGuardSlots();
    };
    const rails = h("div", { class: "jd-rail" });
    const drawRail = (o) => put(rails, railKey(), rail(o ? { stages: o.stages } : null));
    drawRail(null);
    const setRail = (o) => drawRail(o);
    put(detail,
      h("section", { class: "task-head jd-top" },
        h("div", { class: "title-line" },
          c.closed ? null : watchButton(issue),
          h("a", { class: "issue", href: `#/task/${c.issue_number}` }, `#${c.issue_number}`),
          h("h2", {}, c.title || "(no title)"), openInTimeline(c.issue_number, c.url),
          c.support ? supportBadge() : h("span", { class: "chip muted" }, "task"),
          c.closed ? h("span", { class: "chip overdue", title: "Timeline reports this task as closed" }, "closed") : null,
          // The column is changed by dragging the card on the board, so here it is only shown.
          h("span", { class: "stage jira-cell" }, h("span", { class: "pill status", style: sectionColor(c.status), title: "Drag the card to another column to change it" }, c.status))),
        h("div", { class: "toolbar" },
          h("a", { class: "btn ghost small", href: `#/task/${c.issue_number}` }, "Open task page"),
          h("button", { type: "button", class: "btn ghost small", title: "Reload from Timeline", onclick: () => {
            overviews.delete(issue); drawDetail();
          } }, "↻ Refresh"),
          h("button", { type: "button", class: "btn small danger", title: "Take the card off the board", onclick: () => {
            if (confirm(`Take #${c.issue_number} off the board?`)) removeCard(c);
          } }, "Remove"))),
      h("div", { class: "jd-row" }, tabs, rails),
      body);
    show();
    loadOverview(issue).then((o) => { if (selected === issue && body.isConnected) { loaded = o; setRail(o); show(); } },
      (err) => { if (selected === issue && body.isConnected) { failure = err; show(); } });
  }

  // The footer: your latest moves (with Undo) and the box that takes a card off the board.
  const recentBox = h("div", { class: "jf-list" });
  function drawFooter() {
    const time = (d) => d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
    put(recentBox, recent.length
      ? recent.map((r, i) => h("div", { class: "jf-move" },
        h("span", { class: "t" }, time(r.at)),
        h("span", { class: "x" }, h("b", {}, `#${r.card.issue_number}`), ` ${r.from} → ${r.to}`),
        i === 0 && r.card.status === r.to
          ? h("button", { type: "button", class: "btn ghost small", onclick: () => { recent.shift(); moveCard(r.card, r.from, false, r.fromPr, r.fromBefore); } }, "Undo")
          : null))
      : h("p", { class: "note" }, "Nothing moved on this page yet."));
  }
  function draw() {
    useJiraBoard({ ...data, cards });  // the shared Jira cell reads this
    const scrolled = [...board.children].map((col) => col.scrollTop);  // new columns would start at the top
    put(board, data.statuses.map(column));
    [...board.children].forEach((col, i) => { col.scrollTop = scrolled[i] || 0; });
    drawFlow(); drawDetail(); drawFooter();
  }

  const footer = h("div", { class: "jira-footer" },
    h("section", {}, h("h4", {}, "Recent moves"), recentBox));

  trackGuard();  // the PR badge in the task panel comes from the same cached report as the planner and task pages
  const kinds = h("div", { class: "jira-seg", role: "group", "aria-label": "Show" });
  const drawKinds = () => put(kinds, [["all", "All"], ["task", "Tasks"], ["support", "Support"]].map(([k, label]) => h("button", {
    type: "button", class: k === kind ? "on" : "", "aria-pressed": k === kind ? "true" : "false",
    onclick: () => { kind = k; saveBoard(); drawKinds(); draw(); },
  }, label)));
  drawKinds();

  put(view,
    h("div", { class: "toolbar" },
      h("input", {
        type: "search", class: "jira-search", placeholder: "Search cards…", "aria-label": "Search cards", value: query,
        oninput: (e) => { query = e.target.value.trim().toLowerCase(); saveBoard(); draw(); },
      }),
      kinds, flow),
    error,
    flowNote,
    board,
    detail,
    footer,
    picker);
  draw();

  // Board height = the rest of the window below it; re-measured on resize.
  const fit = () => {
    if (!board.isConnected) { window.removeEventListener("resize", fit); return; }
    const top = board.getBoundingClientRect().top + window.scrollY;
    board.parentElement.style.setProperty("--board-h", `${Math.max(300, window.innerHeight - top - 250)}px`);
  };
  fit();
  window.addEventListener("resize", fit);
}

// ---- release coverage: which of my commits are on QA and production? ---------------
// Built by release_coverage.py from git (both repos), with its history in our database. Read only: it only shows.
const COVERAGE_STALE_MS = 60 * 60 * 1000;
const COVERAGE_STATE = {
  dropped: ["Dropped", "overdue", "Commits that were on QA or production are gone from it (the branch was reset or rebuilt)."],
  not_released: ["Not released", "overdue", "None of the commits is on QA or production."],
  not_on_prod: ["Not on production", "overdue", "Some commits reached QA, some did not, and none is on production."],
  partial: ["Partly on production", "soon", "Some commits are on production, some are not."],
  on_qa: ["On QA", "", "Every commit is on QA, waiting for production."],
  shipped: ["Shipped", "ok", "Every commit is on production."],
};
// Tickets are grouped by Timeline's stage, which says what to expect of the code (the server sets `section`).
const COVERAGE_SECTIONS = {
  dev: ["In development", "Nothing is expected on QA or production yet, so a ticket here is not judged by missing commits. One is listed only when its code is already ahead of Timeline: on QA or production while Timeline still says before QA."],
  qa: ["In QA", "Every commit should be on QA."],
  qa_blocked: ["QA blocked", "QA found a problem. Every commit should still be on QA."],
  approved: ["QA approved", "Every commit should reach production."],
  live: ["Live", "Timeline says Live: every commit should be on production. Closed tickets are left out completely."],
  unknown: ["Timeline status not read", "Timeline does not know this ticket. Only the code state is judged."],
};
// QA approved leads: those are the tickets about to go to production.
const COVERAGE_SECTION_ORDER = ["approved", "dev", "qa", "qa_blocked", "live", "unknown"];
const coverageView = { filter: "", selected: "", query: "", collapsed: { live: true } };
const utc = (iso) => (iso ? `${iso}Z` : iso);
const shortDate = (iso) => (iso ? String(iso).slice(0, 10) : "never");

const COVERAGE_SHA = /^[0-9a-f]{7,40}$/;
const COVERAGE_OPEN_LIMIT = 40;  // commits not on production listed per repository before "and N more"

// One column set for every table (see .cov-commits), so the repositories and tickets line up.
function coverageColumns() {
  return h("colgroup", {}, ["sha", "date", "author", "msg", "pill", "pill"].map((c) => h("col", { class: `c-${c}` })));
}

function coverageSha(c, url) {
  if (!url || !COVERAGE_SHA.test(c.sha)) return h("code", {}, c.short);
  return h("a", { class: "cov-sha", href: `${url}/commit/${c.sha}`, target: "_blank", rel: "noopener noreferrer",
    title: `Open ${c.sha} on GitHub` }, c.short);
}

function coveragePill(label, on, dropped) {
  const [cls, text] = dropped ? ["dropped", `${label} dropped`] : on ? ["yes", `✓ ${label}`] : ["no", `✗ ${label}`];
  return h("span", { class: `cov-pill ${cls}` }, text);
}

function coverageCommit(c, url, released) {
  const dropped = c.dropped_qa || c.dropped_prod;
  return h("tr", { class: `cov-row${dropped ? " dropped" : ""}${!c.prod && !released ? " missing" : ""}${released ? " cov-released" : ""}`, hidden: released },
    h("td", {}, coverageSha(c, url)),
    h("td", { class: "note" }, shortDate(c.date)),
    h("td", { class: "note", title: c.email || "" }, String(c.email || c.author || "").split("@")[0]),
    h("td", { class: "cov-subject", title: c.subject }, String(c.subject || "").replace(/^TL\s*#\d+\s*[:\-–]?\s*/i, "")),  // the ticket number is already in the header
    h("td", {}, coveragePill("QA", c.qa, c.dropped_qa)),
    h("td", {}, coveragePill("Prod", c.prod, c.dropped_prod)));
}

// A chip with commits missing is a button: it creates the PR that brings them there, whatever Timeline or Jira says.
function coverageChip(label, n, total, create) {
  const tone = n === total ? "ok" : n === 0 ? "bad" : "warn";
  const parts = [h("span", {}, label), h("strong", {}, `${n}/${total}`)];
  if (!create || n === total) return h("span", { class: `cov-chip ${tone}` }, parts);
  const missing = total - n;
  const key = openPrKey(create.repo, create.issue, create.base);
  const pr = openPrs.map.get(key);
  const merged = !pr && openPrs.merged.get(key);
  if (!openPrs.loaded) {  // not known yet whether a PR is already open: no Create PR flash
    return h("span", { class: `cov-act checking ${tone}`, "aria-busy": "true", title: "Checking GitHub for an open PR…" },
      h("span", { class: "cov-act-info" }, h("span", {}, label), h("strong", {}, `${n}/${total}`)),
      h("span", { class: "cov-act-go" }, spinner(), h("span", { class: "cov-act-text" }, "Checking PRs…")));
  }
  if (merged) {
    const info = h("span", { class: "cov-act-info" }, h("span", {}, label), h("strong", {}, `${n}/${total}`));
    const go = h("span", { class: "cov-act-go" }, h("span", { "aria-hidden": "true" }, "✓"),
      h("span", { class: "cov-act-text" }, `PR #${merged.number} merged`));
    const safe = merged.url && /^https:\/\//.test(merged.url);
    return h(safe ? "a" : "span", { class: "cov-act pr-merged", href: safe ? merged.url : null, target: safe ? "_blank" : null, rel: safe ? "noopener noreferrer" : null,
      title: `PR #${merged.number} into ${create.base} is merged. Click Check again to update commit status.` }, info, go);
  }
  if (pr) {
    const busy = openPrs.refreshing.has(key);
    const checkedMs = openPrs.checkedAt.get(key);
    const checkedNote = checkedMs ? ` (checked ${ago(new Date(checkedMs).toISOString())})` : "";
    const text = h("span", { class: "cov-act-text" }, `PR #${pr.number} open, not merged`);
    const go = h("span", { class: "cov-act-go" }, h("span", { "aria-hidden": "true" }, "✓"), text);
    const info = h("span", { class: "cov-act-info" }, h("span", {}, label), h("strong", {}, `${n}/${total}`));
    const safe = pr.url && /^https:\/\//.test(pr.url);
    const link = h(safe ? "a" : "span", { class: "cov-act-link", href: safe ? pr.url : null, target: safe ? "_blank" : null, rel: safe ? "noopener noreferrer" : null,
      title: `PR #${pr.number} into ${create.base} is open${checkedNote}. It stays here until it is merged.` }, info, go);
    const refresh = h("button", { type: "button", class: "cov-act-refresh", disabled: busy,
      "aria-label": `Refresh PR #${pr.number} status`,
      "aria-busy": busy ? "true" : null,
      title: `Refresh PR #${pr.number} status from GitHub${checkedNote}` },
      busy ? spinner() : h("span", { "aria-hidden": "true" }, "↻"));
    refresh.addEventListener("click", () => refreshPrStatus(create.repo, create.issue, create.base, pr.number));
    return h("span", { class: `cov-act has-pr ${tone}` }, link, refresh);
  }
  const button = h("button", { type: "button", class: `cov-act ${tone}`,
    title: `${missing} commit${missing === 1 ? " is" : "s are"} missing from ${create.env}. Create a PR in ${create.repo} into ${create.base}.` },
    h("span", { class: "cov-act-info" }, h("span", {}, label), h("strong", {}, `${n}/${total}`)),
    h("span", { class: "cov-act-go" }, h("span", { "aria-hidden": "true" }, "+"), h("span", { class: "cov-act-text" }, `Create PR → ${create.base}`)));
  button.addEventListener("click", async () => {
    button.disabled = true;
    const go = button.querySelector(".cov-act-go");
    const idle = [...go.childNodes];
    const busy = (on) => { if (on) go.replaceChildren(spinner(), h("span", { class: "cov-act-text" }, "Creating PR…")); else go.replaceChildren(...idle); };
    busy(true);
    const made = await createPr(create.repo, create.issue, create.title, create.base);
    if (made) await refreshOpenPrs();  // the re-render replaces this button
    if (!made || button.isConnected) { busy(false); button.disabled = false; }
  });
  return button;
}

function coverageRepo(row, checks, ticket) {
  // Commits not on production (or dropped) are listed; the ones on both sit behind a Show/Hide row in the same table.
  const open = row.commits.filter((c) => !c.prod || c.dropped_qa || c.dropped_prod);
  const done = row.commits.filter((c) => !open.includes(c));
  const shown = open.slice(0, COVERAGE_OPEN_LIMIT);
  const checked = checks && checks[row.repo] && checks[row.repo].checked_at;
  const doneRows = done.map((c) => coverageCommit(c, row.url, true));
  const toggle = h("button", { type: "button", class: "cov-toggle-btn", "aria-expanded": "false" });
  const label = (expanded) => `${expanded ? "▾ Hide" : "▸ Show"} ${done.length} commit${done.length === 1 ? "" : "s"} on QA and production`;
  toggle.textContent = label(false);
  toggle.addEventListener("click", () => {
    const expanded = toggle.getAttribute("aria-expanded") !== "true";
    toggle.setAttribute("aria-expanded", String(expanded));
    toggle.textContent = label(expanded);
    for (const r of doneRows) r.hidden = !expanded;
  });
  return h("section", { class: "cov-repo", "data-repo": row.repo },
    h("div", { class: "cov-repo-head" },
      h("h4", {}, row.repo),
      row.branches.length ? h("span", { class: "cov-branches-label" }, row.branches.length === 1 ? "branch" : "branches") : null,
      row.branches.map((b) => h("code", { class: "br-chip from cov-branch", title: `Branch ${b}` }, b))),
    h("div", { class: "cov-sub" },
      h("p", { class: "note cov-meta", title: "Date of the newest commit that reached QA and production" },
        `QA ${shortDate(row.last_qa_commit_at)} · Prod ${shortDate(row.last_prod_commit_at)}`,
        checked ? ` · checked ${ago(utc(checked))}` : ""),
      h("span", { class: "cov-chips" }, coverageChip("On QA", row.on_qa, row.total, { env: "QA", base: "qa-release", repo: row.repo, issue: ticket.issue, title: ticket.title }),
        coverageChip("On production", row.on_prod, row.total, { env: "production", base: COVERAGE_PROD_BASE[row.repo] || "prod-release", repo: row.repo, issue: ticket.issue, title: ticket.title }))),
    h("div", { class: "cov-table-wrap" }, h("table", { class: "cov-commits" },
      coverageColumns(),
      h("tbody", {},
        shown.map((c) => coverageCommit(c, row.url, false)),
        open.length > shown.length ? h("tr", {}, h("td", { colspan: 6, class: "note" }, `…and ${open.length - shown.length} more not on production`)) : null,
        done.length ? h("tr", { class: "cov-toggle" }, h("td", { colspan: 6 }, toggle)) : null,
        doneRows))));
}

// ---- the release date on Timeline's Roadmap ------------------------------------------------------------------
// t.plan from the server (planned_release): {date, days, soon, state}. Shown on Coverage and Releases as a pill with the
// date, how far off it is and where the ticket stands, coloured green (ready or out), amber (near and not ready),
// red (the date passed, or QA blocked when it is near) or neutral.
const PLAN_STATE = {
  released: ["out", "It is on production: the release notes or the code say so."],
  live: ["live", "Timeline says Live."],
  late: ["date passed", "The date has passed and it is not on production."],
  ready: ["ready", "QA approved: ready for this release."],
  on_qa: ["on QA", "On QA (or waiting for QA to start), not QA approved yet."],
  blocked: ["QA blocked", "QA found a problem: not ready."],
  dev: ["not on QA", "Still before QA: not ready."],
};
const PLAN_DONE = ["released", "live"];
// Days from today to the date, counted here so the label stays right after midnight (the report is built less often).
function planDays(plan) {
  const [y, m, d] = plan.date.split("-").map(Number);
  const now = new Date();
  return Math.round((Date.UTC(y, m - 1, d) - Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())) / 86400000);
}
const planWhen = (days) => (days === 0 ? "today" : days === 1 ? "tomorrow" : days === -1 ? "yesterday" : days > 0 ? `in ${days} days` : `${-days} days ago`);
function planTone(plan) {
  if (["released", "live", "ready"].includes(plan.state)) return "ok";
  return plan.state === "late" || plan.soon ? "warn" : "";
}
// Near and not ready, or passed: what the top bars point out.
const planAttention = (t) => Boolean(t && t.plan && ["bad", "warn"].includes(planTone(t.plan)));
const planDate = (iso, opts) => new Date(`${iso}T12:00:00`).toLocaleDateString("en-GB", opts || { day: "numeric", month: "short", year: "numeric" });
const planLongDate = (iso) => planDate(iso, { weekday: "long", day: "numeric", month: "long", year: "numeric" });
const planHint = (plan) => `Release date on Timeline's Roadmap: ${planLongDate(plan.date)}. ${(PLAN_STATE[plan.state] || ["", ""])[1]}`;
// "Release 15 Dec 2026 · in 4 days · ready", next to Timeline and Jira in a ticket's header.
function planChip(plan) {
  if (!plan) return null;
  const [word] = PLAN_STATE[plan.state] || [plan.state];
  return h("span", { class: "cov-status", title: planHint(plan) },
    h("span", { class: "note" }, "Release"),
    h("span", { class: `plan-pill ${planTone(plan)}` }, planDate(plan.date), PLAN_DONE.includes(plan.state) ? null : ` · ${planWhen(planDays(plan))}`, ` · ${word}`));
}
// The line under a ticket's header: when it is planned for production and what that means for it now. Left out when a
// flag already says it (the date passed, or it is near and not ready).
function planNote(t) {
  const plan = t && t.plan;
  if (!plan || [...(t.flags || []), ...(plan.flags || [])].some((f) => String(f.key).startsWith("release_"))) return null;
  const days = planDays(plan);
  const when = `${planLongDate(plan.date)}${PLAN_DONE.includes(plan.state) ? "" : ` (${planWhen(days)})`}`;
  const now = {
    released: "It is on production.", live: "Timeline says Live.",
    late: "The date has passed and it is not on production yet.",
    ready: "QA approved: ready to go with that release, so not being on production yet is expected.",
    on_qa: "On QA, not QA approved yet.", blocked: "QA blocked: not ready yet.", dev: "Still before QA: not ready yet.",
  }[plan.state] || "";
  return h("p", { class: `plan-note ${planTone(plan)}` }, h("span", { class: "plan-note-mark", "aria-hidden": "true" }, "▸"),
    h("span", {}, h("strong", {}, "Release date "), `on Timeline's Roadmap: ${when}. ${now}`));
}

// The short form for list rows.
function planTag(plan) {
  if (!plan) return null;
  return h("span", { class: `plan-tag ${planTone(plan)}`, title: planHint(plan) }, "Release ", planDate(plan.date, { day: "numeric", month: "short" }));
}
// The next planned release among the tickets: {date, tickets, ready}, and how many dates passed without a release.
function nextPlanned(tickets) {
  const open = tickets.filter((t) => t.plan && !PLAN_DONE.includes(t.plan.state));
  const late = open.filter((t) => t.plan.state === "late");
  const dates = [...new Set(open.filter((t) => t.plan.state !== "late").map((t) => t.plan.date))].sort();
  if (!dates.length) return { next: null, late };
  const on = open.filter((t) => t.plan.date === dates[0]);
  return { next: { date: dates[0], tickets: on, ready: on.filter((t) => t.plan.state === "ready").length }, late };
}

const COVERAGE_STAGE = { "before qa": "Before QA", "in qa": "In QA", "qa blocked": "QA blocked", "qa approved": "QA approved", live: "Live" };
const COVERAGE_FLAG_TONE = { missing: "overdue", warn: "soon" };
const hasFlags = (t) => Boolean(t.flags && t.flags.length);

const COVERAGE_PROD_BASE = { "duell-admin": "master" };

// Open PRs into the release branches, so a PR made from here keeps its number on the chip until it is merged.
const openPrs = { map: new Map(), merged: new Map(), closed: new Set(), checkedAt: new Map(), refreshing: new Set(), report: null, results: null, loaded: false };
const spinner = () => h("span", { class: "cov-spin", role: "img", "aria-label": "Loading" });
const openPrKey = (repo, issue, base) => `${repo}|${issue}|${base}`;
function redrawPrViews() {
  if (openPrs.report && openPrs.results && openPrs.results.isConnected) renderCoverage(openPrs.report, openPrs.results);
  fillGuardSlots();
}
async function refreshOpenPrs() {
  try {
    const { prs } = await api("/api/pr/open");
    openPrs.map = new Map(prs.filter((p) => p.issue).map((p) => [openPrKey(p.repo, p.issue, p.base), p]));
    // A newly open PR for the same slot supersedes an earlier refreshed merged/closed state.
    for (const key of openPrs.map.keys()) {
      openPrs.merged.delete(key);
      openPrs.closed.delete(key);
    }
  } catch { /* without gh the chips just offer Create PR */ }
  openPrs.loaded = true;
  redrawPrViews();
}
async function refreshPrStatus(repo, issue, base, number) {
  const key = openPrKey(repo, issue, base);
  if (openPrs.refreshing.has(key)) return null;
  openPrs.refreshing.add(key);
  redrawPrViews();
  try {
    const pr = await api(`/api/pr/status?repo=${encodeURIComponent(repo)}&number=${encodeURIComponent(number)}`);
    openPrs.checkedAt.set(key, Date.now());
    const entry = { ...pr, repo, base, issue: String(issue) };
    if (pr.state === "merged") {
      openPrs.map.delete(key);
      openPrs.closed.delete(key);
      openPrs.merged.set(key, entry);
      toast(`PR #${pr.number} is merged. Click Check again to update commit status.`);
    } else if (pr.state === "closed") {
      openPrs.map.delete(key);
      openPrs.merged.delete(key);
      openPrs.closed.add(key);
      toast(`PR #${pr.number} was closed without merging.`);
    } else {
      openPrs.merged.delete(key);
      openPrs.closed.delete(key);
      openPrs.map.set(key, entry);
      toast(`PR #${pr.number} is still open.`);
    }
    return entry;
  } catch (error) {
    toast(error.message, true);
    return null;
  } finally {
    openPrs.refreshing.delete(key);
    redrawPrViews();
  }
}

function coverageTicket(t, checks, actions = {}) {
  const [label, baseTone, hint] = COVERAGE_STATE[t.state] || [t.state, "", ""];
  const tone = t.section === "dev" && t.state !== "dropped" ? "" : baseTone;  // not being on QA yet is normal in development
  return h("section", { class: `card cov-card cov-ticket ${t.state}${hasFlags(t) && !t.ignored ? " flagged" : ""}${t.ignored ? " ignored" : ""}`, "data-issue": t.issue },
    h("div", { class: "cov-head" },
      h("a", { class: "issue", href: `#/task/${t.issue}` }, `#${t.issue}`),
      h("span", { class: "cov-title note", title: t.title }, t.title || (t.ignored && t.ignored.title)),
      openInTimeline(t.issue, t.url),
      t.absent ? null : h("span", { class: `badge ${tone}`, title: hint }, label),
      // Coverage's own ignore list (not the Releases page's); rare, so it sits in the ⋯ menu as on Releases.
      actions.ignore && !t.ignored ? moreButton("More actions for this ticket", [["Ignore on this page",
        "Not a real problem: take it off this page's groups and counts. It is kept under Ignored.", () => actions.ignore(t)]]) : null,
      h("span", { class: "cov-statuses" },
        t.timeline ? h("span", { class: "cov-status", title: "Where the task is in Timeline" },
          h("span", { class: "note" }, "Timeline"), h("span", { class: "cov-stage" }, COVERAGE_STAGE[t.timeline.release_state] || t.timeline.release_state || "Unknown")) : null,
        planChip(t.plan),
        jiraColumns.length ? h("span", { class: "cov-jira", title: "Status on the Jira board. The pencil moves the card or adds the ticket to the board." },
          h("span", { class: "note" }, "Jira"), jiraStatusCell({ issue_number: t.issue })) : null),
      t.unread && t.unread.length ? h("span", { class: "note", title: "These repos could not be read, so the ticket may be incomplete." }, `not read: ${t.unread.join(", ")}`) : null),
    ignoreBar(t, actions, "Not among the tickets the last check listed: closed in Timeline, old and fully on production, or no longer subscribed."),
    planNote(t),
    hasFlags(t) ? h("ul", { class: "cov-flags" }, t.flags.map((f) =>
      h("li", { class: `cov-flag ${f.level}` }, h("span", { class: `badge ${COVERAGE_FLAG_TONE[f.level] || ""}` }, f.level === "missing" ? "Mismatch" : "Check"), " ", f.text))) : null,
    Object.values(t.repos).map((row) => coverageRepo(row, checks, t)));
}

// Coverage's info chips for the Roadmap: the next planned release date and the dates that passed without a release.
function planInfo(tickets) {
  const { next, late } = nextPlanned(tickets);
  return [
    next ? ["Next release", `${planDate(next.date, { weekday: "short", day: "numeric", month: "short" })} · ${plural(next.tickets.length, "ticket")}`,
      `Planned on Timeline's Roadmap for ${planLongDate(next.date)} (${planWhen(planDays(next))}): ${next.tickets.map((t) => `#${t.issue}`).join(", ")}. ${next.ready} QA approved.`,
      next.tickets.some(planAttention) ? "warn" : ""] : null,
    late.length ? [`${plural(late.length, "release date")} passed`, late.map((t) => `#${t.issue}`).join(", "),
      "The release date on Timeline's Roadmap has passed and these are not on production.", "bad"] : null,
  ];
}

// Needs attention = Timeline and the code disagree (the server's flags) or a commit was dropped.
const coverageAttention = (t) => hasFlags(t) || t.state === "dropped";

function coverageBadge(t) {
  const [label, baseTone, hint] = COVERAGE_STATE[t.state] || [t.state, "", ""];
  if (hasFlags(t)) {
    const mismatch = t.flags.some((f) => f.level === "missing");
    return h("span", { class: `badge ${mismatch ? "overdue" : "soon"}`, title: t.flags.map((f) => f.text).join(" ") }, mismatch ? "Mismatch" : "Check");
  }
  const tone = t.section === "dev" && t.state !== "dropped" ? "" : baseTone;
  return h("span", { class: `badge ${tone}`, title: hint }, label);
}

function coverageRow(t, selected, pick) {
  const ig = t.ignored;
  const row = h("div", { class: `cov-li${selected ? " sel" : ""}`, role: "option", tabindex: selected ? "0" : "-1", "aria-selected": String(selected), "data-issue": t.issue },
    h("span", { class: `cov-dot ${ig ? "n-ignored" : `s-${t.section || "unknown"}`}` }),
    h("span", { class: "cov-li-num" }, `#${t.issue}`),
    h("span", { class: "cov-li-main" },
      h("span", { class: "cov-li-title", title: t.title }, t.title || (ig && ig.title) || "(no title)"),
      ig ? h("span", { class: "rel-ig-why", title: ig.note || "" }, ig.note || "No reason given", " · ", dayMonth(ig.ignored_at))
        : h("span", { class: "cov-li-line" },
          rail(t.timeline && t.timeline.stages ? { stages: t.timeline.stages } : null),  // Timeline's stage rail, as on the other pages
          planTag(t.plan))),
    t.absent ? null : coverageBadge(t));
  row.addEventListener("click", () => pick(String(t.issue), false));
  row.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") { event.preventDefault(); pick(String(t.issue), false); }
  });
  return row;
}

function timelineErrorSummary(raw) {
  const text = String(raw || "").trim();
  if (/401|403|authentication|credentials|token/i.test(text)) {
    return { title: "Timeline authentication failed", detail: "Your Timeline credentials were rejected or have expired." };
  }
  if (/remotedisconnected|connection aborted|connectionerror|max retries|failed to establish|timed out|timeout|unreachable|refused|reset/i.test(text)) {
    return { title: "Could not connect to Timeline", detail: "Timeline closed the connection or could not be reached." };
  }
  return { title: "Timeline could not be read", detail: "Timeline returned an unexpected error." };
}

function timelineErrorState(raw, onRetry, subject) {
  const { title, detail } = timelineErrorSummary(raw);
  const details = String(raw || "").trim();
  const retry = onRetry ? h("button", { type: "button", class: "btn ghost", onclick: onRetry }, "Try again") : null;
  return h("section", { class: "cov-error-state", role: "alert" },
    h("h3", {}, title),
    h("p", { class: "note" }, `${detail} ${subject} is not shown because nothing is assumed from incomplete data. Everything will be re-fetched automatically the next time you open this page.`),
    retry ? h("div", { class: "cov-error-actions" }, retry) : null,
    details ? h("details", { class: "cov-error-details" },
      h("summary", {}, "Technical details"),
      h("pre", {}, details)) : null);
}

function renderCoverage(report, results) {
  openPrs.report = report;
  openPrs.results = results;
  if (report.timeline_error) {
    if (coverageView.info) put(coverageView.info);
    if (coverageView.tiles) put(coverageView.tiles);
    put(results, timelineErrorState(report.timeline_error, coverageView.retry, "Release coverage"));
    return;
  }
  const tickets = report.tickets;
  const ignored = report.ignored || [];  // Coverage's own ignore list, already taken out of `tickets` by the server
  const left = report.hidden ? report.hidden.closed + report.hidden.retired : 0;
  const sectionOf = (t) => t.section || "unknown";
  const info = [
    report.authors && report.authors.length ? ["Your commits as", report.authors.join(", ")] : null,
    report.subscribed_only ? ["Only tickets", "you are subscribed to"] : null,
    left ? [`${left} left out`, "closed or fully on production", report.hidden ? `${report.hidden.closed} closed in Timeline (left out for good), ${report.hidden.retired} old and fully on production (back when you commit something newer)` : ""] : null,
    ...planInfo(tickets),
  ].filter(Boolean);
  const head = [
    Object.entries(report.errors || {}).map(([repo, message]) => h("p", { class: "error", role: "alert" }, `${repo} could not be read: ${message}`)),
  ];
  // The info chips sit in the top bar, next to Check again.
  if (coverageView.info) put(coverageView.info, info.map(([a1, b1, hint, tone]) => h("span", { class: `cov-info-chip${tone ? ` ${tone}` : ""}`, title: hint || "" }, a1, " ", h("strong", {}, b1))));
  if (!tickets.length && !ignored.length) {
    if (coverageView.tiles) put(coverageView.tiles);
    put(results, head, h("p", { class: "cov-empty" }, "No tickets found in the last 12 months of your commits."));
    return;
  }

  const tiles = coverageView.tiles || h("div", { class: "cov-tiles" });  // lives in the top bar, after the info chips
  const list = h("div", { class: "cov-list", role: "listbox", "aria-label": "Tickets" });
  const detail = h("div", { class: "cov-detail" });
  const search = h("input", { type: "search", class: "cov-search", placeholder: "Search ticket or title", "aria-label": "Search tickets" });
  search.value = coverageView.query;
  const attention = tickets.filter(coverageAttention);
  const tileDefs = [["attention", "Needs attention", attention.length],
    ...COVERAGE_SECTION_ORDER.map((key) => [key, COVERAGE_SECTIONS[key][0], tickets.filter((t) => sectionOf(t) === key).length]).filter((d) => d[2]),
    ...(ignored.length ? [["ignored", "Ignored", ignored.length]] : [])];
  if (coverageView.filter && !tileDefs.some(([key]) => key === coverageView.filter)) coverageView.filter = "";  // its tile is gone

  // Groups shown in the list: the filter picks one (or none = all); attention tickets lead and are not repeated below.
  function groups() {
    const q = coverageView.query.trim().toLowerCase().replace(/^#/, "");
    const match = (t) => !q || String(t.issue).includes(q) || String(t.title || "").toLowerCase().includes(q);
    const f = coverageView.filter;
    // Ignored tickets are only listed under their own tile, never in the groups.
    if (f === "ignored") {
      const shown = ignored.filter((t) => match(t) || String(t.ignored.note).toLowerCase().includes(q));
      return shown.length ? [["ignored", "Ignored", shown]] : [];
    }
    const out = [];
    if (!f || f === "attention") out.push(["attention", "Needs attention", tickets.filter((t) => coverageAttention(t) && match(t))]);
    for (const key of COVERAGE_SECTION_ORDER) {
      if (f && f !== key) continue;
      out.push([key, COVERAGE_SECTIONS[key][0], tickets.filter((t) => sectionOf(t) === key && match(t) && (f === key || !coverageAttention(t)))]);
    }
    return out.filter((g) => g[2].length);
  }
  const folded = (key) => key !== "attention" && key !== "ignored" && Boolean(coverageView.collapsed[key]) && !coverageView.filter && !coverageView.query.trim();

  // Both answer with the report as the page shows it, Coverage's ignore list applied; nothing is rebuilt.
  const actions = {
    ignore: async (t) => {
      const note = await askDialog({
        title: `Ignore #${t.issue} on this page?`,
        text: "It leaves Needs attention, the stage groups and the counts on this page; the Releases page keeps its own list. Nothing changes in Timeline or git, and the check still reads it; it is kept under Ignored, where you can bring it back.",
        label: "Why (optional, for later)", placeholder: "e.g. the missing commits were reverted", ok: "Ignore",
      });
      if (note === null) return;
      try {
        const { report: next } = await postJson("/api/coverage/ignore", { issue: t.issue, note, title: t.title || "" });
        if (next) renderCoverage(next, results);
        toast(`#${t.issue} is ignored on this page. It is listed under Ignored.`);
      } catch (error) { toast(error.message, true); }
    },
    unignore: async (t) => {
      try {
        const { report: next } = await api(`/api/coverage/ignore/${encodeURIComponent(t.issue)}`, { method: "DELETE", headers: writeHeaders });
        if (next) renderCoverage(next, results);
        toast(`#${t.issue} is back on the page.`);
      } catch (error) { toast(error.message, true); }
    },
  };

  function draw(focus) {
    const shown = groups();
    const flat = shown.flatMap(([key, , items]) => (folded(key) ? [] : items));
    if (!flat.some((t) => String(t.issue) === coverageView.selected)) coverageView.selected = flat.length ? String(flat[0].issue) : "";
    put(tiles, tileDefs.map(([key, label, count]) => {
      const tile = h("button", { type: "button", class: `cov-tile${key === "attention" ? " attn" : ""}${count ? "" : " zero"}${coverageView.filter === key ? " on" : ""}`, "aria-pressed": String(coverageView.filter === key) },
        h("strong", {}, count), h("span", {}, label));
      tile.addEventListener("click", () => { coverageView.filter = coverageView.filter === key ? "" : key; draw(false); });
      return tile;
    }));
    put(list, shown.length ? shown.flatMap(([key, label, items]) => [
      key === "attention"
        ? h("div", { class: "cov-gh attn" }, label, h("span", { class: "count" }, items.length))
        : key === "ignored"
        ? h("div", { class: "cov-gh", title: "Tickets you took off this page (its own list, not the Releases page's). Click one to see why or to bring it back." },
          h("span", { class: "cov-dot n-ignored" }), label, h("span", { class: "count" }, items.length))
        : (() => {
          const gh = h("button", { type: "button", class: "cov-gh", title: COVERAGE_SECTIONS[key][1], "aria-expanded": String(!folded(key)) },
            h("span", { class: `cov-dot s-${key}` }), label, h("span", { class: "count" }, items.length), h("span", { class: "cov-fold" }, folded(key) ? "▸" : "▾"));
          gh.addEventListener("click", () => {
            if (coverageView.filter || coverageView.query.trim()) return;
            coverageView.collapsed[key] = !folded(key);
            draw(false);
          });
          return gh;
        })(),
      ...(folded(key) ? [] : items.map((t) => coverageRow(t, String(t.issue) === coverageView.selected, pick))),
    ]) : h("p", { class: "cov-empty" }, tickets.length || coverageView.query.trim() ? "No tickets match."
      : "Every ticket is ignored on this page. Pick Ignored to see them."));
    const current = (coverageView.filter === "ignored" ? ignored : tickets).find((t) => String(t.issue) === coverageView.selected);
    put(detail, current ? [coverageTicket(current, report.checks, actions),
      current.absent ? null : h("p", { class: "note cov-stage-hint" }, (COVERAGE_SECTIONS[sectionOf(current)] || [])[1] || "")] : null);
    if (focus) { const on = list.querySelector('[aria-selected="true"]'); if (on) on.focus(); }
  }
  function pick(issue, focus) { coverageView.selected = issue; draw(focus); }

  list.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const rows = [...list.querySelectorAll(".cov-li")];
    const at = rows.findIndex((r) => r.getAttribute("aria-selected") === "true");
    const next = rows[Math.max(0, Math.min(rows.length - 1, at + (event.key === "ArrowDown" ? 1 : -1)))];
    if (!next) return;
    event.preventDefault();
    pick(next.dataset.issue, true);
  });
  search.addEventListener("input", () => { coverageView.query = search.value; draw(false); });

  draw(false);
  const layout = h("div", { class: "cov-layout" }, h("div", { class: "cov-side" }, search, list), detail);
  put(results, head, layout);
  // The page itself does not scroll: the two boxes fill what is left of the window and each scrolls on its own.
  const fit = () => {
    if (!layout.isConnected) { window.removeEventListener("resize", fit); return; }
    layout.style.height = window.matchMedia("(max-width: 1000px)").matches ? "" : `${Math.max(320, window.innerHeight - layout.getBoundingClientRect().top - (parseFloat(getComputedStyle(main).paddingBottom) || 0))}px`;
  };
  if (coverageView.fit) window.removeEventListener("resize", coverageView.fit);
  coverageView.fit = fit;
  window.addEventListener("resize", fit);
  fit();
}

// The popup behind Check again: every step the rebuild goes through, with how long each took.
function coverageProgress(title = "Checking release coverage",
  text = "Reading git in both repositories and asking Timeline. Nothing is changed or pushed; closing this window does not stop the check.") {
  const steps = h("ol", { class: "cov-steps" });
  const total = h("span", { class: "note" });
  const problem = h("p", { class: "tl-modal-problem", role: "alert", hidden: true });
  const close = h("button", { type: "button", class: "btn ghost" }, "Hide, keep running");
  const dialog = h("dialog", { class: "tl-dialog tl-modal cov-progress", "aria-label": title });
  const started = Date.now();
  const stop = () => dialog.close();
  close.addEventListener("click", stop);
  dialog.append(h("div", { class: "cov-progress-body" },
    h("header", {}, h("h2", {}, title), h("button", { type: "button", class: "tl-dialog-x", "aria-label": "Close", onclick: stop }, "×")),
    h("p", { class: "tl-modal-text" }, text),
    steps, problem,
    h("footer", {}, total, close)));
  dialog.addEventListener("close", () => { clearInterval(tick); dialog.remove(); });
  const tick = setInterval(() => { total.textContent = `${Math.round((Date.now() - started) / 1000)} s`; }, 500);
  document.body.append(dialog);
  dialog.showModal();
  const draw = (log, failed) => put(steps, (log || []).map((entry) => h("li", { class: entry.running ? "running" : failed && entry === log[log.length - 1] ? "failed" : "done" },
    entry.running ? spinner() : h("span", { class: "cov-step-mark", "aria-hidden": "true" }, failed && entry === log[log.length - 1] ? "✗" : "✓"),
    h("span", { class: "cov-step-text" }, entry.text),
    h("span", { class: "cov-step-time" }, entry.seconds === null || entry.seconds === undefined ? "" : `${entry.seconds} s`))));
  return {
    update: (log) => { if (dialog.isConnected) draw(log, false); },
    done: (log, report) => {
      if (!dialog.isConnected) return;
      draw(log, false);
      clearInterval(tick);
      total.textContent = `Done in ${Math.round((Date.now() - started) / 1000)} s · ${report.tickets.length} ticket${report.tickets.length === 1 ? "" : "s"}`;
      close.textContent = "Close";
    },
    fail: (log, message) => {
      if (!dialog.isConnected) return;
      draw(log, true);
      clearInterval(tick);
      problem.textContent = message;
      problem.hidden = false;
      total.textContent = "Stopped";
      close.textContent = "Close";
    },
  };
}

async function checkCoverage(results, stamp, button, force) {
  coverageView.retry = () => checkCoverage(results, stamp, button, true);
  button.disabled = true;
  openPrs.loaded = false;
  let progress = null;
  let hadReport = false;
  try {
    let { report, step, log } = await api("/api/coverage");
    const valid = Boolean(report && !report.timeline_error);
    if (valid) {
      hadReport = true;
      renderCoverage(report, results);
      setStamp(stamp, report.generated_at, utc);
      refreshOpenPrs();
    }
    const stale = !valid || Date.now() - new Date(utc(report.generated_at)).getTime() > COVERAGE_STALE_MS;
    if (force || stale) {
      stamp.textContent = "";
      // Every rebuild shows its steps, also the one the page starts by itself (no report yet, or an old one).
      progress = coverageProgress();
      if (step) progress.update(log);  // a rebuild already running (the startup check): its steps so far
      if (!valid) {
        if (coverageView.info) put(coverageView.info);
        if (coverageView.tiles) put(coverageView.tiles);
        put(results, loader("Reading git in both repositories…"));
      }
      const poll = setInterval(async () => {
        try {
          const { log } = await api("/api/coverage");
          if (progress) progress.update(log);
        } catch { /* the build request reports real errors */ }
      }, 700);
      try {
        ({ report } = await api("/api/coverage", { method: "POST", headers: { "X-Timeline-Desk": "1" } }));
      } finally {
        clearInterval(poll);
      }
      openPrs.merged.clear();
      openPrs.closed.clear();
      openPrs.checkedAt.clear();
      const latestLog = (await api("/api/coverage").catch(() => ({}))).log;
      if (report && report.timeline_error) {
        stamp.textContent = "";
        renderCoverage(report, results);
        if (progress) progress.fail(latestLog, timelineErrorSummary(report.timeline_error).title);
      } else {
        renderCoverage(report, results);
        setStamp(stamp, report.generated_at, utc);
        refreshOpenPrs();
        if (progress) progress.done(latestLog, report);
      }
    }
  } catch (error) {
    if (progress) progress.fail((await api("/api/coverage").catch(() => ({}))).log, error.message);
    stamp.textContent = "";
    for (const old of results.querySelectorAll(".page-loading")) old.remove();
    if (!hadReport) {
      if (coverageView.info) put(coverageView.info);
      if (coverageView.tiles) put(coverageView.tiles);
      put(results, timelineErrorState(error.message, coverageView.retry, "Release coverage"));
    } else {
      results.prepend(h("p", { class: "error", role: "alert" }, error.message));
    }
  } finally {
    button.disabled = false;
  }
}

async function showCoverage(force) {
  const view = currentView();
  // The Jira board's columns and the column each ticket is in; without the board the Jira control is left out.
  useJiraBoard(await api("/api/jira/board").catch(() => null));
  const results = h("div", { id: "coverage-results" });
  const stamp = h("span", { class: "stamp" });
  const check = h("button", { type: "button", class: "btn ghost" }, "Check again");
  check.addEventListener("click", () => checkCoverage(results, stamp, check, true));
  coverageView.info = h("div", { class: "cov-info" });
  coverageView.tiles = h("div", { class: "cov-tiles" });
  put(view, h("div", { class: "cov-page" },
    h("div", { class: "cov-page-head" }, check, stamp, coverageView.info, coverageView.tiles),
    results));
  await checkCoverage(results, stamp, check, Boolean(force));
}

// ---- releases: the GitHub release notes, and where my tickets stand by them ----------------------------
// Built by release_notes.py from the GitHub releases of both repos (QA pre-releases and production releases)
// and Timeline. Read only, apart from the ignore list and the Jira chip (the Task page's control). Four tabs:
// Mismatches (where the notes and Timeline disagree), Release notes, My tickets and Ignored, each a list on
// the left and the picked item on the right.
const RELEASES_STALE_MS = 30 * 60 * 1000;
const NOTE_STATE = {
  dropped: ["Dropped", "overdue", "Listed in a QA release, missing from a newer QA release and in no production release since: neither on QA nor on production."],
  on_qa: ["On QA", "soon", "Listed in the newest QA release, not on production yet."],
  released: ["Released", "ok", "Listed in a production release, and in no QA release after it."],
  none: ["No note", "", "No release note of the period lists it."],
};
const NOTE_FLAG = { missing: ["Mismatch", "overdue"], warn: ["Check", "soon"], wait: ["Waiting for QA", "wait"], info: ["Long on QA", ""] };
// Only these make a ticket a mismatch: `wait` (on QA, Timeline waits for a tester to start QA) and `info` are not ours to fix.
const NOTE_LOUD = ["missing", "warn"];
const NOTE_GROUPS = [
  ["attention", "Mismatch with Timeline", "The release notes and Timeline disagree."],
  ["dropped", "Dropped", NOTE_STATE.dropped[2]],
  ["on_qa", "On QA", NOTE_STATE.on_qa[2]],
  ["released", "Released", NOTE_STATE.released[2]],
  ["none", "In no release note", "Not listed in any release note of the period: normal for a ticket in development."],
];
// The Mismatches tab groups a ticket by its worst flag.
const MISMATCH_GROUPS = [
  ["missing", "Mismatch", "The release notes and Timeline clearly disagree, or the ticket is neither on QA nor on production."],
  ["warn", "Check", "Probably a stage nobody updated, or a ticket that is meant to come back: worth a look."],
  ["wait", "Waiting for QA", "On the QA server, development and testing done: Timeline says QA pending until a tester starts QA. Nothing to do on our side."],
  ["info", "Long on QA, not on production yet", "On QA through 3 QA releases or for 14 days or more, without a production release."],
];
const KIND_LABEL = { qa: "QA", prod: "Production" };
const RELEASE_REPOS = ["", "duell-admin", "duell-pos"];
const RELEASE_MODES = ["mismatches", "releases", "tickets", "ignored"];
const releasesView = (() => {
  const saved = loadPref("releases.view", {}) || {};
  return {
    mode: RELEASE_MODES.includes(saved.mode) ? saved.mode : "mismatches",
    repo: RELEASE_REPOS.includes(saved.repo) ? saved.repo : "",
    kind: ["", "qa", "prod"].includes(saved.kind) ? saved.kind : "",
    mine: saved.mine === true,
    query: "", selected: "", ticket: "", flagged: "", ignoredSel: "", collapsed: { none: true }, ignored: new Map(),
  };
})();
const worstFlag = (t) => ["missing", "warn", "wait", "info"].find((l) => (t.flags || []).some((f) => f.level === l)) || null;
// A ticket's Timeline page: its own URL when it is one of yours, else the report's one-board template (ticket_url).
const releaseTicketUrl = (issue, t) => (t && t.url) || timelineUrls.get(String(issue))
  || (releasesView.ticketUrl && /^\d+$/.test(String(issue)) ? releasesView.ticketUrl.replace("{issue}", String(issue)) : null);
// A draft's tag is not taken yet (another draft or the published release can carry it), so a draft goes by its id.
const releaseKey = (r) => (r.draft ? `${r.repo}|draft:${r.id}` : `${r.repo}|${r.tag}`);
const noteAttention = (t) => Boolean(t && (t.flags || []).some((f) => NOTE_LOUD.includes(f.level)));
// The mark between the Notes and Timeline pills: ≠ they disagree, ≈ on QA while Timeline waits for QA to start,
// · they agree (long on QA, only on the Mismatches list).
const NOTE_VS = {
  missing: ["≠", "The release notes and Timeline disagree"],
  warn: ["≠", "The release notes and Timeline disagree"],
  wait: ["≈", "The code is on the QA server; Timeline waits for a tester to start QA"],
  info: ["·", "Agree, but long on QA"],
};
function noteVs(t, withInfo = false) {
  const level = t && worstFlag(t);
  if (!level || (level === "info" && !withInfo)) return null;
  return h("span", { class: `rel-vs ${level}`, title: NOTE_VS[level][1] }, NOTE_VS[level][0]);
}
const dayMonth = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
};
// A draft is not published: it goes by the day in its name (the release it is prepared for), else the day it was created.
const releaseDay = (r) => (r.draft ? (r.planned_for ? planDate(r.planned_for) : dayMonth(r.created_at)) : dayMonth(r.published_at));
const DRAFT_HINT = "A draft on GitHub: not published yet. Where a ticket stands (On QA, Released, Dropped) is judged by published releases only; the draft being prepared does explain checks, since the team deploys first and publishes the note after.";
// The newest draft of a repository and kind is the release being prepared (`upcoming`); older ones are leftovers.
const draftWhy = (d) => (d.upcoming ? "The release being prepared: a ticket it lists is not flagged for what it will publish."
  : "An older draft (a newer one exists, or its tag is published): it explains no check.");
const draftPill = () => h("span", { class: "rel-draft-pill", title: DRAFT_HINT }, "Draft");
// On a ticket row: the drafts that name it (the release being prepared).
function draftTag(t) {
  const drafts = (t && t.drafts) || [];
  if (!drafts.length) return null;
  return h("span", { class: "rel-draft-tag", title: drafts.map((d) => `${d.repo}: draft ${KIND_LABEL[d.kind].toLowerCase()} release ${d.tag}${d.planned_for ? ` for ${planDate(d.planned_for)}` : ""}`).join("\n") },
    "In draft", drafts.length > 1 ? ` ×${drafts.length}` : "");
}
function saveReleasesView() {
  savePref("releases.view", { mode: releasesView.mode, repo: releasesView.repo, kind: releasesView.kind, mine: releasesView.mine });
}

// Timeline's stage and the notes' state as coloured pills, so the two sides of a mismatch stand out.
const STAGE_TONE = { "before qa": "dev", "in qa": "qa", "qa blocked": "blocked", "qa approved": "approved", live: "live" };
// Timeline's own stage name follows in brackets when it says more than the release state: Before QA (QA pending).
function stagePill(status) {
  const stage = status && status.release_state;
  const label = status ? COVERAGE_STAGE[stage] || stage || "Unknown" : "Not read";
  const detail = String((status && status.stage_status) || "").trim();
  const more = detail && detail.toLowerCase() !== label.toLowerCase();
  return h("span", { class: `rel-pill st-${STAGE_TONE[stage] || "unknown"}`, title: more ? `Where the task is in Timeline: ${detail}` : "Where the task is in Timeline" },
    label, more ? h("span", { class: "rel-pill-sub" }, ` (${detail})`) : null);
}

function notePill(state) {
  const [label, , hint] = NOTE_STATE[state] || [state, "", ""];
  return h("span", { class: `rel-pill ns-${state}`, title: hint }, label);
}

function stageChip(status) {
  if (!status) return null;
  return h("span", { class: "cov-status", title: "Where the task is in Timeline" }, h("span", { class: "note" }, "Timeline"), stagePill(status));
}

// The ticket's column on the Jira board, with the pencil that moves it or adds it (the Task page's control).
// Left out when the board could not be read.
function jiraChip(issue) {
  if (!jiraColumns.length) return null;
  return h("span", { class: "cov-jira", title: "Status on the Jira board. The pencil moves the card or adds the ticket to the board." },
    h("span", { class: "note" }, "Jira"), jiraStatusCell({ issue_number: issue }));
}

const JIRA_ON_QA = "On QA";  // the Jira column of the tickets on the QA server; the columns after it have passed QA

// Per repository: your tickets in its current QA release against the Jira board. A QA release keeps listing a
// ticket until it goes to production, so a card On QA or in a later column (Ready for Release, Done) agrees with
// it: QA is done or under way. Only a card still before On QA (or not on the board) differs (`behindQa`). The
// other way round, a card in the On QA column itself that no current QA release lists differs (`notListed`): it
// counts against the repositories whose notes list it, or every repository when no note does. Another ticket of
// the note whose card is On QA or later counts on both sides.
function qaJiraSync(report) {
  const qaAt = jiraColumns.indexOf(JIRA_ON_QA);
  if (qaAt < 0) return new Map();
  const current = (report.releases || []).filter((r) => r.kind === "qa" && r.current);
  const pastQa = (issue) => jiraStatuses.has(issue) && jiraColumns.indexOf(jiraStatuses.get(issue)) >= qaAt;
  const reached = [...jiraStatuses.keys()].filter(pastQa);
  const onQa = [...jiraStatuses].filter(([, status]) => status === JIRA_ON_QA).map(([issue]) => issue);
  const listed = new Set(current.flatMap((r) => r.tickets.map(String)));
  const rows = new Map([...(report.tickets || []), ...(report.ignored || [])].map((t) => [String(t.issue), t]));
  const notesRepos = (issue) => Object.keys((rows.get(issue) || {}).repos || {});
  return new Map(current.map((r) => {
    const inNote = new Set(r.tickets.map(String));
    const release = [...new Set([...r.mine.map(String), ...reached.filter((i) => inNote.has(i))])];
    const strays = onQa.filter((i) => !listed.has(i) && (!notesRepos(i).length || notesRepos(i).includes(r.repo)));
    return [r.repo, {
      release: r, inRelease: release.length, pastQa: release.filter(pastQa).length + strays.length,
      behindQa: release.filter((i) => !pastQa(i)),
      notListed: strays,
    }];
  }));
}

// The QA server line in the top bar: per repository its newest QA release (what QA is testing now) and
// whether the Jira board's On QA column holds the same tickets. qaServerProblems lists, under the bar and only
// when something differs, each ticket that does, with the Jira pencil.
function qaServerLine(report, sync, openRelease) {
  const newest = Object.entries(report.newest_qa || {});
  if (!newest.length) return null;
  const current = qaCurrentReleases(report);
  return h("span", { class: "rel-qa-line" },
    newest.map(([repo, ref]) => {
      const r = current.get(repo);
      const s = sync.get(repo);
      const off = s ? s.behindQa.length + s.notListed.length : 0;
      const tone = s ? (off ? " bad" : " ok") : "";
      return h("span", {
        class: `rel-qa-seg${tone}`,
        title: `${repo}: ${ref.tag} of ${dayMonth(ref.published_at)} is on the QA server. In release: your tickets it lists. On QA or later in Jira: those whose card is On QA or past it (Ready for Release, Done), plus On QA cards the release does not list. A card still before On QA differs.`
          + (s ? (off ? ` ${plural(off, "ticket")} differ${off === 1 ? "s" : ""}, listed under this bar.` : " They are the same tickets.") : " The Jira board could not be read."),
      },
        h("span", { class: "rel-qa-repo" }, repo),
        r ? h("button", { type: "button", class: "rel-qa-tag", title: `Open the note of ${ref.tag}`, onclick: () => openRelease(releaseKey(r)) }, ref.tag)
          : h("code", { class: "rel-qa-tag" }, ref.tag),
        h("span", { class: "rel-qa-count" }, h("strong", {}, s ? s.inRelease : (r ? r.mine.length : 0)), " in release"),
        s ? h("span", { class: "rel-qa-count" }, h("strong", {}, s.pastQa), " On QA or later in Jira") : null,
        s ? h("span", { class: "rel-qa-verdict" }, off ? `✗ ${off} differ${off === 1 ? "s" : ""}` : "✓ match") : null);
    }));
}

function qaServerProblems(report, sync) {
  const rows = new Map([...(report.tickets || []), ...(report.ignored || [])].map((t) => [String(t.issue), t]));
  const current = qaCurrentReleases(report);
  const titleOf = (issue, r) => (rows.get(issue) || {}).title || ((r && r.blocks.find((b) => String(b.issue) === issue)) || {}).title || "";
  // Each line in the ticket view's style, label and pill: Timeline (its live stage), Jira (with the pencil) and PR.
  // An On QA card that the QA release does not list says so; one the release lists needs no words.
  const line = (repo, issue, r, why) => h("li", {},
    h("span", { class: "rel-qa-repo" }, repo),
    h("a", { class: "issue", href: `#/task/${issue}` }, `#${issue}`),
    h("span", { class: "rel-qa-title", title: titleOf(issue, r) }, titleOf(issue, r)),
    why ? h("span", { class: "rel-qa-why" }, why) : null,
    h("span", { class: "cov-status", title: "Where the task is in Timeline" }, h("span", { class: "note" }, "Timeline"),
      stagePill((rows.get(issue) || {}).timeline || cache.statuses.get(issue) || null)),
    jiraChip(issue),  // its chip shows "✓ PR" when the card is marked PR created
    qaPrChip(repo, issue));
  const lines = [...sync].flatMap(([repo, s]) => {
    const r = current.get(repo);
    return [
      ...s.behindQa.map((i) => line(repo, i, r, null)),
      ...s.notListed.map((i) => line(repo, i, r, `not in ${s.release.tag}`)),
    ];
  });
  return lines.length ? h("ul", { class: "rel-qa-problems", "aria-label": "Tickets where the QA server and Jira differ" }, lines) : null;
}

// The ticket's PR into qa-release in that repository: from the PR guard's report (merged and open PRs of your
// planner, watchlist, workflow and Jira board tickets), with the live open-PR list for one made since.
function qaPrChip(repo, issue) {
  const live = openPrs.loaded && openPrs.map.get(openPrKey(repo, issue, "qa-release"));
  const known = cache.guard && cache.guard.prs && cache.guard.prs[issue] && cache.guard.prs[issue][repo];
  const pr = (known && known.prs["qa-release"]) || (live ? { number: live.number, url: live.url, state: "open" } : null);
  const checked = cache.guard && cache.guard.at ? ` Checked ${ago(cache.guard.at)}.` : "";
  const chip = (tone, text, title, url) => h("span", { class: "cov-status rel-qa-prs", title: title + checked },
    h("span", { class: "note" }, "PR"),
    url ? h("a", { class: `rel-qa-pr ${tone}`, href: url, target: "_blank", rel: "noopener noreferrer" }, text) : h("span", { class: `rel-qa-pr ${tone}` }, text));
  if (pr) {
    return pr.state === "merged"
      ? chip("ok", `#${pr.number} merged`, `PR #${pr.number} into qa-release is merged in ${repo}.`, pr.url)
      : chip("warn", `#${pr.number} open`, `PR #${pr.number} into qa-release is open in ${repo}, not merged yet.`, pr.url);
  }
  if (!known) return chip("", "not checked", "This ticket was not in the last PR check. It covers your planner, watchlist, workflow and Jira board tickets, and runs when the report is over 30 minutes old.");
  return chip("bad", known.branch === false ? "none, no branch" : "none",
    `No open or merged PR into qa-release in ${repo} (the 200 newest merged ones are read).${known.branch === false ? ` No branch with ${issue} in its name on GitHub either.` : ""}`);
}

const qaCurrentReleases = (report) => new Map((report.releases || []).filter((r) => r.kind === "qa" && r.current).map((r) => [r.repo, r]));

// A mismatch outranks the notes' own state; "long on QA" alone does not.
function noteBadge(t) {
  const worst = ["missing", "warn"].find((l) => (t.flags || []).some((f) => f.level === l));
  if (worst) return h("span", { class: `badge ${NOTE_FLAG[worst][1]}`, title: t.flags.map((f) => f.text).join(" ") }, NOTE_FLAG[worst][0]);
  return noteStateBadge(t.state);
}

function noteStateBadge(state) {
  const [label, tone, hint] = NOTE_STATE[state] || [state, "", ""];
  return h("span", { class: `badge ${tone}`, title: hint }, label);
}

function noteFlags(flags) {
  return flags && flags.length ? h("ul", { class: "cov-flags" }, flags.map((f) =>
    h("li", { class: `cov-flag ${f.level}` }, h("span", { class: `badge ${NOTE_FLAG[f.level][1]}` }, NOTE_FLAG[f.level][0]), " ", f.text))) : null;
}

// QA or Production as a small amber or green pill, next to a release's date now that the tag is set small.
const kindPill = (kind) => h("span", { class: `rel-kind-pill ${kind}` }, KIND_LABEL[kind]);

// A release as a small button: ✓ it lists the ticket, ✗ it skipped it. The date leads, the tag (only a sequence number)
// follows small. A click opens that release's note.
function releaseChip(ref, openRelease, listed = true) {
  const chip = h("button", { type: "button", class: `rel-chip ${ref.kind}${listed ? "" : " skipped"}`,
    title: `${KIND_LABEL[ref.kind]} release ${ref.tag} of ${dayMonth(ref.published_at)} ${listed ? "lists" : "does not list"} it. Click to read the note.` },
  h("span", { class: "rel-chip-mark", "aria-hidden": "true" }, listed ? "✓" : "✗"),
  h("strong", {}, dayMonth(ref.published_at)), kindPill(ref.kind), h("small", {}, ref.tag));
  chip.addEventListener("click", () => openRelease(releaseKey(ref)));
  return chip;
}

// QA releases in a row that skipped the ticket become one chip, so a ticket that was off QA for months (#4542) does not
// list every weekly QA release; a click opens the first of them.
function qaChips(qa, openRelease) {
  const out = [];
  for (let i = 0; i < qa.length; i++) {
    let j = i;
    while (!qa[i].listed && j + 1 < qa.length && !qa[j + 1].listed) j++;
    if (j === i) { out.push(releaseChip(qa[i], openRelease, qa[i].listed)); continue; }
    const [first, last] = [qa[i], qa[j]];
    const chip = h("button", { type: "button", class: "rel-chip qa skipped run",
      title: `${j - i + 1} QA releases in a row did not list it: ${first.tag} to ${last.tag}. Click to read the first one.` },
    h("span", { class: "rel-chip-mark", "aria-hidden": "true" }, "✗"),
    h("strong", {}, h("span", {}, dayMonth(first.published_at)), " – ", h("span", {}, dayMonth(last.published_at))), kindPill("qa"), h("small", {}, `${j - i + 1} releases without it`));
    chip.addEventListener("click", () => openRelease(releaseKey(first)));
    out.push(chip);
    i = j;
  }
  return out;
}

// The drafts that name a ticket, as chips that open their note. They are on no server, so the notes state leaves them out.
function releaseDrafts(t, openRelease) {
  const drafts = t.drafts || [];
  if (!drafts.length) return null;
  return h("div", { class: "rel-drafts" },
    h("span", { class: "note" }, `In ${drafts.length === 1 ? "a draft release" : "draft releases"}, not published yet:`),
    drafts.map((ref) => {
      const chip = h("button", { type: "button", class: `rel-chip ${ref.kind} draft`,
        title: `Draft ${KIND_LABEL[ref.kind].toLowerCase()} release ${ref.tag} of ${ref.repo}${ref.planned_for ? `, for ${planDate(ref.planned_for)}` : ""}. Not published, so not on any server yet. Click to read the note.` },
      h("strong", {}, releaseDay(ref)), kindPill(ref.kind), draftPill(), h("small", {}, `${ref.repo} ${ref.tag}`));
      chip.title += ` ${draftWhy(ref)}`;
      chip.addEventListener("click", () => openRelease(releaseKey(ref)));
      return chip;
    }));
}

// One repository of a ticket: its QA releases (amber) and production releases (green) in two sections, oldest first.
// A QA release that skipped it while it was on QA is marked ✗.
function releaseTicketRepo(name, row, openRelease) {
  const qa = row.trail.filter((r) => r.kind === "qa");
  const prod = row.trail.filter((r) => r.kind === "prod");
  const newest = row.trail.filter((r) => r.listed).slice(-1)[0];
  return h("div", { class: "cov-repo rel-repo" },
    h("div", { class: "cov-repo-head" }, h("h4", {}, name), noteStateBadge(row.state)),
    h("div", { class: "rel-stages" },
      h("section", { class: "rel-stage qa" },
        h("h5", {}, "QA releases", h("span", { class: "count" }, qa.filter((r) => r.listed).length)),
        qa.length ? h("div", { class: "rel-trail" }, qaChips(qa, openRelease))
          : h("p", { class: "rel-stage-note" }, "No QA release lists it: it went straight to production.")),
      h("section", { class: "rel-stage prod" },
        h("h5", {}, "Production releases", h("span", { class: "count" }, prod.length)),
        prod.length ? h("div", { class: "rel-trail" }, prod.map((ref) => releaseChip(ref, openRelease, true)))
          : h("p", { class: "rel-stage-note" }, "No production release lists it yet."))),
    row.text || row.title ? h("div", { class: "rel-said" },
      h("p", { class: "note" }, `As the note of ${newest ? newest.tag : "its newest release"} puts it: `, h("strong", {}, row.title)),
      row.text ? markdown(row.text, { github: true }) : null) : null);
}

// A quiet ⋯ button with a small menu of rarely needed actions: items are [label, hint, run]. One menu is open at a time;
// a click elsewhere, Esc, scrolling, resizing or leaving the page closes it.
let moreMenu = null;
function closeMoreMenu() {
  if (!moreMenu) return;
  moreMenu.menu.remove();
  moreMenu.anchor.removeAttribute("aria-expanded");
  moreMenu = null;
}
document.addEventListener("click", (e) => { if (moreMenu && !moreMenu.menu.contains(e.target)) closeMoreMenu(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeMoreMenu(); });
document.addEventListener("scroll", (e) => { if (moreMenu && !moreMenu.menu.contains(e.target)) closeMoreMenu(); }, true);
window.addEventListener("resize", closeMoreMenu);
window.addEventListener("hashchange", closeMoreMenu);

function moreButton(label, items) {
  const button = h("button", { type: "button", class: "more-btn", title: label, "aria-label": label, "aria-haspopup": "menu" }, "⋯");
  button.addEventListener("click", (e) => {
    e.stopPropagation();
    const open = moreMenu && moreMenu.anchor === button;
    closeMoreMenu();
    if (open) return;
    const menu = h("div", { class: "more-menu", role: "menu" }, items.map(([text, hint, run]) =>
      h("button", { type: "button", role: "menuitem", onclick: () => { closeMoreMenu(); run(); } }, text, hint ? h("small", {}, hint) : null)));
    document.body.append(menu);
    button.setAttribute("aria-expanded", "true");
    moreMenu = { menu, anchor: button };
    const box = button.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(box.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - 8))}px`;
    menu.style.top = `${box.bottom + menu.offsetHeight + 8 > window.innerHeight ? Math.max(8, box.top - menu.offsetHeight - 4) : box.bottom + 4}px`;
    menu.querySelector("button").focus();
  });
  return button;
}

// A ticket on the ignore list says so, with why and since when, and can be brought back from here.
// Shared by Releases and Coverage (each page has its own list); `absent` says why the last check has no row for it.
function ignoreBar(t, actions, absent = "Not among the tickets the last check compared: no longer subscribed, or closed in Timeline.") {
  const ig = t.ignored;
  if (!ig) return null;
  return h("div", { class: "rel-ignored-bar" },
    h("p", {}, h("strong", {}, "Ignored"), ` since ${dayMonth(ig.ignored_at)}`, ig.note ? [": ", h("q", {}, ig.note)] : null,
      t.absent ? h("span", { class: "note" }, ` ${absent}`) : null),
    actions.unignore ? h("button", { type: "button", class: "btn ghost small", onclick: () => actions.unignore(t) }, "Stop ignoring") : null);
}

function releaseTicket(t, openRelease, actions = {}) {
  const repos = Object.entries(t.repos || {});
  return h("section", { class: `card cov-card rel-ticket${noteAttention(t) && !t.ignored ? " flagged" : ""}${t.ignored ? " ignored" : ""}` },
    h("div", { class: "cov-head" },
      h("a", { class: "issue", href: `#/task/${t.issue}` }, `#${t.issue}`),
      openInTimeline(t.issue, releaseTicketUrl(t.issue, t)),
      h("span", { class: "cov-title note", title: t.title }, t.title),
      // Ignoring is rare, so it sits in the ⋯ menu at the card's top right rather than on the card.
      actions.ignore && !t.ignored ? moreButton("More actions for this ticket", [["Ignore on this page",
        "Not a real mismatch: take it off Mismatches and My tickets. It is kept under Ignored.", () => actions.ignore(t)]]) : null,
      h("span", { class: "cov-statuses" },
        h("span", { class: "cov-status", title: "What the release notes say (the most pressing of its repositories)" }, h("span", { class: "note" }, "Notes"), notePill(t.state)),
        noteVs(t),
        h("span", { class: "cov-status", title: "Where the task is in Timeline" }, h("span", { class: "note" }, "Timeline"), stagePill(t.timeline)),
        planChip(t.plan),
        jiraChip(t.issue)),
      t.unread && t.unread.length ? h("span", { class: "note", title: "These repositories could not be read from GitHub." }, `not read: ${t.unread.join(", ")}`) : null),
    ignoreBar(t, actions),
    planNote(t),
    planBlock(t),
    noteFlags(t.flags),
    releaseDrafts(t, openRelease),
    repos.length ? repos.map(([name, row]) => releaseTicketRepo(name, row, openRelease))
      : h("p", { class: "note rel-none" }, "No published release note of the period lists this ticket, in either repository."));
}

// One ticket entry of a note. Your subscribed tickets carry what the notes say, their Timeline stage and Jira status,
// in the ticket view's order; others only show a stage once you asked for it (one Timeline request per ticket),
// and a Jira status when on the board.
function releaseEntry(b, t, openTicket) {
  const ignored = !t && releasesView.ignored.get(String(b.issue));
  const status = t ? t.timeline : (ignored && ignored.timeline) || cache.statuses.get(b.issue);
  const onBoard = t || ignored || jiraStatuses.has(String(b.issue));
  return h("div", { class: `rel-entry${t ? " mine" : ""}${noteAttention(t) ? " flagged" : ""}` },
    h("div", { class: "rel-entry-head" },
      h("a", { class: "issue", href: `#/task/${b.issue}` }, `#${b.issue}`),
      openInTimeline(b.issue, releaseTicketUrl(b.issue, t)),
      h("span", { class: "rel-entry-title" }, b.title),
      h("span", { class: "rel-entry-status" },
        t ? h("button", { type: "button", class: "cov-status rel-notes-open", title: "What the release notes say (the most pressing of its repositories). Click to see where they put it, release by release.", onclick: () => openTicket(b.issue) },
          h("span", { class: "note" }, "Notes"), notePill(t.state)) : null,
        noteVs(t),
        ignored ? h("button", { type: "button", class: "rel-yours ignored", title: "On your ignore list: not compared on this page. Click to see it.", onclick: () => openTicket(b.issue) }, "Ignored") : null,
        status && !status.error ? stageChip(status) : null,
        t ? planTag(t.plan) : null,
        onBoard ? jiraChip(b.issue) : null)),
    t ? noteFlags(t.flags.filter((f) => f.level !== "info")) : null,
    b.text ? markdown(b.text, { github: true }) : null);
}

function releaseDetail(r, byIssue, openTicket, redraw) {
  const unknown = r.tickets.filter((i) => !byIssue.has(i) && !cache.statuses.has(i));
  const flagged = r.mine.filter((i) => noteAttention(byIssue.get(i)));
  const load = unknown.length ? h("button", { type: "button", class: "btn ghost rel-load" }, `Show the Timeline stage of the other ${plural(unknown.length, "ticket")}`) : null;
  if (load) load.addEventListener("click", async () => {
    load.disabled = true;
    load.textContent = "Asking Timeline…";
    try { await loadStatuses(unknown); redraw(); } catch (error) { load.disabled = false; load.textContent = error.message; }
  });
  return h("section", { class: `card cov-card rel-card${r.draft ? " draft" : ""}` },
    h("div", { class: "cov-head" },
      h("span", { class: "rel-date" }, releaseDay(r)),
      h("span", { class: `badge rel-kind ${r.kind}` }, r.kind === "qa" ? "QA release" : "Production release"),
      r.draft ? draftPill() : null,
      r.current ? h("span", { class: "badge ok", title: r.kind === "qa" ? "The newest QA release of this repository: what is on the QA server" : "The newest production release of this repository" },
        r.kind === "qa" ? "Current QA" : "Latest production") : null,
      h("span", { class: "rel-repo-name" }, r.repo),
      r.url ? h("a", { class: "rel-gh", href: r.url, target: "_blank", rel: "noopener noreferrer" }, "Open on GitHub ↗") : null),
    h("p", { class: "note rel-sub" }, h("code", { class: "rel-tag" }, r.tag), " · ", r.name, " · ",
      r.draft ? `created ${niceTime(r.created_at)}, not published` : niceTime(r.published_at), r.target ? [" · from ", h("code", {}, r.target)] : null),
    r.draft ? h("p", { class: "rel-draft-note" }, h("strong", {}, r.upcoming ? "Draft, being prepared. " : "Older draft. "),
      "Not published yet", r.planned_for ? `; its name says ${planLongDate(r.planned_for)}` : null, ". ",
      "The notes state of a ticket (On QA, Released, Dropped) counts published releases only. ",
      r.upcoming ? (r.kind === "prod"
        ? "The team deploys first and publishes the note after, so a ticket this draft lists is not flagged for being Live while only on QA, or for a passed release date."
        : "The team deploys first and publishes the note after, so a ticket this draft lists is not flagged for being In QA while missing from the newest QA release.")
        : "A newer draft of this kind exists, or a published release has its tag, so this one explains no check.") : null,
    h("div", { class: "rel-sum" },
      h("span", { class: "cov-info-chip" }, h("strong", {}, r.tickets.length), ` ticket${r.tickets.length === 1 ? "" : "s"}`),
      h("span", { class: "cov-info-chip" }, h("strong", {}, r.mine.length), " yours"),
      flagged.length ? h("span", { class: "cov-info-chip bad" }, h("strong", {}, flagged.length), " with a mismatch") : null,
      load),
    plannedForRelease(r, byIssue),
    h("div", { class: "rel-note" }, r.blocks.length ? releaseNoteBlocks(r, byIssue, openTicket) : h("p", { class: "note" }, "This release has no note.")));
}

// The note with your tickets on top, then the rest in the note's own order (other tickets and lines like Hotfixes).
function releaseNoteBlocks(r, byIssue, openTicket) {
  const yours = new Set(r.mine);
  const mine = r.blocks.filter((b) => b.issue && yours.has(b.issue));
  const rest = r.blocks.filter((b) => !(b.issue && yours.has(b.issue)));
  const block = (b) => (b.issue ? releaseEntry(b, byIssue.get(b.issue), openTicket) : h("div", { class: "rel-free" }, markdown(b.text, { github: true })));
  if (!mine.length) return rest.map(block);
  const others = rest.filter((b) => b.issue).length;
  return [
    h("p", { class: "rel-note-head mine" }, "Your tickets", h("span", { class: "count" }, mine.length)),
    ...mine.map(block),
    rest.length ? h("p", { class: "rel-note-head" }, others ? "Other tickets" : "Rest of the note", others ? h("span", { class: "count" }, others) : null) : null,
    ...rest.map(block),
  ];
}

// A row of the Mismatches tab: the ticket and what the notes and Timeline each say. Why they disagree is on the right.
function releaseMismatchRow(t, selected, pick) {
  const level = worstFlag(t);
  const repos = Object.entries(t.repos || {});
  const says = h("span", { class: "rel-mm-says" },
    h("span", { class: "rel-side", title: "What the release notes say, per repository" }, h("span", { class: "note" }, "Notes"),
      repos.length ? repos.map(([name, r]) => h("span", { class: "rel-side-repo" }, h("span", { class: "rel-side-name" }, name), notePill(r.state))) : notePill("none")),
    noteVs(t, true),
    h("span", { class: "rel-side", title: "Where the task is in Timeline" }, h("span", { class: "note" }, "Timeline"), stagePill(t.timeline)),
    planTag(t.plan), draftTag(t));
  const row = h("div", { class: `cov-li rel-mm-li${selected ? " sel" : ""}`, role: "option", tabindex: selected ? "0" : "-1", "aria-selected": String(selected), "data-key": t.issue },
    h("span", { class: `cov-dot m-${level}` }),
    h("span", { class: "cov-li-num rel-num" }, `#${t.issue}`, openInTimeline(t.issue, releaseTicketUrl(t.issue, t))),
    h("span", { class: "cov-li-main" },
      h("span", { class: "cov-li-title", title: t.title }, t.title),
      says),
    h("span", { class: `badge ${NOTE_FLAG[level][1]}` }, NOTE_FLAG[level][0]));
  row.addEventListener("click", () => pick(String(t.issue), false));
  row.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") { event.preventDefault(); pick(String(t.issue), false); }
  });
  return row;
}

// ---- a decided release date (Timeline's Roadmap) on the Mismatches tab ----------------------------------------
// Its own list at the top of Mismatches, not a mismatch: far off it is only listed (the date is often set a release or
// two ahead, and the PR is made a day or two before the release, not a week ahead). From RELEASE_SOON_DAYS (3) days
// before the date, or once it passed, a missing PR into the production branch (or the server's checks) makes it a Check.
const RELEASE_PROD_BASE = { "duell-admin": "master", "duell-pos": "prod-release" };
const planKey = (t) => `plan:${t.issue}`;

// The repositories the ticket's work is in: where the notes list it, else where the last PR check found a branch or PR.
function workRepos(t) {
  const notes = Object.keys(t.repos || {});
  if (notes.length) return notes;
  const known = (cache.guard && cache.guard.prs && cache.guard.prs[String(t.issue)]) || {};
  return Object.entries(known).filter(([, r]) => r.branch || Object.values(r.prs || {}).some(Boolean)).map(([repo]) => repo);
}

// The ticket's PR into the production branch of `repo`, from the last PR check and GitHub's open PRs read live:
// {repo, base, pr} (pr null = none), or with `unknown` when the PR check did not look at this ticket.
function prodPr(repo, issue) {
  const base = RELEASE_PROD_BASE[repo];
  const live = openPrs.loaded && openPrs.map.get(openPrKey(repo, issue, base));
  const known = cache.guard && cache.guard.prs && cache.guard.prs[issue] && cache.guard.prs[issue][repo];
  const pr = (known && known.prs[base]) || (live ? { number: live.number, url: live.url, state: "open" } : null);
  return { repo, base, pr, branch: known ? known.branch : null, unknown: !known && !pr };
}

// What makes a ticket with a decided release date a Check: the server's (the date passed, or it is near and Timeline is
// not QA approved) and, near or passed, no PR into the production branch. Nothing while the date is further off.
function planChecks(t) {
  const plan = t && t.plan;
  if (!plan || PLAN_DONE.includes(plan.state)) return [];
  const out = (plan.flags || []).map((f) => f.text);
  if (plan.soon || plan.state === "late") {
    const when = `${planDate(plan.date)} (${planWhen(planDays(plan))})`;
    for (const p of workRepos(t).map((repo) => prodPr(repo, String(t.issue)))) {
      if (!p.unknown && !p.pr) out.push(`Release on ${when}, but there is no PR into ${p.base} in ${p.repo} yet${p.branch === false ? `, and no branch with ${t.issue} in its name on GitHub` : ""}.`);
    }
  }
  return out;
}

// The ticket view's part for a decided release date: its checks, then the PR into the production branch per repository.
function planBlock(t) {
  const plan = t && t.plan;
  if (!plan || PLAN_DONE.includes(plan.state)) return null;
  const checks = planChecks(t);
  const near = plan.soon || plan.state === "late";
  const prs = workRepos(t).map((repo) => {
    const p = prodPr(repo, String(t.issue));
    const what = `PR into ${p.base} (${p.repo})`;
    if (p.pr) {
      const text = `#${p.pr.number} ${p.pr.state === "merged" ? "merged" : "open"}`;
      return h("li", { class: "plan-pr ok" }, h("span", { class: "note" }, `${what}:`), " ",
        p.pr.url ? h("a", { href: p.pr.url, target: "_blank", rel: "noopener noreferrer" }, text) : text);
    }
    if (p.unknown) return h("li", { class: "plan-pr" }, h("span", { class: "note" }, `${what}:`), " not in the last PR check (it covers your planner, watchlist, workflow and Jira board tickets).");
    return near ? null  // already a Check line above
      : h("li", { class: "plan-pr" }, h("span", { class: "note" }, `${what}:`), " none yet. Nothing to do now: create it a day or two before the release.");
  }).filter(Boolean);
  if (!checks.length && !prs.length) return null;
  return h("ul", { class: "cov-flags plan-checks" },
    checks.map((text) => h("li", { class: "cov-flag warn" }, h("span", { class: "badge soon" }, "Check"), " ", text)),
    prs);
}

// A row of the Release date decided list: the ticket, what the notes and Timeline say, and its release date.
// Check on the right only when planChecks has something.
function releasePlanRow(t, selected, pick) {
  const repos = Object.entries(t.repos || {});
  const checks = planChecks(t);
  const row = h("div", { class: `cov-li rel-mm-li${selected ? " sel" : ""}`, role: "option", tabindex: selected ? "0" : "-1", "aria-selected": String(selected), "data-key": planKey(t) },
    h("span", { class: `cov-dot plan-dot${checks.length ? " warn" : ""}` }),
    h("span", { class: "cov-li-num rel-num" }, `#${t.issue}`, openInTimeline(t.issue, releaseTicketUrl(t.issue, t))),
    h("span", { class: "cov-li-main" },
      h("span", { class: "cov-li-title", title: t.title }, t.title),
      h("span", { class: "rel-mm-says" },
        h("span", { class: "rel-side", title: "What the release notes say, per repository" }, h("span", { class: "note" }, "Notes"),
          repos.length ? repos.map(([name, r]) => h("span", { class: "rel-side-repo" }, h("span", { class: "rel-side-name" }, name), notePill(r.state))) : notePill("none")),
        h("span", { class: "rel-side", title: "Where the task is in Timeline" }, h("span", { class: "note" }, "Timeline"), stagePill(t.timeline)),
        h("span", { class: "rel-side", title: planHint(t.plan) }, h("span", { class: "note" }, "Release"),
          h("span", { class: `plan-when${checks.length ? " warn" : ""}` }, `${planDate(t.plan.date, { weekday: "short", day: "numeric", month: "short" })} · ${planWhen(planDays(t.plan))}`)),
        draftTag(t))),
    checks.length ? h("span", { class: "badge soon", title: checks.join(" ") }, "Check") : h("span"));
  row.addEventListener("click", () => pick(planKey(t), false));
  row.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") { event.preventDefault(); pick(planKey(t), false); }
  });
  return row;
}

// The top bar's Next release segment: the next decided release date, its tickets and how many are QA approved, and
// how many tickets with a decided date are a Check. A click opens the Release date decided list on Mismatches.
function roadmapLine(tickets, openPlans) {
  const { next, late } = nextPlanned(tickets);
  const open = tickets.filter((t) => t.plan && !PLAN_DONE.includes(t.plan.state));
  if (!open.length) return null;
  const checks = open.filter((t) => planChecks(t).length).length;
  return h("button", {
    type: "button", class: `rel-qa-seg rel-plan-seg${checks ? " warn" : ""}`, onclick: openPlans,
    title: (next ? `Next release date on Timeline's Roadmap: ${planLongDate(next.date)} (${planWhen(planDays(next))}), ${plural(next.tickets.length, "ticket")} of yours, ${next.ready} QA approved.` : "")
      + (late.length ? ` ${plural(late.length, "ticket")} passed ${late.length === 1 ? "its" : "their"} release date without a production release.` : "")
      + (checks ? ` ${plural(checks, "ticket")} to check (near or passed, and something missing).` : "") + " Click to see them on Mismatches.",
  },
    h("span", { class: "rel-qa-repo" }, "Next release"),
    next ? [
      h("strong", {}, planDate(next.date, { weekday: "short", day: "numeric", month: "short" })),
      h("span", { class: "rel-qa-count" }, planWhen(planDays(next))),
      h("span", { class: "rel-qa-count" }, h("strong", {}, next.tickets.length), next.tickets.length === 1 ? " ticket" : " tickets"),
    ] : h("span", { class: "rel-qa-count" }, "date passed"),
    h("span", { class: "rel-qa-verdict" }, checks ? `${checks} to check` : next ? `${next.ready}/${next.tickets.length} ready` : ""));
}

// On a production release's note: your tickets whose release date on the Roadmap is the day it was published,
// and whether the note lists them. A ticket whose notes are only in the other repository is left out: its work is there.
// A draft goes by the day in its name: are the tickets planned for that release in it yet?
function plannedForRelease(r, byIssue) {
  if (r.kind !== "prod") return null;
  let day = r.draft ? r.planned_for : null;
  if (!r.draft) {
    const d = new Date(r.published_at);
    if (Number.isNaN(d.getTime())) return null;
    day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }
  if (!day) return null;
  const planned = [...byIssue.values()].filter((t) => t.plan && t.plan.date === day
    && (!Object.keys(t.repos || {}).length || Object.hasOwn(t.repos, r.repo)));
  if (!planned.length) return null;
  const listed = new Set(r.tickets.map(String));
  const missing = planned.filter((t) => !listed.has(String(t.issue))).length;
  return h("div", { class: `rel-planned${missing ? " bad" : " ok"}` },
    h("p", {}, h("strong", {}, "Planned for this day on Timeline's Roadmap"), " ",
      missing ? `${missing} of ${planned.length} not in this note.` : `all ${planned.length} in this note.`),
    h("ul", {}, planned.map((t) => {
      const ok = listed.has(String(t.issue));
      return h("li", { class: ok ? "ok" : "bad" }, h("span", { class: "rel-planned-mark", "aria-hidden": "true" }, ok ? "✓" : "✗"),
        h("a", { class: "issue", href: `#/task/${t.issue}` }, `#${t.issue}`), " ", t.title, " ",
        h("span", { class: "note" }, ok ? "in this note" : "not in this note"));
    })));
}

function releaseRow(r, byIssue, selected, pick) {
  const flagged = r.mine.some((i) => noteAttention(byIssue.get(i)));
  const row = h("div", { class: `cov-li rel-li${selected ? " sel" : ""}`, role: "option", tabindex: selected ? "0" : "-1", "aria-selected": String(selected), "data-key": releaseKey(r) },
    h("span", { class: `cov-dot k-${r.kind}${r.draft ? " draft" : ""}`, title: `${r.draft ? "Draft " : ""}${KIND_LABEL[r.kind]} release` }),
    h("span", { class: "rel-li-main" },
      h("span", { class: "rel-li-date" }, releaseDay(r),
        kindPill(r.kind),
        r.draft ? draftPill() : null,
        r.current ? h("span", { class: "rel-current" }, r.kind === "qa" ? "current" : "latest") : null),
      h("span", { class: "rel-li-sub" }, h("span", { class: "rel-li-tag" }, r.tag), h("span", { class: "rel-li-repo" }, r.repo))),
    h("span", { class: "rel-li-counts" },
      r.mine.length ? h("span", { class: `rel-mine-count${flagged ? " flagged" : ""}`, title: `${plural(r.mine.length, "ticket")} of yours${flagged ? ", with a mismatch" : ""}` }, r.mine.length) : null,
      h("span", { class: "rel-count", title: plural(r.tickets.length, "ticket") }, r.tickets.length)));
  row.addEventListener("click", () => pick(releaseKey(r), false));
  row.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") { event.preventDefault(); pick(releaseKey(r), false); }
  });
  return row;
}

function releaseTicketRow(t, selected, pick) {
  const row = h("div", { class: `cov-li rel-tk-li${selected ? " sel" : ""}`, role: "option", tabindex: selected ? "0" : "-1", "aria-selected": String(selected), "data-key": t.issue },
    h("span", { class: `cov-dot n-${t.state}` }),
    h("span", { class: "cov-li-num rel-num" }, `#${t.issue}`, openInTimeline(t.issue, releaseTicketUrl(t.issue, t))),
    h("span", { class: "cov-li-main" },
      h("span", { class: "cov-li-title", title: t.title }, t.title),
      h("span", { class: "cov-li-line" }, rail(t.timeline && t.timeline.stages ? { stages: t.timeline.stages } : null), planTag(t.plan), draftTag(t))),
    noteBadge(t));
  row.addEventListener("click", () => pick(String(t.issue), false));
  row.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") { event.preventDefault(); pick(String(t.issue), false); }
  });
  return row;
}

function releaseIgnoredRow(t, selected, pick) {
  const row = h("div", { class: `cov-li rel-tk-li rel-ig-li${selected ? " sel" : ""}`, role: "option", tabindex: selected ? "0" : "-1", "aria-selected": String(selected), "data-key": t.issue },
    h("span", { class: "cov-dot n-ignored" }),
    h("span", { class: "cov-li-num rel-num" }, `#${t.issue}`, openInTimeline(t.issue, releaseTicketUrl(t.issue, t))),
    h("span", { class: "cov-li-main" },
      h("span", { class: "cov-li-title", title: t.title }, t.title || t.ignored.title || "(no title)"),
      h("span", { class: "rel-ig-why", title: t.ignored.note || "" }, t.ignored.note || "No reason given", " · ", dayMonth(t.ignored.ignored_at))),
    (t.flags || []).length ? noteBadge(t) : null);
  row.addEventListener("click", () => pick(String(t.issue), false));
  row.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") { event.preventDefault(); pick(String(t.issue), false); }
  });
  return row;
}

function segmented(options, current, onPick, label) {
  return h("div", { class: "rel-seg", role: "group", "aria-label": label }, options.map(([value, text]) => {
    const b = h("button", { type: "button", class: value === current ? "on" : "", "aria-pressed": String(value === current) }, text);
    b.addEventListener("click", () => onPick(value));
    return b;
  }));
}

function renderReleases(report, results) {
  const v = releasesView;
  if (report.timeline_error) {
    if (v.info) put(v.info);
    if (v.qa) put(v.qa);
    put(results, timelineErrorState(report.timeline_error, v.retry, "Release notes"));
    return;
  }
  const tickets = report.tickets || [];
  const releases = report.releases || [];
  const byIssue = new Map(tickets.map((t) => [String(t.issue), t]));
  const ignored = report.ignored || [];
  v.ignored = new Map(ignored.map((t) => [String(t.issue), t]));
  v.ticketUrl = typeof report.ticket_url === "string" && report.ticket_url.startsWith("https://timeline.panteon.no/") ? report.ticket_url : null;
  const head = [
    ...Object.entries(report.errors || {}).map(([repo, message]) => h("p", { class: "error", role: "alert" }, `The releases of ${repo} could not be read: ${message}`)),
  ];
  const list = h("div", { class: "cov-list", role: "listbox", "aria-label": "Releases and tickets" });
  const detail = h("div", { class: "cov-detail" });
  const tabs = h("div", { class: "rel-tabs", role: "tablist", "aria-label": "Releases page" });
  const controls = h("div", { class: "rel-controls" });
  const flaggedTickets = tickets.filter((t) => (t.flags || []).length);
  const mismatchCount = tickets.filter(noteAttention).length;
  const planOpen = tickets.filter((t) => t.plan && !PLAN_DONE.includes(t.plan.state));
  const search = h("input", { type: "search", class: "cov-search", "aria-label": "Search" });
  search.value = v.query;

  const openTicket = (issue) => {
    if (v.ignored.has(String(issue))) Object.assign(v, { mode: "ignored", ignoredSel: String(issue), query: "" });
    else Object.assign(v, { mode: "tickets", ticket: String(issue), query: "" });
    search.value = "";
    saveReleasesView();
    draw(false);
    detail.scrollTop = 0;
  };
  const openRelease = (key) => {
    const r = releases.find((x) => releaseKey(x) === key);
    if (!r) { toast("That release is older than the period read."); return; }
    Object.assign(v, { mode: "releases", selected: key, query: "" });
    if ((v.repo && v.repo !== r.repo) || (v.kind && v.kind !== r.kind) || (v.mine && !r.mine.length)) Object.assign(v, { repo: "", kind: "", mine: false });
    search.value = "";
    saveReleasesView();
    draw(false);
    detail.scrollTop = 0;
  };

  // The top bar's QA server line and, under the bar, the tickets that differ from Jira.
  // Redrawn when a Jira status changes on this page (the jira-status event), so both follow the pencil.
  const openPlans = () => {
    const first = planList()[0];
    Object.assign(v, { mode: "mismatches", query: "", flagged: first ? planKey(first) : v.flagged });
    v.collapsed.plans = false;
    search.value = "";
    saveReleasesView();
    draw(false);
    detail.scrollTop = 0;
  };
  v.drawInfo = () => {
    const sync = qaJiraSync(report);
    if (v.info) put(v.info, h("span", { class: "rel-qa-line" }, qaServerLine(report, sync, openRelease), roadmapLine(tickets, openPlans)));
    if (v.qa) put(v.qa, qaServerProblems(report, sync));
  };
  v.drawInfo();

  function releaseGroups() {
    const q = v.query.trim().toLowerCase().replace(/^#/, "");
    const shown = releases.filter((r) => (!v.repo || r.repo === v.repo) && (!v.kind || r.kind === v.kind) && (!v.mine || r.mine.length)
      && (!q || r.tag.toLowerCase().includes(q) || String(r.name).toLowerCase().includes(q) || r.tickets.includes(q)
        || r.blocks.some((b) => b.issue && String(b.title).toLowerCase().includes(q))));
    const groups = new Map();
    for (const r of shown) {  // drafts come first in the report, so their group leads
      const d = new Date(r.published_at);
      const month = r.draft ? "Drafts, not published" : Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString("en-GB", { month: "long", year: "numeric" });
      if (!groups.has(month)) groups.set(month, []);
      groups.get(month).push(r);
    }
    return [...groups];
  }
  // The Release date decided list: tickets with a release date on the Roadmap that are not out yet, soonest first.
  function planList() {
    const q = v.query.trim().toLowerCase().replace(/^#/, "");
    return planOpen.filter((t) => !q || String(t.issue).includes(q) || String(t.title || "").toLowerCase().includes(q))
      .sort((a, b) => a.plan.date.localeCompare(b.plan.date) || Number(a.issue) - Number(b.issue));
  }
  function mismatchGroups() {
    const q = v.query.trim().toLowerCase().replace(/^#/, "");
    const match = (t) => !q || String(t.issue).includes(q) || String(t.title || "").toLowerCase().includes(q);
    return MISMATCH_GROUPS.map(([level, label, hint]) => [level, label, hint, flaggedTickets.filter((t) => match(t) && worstFlag(t) === level)])
      .filter((g) => g[3].length);
  }
  function ticketGroups() {
    const q = v.query.trim().toLowerCase().replace(/^#/, "");
    const match = (t) => !q || String(t.issue).includes(q) || String(t.title || "").toLowerCase().includes(q);
    return NOTE_GROUPS.map(([key, label, hint]) => [key, label, hint, tickets.filter((t) => match(t)
      && (key === "attention" ? noteAttention(t) : !noteAttention(t) && t.state === key))]).filter((g) => g[3].length);
  }
  const folded = (key) => Boolean(v.collapsed[key]) && !v.query.trim();
  function ignoredShown() {
    const q = v.query.trim().toLowerCase().replace(/^#/, "");
    return ignored.filter((t) => !q || String(t.issue).includes(q) || String(t.title || t.ignored.title).toLowerCase().includes(q)
      || String(t.ignored.note).toLowerCase().includes(q));
  }

  // Both answer with the report as the page shows it, ignore list applied; nothing is rebuilt.
  const actions = {
    ignore: async (t) => {
      const note = await askDialog({
        title: `Ignore #${t.issue} on this page?`,
        text: "It leaves Mismatches and My tickets, and the release notes stop counting it as yours. Nothing changes in Timeline or GitHub; it is kept under Ignored, where you can bring it back.",
        label: "Why (optional, for later)", placeholder: "e.g. went live with another ticket", ok: "Ignore",
      });
      if (note === null) return;
      try {
        const { report: next } = await postJson("/api/releases/ignore", { issue: t.issue, note, title: t.title || "" });
        if (next) renderReleases(next, results);
        toast(`#${t.issue} is ignored on this page. It is listed under Ignored.`);
      } catch (error) { toast(error.message, true); }
    },
    unignore: async (t) => {
      try {
        const { report: next } = await api(`/api/releases/ignore/${encodeURIComponent(t.issue)}`, { method: "DELETE", headers: writeHeaders });
        if (next) renderReleases(next, results);
        toast(`#${t.issue} is back on the page.`);
      } catch (error) { toast(error.message, true); }
    },
  };

  function draw(focus) {
    put(tabs, [
      ["mismatches", "Mismatches", mismatchCount, mismatchCount ? "bad" : "", "Your subscribed tickets where the release notes and Timeline disagree"],
      ["releases", "Release notes", releases.length, "", "Every GitHub release of both repositories in the period, newest first"],
      ["tickets", "My tickets", tickets.length, "", "Every ticket you are subscribed to, by what the release notes say"],
      ["ignored", "Ignored", ignored.length, "", "Tickets you took off this page: they are not compared and do not count as yours"],
    ].map(([mode, label, count, tone, hint]) => {
      const tab = h("button", { type: "button", role: "tab", class: `rel-tab${v.mode === mode ? " on" : ""}`, "aria-selected": String(v.mode === mode), title: hint },
        label, h("span", { class: `rel-tab-count ${tone}` }, count));
      tab.addEventListener("click", () => { v.mode = mode; v.query = ""; search.value = ""; saveReleasesView(); draw(false); detail.scrollTop = 0; });
      return tab;
    }));
    put(controls,
      v.mode === "releases" ? h("div", { class: "rel-filters" },
        segmented([["", "Both repos"], ["duell-admin", "duell-admin"], ["duell-pos", "duell-pos"]], v.repo, (repo) => { v.repo = repo; saveReleasesView(); draw(false); }, "Repository"),
        segmented([["", "All"], ["qa", "QA"], ["prod", "Production"]], v.kind, (kind) => { v.kind = kind; saveReleasesView(); draw(false); }, "Kind"),
        (() => {
          const box = h("input", { type: "checkbox" });
          box.checked = v.mine;
          box.addEventListener("change", () => { v.mine = box.checked; saveReleasesView(); draw(false); });
          return h("label", { class: "rel-mine-filter" }, box, " Only with my tickets");
        })()) : null);
    controls.hidden = v.mode !== "releases";
    search.placeholder = v.mode === "releases" ? "Search tag, ticket number or title" : "Search ticket or title";
    let current = null;
    if (v.mode === "mismatches") {
      const plans = planList();
      const groups = mismatchGroups();
      const keys = [...(folded("plans") ? [] : plans.map(planKey)), ...groups.flatMap(([, , , items]) => items.map((t) => String(t.issue)))];
      if (!keys.includes(v.flagged)) v.flagged = keys[0] || "";
      const toCheck = plans.filter((t) => planChecks(t).length).length;
      const planHead = h("button", { type: "button", class: "cov-gh", "aria-expanded": String(!folded("plans")),
        title: "Tickets with a release date on Timeline's Roadmap that are not on production yet, soonest first. A list, not a mismatch: a row only says Check when the date is 3 days away or less (or passed) and the PR into the production branch is missing, or Timeline is not QA approved yet." },
      h("span", { class: "cov-dot plan-dot" }), "Release date decided", h("span", { class: "count" }, plans.length),
      toCheck ? h("span", { class: "rel-plan-ready warn" }, `${toCheck} to check`) : null, h("span", { class: "cov-fold" }, folded("plans") ? "▸" : "▾"));
      planHead.addEventListener("click", () => { if (!v.query.trim()) { v.collapsed.plans = !folded("plans"); draw(false); } });
      put(list,
        plans.length ? [planHead, ...(folded("plans") ? [] : plans.map((t) => releasePlanRow(t, planKey(t) === v.flagged, pick)))] : null,
        groups.length ? groups.flatMap(([level, label, hint, items]) => [
          h("div", { class: `cov-gh${level === "missing" ? " attn" : ""}`, title: hint }, h("span", { class: `cov-dot m-${level}` }), label, h("span", { class: "count" }, items.length)),
          ...items.map((t) => releaseMismatchRow(t, String(t.issue) === v.flagged, pick)),
        ]) : !flaggedTickets.length ? h("p", { class: "rel-agree" }, "✓ The release notes agree with Timeline for every ticket you are subscribed to",
          ignored.length ? ` (${plural(ignored.length, "ignored ticket")} not compared).` : ".")
          : plans.length ? null : h("p", { class: "cov-empty" }, "No ticket matches."));
      current = byIssue.get(v.flagged.replace(/^plan:/, ""));
      put(detail, current ? releaseTicket(current, openRelease, actions) : null);
    } else if (v.mode === "releases") {
      const groups = releaseGroups();
      const flat = groups.flatMap(([, items]) => items);
      if (!flat.some((r) => releaseKey(r) === v.selected)) v.selected = flat.length ? releaseKey(flat[0]) : "";
      put(list, flat.length ? groups.flatMap(([month, items]) => [
        h("div", { class: "cov-gh" }, month, h("span", { class: "count" }, items.length)),
        ...items.map((r) => releaseRow(r, byIssue, releaseKey(r) === v.selected, pick)),
      ]) : h("p", { class: "cov-empty" }, releases.length ? "No release matches." : "No releases found in the period."));
      current = releases.find((r) => releaseKey(r) === v.selected);
      put(detail, current ? releaseDetail(current, byIssue, openTicket, () => draw(false)) : null);
    } else if (v.mode === "tickets") {
      const groups = ticketGroups();
      const flat = groups.flatMap(([key, , , items]) => (folded(key) ? [] : items));
      if (!flat.some((t) => String(t.issue) === v.ticket)) v.ticket = flat.length ? String(flat[0].issue) : "";
      put(list, groups.length ? groups.flatMap(([key, label, hint, items]) => {
        const gh = h("button", { type: "button", class: `cov-gh${key === "attention" ? " attn" : ""}`, title: hint, "aria-expanded": String(!folded(key)) },
          key === "attention" ? null : h("span", { class: `cov-dot n-${key}` }), label, h("span", { class: "count" }, items.length), h("span", { class: "cov-fold" }, folded(key) ? "▸" : "▾"));
        gh.addEventListener("click", () => { if (!v.query.trim()) { v.collapsed[key] = !folded(key); draw(false); } });
        return [gh, ...(folded(key) ? [] : items.map((t) => releaseTicketRow(t, String(t.issue) === v.ticket, pick)))];
      }) : h("p", { class: "cov-empty" }, tickets.length ? "No ticket matches." : "You are not subscribed to any open ticket."));
      current = byIssue.get(v.ticket);
      put(detail, current ? releaseTicket(current, openRelease, actions) : null);
    } else {
      const shown = ignoredShown();
      if (!shown.some((t) => String(t.issue) === v.ignoredSel)) v.ignoredSel = shown.length ? String(shown[0].issue) : "";
      put(list, shown.length ? shown.map((t) => releaseIgnoredRow(t, String(t.issue) === v.ignoredSel, pick))
        : h("p", { class: "cov-empty" }, ignored.length ? "No ticket matches."
          : "No ticket is ignored. Use Ignore on this page on a ticket whose mismatch is not one."));
      current = v.ignored.get(v.ignoredSel);
      put(detail, current ? releaseTicket(current, openRelease, actions) : null);
    }
    if (focus) { const on = list.querySelector('[aria-selected="true"]'); if (on) on.focus(); }
  }
  function pick(key, focus) {
    if (v.mode === "releases") v.selected = key;
    else if (v.mode === "mismatches") v.flagged = key;
    else if (v.mode === "ignored") v.ignoredSel = key;
    else v.ticket = key;
    draw(focus);
    detail.scrollTop = 0;
  }

  list.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const rows = [...list.querySelectorAll(".cov-li")];
    const at = rows.findIndex((r) => r.getAttribute("aria-selected") === "true");
    const next = rows[Math.max(0, Math.min(rows.length - 1, at + (event.key === "ArrowDown" ? 1 : -1)))];
    if (!next) return;
    event.preventDefault();
    pick(next.dataset.key, true);
  });
  search.addEventListener("input", () => { v.query = search.value; draw(false); });

  draw(false);
  // The PR check and GitHub's open PRs arrive after the report: the Release date decided rows and checks follow them.
  v.redrawPlans = () => {
    if (v.mode !== "mismatches" || !planOpen.length || !list.isConnected) return;
    const top = detail.scrollTop;
    draw(false);
    detail.scrollTop = top;
  };
  const layout = h("div", { class: "cov-layout rel-layout" }, h("div", { class: "cov-side" }, controls, search, list), detail);
  put(results, head, tabs, layout);
  // As on Coverage, the page itself does not scroll: the two boxes fill what is left of the window.
  const fit = () => {
    if (!layout.isConnected) { window.removeEventListener("resize", fit); return; }
    layout.style.height = window.matchMedia("(max-width: 1000px)").matches ? "" : `${Math.max(360, window.innerHeight - layout.getBoundingClientRect().top - (parseFloat(getComputedStyle(main).paddingBottom) || 0))}px`;
  };
  if (v.fit) window.removeEventListener("resize", v.fit);
  v.fit = fit;
  window.addEventListener("resize", fit);
  fit();
}

async function checkReleases(results, stamp, button, force) {
  releasesView.retry = () => checkReleases(results, stamp, button, true);
  button.disabled = true;
  let progress = null;
  let hadReport = false;
  try {
    let { report, step, log } = await api("/api/releases");
    const valid = Boolean(report && !report.timeline_error);
    if (valid) {
      hadReport = true;
      renderReleases(report, results);
      setStamp(stamp, report.generated_at, utc);
    }
    const stale = !valid || Date.now() - new Date(utc(report.generated_at)).getTime() > RELEASES_STALE_MS;
    if (force || stale) {
      stamp.textContent = "";
      // As on Coverage, a rebuild the page starts by itself shows its steps like Check again does.
      progress = coverageProgress("Reading the release notes", "Reading every GitHub release of both repositories and asking Timeline where the tickets you are subscribed to are. Nothing is changed; closing this window does not stop it.");
      if (step) progress.update(log);
      if (!valid) {
        if (releasesView.info) put(releasesView.info);
        if (releasesView.qa) put(releasesView.qa);
        put(results, loader("Reading the GitHub releases of both repositories…"));
      }
      const poll = setInterval(async () => {
        try {
          const { log } = await api("/api/releases");
          if (progress) progress.update(log);
        } catch { /* the build request reports real errors */ }
      }, 700);
      try {
        ({ report } = await api("/api/releases", { method: "POST", headers: { "X-Timeline-Desk": "1" } }));
      } finally {
        clearInterval(poll);
      }
      const latestLog = (await api("/api/releases").catch(() => ({}))).log;
      if (report && report.timeline_error) {
        stamp.textContent = "";
        renderReleases(report, results);
        if (progress) progress.fail(latestLog, timelineErrorSummary(report.timeline_error).title);
      } else {
        renderReleases(report, results);
        setStamp(stamp, report.generated_at, utc);
        if (progress) progress.done(latestLog, report);
      }
    }
  } catch (error) {
    if (progress) progress.fail((await api("/api/releases").catch(() => ({}))).log, error.message);
    stamp.textContent = "";
    for (const old of results.querySelectorAll(".page-loading")) old.remove();
    if (!hadReport) {
      if (releasesView.info) put(releasesView.info);
      if (releasesView.qa) put(releasesView.qa);
      put(results, timelineErrorState(error.message, releasesView.retry, "Release notes"));
    } else {
      results.prepend(h("p", { class: "error", role: "alert" }, error.message));
    }
  } finally {
    button.disabled = false;
  }
}

document.addEventListener("jira-status", (e) => {
  if (releasesView.qa && releasesView.qa.isConnected && releasesView.drawInfo) releasesView.drawInfo();
});
document.addEventListener("pr-guard", () => {
  if (releasesView.qa && releasesView.qa.isConnected && releasesView.drawInfo) releasesView.drawInfo();
  if (releasesView.redrawPlans) releasesView.redrawPlans();
});

async function showReleases(force) {
  const view = currentView();
  // The Jira board's columns and the column each ticket is in; without the board the Jira control is left out.
  // The cached PR guard gives the QA line's PR chips (a local read).
  const [jira] = await Promise.all([api("/api/jira/board").catch(() => null), getGuard()]);
  useJiraBoard(jira);
  const results = h("div", { id: "releases-results" });
  const stamp = h("span", { class: "stamp" });
  const check = h("button", { type: "button", class: "btn ghost" }, "Check again");
  check.addEventListener("click", () => checkReleases(results, stamp, check, true));
  releasesView.info = h("div", { class: "cov-info" });
  releasesView.qa = h("div", { class: "rel-qa" });
  put(view, h("div", { class: "cov-page rel-page" },
    h("div", { class: "cov-page-head" }, check, stamp, releasesView.info),
    releasesView.qa,
    results));
  await checkReleases(results, stamp, check, Boolean(force));
  if (view.isConnected) trackGuard();  // the live open PRs, and a new PR check when the last one is over 30 minutes old
}

// ---- today: dev workspace -------------------------------------------------
// One ticket-centric view of your work. Each ticket appears once, in the first section that fits it (todaySection):
// Active Development, Ready to Ship / Release Action, On QA, To Do & Planned Next; On QA is drawn on top. Upcoming
// Releases lists Timeline's Roadmap dates of this week and the next. The page joins the other pages' data (planner,
// Jira board, Coverage and Releases reports, PR check, workflows) with /api/today/context (local checkouts, the
// latest activity of watched tasks). Timeline's Roadmap (/api/today/roadmap) costs a Timeline request per project, so
// it arrives on its own and never holds the page up. Workflows and raw planner changes stay on their own tabs.
const todayView = {
  query: "",
  root: null,
  draw: null,
  data: null,           // this visit's data; null while it loads, so nothing redraws before it is there
  checking: new Set(),  // the reports being rebuilt from the page's Check buttons
  starting: new Set(),  // the tickets whose → In Progress is on its way
  open: new Set(),      // the tickets whose latest comment is shown whole
  timer: null,          // the next re-read
};
const TODAY_REFRESH_MS = 5 * 60 * 1000;  // the page re-reads itself this often while it is open
const TODAY_STATUS_WAIT_MS = 400;        // the stage rows usually come from the server's recent copy within this
const redrawToday = () => { if (todayView.draw) todayView.draw(); };

const DEV_JIRA = new Set(["In Progress", "In Dev"]);
// Flags (Releases, Coverage) that say Timeline's stage is behind where the code or the release notes are.
const TIMELINE_BEHIND = ["on_qa_before_qa", "released_not_live", "shipped_not_live", "stage_behind"];
const SHIP_JIRA = new Set(["Dev Done", "Ready for QA", "Ready for Release"]);
const NEXT_JIRA = new Set(["To Do"]);

function daysSinceIso(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return Math.max(0, Math.floor((Date.now() - d.getTime()) / 86400000));
}

function todayDeadlineRank(deadline, flag) {
  if (flag === "overdue") return 0;
  if (flag === "due today") return 1;
  if (flag) return 2;
  return deadline ? 3 : 4;
}

const todayHot = (rec) => Boolean(rec.act && rec.act.last_comment && rec.act.last_comment.after_me);

function todayReadiness(rec) {
  const { status, plan, guardRow } = rec;
  if (plan && plan.state === "late") return ["Late", "bad"];
  if (guardRow && guardRow.level === "missing") return ["Missing PR", "bad"];
  if (rec.cov && rec.cov.state === "dropped") return ["Dropped", "bad"];
  if (status && status.release_state === "qa blocked") return ["QA blocked", "bad"];
  if (status && status.release_state === "live") return ["Live", "ok"];
  if (status && status.qa_approved) return ["Ready", "ok"];
  if (rec.jira === JIRA_ON_QA || (status && status.release_state === "in qa")) return ["On QA", "warn"];
  if (guardRow && guardRow.level === "warn") return ["PR open", "warn"];
  return ["Dev", ""];
}

// The one section a ticket is shown in: the first that fits, in this order (null: none, it stays off the page).
function todaySection(rec) {
  const col = rec.jira;
  const stage = rec.status && rec.status.release_state;
  const nowInDev = rec.planTask && rec.planTask.periodKey === "now" && (!rec.status || stage === "before qa")
    && (!col || (!SHIP_JIRA.has(col) && col !== JIRA_ON_QA && col !== "Done"));
  if (DEV_JIRA.has(col) || rec.checkouts.length || nowInDev) return "dev";
  const qaApproved = Boolean(rec.status && rec.status.qa_approved && stage !== "live");
  const prAction = Boolean(rec.guardRow && (rec.guardRow.level === "missing" || rec.guardRow.level === "warn"));
  const releaseIssue = rec.qaDiffs.length || rec.covDropped || rec.covFlags.length || rec.relFlags.length || rec.planChecks.length;
  if (SHIP_JIRA.has(col) || qaApproved || prAction || releaseIssue) return "ship";
  if (col === JIRA_ON_QA || stage === "in qa" || stage === "qa blocked") return "qa";
  if (NEXT_JIRA.has(col) || (rec.planTask && rec.planTask.periodKey === "next")) return "next";
  return null;
}

function buildTodayModel(data) {
  const empty = { inDev: [], readyToShip: [], onQa: [], roadmap: [], upNext: [], checkouts: [] };
  if (!data) return empty;

  const checkouts = (data.context && data.context.checkouts) || [];
  const activity = (data.context && data.context.activity) || {};
  const jiraCards = (data.jira && data.jira.cards) || [];
  const workflowsList = (data.workflows && data.workflows.workflows) || [];
  const wfById = new Map(workflowsList.map((w) => [String(w.issue), w]));
  const covReport = data.coverage && data.coverage.report;
  const relReport = data.releases && data.releases.report;
  const periods = (data.planner && data.planner.periods) || {};

  const cardsById = new Map(jiraCards.map((c) => [String(c.issue_number), c]));
  const plannerById = new Map();
  const plannerOrder = new Map();
  let pIdx = 0;
  for (const key of ["now", "next", "commingup"]) {
    const period = periods[key];
    if (!period) continue;
    for (const t of period.tasks || []) {
      const id = String(t.issue_number);
      if (!plannerById.has(id)) {
        plannerById.set(id, { ...t, periodKey: key, periodLabel: period.label || key });
        plannerOrder.set(id, pIdx++);
      }
    }
  }
  const covById = new Map(((covReport && covReport.tickets) || []).map((t) => [String(t.issue), t]));
  const relById = new Map(((relReport && relReport.tickets) || []).map((t) => [String(t.issue), t]));
  const relIgnoredById = new Map(((relReport && relReport.ignored) || []).map((t) => [String(t.issue), t]));
  const checkoutByIssue = new Map();
  for (const co of checkouts) {
    if (co.issue_id) {
      const list = checkoutByIssue.get(String(co.issue_id)) || [];
      list.push(co);
      checkoutByIssue.set(String(co.issue_id), list);
    }
  }

  // QA server vs Jira (the Releases report's QA server line).
  const qaDiffs = new Map(); // issue -> [{ repo, why }]
  if (relReport) {
    const sync = qaJiraSync(relReport);
    for (const [repo, s] of sync) {
      for (const issue of s.behindQa) {
        const list = qaDiffs.get(String(issue)) || [];
        list.push({ repo, kind: "behind", why: `In ${s.release.tag}, Jira still before ${JIRA_ON_QA}` });
        qaDiffs.set(String(issue), list);
      }
      for (const issue of s.notListed) {
        const list = qaDiffs.get(String(issue)) || [];
        list.push({ repo, kind: "unlisted", why: `Jira says ${JIRA_ON_QA}, not listed in ${s.release.tag}` });
        qaDiffs.set(String(issue), list);
      }
    }
  }

  // Every ticket that might belong on the page. The Jira columns come from the shared live copy (jiraStatuses), so a
  // move with a Jira pencil on this page puts the ticket in its new section at the next redraw.
  const allIds = new Set([
    ...jiraStatuses.keys(),
    ...plannerById.keys(),
    ...checkoutByIssue.keys(),
    ...qaDiffs.keys(),
  ]);
  if (cache.guard && cache.guard.rows) {
    for (const id of cache.guard.rows.keys()) allIds.add(String(id));
  }
  for (const [id, t] of covById) {
    if (coverageAttention(t)) allIds.add(id);
  }
  for (const [id, t] of relById) {
    if (noteAttention(t) || planChecks(t).length || (t.plan && !PLAN_DONE.includes(t.plan.state))) allIds.add(id);
  }

  const recordFor = (issue) => {
    const card = cardsById.get(issue) || null;
    const jira = jiraStatuses.get(issue) || null;
    const planTask = plannerById.get(issue) || null;
    const cov = covById.get(issue) || null;
    const rel = relById.get(issue) || null;
    const relAny = rel || relIgnoredById.get(issue) || null;
    const status = cache.statuses.get(issue) || (relAny && relAny.timeline) || (cov && cov.timeline) || null;
    const baseGuard = (cache.guard && cache.guard.rows && cache.guard.rows.get(issue)) || null;
    const guardRow = baseGuard ? withLivePrs(baseGuard) : null;  // its checks already carry the live PR lists
    const act = activity[issue] || null;
    const cos = checkoutByIssue.get(issue) || [];
    const diffs = qaDiffs.get(issue) || [];
    const title = (planTask && planTask.title) || (card && card.title) || (relAny && relAny.title)
      || (cov && cov.title) || (status && status.title) || (guardRow && guardRow.title) || "(no title)";
    const url = (planTask && planTask.url) || (card && card.url) || (relAny && relAny.url) || (cov && cov.url) || null;
    const deadline = (planTask && planTask.deadline) || (status && status.deadline) || null;
    const deadlineFlag = (planTask && planTask.deadline_flag) || null;
    const support = Boolean((planTask && planTask.support) || (card && card.support));
    const plan = (rel && rel.plan) || (cov && cov.plan) || (status && status.plan) || null;
    const prChecks = guardRow ? guardRow.sections.flatMap((s) => s.checks.filter((c) => c.level === "missing" || c.level === "warn")) : [];
    const branches = [];
    for (const co of cos) if (co.branch) branches.push({ repo: co.repo, branch: co.branch, local: true, dirty: co.dirty, ahead: co.ahead });
    if (cov && cov.repos) {
      for (const [repo, row] of Object.entries(cov.repos)) {
        for (const br of row.branches || []) {
          if (!branches.some((b) => b.repo === repo && b.branch === br)) branches.push({ repo, branch: br, local: false });
        }
      }
    }
    const missingQaCommits = [];
    const commitStats = [];
    if (cov && cov.repos) {
      for (const [repo, row] of Object.entries(cov.repos)) {
        const missCount = Array.isArray(row.missing_qa) ? row.missing_qa.length : (Number(row.missing_qa) || 0);
        if (missCount > 0) missingQaCommits.push({ repo, count: missCount });
        if (row.total > 0) commitStats.push({ repo, total: row.total, onQa: row.on_qa || 0, onProd: row.on_prod || 0 });
      }
    }
    // Cross-repo sync mismatch when a ticket touches both duell-admin and duell-pos.
    let crossRepoNote = null;
    if (guardRow) {
      const activeSecs = (guardRow.sections || []).filter((s) => s.level !== "none" && s.level !== "unknown");
      if (activeSecs.length >= 2) {
        const secState = (s) => {
          const checks = s.checks || [];
          if (checks.some((c) => c.level === "missing")) return "missing PR";
          if (checks.some((c) => c.pr && c.pr.state === "open")) return "PR open";
          if (checks.some((c) => c.pr && c.pr.state === "merged")) return "merged";
          return s.level === "ok" ? "ok" : null;
        };
        const states = activeSecs.map((s) => ({ repo: todayShortRepo(s.repo), state: secState(s) })).filter((x) => x.state);
        if (states.length >= 2 && new Set(states.map((x) => x.state)).size > 1) {
          crossRepoNote = states.map((x) => `${x.repo} ${x.state}`).join(" · ");
        }
      }
    }
    if (!crossRepoNote && commitStats.length >= 2) {
      const qaState = (s) => (s.onProd === s.total ? "prod" : s.onQa === s.total ? "QA" : s.onQa > 0 ? "partial QA" : "dev");
      const states = commitStats.map((s) => ({ repo: todayShortRepo(s.repo), state: qaState(s) }));
      if (new Set(states.map((x) => x.state)).size > 1) {
        crossRepoNote = states.map((x) => `${x.repo} ${x.state}`).join(" · ");
      }
    }
    const drafts = (relAny && relAny.drafts) || [];
    const covFlags = cov && !cov.ignored && coverageAttention(cov) ? (cov.flags || []) : [];
    const covDropped = Boolean(cov && !cov.ignored && cov.state === "dropped");
    const relFlags = rel && noteAttention(rel) ? (rel.flags || []).filter((f) => NOTE_LOUD.includes(f.level)) : [];
    const pChecks = rel ? planChecks(rel) : [];
    const wf = wfById.get(issue) || null;
    // The QA release that lists it now (the newest), and the first one of that unbroken run.
    const qaTags = [];
    if (relAny && relAny.repos) {
      for (const [repo, info] of Object.entries(relAny.repos)) {
        if (info && info.state === "on_qa" && info.last_qa && info.last_qa.tag) {
          qaTags.push({ repo, tag: info.last_qa.tag, since: info.since && info.since.tag });
        }
      }
    }
    // What the Ready to Ship row offers: Jira to On QA when a QA release lists it while the card is before On QA, and
    // a link to Timeline when its stage is behind the release notes, the commits or qa-release (we never write Timeline).
    const jiraToQa = diffs.some((d) => d.kind === "behind");
    const timelineBehind = relFlags.some((f) => TIMELINE_BEHIND.includes(f.key)) || covFlags.some((f) => TIMELINE_BEHIND.includes(f.key))
      || prChecks.some((c) => c.level === "warn" && !c.pr && c.base === "qa-release");
    const loud = Boolean(diffs.length || covDropped || covFlags.length || relFlags.length);
    const done = jira === "Done" && !loud && !(guardRow && (guardRow.level === "missing" || guardRow.level === "warn"));
    const liveQuiet = Boolean(status && status.release_state === "live") && !loud && !(guardRow && guardRow.level === "warn");
    return {
      issue, title, url, card, jira, jiraSince: card && card.status === jira ? card.since : null,
      planTask, cov, rel, status, guardRow, prChecks, act, checkouts: cos, qaDiffs: diffs,
      deadline, deadlineFlag, support, plan, branches, missingQaCommits, commitStats, crossRepoNote, drafts,
      covFlags, covDropped, relFlags, planChecks: pChecks, wf, qaTags, quiet: done || liveQuiet, jiraToQa, timelineBehind,
    };
  };

  // Each ticket's record once; the sections take the ones with something to show, the Roadmap all of them.
  const records = [...allIds].map(recordFor);
  const sections = { dev: [], ship: [], qa: [], next: [] };
  for (const rec of records) {
    const key = rec.quiet ? null : todaySection(rec);
    if (key) sections[key].push(rec);
  }
  const { dev: inDev, ship: readyToShip, qa: onQa, next: upNext } = sections;

  inDev.sort((a, b) => {
    const aHot = a.checkouts.length ? 0 : todayHot(a) ? 1 : 2;
    const bHot = b.checkouts.length ? 0 : todayHot(b) ? 1 : 2;
    return aHot - bHot || todayDeadlineRank(a.deadline, a.deadlineFlag) - todayDeadlineRank(b.deadline, b.deadlineFlag)
      || String(a.deadline || "9999").localeCompare(String(b.deadline || "9999"));
  });

  const shipUrgency = (r) => {
    if (r.covDropped || (r.guardRow && r.guardRow.level === "missing")) return 0;
    if (r.qaDiffs.length || r.relFlags.some((f) => f.level === "missing") || r.covFlags.some((f) => f.level === "missing")) return 1;
    if (r.planChecks.length || (r.guardRow && r.guardRow.level === "warn")) return 2;
    return 3;
  };
  readyToShip.sort((a, b) => shipUrgency(a) - shipUrgency(b) || String(a.deadline || "9999").localeCompare(String(b.deadline || "9999")));

  const qaDays = (r) => {
    if (r.rel && r.rel.repos) {
      const ds = Object.values(r.rel.repos).map((x) => x.days_on_qa).filter((n) => typeof n === "number");
      if (ds.length) return Math.max(...ds);
    }
    return r.jira === JIRA_ON_QA ? daysSinceIso(r.jiraSince) : null;
  };
  onQa.forEach((r) => { r.daysOnQa = qaDays(r); });
  onQa.sort((a, b) => {
    const ab = a.status && a.status.release_state === "qa blocked" ? 0 : 1;
    const bb = b.status && b.status.release_state === "qa blocked" ? 0 : 1;
    if (ab !== bb) return ab - bb;
    const ar = todayHot(a) ? 0 : 1;
    const br = todayHot(b) ? 0 : 1;
    if (ar !== br) return ar - br;
    return (b.daysOnQa ?? -1) - (a.daysOnQa ?? -1);
  });

  // Upcoming Releases: every release on Timeline's Roadmap with its tasks (everyone's, not live yet), as the release
  // columns of its Roadmap page show them; your tickets carry their record and come first. A passed date is late.
  const recById = new Map(records.map((r) => [r.issue, r]));
  const roadmap = ((data.roadmap && data.roadmap.releases) || []).map((r) => ({
    release: r.release,
    date: r.date,
    days: r.date ? planDays({ date: r.date }) : null,
    tasks: r.tasks.map((t) => ({ ...t, rec: recById.get(String(t.issue_number)) || null }))
      .sort((a, b) => (a.rec ? 0 : 1) - (b.rec ? 0 : 1)),
  }));

  upNext.sort((a, b) => {
    const dr = todayDeadlineRank(a.deadline, a.deadlineFlag) - todayDeadlineRank(b.deadline, b.deadlineFlag);
    if (dr !== 0) return dr;
    const dc = String(a.deadline || "9999").localeCompare(String(b.deadline || "9999"));
    if (dc !== 0) return dc;
    if (a.support !== b.support) return a.support ? -1 : 1;
    return (plannerOrder.get(a.issue) ?? 999) - (plannerOrder.get(b.issue) ?? 999);
  });

  return { inDev, readyToShip, onQa, roadmap, upNext, checkouts };
}

function todayMatches(rec, q) {
  if (!q) return true;
  const hay = [
    rec.issue, rec.title,
    rec.jira,
    rec.status && rec.status.stage_status,
    rec.wf && rec.wf.status && rec.wf.status.label,
    ...rec.qaTags.map((x) => x.tag),
    ...rec.branches.map((b) => b.branch),
    rec.act && rec.act.last_comment && rec.act.last_comment.by,
    rec.act && rec.act.last_comment && rec.act.last_comment.body,
    ...rec.qaDiffs.map((d) => d.why),
    ...rec.relFlags.map((f) => f.text),
    ...rec.covFlags.map((f) => f.text),
  ].filter(Boolean).join(" ").toLowerCase();
  return hay.includes(q);
}

function todayStage(status) {
  if (!status) return h("span", { class: "tdd-stage-plain st-unknown" }, "–");
  const tone = STAGE_TONE[status.release_state] || "unknown";
  const label = (status.stage_status || "").trim() || COVERAGE_STAGE[status.release_state] || status.release_state || "Unknown";
  return h("span", { class: `tdd-stage-plain st-${tone}`, title: `Timeline release state: ${COVERAGE_STAGE[status.release_state] || status.release_state || "unknown"}` },
    h("i", { class: "tdd-dot", "aria-hidden": "true" }), label);
}

function todayShortRepo(name) {
  return String(name || "").replace(/^duell-/, "");
}

// A ticket's number and title (both open the task page), its ↗ to Timeline and the support badge.
function todayTitleLine(rec, ...extra) {
  return h("div", { class: "tdd-title-line" },
    h("a", { class: "tdd-issue", href: `#/task/${rec.issue}` }, `#${rec.issue}`),
    h("a", { class: "tdd-title", href: `#/task/${rec.issue}` }, rec.title),
    openInTimeline(rec.issue, releaseTicketUrl(rec.issue, rec)),
    rec.support ? supportBadge(true) : null,
    extra);
}

// A PR's number, linked to GitHub only when its URL is a GitHub https link.
function todayPrLink(pr) {
  if (!pr || !pr.number) return null;
  return pr.url && /^https:\/\//.test(pr.url)
    ? h("a", { class: "tdd-pr-link", href: pr.url, target: "_blank", rel: "noopener noreferrer" }, `#${pr.number} ↗`)
    : h("span", { class: "tdd-pr-link" }, `#${pr.number}`);
}

// An open PR's draft, conflict, CI and review state, from the live list of open PRs (/api/pr/open).
function todayPrHealth(row, check) {
  const pr = check.pr;
  const live = pr && pr.state === "open" && openPrs.map.get(openPrKey(check.repo, row.issue_id, check.base));
  const health = live && live.number === pr.number ? live.health : null;
  if (!health) return null;
  const items = [];
  if (health.draft) items.push(["draft", "muted"]);
  if (health.conflict) items.push(["conflict", "bad"]);
  if (health.checks === "failed") items.push(["CI failed", "bad"]);
  else if (health.checks === "pending") items.push(["CI pending", "warn"]);
  if (health.review === "changes_requested") items.push(["changes req.", "bad"]);
  else if (health.review === "approved") items.push(["approved", "ok"]);
  if (!items.length) return null;
  return h("span", { class: "tdd-pr-health" }, items.map(([text, tone]) =>
    h("span", { class: `tdd-hp ${tone}` }, text)));
}

// One check of the PR guard as a line: repo, PR (or what is missing), health, refresh and Create PR. `check` comes from
// rec.guardRow, which withLivePrs has already brought up to date.
function todayPrItem(row, check, title, onChange) {
  const key = openPrKey(check.repo, row.issue_id, check.base);
  const pr = check.pr;
  const target = ENV_LABEL[check.base] || check.base;
  const mark = check.level === "ok" ? "✓" : check.level === "warn" ? "!" : "✕";
  const link = todayPrLink(pr);
  // As the task page's PR box says it: the PR's state, else what is missing, else the check's own words.
  const what = pr ? (pr.state === "merged" ? "merged" : "open")
    : check.level === "missing" ? (check.no_branch ? "no PR, and no branch yet" : "no PR yet")
    : check.message.charAt(0).toLowerCase() + check.message.slice(1);
  const busy = openPrs.refreshing.has(key);
  const refresh = pr && pr.state === "open" && pr.number
    ? h("button", { type: "button", class: "pr-refresh tdd-pr-refresh", disabled: busy,
      "aria-label": `Refresh PR #${pr.number} status`, "aria-busy": busy ? "true" : null,
      title: `Refresh PR #${pr.number} status from GitHub`,
      onclick: () => refreshPrStatus(check.repo, row.issue_id, check.base, pr.number) },
      busy ? spinner() : h("span", { "aria-hidden": "true" }, "↻"))
    : null;
  const create = check.can_create && !openPrs.loaded
    ? h("span", { class: "tdd-muted" }, "checking…")
    : check.can_create
      ? h("button", { type: "button", class: "btn small tdd-create-btn",
        title: `Create a PR in ${check.repo} into ${check.base}`,
        onclick: async (e) => {
          e.target.disabled = true;
          const made = await createPr(check.repo, row.issue_id, title || row.title, check.base);
          e.target.disabled = false;
          if (made) { await refreshOpenPrs(); await onChange(); }
        } }, `Create ${target} PR`)
      : null;
  return h("div", { class: `tdd-pr ${check.level}`, title: `${check.repo} (${check.base}): ${check.message}` },
    h("span", { class: `tdd-pr-mark ${check.level}` }, mark),
    h("span", { class: "tdd-pr-repo" }, todayShortRepo(check.repo)),
    link,
    h("span", { class: `tdd-pr-text ${check.level}` }, `${target} · ${what}`),
    todayPrHealth(row, check),
    refresh,
    create);
}

// The latest comment on one line; a click on its text shows it whole across the row (todayCommentFull), again hides it.
function todayCommentLine(rec, compact = false) {
  const lc = rec.act && rec.act.last_comment;
  if (!lc) return compact ? h("span", { class: "tdd-muted" }, "No comments yet") : null;
  const hot = Boolean(lc.after_me);
  const open = Boolean(lc.html) && todayView.open.has(rec.issue);
  const text = (lc.body || "").replace(/\*\*|__|`/g, "").replace(/\s+/g, " ").trim();
  const toggle = () => {
    if (open) todayView.open.delete(rec.issue); else todayView.open.add(rec.issue);
    redrawToday();
    const again = todayView.root && todayView.root.querySelector(`.tdd-comment-text[data-issue="${rec.issue}"]`);
    if (again) again.focus();
  };
  return h("div", { class: `tdd-comment${hot ? " hot" : ""}${compact ? " compact" : ""}` },
    hot ? h("span", { class: "tdd-tag warn", title: "Commented after your last comment or commit" }, "Replied") : null,
    lc.is_me ? h("span", { class: "tdd-waiting", title: "Your comment is the latest: waiting for a reply" }, "Waiting") : null,
    h("span", { class: "tdd-comment-by" }, lc.by),
    h("span", { class: "tdd-comment-when", title: niceTime(lc.at) }, ago(lc.at)),
    !text ? null : lc.html
      ? h("button", { type: "button", class: "tdd-comment-text", "data-issue": rec.issue, "aria-expanded": open ? "true" : "false",
        title: open ? "Hide the comment" : "Read the whole comment", onclick: toggle }, text)
      : h("span", { class: "tdd-comment-text", title: text }, text));
}

// The latest comment whole, the last child of its row (it spans every column), while it is open.
function todayCommentFull(rec) {
  const lc = rec.act && rec.act.last_comment;
  if (!lc || !lc.html || !todayView.open.has(rec.issue)) return null;
  return h("div", { class: "tdd-comment-full" },
    h("p", { class: "tdd-muted" }, `${lc.by} · ${niceTime(lc.at)}`),
    richText(lc.html),
    lc.cut ? h("p", { class: "tdd-muted" }, "The comment goes on: open the task to read the rest.") : null,
    h("a", { class: "tdd-jump", href: `#/task/${rec.issue}` }, "Open the task →"));
}

function todayStatusCells(rec, { compact = false } = {}) {
  const ls = rec.act && rec.act.last_stage;
  const stageTitle = ls ? `${ls.by} · ${ago(ls.at)}${ls.from ? ` (${ls.from} → ${ls.to})` : ""}` : null;
  return [
    h("div", { class: "tdd-cell-tl", title: compact ? stageTitle : null },
      todayStage(rec.status),
      rec.status && rec.status.stages ? h("div", { class: "tdd-rail-wrap" }, rail(rec.status)) : null,
      !compact && ls ? h("span", { class: "tdd-stage-who", title: ls.from ? `${ls.from} → ${ls.to}` : ls.to },
        `${ls.by} · ${ago(ls.at)}`) : null),
    h("div", { class: "tdd-cell-jira" }, jiraColumns.length ? jiraStatusCell({ issue_number: rec.issue }) : h("span", { class: "tdd-muted" }, "–")),
  ];
}

function todayWorkflowLink(wf) {
  if (!wf) return null;
  const code = wf.status && wf.status.code;
  const tone = code === "needs_you" ? "warn" : code === "running" ? "live" : code === "closed" ? "ok" : "";
  const label = (wf.status && wf.status.short) || wf.state;
  const title = `Workflow: ${(wf.status && wf.status.label) || wf.state}`;
  return h("a", { class: `tdd-wf ${tone}`, href: `#/workflows/${wf.issue}`, title },
    "WF: ", label);
}

// "On the QA server in v1.0.4.5-qa": its QA release per repository.
function todayQaTag(x) {
  const since = x.since && x.since !== x.tag ? ` (listed since ${x.since})` : "";
  return h("span", { class: "tdd-meta-item", title: `On the ${x.repo} QA server in ${x.tag}${since}` },
    `${todayShortRepo(x.repo)} ${x.tag}`);
}

const todayDraftTag = (d) => h("span", { class: "tdd-meta-item live", title: `Listed in GitHub draft release ${d.tag} (${d.repo})` },
  `In draft ${d.tag}`);

// Joins meta items with a middle dot.
const todayDotted = (items) => items.flatMap((el, i) => (i > 0 ? [h("span", { class: "tdd-meta-sep", "aria-hidden": "true" }, "·"), el] : [el]));

function todayTaskMeta(rec, { includeQaTags = false } = {}) {
  const bits = [];
  if (rec.deadline) {
    const tone = rec.deadlineFlag === "overdue" ? "bad" : rec.deadlineFlag ? "warn" : "";
    bits.push(h("span", { class: `tdd-meta-item ${tone}`, title: niceDate(rec.deadline) },
      `Due ${countdown(rec.deadline) || niceDate(rec.deadline, false)}`));
  }
  if (rec.planTask && rec.planTask.periodLabel) {
    bits.push(h("span", { class: "tdd-meta-item" }, rec.planTask.periodLabel));
  }
  if (rec.plan && rec.plan.date) {
    const tone = rec.plan.state === "late" ? "bad" : rec.plan.soon ? "warn" : "";
    bits.push(h("span", { class: `tdd-meta-item ${tone}`, title: planHint(rec.plan) }, `Release ${planDate(rec.plan.date)}`));
  }
  if (includeQaTags) bits.push(...rec.qaTags.map(todayQaTag));
  for (const s of rec.commitStats) {
    const tone = s.onQa < s.total && rec.status && rec.status.release_state !== "before qa" ? "warn" : (s.onProd === s.total ? "ok" : "");
    bits.push(h("span", { class: `tdd-meta-item ${tone}`, title: `${s.repo} commits: ${s.onQa} of ${s.total} on QA, ${s.onProd} of ${s.total} on production` },
      `${todayShortRepo(s.repo)} QA ${s.onQa}/${s.total} · Prod ${s.onProd}/${s.total}`));
  }
  if (rec.crossRepoNote) {
    bits.push(h("span", { class: "tdd-meta-item warn", title: "Cross-repo sync: duell-admin and duell-pos are at different states" },
      `Sync: ${rec.crossRepoNote}`));
  }
  bits.push(...rec.drafts.map(todayDraftTag));
  if (rec.act && rec.act.last_commit && rec.act.last_commit.at) {
    bits.push(h("span", { class: "tdd-meta-item", title: `Last watched commit by ${rec.act.last_commit.by}` },
      `Commit ${ago(rec.act.last_commit.at)}`));
  }
  const wfEl = todayWorkflowLink(rec.wf);
  if (wfEl) bits.push(wfEl);
  return bits.length ? h("div", { class: "tdd-meta" }, todayDotted(bits)) : null;
}

function todayRepoProblems(rec) {
  const parts = [];
  for (const co of rec.checkouts) {
    const issues = [];
    if (co.dirty) issues.push(`${co.dirty} uncommitted ${co.dirty === 1 ? "file" : "files"}`);
    if (co.ahead) issues.push(`${co.ahead} unpushed ${co.ahead === 1 ? "commit" : "commits"}`);
    if (co.behind) issues.push(`${co.behind} behind origin`);
    if (issues.length) {
      parts.push(h("span", { class: "tdd-prob warn" },
        h("span", { class: "tdd-prob-repo" }, todayShortRepo(co.repo)),
        issues.join(" · ")));
    }
  }
  for (const m of rec.missingQaCommits) {
    parts.push(h("span", { class: "tdd-prob warn" },
      h("span", { class: "tdd-prob-repo" }, todayShortRepo(m.repo)),
      `${m.count} ${m.count === 1 ? "commit" : "commits"} not on QA`));
  }
  if (!parts.length) return null;
  return h("div", { class: "tdd-probs" }, parts);
}

// The checks of the repositories a ticket uses (a repo it has nothing in is left out).
const todayGuardChecks = (rec) => (rec.guardRow ? rec.guardRow.sections : [])
  .filter((section) => section.level !== "none" && section.level !== "unknown")
  .flatMap((section) => section.checks || []);

function renderDevRow(rec, onChange) {
  const prs = todayGuardChecks(rec).map((c) => todayPrItem(rec.guardRow, c, rec.title, onChange));
  return h("li", { class: `tdd-row tdd-row-dev${rec.checkouts.length ? " current" : ""}${todayHot(rec) ? " hot" : ""}` },
    h("div", { class: "tdd-cell-task" },
      todayTitleLine(rec,
        rec.checkouts.length ? h("span", { class: "tdd-tag live", title: "Checked out on this machine right now" }, "Active") : null),
      todayTaskMeta(rec),
      todayRepoProblems(rec),
      todayCommentLine(rec)),
    ...todayStatusCells(rec),
    h("div", { class: "tdd-cell-prs" }, prs.length ? prs : h("span", { class: "tdd-muted" }, "No PRs yet")),
    todayCommentFull(rec));
}

// One problem line of a Ready to Ship row, with a link to the page that explains it. Levels: missing (red ✕), mismatch
// (red !, Jira and the QA release disagree) and warn (amber !, also any other flag level).
const TODAY_ISSUE = { missing: ["bad", "missing", "✕"], mismatch: ["bad", "missing", "!"], warn: ["warn", "warn", "!"] };
function todayIssueLine(level, text, page, repo = null) {
  const [tone, markTone, mark] = TODAY_ISSUE[level] || TODAY_ISSUE.warn;
  return h("div", { class: `tdd-issue-line ${tone}` },
    h("span", { class: `tdd-pr-mark ${markTone}` }, mark),
    repo ? h("span", { class: "tdd-pr-repo" }, todayShortRepo(repo)) : null,
    h("span", { class: "tdd-issue-text" }, text,
      page ? [" ", h("a", { href: `#/${page}`, class: "tdd-jump" }, `${page === "coverage" ? "Coverage" : "Releases"} →`)] : null));
}

function renderShipRow(rec, onChange) {
  const actions = rec.guardRow ? rec.prChecks.map((c) => todayPrItem(rec.guardRow, c, rec.title, onChange)) : [];
  const busy = todayView.starting.has(rec.issue);
  if (rec.jiraToQa && jiraColumns.includes(JIRA_ON_QA)) {
    actions.push(h("button", {
      type: "button", class: "btn small tdd-act-btn", disabled: busy, "aria-busy": busy ? "true" : null,
      title: `${rec.jira ? "Move the Jira card" : "Add the task to your Jira board"} to ${JIRA_ON_QA} (and queue it for the Jira bot): a QA release lists it`,
      onclick: () => moveTodayCard(rec, JIRA_ON_QA),
    }, busy ? [spinner(), " Moving…"] : `Jira → ${JIRA_ON_QA}`));
  }
  const tlUrl = rec.timelineBehind ? releaseTicketUrl(rec.issue, rec) : null;
  if (tlUrl) {
    actions.push(h("a", { class: "btn small ghost tdd-act-btn", href: tlUrl, target: "_blank", rel: "noopener noreferrer",
      title: "Timeline's stage is behind: move it on in Timeline (the desk never changes Timeline)" }, "Update stage in Timeline ↗"));
  }
  const issues = [
    rec.covDropped ? todayIssueLine("missing", "Commit previously on QA or prod is gone", "coverage") : null,
    ...rec.qaDiffs.map((d) => todayIssueLine("mismatch", d.why, "releases", d.repo)),
    ...rec.relFlags.map((f) => todayIssueLine(f.level, f.text, "releases")),
    ...rec.covFlags.map((f) => todayIssueLine(f.level, f.text, "coverage")),
    ...rec.planChecks.map((msg) => todayIssueLine("warn", msg, null)),
  ].filter(Boolean);
  const urgent = rec.covDropped || (rec.guardRow && rec.guardRow.level === "missing") || rec.qaDiffs.length > 0
    || rec.relFlags.some((f) => f.level === "missing") || rec.covFlags.some((f) => f.level === "missing");
  return h("li", { class: `tdd-row tdd-row-ship ${urgent ? "urgent" : "warn"}` },
    h("div", { class: "tdd-cell-task" },
      todayTitleLine(rec),
      todayTaskMeta(rec, { includeQaTags: true }),
      todayRepoProblems(rec),
      issues.length ? h("div", { class: "tdd-issues" }, issues) : null,
      todayCommentLine(rec)),
    ...todayStatusCells(rec),
    h("div", { class: "tdd-cell-action" }, actions.length ? actions
      : h("span", { class: "tdd-muted", title: "Nothing to do from here: follow the links on the left" }, "–")),
    todayCommentFull(rec));
}

function renderQaRow(rec) {
  const blocked = Boolean(rec.status && rec.status.release_state === "qa blocked");
  const sub = todayGuardChecks(rec).filter((c) => c.pr).map((c) => h("span", { class: "tdd-qa-pr" },
    h("span", { class: "tdd-prob-repo" }, todayShortRepo(c.repo)),
    todayPrLink(c.pr),
    todayPrHealth(rec.guardRow, c)));
  if (rec.crossRepoNote) sub.push(h("span", { class: "tdd-meta-item warn" }, `Sync: ${rec.crossRepoNote}`));
  sub.push(...rec.drafts.map(todayDraftTag));
  const wfEl = todayWorkflowLink(rec.wf);
  if (wfEl) sub.push(wfEl);
  return h("li", { class: `tdd-row tdd-row-qa${blocked ? " blocked" : ""}${todayHot(rec) ? " hot" : ""}` },
    h("div", { class: "tdd-cell-task" },
      todayTitleLine(rec, blocked ? h("span", { class: "tdd-tag bad" }, "Blocked") : null),
      sub.length ? h("div", { class: "tdd-qa-sub" }, todayDotted(sub)) : null),
    h("div", { class: "tdd-cell-comment" }, todayCommentLine(rec, true)),
    ...todayStatusCells(rec, { compact: true }),
    todayCommentFull(rec));
}

// A row's Jira button (→ In Progress, Jira → On QA): moves the card (or adds the task) on the Jira board, saved locally
// and queued for the Jira bot like a pencil pick. A move to another column clears the card's "PR created" flag.
async function moveTodayCard(rec, status) {
  if (todayView.starting.has(rec.issue)) return;
  const issue = rec.issue;
  todayView.starting.add(issue);
  redrawToday();
  try {
    if (jiraStatuses.get(issue)) await postJson(`/api/jira/cards/${encodeURIComponent(issue)}/move`, { status });
    else await postJson("/api/jira/cards", { issues: [issue], status });
    jiraStatuses.set(issue, status);
    jiraPrCreated.delete(issue);
    toast(`#${issue} moved to ${status}.`);
    for (const cell of document.querySelectorAll(".jira-cell")) if (cell.dataset.issue === issue && cell.redraw) cell.redraw();
    document.dispatchEvent(new CustomEvent("jira-status", { detail: { issue, status, pr: false } }));
  } catch (error) {
    toast(error.message, true);
  } finally {
    todayView.starting.delete(issue);
    redrawToday();
  }
}

// The Check buttons for a report the page has no copy of yet: the same rebuild, with the same step popup, as the
// Coverage and Releases pages start (the PR check rebuilds quietly, as on every page).
const TODAY_BUILDS = {
  coverage: { path: "/api/coverage", title: "Checking release coverage" },
  releases: { path: "/api/releases", title: "Reading the release notes",
    text: "Reading every GitHub release of both repositories and asking Timeline where the tickets you are subscribed to are. Nothing is changed; closing this window does not stop it." },
};

async function triggerTodayBuild(key) {
  if (todayView.checking.has(key)) return;
  todayView.checking.add(key);
  redrawToday();
  const build = TODAY_BUILDS[key];
  const progress = build ? coverageProgress(build.title, build.text) : null;
  try {
    if (!build) {
      await refreshGuard(false);
      return;
    }
    const poll = setInterval(async () => {
      try {
        progress.update((await api(build.path)).log);
      } catch { /* the build request reports real errors */ }
    }, 700);
    let answer;
    try {
      answer = await api(build.path, { method: "POST", headers: { "X-Timeline-Desk": "1" } });
    } finally {
      clearInterval(poll);
    }
    if (todayView.data) todayView.data[key] = answer;
    if (key === "releases" && answer.report && answer.report.ticket_url) releasesView.ticketUrl = answer.report.ticket_url;
    const log = (await api(build.path).catch(() => ({}))).log;
    if (answer.report && answer.report.timeline_error) progress.fail(log, timelineErrorSummary(answer.report.timeline_error).title);
    else progress.done(log, answer.report);
  } catch (error) {
    if (progress) progress.fail((await api(build.path).catch(() => ({}))).log, error.message);
    else toast(error.message, true);
  } finally {
    todayView.checking.delete(key);
    redrawToday();
  }
}

function renderToday(root, onReload) {
  const data = todayView.data;
  // Every redraw (yours, or the PR check, a Jira move or the release dates arriving) builds the search box anew; it
  // keeps the focus and the cursor of the one you are typing in.
  const typing = document.activeElement;
  const refocus = Boolean(typing && typing.classList.contains("tdd-search") && root.contains(typing));
  const cursor = refocus ? typing.selectionStart : null;
  const model = buildTodayModel(data);
  const q = todayView.query.trim().toLowerCase();
  const inDev = model.inDev.filter((r) => todayMatches(r, q));
  const readyToShip = model.readyToShip.filter((r) => todayMatches(r, q));
  const onQa = model.onQa.filter((r) => todayMatches(r, q));
  const upNext = model.upNext.filter((r) => todayMatches(r, q));
  const roadmap = model.roadmap
    .map((g) => ({ ...g, tasks: g.tasks.filter((t) => (t.rec ? todayMatches(t.rec, q)
      : !q || `${t.issue_number} ${t.title} ${t.stage_status}`.toLowerCase().includes(q))) }))
    .filter((g) => g.tasks.length);
  const roadmapLoading = Boolean(data && !data.roadmap);
  const roadmapError = data && data.roadmap && data.roadmap.error;
  const roadmapPages = (data && data.roadmap && data.roadmap.pages) || [];

  const missingPrCount = model.readyToShip.filter((r) => r.guardRow && r.guardRow.level === "missing").length;
  const blockedQaCount = model.onQa.filter((r) => r.status && r.status.release_state === "qa blocked").length;
  const replied = { "tdd-sec-qa": model.onQa, "tdd-sec-dev": model.inDev, "tdd-sec-ship": model.readyToShip };
  const repliesCount = Object.values(replied).flat().filter(todayHot).length;
  const repliesAt = Object.keys(replied).find((id) => replied[id].some(todayHot)) || "tdd-sec-qa";
  const overdueNextCount = model.upNext.filter((r) => r.deadlineFlag === "overdue" || r.deadlineFlag === "due today").length;
  const checkedOutCount = model.inDev.filter((r) => r.checkouts.length).length;
  // Today in the Daily Log (only when it answered for today): what is logged of the day's target, and earlier days
  // with something to look at.
  const daylog = data && data.daylog && data.daylog.day === data.daylog.today ? data.daylog : null;
  const earlierDays = daylog ? (daylog.earlier || []).length : 0;
  const dayTile = daylog && daylog.totals ? {
    value: dlDur(daylog.totals.logged),
    sub: `of ${dlDur(daylog.target)}` + (earlierDays ? ` · ${earlierDays} earlier ${earlierDays === 1 ? "day" : "days"}` : ` · ${dlDur(daylog.totals.actual)} actual work`),
    title: `Today in the Daily Log: ${dlDur(daylog.totals.actual)} of actual work, ${dlDur(daylog.totals.logged)} in your Timeline timesheet of ${dlDur(daylog.target)}`
      + (earlierDays ? `; ${earlierDays} earlier ${earlierDays === 1 ? "day has" : "days have"} something to look at` : "") + ".",
    tone: earlierDays ? "warn" : "ok",
  } : null;

  const today = new Date().toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
  const search = h("input", {
    type: "search", class: "tdd-search", value: todayView.query,
    placeholder: "Search #id, title, branch, comment…", "aria-label": "Search Today dashboard",
  });
  search.addEventListener("input", () => {
    todayView.query = search.value;
    renderToday(root, onReload);
  });
  search.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && search.value) { todayView.query = ""; renderToday(root, onReload); }
  });

  const unbuilt = [  // [key, report, button, button while it runs]
    !(data && data.coverage && data.coverage.report) ? ["coverage", "Coverage", "Check Coverage", "Checking coverage…"] : null,
    !(data && data.releases && data.releases.report) ? ["releases", "Releases", "Check Releases", "Reading release notes…"] : null,
    !cache.guard ? ["guard", "PR check", "Check PRs", "Checking PRs…"] : null,
  ].filter(Boolean);

  const header = h("div", { class: "tdd-head" },
    h("div", { class: "tdd-head-left" },
      h("h2", {}, "Today"),
      h("span", { class: "tdd-date" }, today)),
    h("div", { class: "tdd-head-right" },
      unbuilt.map(([key, report, idle, running]) => {
        const busy = todayView.checking.has(key);
        return h("button", {
          type: "button", class: "btn ghost small", disabled: busy, "aria-busy": busy ? "true" : null,
          title: `The page has no ${report} report yet: build it now`,
          onclick: () => triggerTodayBuild(key),
        }, busy ? [spinner(), ` ${running}`] : idle);
      }),
      search,
      h("button", { type: "button", class: "btn ghost small", onclick: () => onReload(true) }, "Reload")));

  const jumpTo = (id) => {
    const el = root.querySelector(`#${id}`);
    if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const kpi = (value, label, sub, tone, go, title = null) => h("button", {
    type: "button", class: `tdd-kpi ${tone || ""}`, title,
    onclick: typeof go === "function" ? go : () => jumpTo(go),
  },
    h("span", { class: "tdd-kpi-val" }, value),
    h("span", { class: "tdd-kpi-meta" },
      h("strong", {}, label),
      h("small", {}, sub)));

  const kpis = h("section", { class: "tdd-kpis", "aria-label": "Development overview" },
    kpi(model.inDev.length, "In Development", checkedOutCount ? `${checkedOutCount} checked out locally` : "active tasks", "accent", "tdd-sec-dev"),
    kpi(model.readyToShip.length, "Ship & Action", missingPrCount ? `${missingPrCount} missing PR` : (model.readyToShip.length ? "review or update" : "all clear"), model.readyToShip.length ? "bad" : "ok", "tdd-sec-ship"),
    kpi(model.onQa.length, "On QA", blockedQaCount ? `${blockedQaCount} blocked` : "watching", blockedQaCount ? "bad" : "neutral", "tdd-sec-qa"),
    kpi(repliesCount, "Replies Waiting", repliesCount ? "commented after you" : "caught up", repliesCount ? "warn" : "ok", repliesAt),
    kpi(model.upNext.length, "To Do & Next", overdueNextCount ? `${overdueNextCount} due / overdue` : "not started yet", overdueNextCount ? "warn" : "neutral", "tdd-sec-next"),
    dayTile ? kpi(dayTile.value, "Logged Today", dayTile.sub, dayTile.tone, () => { location.hash = "#/daylog"; }, dayTile.title) : null);

  // The local checkouts of duell-admin and duell-pos (a repo that isn't set up here is left out).
  const checkoutCards = model.checkouts.filter((co) => !co.missing).map((co) => {
    if (co.error) {
      return h("div", { class: "tdd-co-card warn", title: co.error },
        h("span", { class: "tdd-co-repo" }, co.repo),
        h("span", { class: "tdd-co-state warn" }, h("i", { class: "tdd-dot", "aria-hidden": "true" }), "Couldn't read git"));
    }
    const statusParts = [];
    if (co.dirty > 0) statusParts.push(`${co.dirty} uncommitted`);
    if (co.ahead > 0) statusParts.push(`${co.ahead} unpushed`);
    if (co.behind > 0) statusParts.push(`${co.behind} behind`);
    const isWarn = co.dirty > 0 || co.ahead > 0;
    const statusText = statusParts.length ? statusParts.join(" · ") : "clean";
    const branch = co.branch || "detached HEAD";
    return h("div", { class: `tdd-co-card${isWarn ? " warn" : ""}` },
      h("span", { class: "tdd-co-repo" }, co.repo),
      co.issue_id
        ? h("a", { class: "tdd-co-branch", href: `#/task/${co.issue_id}`, title: `Open task #${co.issue_id}` }, branch)
        : h("code", { class: "tdd-co-branch" }, branch),
      h("span", { class: `tdd-co-state ${isWarn ? "warn" : "ok"}` },
        h("i", { class: "tdd-dot", "aria-hidden": "true" }), statusText));
  });

  const panel = (id, cls, title, count, cols, body, emptyText, subHint = null) => h("section", { class: `tdd-panel ${cls}`, id },
    h("header", { class: "tdd-panel-head" },
      h("h3", {}, title),
      subHint ? h("span", { class: "tdd-head-hint" }, subHint) : null,
      h("span", { class: "tdd-count" }, count)),
    count && cols ? h("div", { class: `tdd-cols ${cls}` }, cols.map((c) => h("span", {}, c))) : null,
    count ? body : h("p", { class: "tdd-empty" }, emptyText));

  const reload = () => onReload(false);
  const mainCol = h("div", { class: "tdd-col-main" },
    panel("tdd-sec-qa", "qa", "On QA — Watch & Follow-Up", onQa.length,
      ["Task", "Latest Comment", "Timeline", "Jira"],
      h("ul", { class: "tdd-rows" }, onQa.map(renderQaRow)),
      q ? "No matching tickets on QA." : "Nothing currently on QA."),
    panel("tdd-sec-dev", "dev", "Active Development", inDev.length,
      ["Task & Context", "Timeline", "Jira", "Code & PRs"],
      h("ul", { class: "tdd-rows" }, inDev.map((r) => renderDevRow(r, reload))),
      q ? "No matching tickets in development." : "Nothing actively in development right now."),
    panel("tdd-sec-ship", "ship", "Ready to Ship / Release Action", readyToShip.length,
      ["Task & Context", "Timeline", "Jira", "Action"],
      h("ul", { class: "tdd-rows" }, readyToShip.map((r) => renderShipRow(r, reload))),
      q ? "No matching tickets need action." : "All shipping and release checks are clear."));

  const roadmapBody = h("div", { class: "tdd-roadmap" },
    roadmapError ? h("p", { class: "tdd-rm-error", title: roadmapError }, "Timeline couldn't be read just now: this is the Roadmap it gave earlier.") : null,
    roadmap.map((g) => {
      const late = g.days !== null && g.days < 0;
      const mine = g.tasks.filter((t) => t.rec).length;
      return h("div", { class: "tdd-rm-group" },
        h("div", { class: `tdd-rm-date${late ? " late" : g.days !== null && g.days <= 3 ? " soon" : ""}` },
          h("strong", {}, g.date ? planDate(g.date, { weekday: "short", day: "numeric", month: "short" }) : g.release),
          g.date ? h("span", {}, late ? `${planWhen(g.days)} · late` : planWhen(g.days)) : null,
          h("span", { class: "tdd-rm-count" }, `${g.tasks.length} ${g.tasks.length === 1 ? "task" : "tasks"}${mine ? ` · ${mine} yours` : ""}`)),
        h("ul", { class: "tdd-rm-list" }, g.tasks.map((t) => {
          const [label, tone] = t.rec ? todayReadiness(t.rec) : [t.stage_status || "–", t.ready ? "ok" : "neutral"];
          return h("li", { class: `tdd-rm-item${t.rec ? " mine" : ""}` },
            h("a", { class: "tdd-issue", href: `#/task/${t.issue_number}` }, `#${t.issue_number}`),
            h("a", { class: "tdd-title", href: `#/task/${t.issue_number}`, title: t.rec ? "One of your tickets" : t.title }, t.title),
            openInTimeline(t.issue_number, t.url),
            h("span", { class: `tdd-rm-state ${tone || "neutral"}` }, label));
        })));
    }));

  const upNextBody = h("ul", { class: "tdd-rows" }, upNext.map((r) => {
    const busy = todayView.starting.has(r.issue);
    const meta = [];
    if (r.status && r.status.stage_status) meta.push(r.status.stage_status);
    meta.push(r.jira || (r.planTask && r.planTask.periodLabel));
    if (r.deadline) meta.push(`Due ${countdown(r.deadline) || niceDate(r.deadline, false)}`);
    if (r.plan && r.plan.date) meta.push(`Release ${planDate(r.plan.date)}`);
    const wfEl = todayWorkflowLink(r.wf);
    return h("li", { class: "tdd-next-row" },
      h("div", { class: "tdd-next-main" },
        todayTitleLine(r),
        h("div", { class: `tdd-next-meta${r.deadlineFlag === "overdue" ? " bad" : r.deadlineFlag ? " warn" : ""}` },
          meta.filter(Boolean).join(" · "),
          wfEl ? [" · ", wfEl] : null)),
      jiraColumns.length ? h("button", {
        type: "button", class: "btn ghost small tdd-start-btn", disabled: busy,
        title: r.jira ? "Move this Jira card to In Progress (and queue it for the Jira bot)" : "Add this task to your Jira board in In Progress",
        onclick: () => moveTodayCard(r, "In Progress"),
      }, busy ? [spinner(), " Moving…"] : "→ In Progress") : null);
  }));

  const sideCol = h("aside", { class: "tdd-col-side", "aria-label": "Coming up" },
    panel("tdd-sec-rm", "rm", "Upcoming Releases", roadmap.length,
      null, roadmapBody,
      roadmapLoading ? "Reading Timeline's Roadmap…"
        : roadmapError ? "Couldn't read Timeline's Roadmap. Reload to try again."
        : q ? "No matching tasks on the Roadmap." : "Nothing is planned for a release on Timeline's Roadmap.",
      roadmapPages.length === 1
        ? h("a", { class: "tdd-rm-link", href: roadmapPages[0].url, target: "_blank", rel: "noopener noreferrer", title: "Open Timeline's Roadmap" }, "Timeline Roadmap ↗")
        : "Timeline Roadmap"),
    panel("tdd-sec-next", "next", "To Do & Planned Next", upNext.length,
      null, upNextBody,
      q ? "No matching queued tasks." : "Nothing queued.",
      "Jira To Do · Planner Next"));

  put(root,
    header,
    kpis,
    checkoutCards.length ? h("section", { class: "tdd-checkouts", "aria-label": "Local checkouts" }, checkoutCards) : null,
    h("div", { class: "tdd-grid" }, mainCol, sideCol));
  if (refocus) {
    search.focus();
    if (cursor !== null) search.setSelectionRange(cursor, cursor);
  }
}

// Something you are in the middle of on the page (or a hidden tab): a re-read waits, it would redraw under you.
function todayBusy() {
  const active = document.activeElement;
  return document.hidden || Boolean(document.querySelector("dialog[open]")) || Boolean(jiraMenu) || Boolean(prBusy)
    || todayView.starting.size > 0 || todayView.checking.size > 0
    || Boolean(active && active.classList.contains("tdd-search") && active.value);
}

async function showToday(force) {
  const view = currentView();
  clearTimeout(todayView.timer);
  const root = h("div", { class: "td-page" });
  todayView.root = root;
  todayView.data = null;
  todayView.draw = () => {
    if (todayView.root === root && root.isConnected && todayView.data) renderToday(root, load);
  };
  put(view, root);
  put(root, loader("Loading your active development work…"));

  // Reads everything the page shows. Only `forceRefresh` (Reload, the Refresh button) makes the server ask Timeline
  // for the planner, the stage rows and the release dates; otherwise it answers from its own copies.
  const load = async (forceRefresh) => {
    const previous = todayView.data;
    const roadmapRead = api(`/api/today/roadmap${forceRefresh ? "?refresh=1" : ""}`)
      .catch((error) => ({ releases: [], pages: [], error: error.message }));
    const [planner, jira, context, coverage, releases, workflows, daylog] = await Promise.all([
      forceRefresh ? getPlanner(true).catch(() => null) : api("/api/planner").then((p) => (cache.planner = p)).catch(() => cache.planner),
      api("/api/jira/board").catch(() => null),
      api("/api/today/context").catch(() => null),
      api("/api/coverage").catch(() => null),
      api("/api/releases").catch(() => null),
      api("/api/workflows").catch(() => null),
      api("/api/daylog").catch(() => null),
      getGuard(),
    ]);
    useJiraBoard(jira);
    if (workflows && workflows.workflows) cache.workflows = new Map(workflows.workflows.map((w) => [String(w.issue), w]));
    if (releases && releases.report && releases.report.ticket_url) releasesView.ticketUrl = releases.report.ticket_url;

    // Stages, deadlines and Roadmap dates of every ticket that may show. The server usually answers from what it read
    // in the last minutes and the page draws once; when it has to ask Timeline, the page draws first and fills them in.
    const ids = new Set();
    if (jira && jira.cards) for (const c of jira.cards) ids.add(String(c.issue_number));
    if (planner && planner.periods) {
      for (const p of Object.values(planner.periods)) for (const t of p.tasks || []) ids.add(String(t.issue_number));
    }
    if (context && context.checkouts) for (const co of context.checkouts) if (co.issue_id) ids.add(String(co.issue_id));
    if (cache.guard && cache.guard.rows) for (const id of cache.guard.rows.keys()) ids.add(String(id));
    const stages = ids.size ? loadStatuses([...ids], { again: true, fresh: forceRefresh }).catch(() => null) : Promise.resolve(null);
    let stagesIn = false;
    stages.then(() => { stagesIn = true; });
    await Promise.race([stages, new Promise((resolve) => setTimeout(resolve, TODAY_STATUS_WAIT_MS))]);

    if (!view.isConnected) return;
    const data = { planner, jira, context, coverage, releases, workflows, daylog,
      roadmap: previous ? previous.roadmap : null };  // the last Roadmap stays until the new one arrives
    todayView.data = data;
    renderToday(root, load);
    const redrawIfCurrent = () => { if (todayView.data === data) redrawToday(); };
    await Promise.all([
      stagesIn ? null : stages.then(redrawIfCurrent),
      roadmapRead.then((answer) => { data.roadmap = answer; redrawIfCurrent(); }),
    ]);
  };

  await load(Boolean(force));
  if (!view.isConnected) return;
  trackGuard();
  // While the page is open it re-reads itself: local data and the server's copies, so it costs Timeline little.
  const tick = async () => {
    if (!view.isConnected) return;
    if (todayBusy()) {
      todayView.timer = setTimeout(tick, 30 * 1000);
      return;
    }
    try {
      await load(false);
    } catch { /* keep what is shown */ }
    if (!view.isConnected) return;
    trackGuard();
    todayView.timer = setTimeout(tick, TODAY_REFRESH_MS);
  };
  todayView.timer = setTimeout(tick, TODAY_REFRESH_MS);
}

document.addEventListener("jira-status", redrawToday);
document.addEventListener("pr-guard", redrawToday);

// ---- daily log (daily_log.py) ---------------------------------------------
// A rough sketch of each day, in order: when the laptop was on, what was tracked, your Actual work (yours to edit)
// and what Timeline has, plus the 8-hour plan you hand out yourself. The server builds all of it; every change
// answers with the day's whole page and the page redraws from that.
const DL_SOURCES = { claude: "Claude", git: "Git", timeline: "Timeline", workflow: "Workflow", jira: "Jira", pr: "Pull request", manual: "Added by you" };
const DL_REFRESH_MS = 5 * 60 * 1000;
const DL_SNAP = 5;
const dayLog = { view: null, sel: null, timer: null, full: false };

const dlClock = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(Math.round(m) % 60).padStart(2, "0")}`;
const dlMinutes = (s) => { const [a, b] = String(s).split(":").map(Number); return a * 60 + b; };
function dlDur(n) {
  n = Math.round(n);
  if (n <= 0) return "0m";
  const hours = Math.floor(n / 60), rest = n % 60;
  return hours ? (rest ? `${hours}h ${String(rest).padStart(2, "0")}m` : `${hours}h`) : `${rest}m`;
}
// "2h 05m", "2h", "125", "2:05", "1.5h" as minutes; null when it isn't a time.
function dlParseDur(text) {
  const s = String(text || "").trim().toLowerCase().replace(/\s+/g, " ");
  let m;
  if ((m = s.match(/^(\d+)\s*h(?:\s*(\d+)\s*m?)?$/))) return Number(m[1]) * 60 + Number(m[2] || 0);
  if ((m = s.match(/^(\d+):(\d{2})$/))) return Number(m[1]) * 60 + Number(m[2]);
  if ((m = s.match(/^(\d+(?:\.\d+)?)\s*h$/))) return Math.round(Number(m[1]) * 60);
  if ((m = s.match(/^(\d+)\s*m?$/))) return Number(m[1]);
  return null;
}
const dlIsTicket = (k) => /^\d+$/.test(String(k || ""));
const dlKinds = () => (dayLog.view && dayLog.view.kinds) || [];
function dlLabel(k) {
  if (dlIsTicket(k)) return `#${k}`;
  if (k === "none") return "Not work";
  if (String(k).startsWith("none:")) return k.length > 5 ? `No ticket · ${k.slice(5)}` : "No ticket";
  const kind = dlKinds().find(([v]) => v === k);
  return kind ? kind[1] : String(k);
}
// Colours: the day's tickets get the palette in the order they first show up, so the tickets of one day never share
// a colour; activities have their own, work without a ticket is grey and striped.
const DL_PALETTE = ["#7c5cff", "#ef4f8b", "#10b3c6", "#f59e0b", "#22b35e", "#4f7cff", "#f2711c", "#0fae8b", "#c84fe0", "#3b9be8", "#e5484d", "#7cb518"];
const DL_KIND_COLORS = { meeting: "#e0a800", support: "#ef6c4d", tickets: "#8590a6", release: "#9b7bf0", review: "#0aa8c2", knowledge: "#f08c3a",
  learning: "#e46aa8", monitoring: "#2fa8e0", messages: "#7c83f2", other: "#94a3b8" };
const DL_ICONS = {
  laptop: "M4 5h16v11H4zM2 19h20",
  tracked: "M22 12h-4l-3 9L9 3l-3 9H2",
  actual: "M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z",
  plan: "M8 2v4M16 2v4M3 10h18M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z",
  timeline: "M9 11l3 3L22 4M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11",
  cup: "M17 8h1a4 4 0 0 1 0 8h-1M3 8h14v9a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4zM7 2v2M11 2v2",
  grip: "M9 5h.01M9 12h.01M9 19h.01M15 5h.01M15 12h.01M15 19h.01",
};
const dlPaint = new Map();
function dlAssignColors(v) {
  dlPaint.clear();
  const seen = new Map();
  const add = (k, at) => { if (dlIsTicket(k) && (!seen.has(String(k)) || seen.get(String(k)) > at)) seen.set(String(k), at); };
  for (const p of v.pieces) add(p.ticket, p.start);
  for (const s of v.plan.slots) add(s.ticket, s.start + 0.1);
  for (const s of v.slots) add(s.issue_number, dlMinutes(s.start) + 0.2);
  for (const b of v.tracked) add(b.ticket, b.start + 0.3);
  for (const r of [...v.plan.rows, ...v.plan.short]) add(r.ticket, 5000);
  [...seen.entries()].sort((a, b) => a[1] - b[1]).forEach(([k], i) => dlPaint.set(k, DL_PALETTE[i % DL_PALETTE.length]));
}
function dlColor(k) {
  if (!k || k === "none" || String(k).startsWith("none:")) return "#8a8f98";
  if (k === "break") return "#9aa0a6";
  if (dlIsTicket(k)) return dlPaint.get(String(k)) || DL_PALETTE[Number(k) % DL_PALETTE.length];
  return DL_KIND_COLORS[k] || "#94a3b8";
}
const dlKindClass = (k) => (!k || String(k).startsWith("none:") ? " none" : k === "break" ? " brk" : dlIsTicket(k) ? "" : " kind");
function dlDayLabel(iso, long) {
  const d = new Date(`${iso}T12:00:00`);
  return d.toLocaleDateString("en-GB", long ? { weekday: "short", day: "numeric", month: "short", year: "numeric" } : { weekday: "short", day: "numeric", month: "short" });
}
function dlAddDays(iso, n) {
  const d = new Date(`${iso}T12:00:00`);
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
const dlTitle = (v, k) => (dlIsTicket(k) ? v.titles[k] || "" : "");
function dlChip(k) {
  const none = String(k).startsWith("none:");
  return h("span", { class: "dl-tk", title: dlIsTicket(k) ? dayLog.view.titles[k] || null : none ? dlLabel(k) : null },
    h("i", { style: `background:${dlColor(k)}` }), none ? "No ticket" : dlLabel(k));
}
// What a value field holds for a ticket or an activity (a ticket as #6402, an activity by its label).
const dlValueText = (k) => (dlIsTicket(k) ? `#${k}` : String(k || "").startsWith("none:") || k === "none" ? "" : dlLabel(k));

async function showDayLog(arg) {
  const view = currentView();
  clearTimeout(dayLog.timer);
  const day = /^\d{4}-\d{2}-\d{2}$/.test(arg || "") ? arg : "";
  const data = await api(`/api/daylog${day ? `?day=${day}` : ""}`);
  if (!view.isConnected) return;
  if (!dayLog.view || dayLog.view.day !== data.day) { dayLog.sel = null; dayLog.full = false; }
  dayLog.view = data;
  drawDayLog(view);
  // Today keeps moving: read it again every few minutes while the page is open, never while you edit something.
  const busy = () => dayLog.sel || document.querySelector("dialog[open]") || document.activeElement?.closest?.(".dl-page input, .dl-page textarea, .dl-page select");
  const tick = async () => {
    if (!view.isConnected) return;
    if (dayLog.view.day === dayLog.view.today && !busy()) {
      try {
        const fresh = await api(`/api/daylog?day=${dayLog.view.day}`);
        if (view.isConnected && !busy()) { dayLog.view = fresh; drawDayLog(view); }
      } catch { /* keep what is shown */ }
    }
    if (view.isConnected) dayLog.timer = setTimeout(tick, DL_REFRESH_MS);
  };
  dayLog.timer = setTimeout(tick, DL_REFRESH_MS);
}

async function dlChange(action, body) {
  const view = currentView();
  try {
    const data = await postJson(`/api/daylog/${action}`, { day: dayLog.view.day, ...body });
    if (!view.isConnected) return true;
    dayLog.view = data;
    drawDayLog(view);
    return true;
  } catch (error) {
    toast(error.message, true);
    return false;
  }
}
const dlBatch = (changes) => (changes.length === 1 ? dlChange(changes[0].action, changes[0]) : dlChange("batch", { changes }));

async function dlSync(button) {
  const view = currentView();
  button.disabled = true;
  button.textContent = "Syncing…";
  try {
    const data = await postJson("/api/daylog/sync", { day: dayLog.view.day });
    if (!view.isConnected) return;
    dayLog.view = data;
    const problems = Object.entries(data.sync || {}).filter(([, r]) => r && r.error).map(([k, r]) => `${k}: ${r.error}`);
    toast(problems.length ? `Synced, with problems: ${problems.join("; ")}` : "Synced.", problems.length > 0);
  } catch (error) {
    toast(error.message, true);
  }
  if (view.isConnected) drawDayLog(view);
}

const DL_STATUS = {
  today: { i: "•", c: "var(--accent)", text: "today" },
  off: { i: "–", c: "var(--skipped)", text: "day off" },
  nothing: { i: "–", c: "var(--skipped)", text: "nothing recorded" },
  no_timesheet: { i: "✗", c: "var(--blocked)", text: "no timesheet" },
  draft: { i: "!", c: "var(--progress)", text: "timesheet draft" },
  missed: { i: "!", c: "var(--blocked)", text: "a ticket missing" },
  short: { i: "!", c: "var(--progress)", text: "less than the target" },
  ok: { i: "✓", c: "var(--done)", text: "all logged" },
};

function drawDayLog(view) {
  const v = dayLog.view;
  const y = window.scrollY;
  dlAssignColors(v);
  put(view, h("div", { class: "dl-page" },
    dlToolbar(v),
    h("section", { class: "dl-panel dl-daypanel", "aria-labelledby": "dl-h-day" }, dlDayHead(v), dlStrip(v), dlPanel(v)),
    h("div", { class: "dl-cols" }, dlPlan(v), dlChecks(v)),
    dlFold("events", "Every event this day", dlEventsNote(v), () => dlEvents(v)),
    dlFold("rules", "Your rules", v.rules.length ? `${v.rules.length} rule${v.rules.length === 1 ? "" : "s"}` : "none yet", () => dlRules(v)),
    dlFold("corr", "Your corrections", v.corrections.length ? `${v.corrections.length} on this day` : "none on this day", () => dlCorrections(v)),
    dlFold("note", "Day note", v.review.note ? "written" : "empty", () => dlNote(v)),
    dlWeeks(v),
    dlDatalists(v)));
  window.scrollTo({ top: y });
}

// A folded section; whether it is open is remembered per section.
function dlFold(key, title, note, body) {
  const open = Boolean(loadPref(`daylog.open.${key}`, false));
  const details = h("details", { class: "dl-panel dl-fold", open },
    h("summary", { class: "dl-head" }, h("h3", {}, title), h("span", { class: "note" }, note)));
  if (open) details.append(body());
  details.addEventListener("toggle", () => {
    savePref(`daylog.open.${key}`, details.open);
    if (details.open && details.children.length === 1) details.append(body());
  });
  return details;
}

function dlDatalists(v) {
  const known = [...new Set([...Object.keys(v.titles), ...v.pieces.map((p) => p.ticket).filter(dlIsTicket)])];
  const label = (k) => (v.titles[k] ? `#${k} ${v.titles[k]}` : `#${k}`);
  return [h("datalist", { id: "dl-tickets" }, known.map((k) => h("option", { value: k }, label(k)))),
    h("datalist", { id: "dl-values" }, known.map((k) => h("option", { value: `#${k}` }, label(k))),
      v.kinds.filter(([k]) => k !== "ticket").map(([, text]) => h("option", { value: text })))];
}

function dlToolbar(v) {
  const go = (d) => { location.hash = `#/daylog/${d}`; };
  const pick = h("input", { type: "date", class: "dl-pick", value: v.day, max: v.today, "aria-label": "Pick a day",
    onchange: (e) => { if (e.target.value) go(e.target.value); } });
  const sync = h("button", { type: "button", class: "btn ghost", title: "Read Claude's session logs, the laptop's times, your timesheets, pull requests and Timeline events again", onclick: () => dlSync(sync) }, "Sync now");
  return h("div", { class: "dl-toolbar" },
    h("div", { class: "dl-daynav" },
      h("button", { type: "button", class: "btn ghost dl-icon", "aria-label": "Previous day", title: "Previous day", onclick: () => go(dlAddDays(v.day, -1)) }, svgIcon("M15 18l-6-6 6-6")),
      h("strong", {}, dlDayLabel(v.day)),
      h("button", { type: "button", class: "btn ghost dl-icon", "aria-label": "Next day", title: "Next day", disabled: v.day >= v.today, onclick: () => go(dlAddDays(v.day, 1)) }, svgIcon("M9 6l6 6-6 6")),
      v.day !== v.today ? h("button", { type: "button", class: "btn ghost small", onclick: () => go(v.today) }, "Today") : null,
      pick),
    dlHealth(v),
    h("span", { class: "dl-spacer" }),
    sync,
    h("button", { type: "button", class: "btn", title: "Add a ticket or an activity by hand, once or every workday", onclick: () => dlEditor({ isNew: true, start: 600, end: 660 }) }, "+ Add"));
}

// One chip per source: green when read in the last three hours, amber when older, red on an error (its text on hover).
function dlHealth(v) {
  const s = v.sources, syncs = s.syncs || {};
  const chip = (label, key) => {
    const r = syncs[key] || {};
    const age = r.synced_at ? (Date.now() - new Date(r.synced_at).getTime()) / 60000 : Infinity;
    const state = r.error ? "bad" : age > 180 ? "warn" : "ok";
    const when = !r.synced_at ? "never" : r.synced_at.slice(0, 10) === v.today ? r.synced_at.slice(11, 16) : dlDayLabel(r.synced_at.slice(0, 10));
    return h("span", { class: `dl-hc ${state}`, title: r.error ? `${label}: ${r.error}` : `${label}: ${r.detail || "not synced yet"}` }, h("i"), label, h("b", {}, when));
  };
  return h("div", { class: "dl-health", "aria-label": "Data sources" },
    chip("Laptop", "laptop"), chip("Claude", "claude"), chip("Timesheet", "timesheets"),
    s.me ? chip("Timeline", "timeline") : h("span", { class: "dl-hc bad", title: 'Set "me" in timeline-desk.json to read your Timeline events.' }, h("i"), "Timeline", h("b", {}, "off")),
    chip("PRs", "prs"),
    h("span", { class: `dl-hc ${Object.keys(s.errors || {}).length ? "bad" : "ok"}`, title: Object.entries(s.errors || {}).map(([k, e]) => `${k}: ${e}`).join("\n") || `Read live: ${(s.git_repos || []).join(", ")}` },
      h("i"), "Git", h("b", {}, "live")));
}

// ---- the day: header, the lanes, the editor for what you picked ----
const DL_TARGETS = [480, 450, 420, 360, 240];

function dlDayHead(v) {
  const f = v.frame;
  const st = DL_STATUS[v.status] || DL_STATUS.ok;
  const chip = (icon, ...kids) => h("span", { class: "dl-metachip" }, icon ? svgIcon(icon, 13) : null, ...kids);
  const meta = f.source === "laptop"
    ? [chip(DL_ICONS.laptop, h("b", {}, `${dlClock(f.start)}–${dlClock(f.end)}`), ` on ${dlDur(v.totals.laptop)}`),
      f.away.length ? chip(null, `away ${dlDur(f.away.reduce((n, [a, b]) => n + b - a, 0))}`) : null,
      f.extra.length ? chip(null, `also on ${f.extra.map(([a, b]) => `${dlClock(a)}–${dlClock(Math.min(b, 1439))}`).join(", ")}`) : null]
    : [chip(DL_ICONS.laptop, f.source === "activity" ? `no laptop times · your work ${dlClock(f.start)}–${dlClock(f.end)}` : `no laptop times · hours ${dlClock(f.start)}–${dlClock(f.end)}`)];
  const target = h("select", { class: "dl-target", "aria-label": "This day's target", title: "How much this day should have in Timeline",
    onchange: (e) => {
      const val = e.target.value;
      if (val === "off") dlChange("day", { off: true });
      else dlChange("day", { off: false, target: Number(val) === v.default_target ? null : Number(val) });
    } },
  [...new Set([v.default_target, ...DL_TARGETS, ...(v.off ? [] : [v.target])])].sort((a, b) => b - a)
    .map((m) => h("option", { value: m, selected: !v.off && v.target === m }, `${dlDur(m)} day`)),
  h("option", { value: "off", selected: v.off }, v.off && !v.off_by_you ? "Day off (nothing recorded)" : "Day off"));
  return h("div", { class: "dl-dayhead" },
    h("div", { class: "dl-titleblock" },
      h("div", { class: "dl-title" }, h("h2", { id: "dl-h-day" }, dlDayLabel(v.day, true)),
        h("span", { class: "dl-status", style: `--c:${st.c}` }, h("i"), st.text)),
      h("div", { class: "dl-meta" }, meta)),
    h("div", { class: "dl-headtools" }, target,
      h("a", { class: "btn ghost small", href: v.timesheet_url, target: "_blank", rel: "noopener noreferrer" }, "Timeline timesheet ↗")),
    dlSummary(v));
}

// The numbers of the day and the target as one bar: planned time per ticket, then what is left to hand out.
function dlSummary(v) {
  const p = v.plan;
  const stat = (label, value, tone, sub) => h("div", { class: `dl-stat2${tone ? ` ${tone}` : ""}` }, h("span", {}, label), h("b", {}, value), sub ? h("small", {}, sub) : null);
  const per = new Map();
  for (const s of p.slots) if (s.kind === "slot") per.set(s.ticket, (per.get(s.ticket) || 0) + s.minutes);
  const scale = Math.max(v.target || 0, p.total, 1);
  const meter = h("div", { class: "dl-meter", role: "img", "aria-label": `${dlDur(p.total)} planned of ${dlDur(v.target)}` },
    [...per.entries()].map(([t, m]) => h("i", { style: `width:${(m / scale) * 100}%;--c:${dlColor(t)}`, title: `#${t} ${dlTitle(v, t)} · ${dlDur(m)}` })),
    p.total > v.target && v.target ? h("em", { style: `left:${(v.target / scale) * 100}%` }) : null);
  const leftTone = v.off ? "" : p.left > 0 ? "warn" : p.left < 0 ? "bad" : "ok";
  return h("div", { class: "dl-summary" },
    stat("Actual work", dlDur(v.totals.actual), "", v.totals.extra ? `${dlDur(v.totals.extra)} without a ticket or overlapping` : null),
    stat("Planned", dlDur(p.total), "", v.target ? `of ${dlDur(v.target)}` : "day off"),
    stat("In Timeline", dlDur(v.totals.logged), v.totals.logged >= v.target && v.target ? "ok" : "", v.slots.length ? `${v.slots.length} slot${v.slots.length === 1 ? "" : "s"}` : "nothing logged"),
    stat(p.left >= 0 ? "Left to hand out" : "Over the target", dlDur(Math.abs(p.left)), leftTone, p.left > 0 ? "drop a ticket on the free block" : p.left === 0 && v.target ? "all handed out" : null),
    h("div", { class: "dl-meterbox" }, h("span", {}, `${dlDur(p.total)} of ${dlDur(v.target)}`), meter));
}

// Spread pieces that overlap over rows (greedy), so overlapping work is visible side by side.
function dlRows(items) {
  const ends = [];
  return items.slice().sort((a, b) => a.start - b.start || b.end - a.end).map((it) => {
    let row = ends.findIndex((e) => e <= it.start);
    if (row < 0) { row = ends.length; ends.push(0); }
    ends[row] = it.end;
    return { ...it, row };
  });
}

function dlRange(v) {
  const f = v.frame;
  const free = dlFree(v);
  const inner = [[f.start, f.end], ...v.plan.slots.map((s) => [s.start, s.end]), ...v.slots.map((s) => [dlMinutes(s.start), dlMinutes(s.end)])];
  if (free) inner.push([free.start, free.end]);
  if (dayLog.full) inner.push(...v.pieces.map((p) => [p.start, p.end]), ...v.tracked.map((b) => [b.start, b.end]));
  let from = Math.floor(Math.min(...inner.map((x) => x[0])) / 60) * 60;
  let to = Math.ceil(Math.max(...inner.map((x) => x[1])) / 60) * 60;
  if (to - from < 10 * 60) to = Math.min(24 * 60, from + 10 * 60);
  if (to - from < 10 * 60) from = Math.max(0, to - 10 * 60);
  return { from, to };
}

// The time still to hand out, as a block right after the plan.
function dlFree(v) {
  if (v.off || v.plan.left <= 0) return null;
  const start = v.plan.slots.length ? v.plan.end + v.plan.break : v.plan.start;
  return { start, end: Math.min(24 * 60, start + v.plan.left) };
}

function dlStrip(v) {
  const { from, to } = dlRange(v);
  const span = to - from;
  const pct = (m) => ((Math.min(Math.max(m, from), to) - from) / span) * 100;
  const pos = (a, b) => `left:${pct(a)}%;width:${Math.max(pct(b) - pct(a), 0.25)}%`;
  const width = Math.max(600, (document.querySelector("main")?.clientWidth || window.innerWidth) - 260);
  const fits = (a, b, px) => ((b - a) / span) * width >= px;
  const inner = (k, a, b) => [fits(a, b, 30) ? h("b", {}, String(k).startsWith("none:") ? "no ticket" : dlLabel(k)) : null,
    fits(a, b, 84) ? h("small", {}, dlDur(b - a)) : null];
  const f = v.frame;
  const sel = dayLog.sel;

  const axis = [];
  for (let m = Math.ceil(from / 60) * 60; m <= to; m += 60) axis.push(h("span", { class: "dl-tick", style: `left:${pct(m)}%` }, `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:00`));
  if (v.now) axis.push(h("span", { class: "dl-nowpill", style: `left:${pct(dlMinutes(v.now))}%` }, v.now));
  const bg = [];
  for (let m = Math.floor(from / 60) * 60; m < to; m += 60) {
    if ((m / 60) % 2 === 0) bg.push(h("i", { class: "dl-band", style: pos(m, m + 60) }));
    if (m > from) bg.push(h("i", { class: "dl-hour", style: `left:${pct(m)}%` }));
    if (m + 30 < to) bg.push(h("i", { class: "dl-half", style: `left:${pct(m + 30)}%` }));
  }
  bg.push(h("i", { class: "dl-dayband", style: pos(f.start, f.end) }));
  if (v.now) bg.push(h("i", { class: "dl-now", style: `left:${pct(dlMinutes(v.now))}%` }));

  const lane = (key, name, sub, body) => h("div", { class: `dl-lane l-${key}` },
    h("div", { class: "dl-lane-name" }, h("span", { class: "dl-lane-ic" }, svgIcon(DL_ICONS[key], 15)), h("span", {}, h("b", {}, name), sub ? h("small", {}, sub) : null)),
    body);

  // Laptop: when it was on, the day's own stretch with its times at both ends.
  const laptop = h("div", { class: "dl-lane-body dl-laptopbody" },
    f.source === "laptop"
      ? f.on.map(([a, b]) => {
        const extra = f.extra.some(([x, y]) => a >= x && b <= y);
        return h("i", { class: `dl-power${extra ? " extra" : ""}`, style: pos(a, b), title: `${extra ? "Also on" : "On"} ${dlClock(a)}–${dlClock(b)}` });
      })
      : h("i", { class: "dl-power guess", style: pos(f.start, f.end), title: "No laptop times for this day" }),
    f.start >= from ? h("span", { class: "dl-ptime start", style: `left:${pct(f.start)}%` }, dlClock(f.start)) : null,
    f.end <= to ? h("span", { class: "dl-ptime end", style: `left:${pct(f.end)}%` }, v.now && f.end >= dlMinutes(v.now) - 1 ? "now" : dlClock(f.end)) : null);

  const tracked = dlRows(v.tracked);
  const trackedBody = h("div", { class: "dl-lane-body", style: `height:${Math.max(1, ...tracked.map((b) => b.row + 1)) * 11 + 4}px` },
    tracked.map((b) => h("i", { class: `dl-tr${b.est ? " est" : ""}${dlKindClass(b.ticket)}`, style: `${pos(b.start, b.end)};top:${b.row * 11 + 2}px;--c:${dlColor(b.ticket)}`,
      title: `Tracked ${dlClock(b.start)}–${dlClock(b.end)} ${dlLabel(b.ticket)}${dlTitle(v, b.ticket) ? ` ${dlTitle(v, b.ticket)}` : ""} · ${b.sources.map((s) => DL_SOURCES[s] || s).join(", ")}${b.est ? " (estimated)" : ""}` })));

  const pieces = dlRows(v.pieces);
  const rows = Math.max(1, ...pieces.map((p) => p.row + 1));
  const actual = h("div", { class: "dl-lane-body dl-actual", style: `height:${rows * 40 - 4}px` },
    pieces.map((p) => {
      const picked = sel && sel.type === "piece" && sel.key === p.key && sel.start === p.start;
      const el = h("button", { type: "button", class: `dl-blk dl-piece${dlKindClass(p.ticket)}${picked ? " sel" : ""}${p.kind !== "auto" ? " mine" : ""}`,
        style: `${pos(p.start, p.end)};top:${p.row * 40}px;--c:${dlColor(p.ticket)}`,
        title: `${dlClock(p.start)}–${dlClock(p.end)} ${dlLabel(p.ticket)}${dlTitle(v, p.ticket) ? ` ${dlTitle(v, p.ticket)}` : ""}${p.kind !== "auto" ? " · your entry" : ""}\nClick to change it`,
        onclick: (e) => { e.stopPropagation(); dayLog.sel = picked ? null : { type: "piece", key: p.key, start: p.start }; drawDayLog(currentView()); } },
      inner(p.ticket, p.start, p.end));
      if (picked) el.append(dlHandle(v, p, "start", from, to, String(p.ticket).startsWith("none:")), dlHandle(v, p, "end", from, to, String(p.ticket).startsWith("none:")));
      return el;
    }),
    sel && sel.type === "range" ? h("div", { class: "dl-ghost", style: pos(sel.start, sel.end) }, `${dlClock(sel.start)}–${dlClock(sel.end)}`) : null);
  dlDragCreate(actual, from, to, pct, "range");
  const marks = v.overlaps.length ? h("div", { class: "dl-ovs" }, v.overlaps.map((o) => h("button", { type: "button",
    class: `dl-ovm${o.kept ? " kept" : ""}${sel && sel.type === "overlap" && sel.id === o.id ? " sel" : ""}`, style: pos(o.start, o.end),
    title: `${dlClock(o.start)}–${dlClock(o.end)} ${o.tickets.map(dlLabel).join(" and ")} at once${o.kept ? " (you keep both)" : ": click to decide"}`,
    onclick: (e) => { e.stopPropagation(); dayLog.sel = { type: "overlap", id: o.id }; drawDayLog(currentView()); } }))) : null;

  const logged = h("div", { class: "dl-lane-body dl-loggedbody" }, v.slots.map((s) => {
    const a = dlMinutes(s.start), b = dlMinutes(s.end), k = s.issue_number || "none:";
    return h("div", { class: `dl-blk dl-tslot${dlKindClass(k)}`, style: `${pos(a, b)};--c:${dlColor(k)}`,
      title: `Timeline ${s.start}–${s.end} ${s.issue_number ? `#${s.issue_number} ${s.title || ""}` : "no task"}${s.type ? ` · ${s.type}` : ""}` }, inner(k, a, b));
  }), v.slots.length ? null : h("span", { class: "dl-empty" }, v.day === v.today ? "nothing logged yet" : "nothing logged"));

  const outside = v.pieces.filter((p) => p.end <= from || p.start >= to);
  return h("div", { class: "dl-strip" },
    h("div", { class: "dl-axis" }, h("span"), h("div", { class: "dl-axis-body" }, axis)),
    h("div", { class: "dl-lanes" },
      h("div", { class: "dl-bg", "aria-hidden": "true" }, bg),
      lane("laptop", "Laptop", f.source === "laptop" ? "on" : "no times", laptop),
      lane("tracked", "Tracked", "automatic", trackedBody),
      lane("actual", "Actual work", "yours · click, drag", h("div", { class: "dl-lane-stack" }, actual, marks)),
      lane("plan", "Plan", v.plan.manual ? "laid out by you" : "drag to arrange", dlPlanLane(v, from, to, pct, pos, fits, inner)),
      lane("timeline", "Timeline", v.slots.length ? dlDur(v.totals.logged) : "", logged)),
    outside.length || dayLog.full ? h("p", { class: "dl-outside note" },
      dayLog.full ? "Showing the whole day. " : `${outside.length} piece${outside.length === 1 ? "" : "s"} of work outside this day's hours (${outside.map((p) => `${dlClock(p.start)} ${dlLabel(p.ticket)}`).join(", ")}). `,
      h("button", { type: "button", class: "btn link", onclick: () => { dayLog.full = !dayLog.full; drawDayLog(currentView()); } }, dayLog.full ? "Show the work day" : "Show the whole day")) : null);
}

// Drag on an empty spot of a lane to mark a stretch of time (5-minute steps); the editor then opens for it.
function dlDragCreate(body, from, to, pct, type, skip = ".dl-blk, .dl-handle, .dl-free") {
  body.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || e.target.closest(skip)) return;
    const rect = body.getBoundingClientRect();
    const at = (x) => Math.max(from, Math.min(to, Math.round((from + ((x - rect.left) / rect.width) * (to - from)) / DL_SNAP) * DL_SNAP));
    const a = at(e.clientX);
    let b = a;
    const ghost = h("div", { class: "dl-ghost" });
    body.append(ghost);
    body.setPointerCapture(e.pointerId);
    const move = (ev) => {
      b = at(ev.clientX);
      const lo = Math.min(a, b), hi = Math.max(a, b);
      ghost.style.cssText = `left:${pct(lo)}%;width:${pct(hi) - pct(lo)}%`;
      ghost.textContent = hi > lo ? `${dlClock(lo)}–${dlClock(hi)} · ${dlDur(hi - lo)}` : "";
    };
    const up = () => {
      body.removeEventListener("pointermove", move);
      body.removeEventListener("pointerup", up);
      const lo = Math.min(a, b), hi = Math.max(a, b);
      dayLog.sel = hi - lo >= DL_SNAP ? { type, start: lo, end: hi } : null;
      drawDayLog(currentView());
    };
    body.addEventListener("pointermove", move);
    body.addEventListener("pointerup", up);
  });
}

// The edges of the piece you picked: drag outwards and it took longer, inwards and that part was not work.
function dlHandle(v, p, edge, from, to, shrinkOnly) {
  const handle = h("span", { class: `dl-handle ${edge}`, title: shrinkOnly ? "Drag inwards: that part was not work" : "Drag to change when it started or ended", "aria-hidden": "true" });
  handle.addEventListener("click", (e) => e.stopPropagation());
  handle.addEventListener("pointerdown", (e) => {
    e.stopPropagation();
    e.preventDefault();
    const piece = handle.parentElement;
    const body = piece.parentElement;
    const rect = body.getBoundingClientRect();
    const at = (x) => Math.round((from + ((x - rect.left) / rect.width) * (to - from)) / DL_SNAP) * DL_SNAP;
    const pct = (m) => ((m - from) / (to - from)) * 100;
    let a = p.start, b = p.end;
    const tip = h("span", { class: "dl-tip" });
    piece.append(tip);
    handle.setPointerCapture(e.pointerId);
    const move = (ev) => {
      const m = Math.max(from, Math.min(to, at(ev.clientX)));
      if (edge === "start") a = Math.min(m, p.end - DL_SNAP); else b = Math.max(m, p.start + DL_SNAP);
      if (shrinkOnly) { a = Math.max(a, p.start); b = Math.min(b, p.end); }
      piece.style.left = `${pct(a)}%`;
      piece.style.width = `${pct(b) - pct(a)}%`;
      tip.textContent = `${dlClock(a)}–${dlClock(b)} · ${dlDur(b - a)}`;
    };
    const up = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      const changes = [];
      if (a < p.start) changes.push({ action: "final", start: dlClock(a), end: dlClock(p.start), value: p.ticket });
      if (a > p.start) changes.push({ action: "final", start: dlClock(p.start), end: dlClock(a), value: "none" });
      if (b > p.end) changes.push({ action: "final", start: dlClock(p.end), end: dlClock(b), value: p.ticket });
      if (b < p.end) changes.push({ action: "final", start: dlClock(b), end: dlClock(p.end), value: "none" });
      tip.remove();
      if (!changes.length) return;
      dayLog.sel = null;
      dlBatch(changes);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
  });
  return handle;
}

// ---- the plan lane: drag slots and lunch, resize them, drop tickets, fill the free block ----
const dlPlanItems = (v) => v.plan.slots.map((s) => ({ kind: s.kind, ticket: s.kind === "slot" ? s.ticket : null, start: s.start, end: s.end }));

// Puts `item` in the plan at its time: a slot it lands inside is split around it, and what comes after moves on as
// far as needed. Touching pieces of one ticket join.
function dlPlanPlace(list, item) {
  const before = [], after = [];
  for (const s of list.slice().sort((x, y) => x.start - y.start)) {
    if (s.end <= item.start) before.push(s);
    else if (s.start < item.start) { before.push({ ...s, end: item.start }); after.push({ ...s, start: item.start }); }
    else after.push(s);
  }
  const out = [...before, { ...item }];
  let cursor = item.end;
  for (const s of after) {
    const start = Math.max(s.start, cursor);
    out.push({ ...s, start, end: start + (s.end - s.start) });
    cursor = start + (s.end - s.start);
  }
  const tidy = [];
  for (const s of out.filter((x) => x.end - x.start >= DL_SNAP && x.start < 24 * 60).sort((x, y) => x.start - y.start)) {
    const last = tidy[tidy.length - 1];
    s.end = Math.min(s.end, 24 * 60);
    if (last && last.kind === "slot" && s.kind === "slot" && last.ticket === s.ticket && last.end === s.start) last.end = s.end;
    else tidy.push({ ...s });
  }
  return tidy;
}

function dlPlanSave(items) {
  const v = dayLog.view;
  const used = new Set(items.filter((s) => s.kind === "slot").map((s) => s.ticket));
  const out = [...v.plan.rows, ...v.plan.short].map((r) => r.ticket).filter((t) => !used.has(t));
  dayLog.sel = null;
  return dlChange("plan-slots", { slots: items.map(({ kind, ticket, start, end }) => ({ kind, ticket: kind === "slot" ? ticket : null, start, end })), out });
}

const dlPlanEnd = (items, v) => (items.length ? Math.max(...items.map((s) => s.end)) + v.plan.break : v.plan.start);

// A ticket's minutes in the plan: through the automatic layout, or (once you laid it out by hand) by growing or
// shrinking its last slots, and adding a slot after the plan when it has none.
function dlPlanTicket(t, minutes, at) {
  const v = dayLog.view;
  minutes = Math.max(0, Math.round(minutes / 5) * 5);
  if (!v.plan.manual) return dlChange("plan", { issue: t, minutes, ...(at ? { at } : {}) });
  let items = dlPlanItems(v);
  const mine = items.filter((s) => s.kind === "slot" && s.ticket === t);
  let d = minutes - mine.reduce((n, s) => n + s.end - s.start, 0);
  if (!d) return null;
  if (d > 0 && mine.length) {
    const last = mine[mine.length - 1];
    items = dlPlanPlace(items.filter((s) => s !== last), { ...last, end: last.end + d });
  } else if (d > 0) {
    const start = at ? dlMinutes(at) : dlPlanEnd(items, v);
    items = dlPlanPlace(items, { kind: "slot", ticket: t, start, end: start + d });
  } else {
    for (const s of mine.slice().reverse()) {
      const cut = Math.min(s.end - s.start, -d);
      s.end -= cut;
      d += cut;
      if (!d) break;
    }
    items = items.filter((s) => s.end - s.start >= DL_SNAP);
  }
  return dlPlanSave(items);
}

const DL_DRAG_TYPE = "text/x-daylog-ticket";
// A ticket chip you can drag onto the plan lane.
function dlDragChip(v, t, label) {
  const chip = h("span", { class: "dl-dragchip", draggable: "true", title: `Drag ${t === "lunch" ? "lunch" : `#${t}`} onto the plan`, style: `--c:${t === "lunch" ? "#f2a33a" : dlColor(t)}` },
    t === "lunch" ? svgIcon(DL_ICONS.cup, 12) : h("i"), label || (t === "lunch" ? "Lunch" : `#${t}`));
  chip.addEventListener("dragstart", (e) => { e.dataTransfer.setData(DL_DRAG_TYPE, t); e.dataTransfer.setData("text/plain", t === "lunch" ? "Lunch" : `#${t}`); e.dataTransfer.effectAllowed = "copy"; });
  return chip;
}

function dlPlanLane(v, from, to, pct, pos, fits, inner) {
  const items = dlPlanItems(v);
  const sel = dayLog.sel;
  const free = dlFree(v);
  const body = h("div", { class: "dl-lane-body dl-planlane" });
  items.forEach((it, i) => {
    const picked = sel && sel.type === "slot" && sel.index === i;
    const lunch = it.kind === "lunch";
    body.append(h("div", { class: `dl-blk dl-pslot${lunch ? " lunch" : dlKindClass(it.ticket)}${picked ? " sel" : ""}`, "data-i": i,
      style: `${pos(it.start, it.end)};--c:${lunch ? "#f2a33a" : dlColor(it.ticket)}`,
      title: `${dlClock(it.start)}–${dlClock(it.end)} ${lunch ? "Lunch" : `#${it.ticket} ${dlTitle(v, it.ticket)}`} · ${dlDur(it.end - it.start)}\nDrag to move, drag an edge to resize, click to edit` },
    lunch ? [fits(it.start, it.end, 22) ? svgIcon(DL_ICONS.cup, 14) : null, fits(it.start, it.end, 70) ? h("small", {}, "Lunch") : null] : inner(it.ticket, it.start, it.end),
    h("span", { class: "dl-grip start" }), h("span", { class: "dl-grip end" })));
  });
  if (free) {
    body.append(h("div", { class: `dl-free${sel && sel.type === "free" ? " sel" : ""}`, style: pos(free.start, free.end),
      title: `${dlDur(free.end - free.start)} left to hand out: click it, or drop a ticket on it` },
    fits(free.start, free.end, 60) ? h("b", {}, `${dlDur(free.end - free.start)} free`) : null,
    fits(free.start, free.end, 150) ? h("small", {}, "drop a ticket here") : null));
  }
  if (sel && sel.type === "prange") body.append(h("div", { class: "dl-ghost", style: pos(sel.start, sel.end) }, `${dlClock(sel.start)}–${dlClock(sel.end)}`));
  if (!items.length && !free) body.append(h("span", { class: "dl-empty" }, v.off ? "day off" : "nothing planned"));

  const rectAt = (x) => { const r = body.getBoundingClientRect(); return from + ((x - r.left) / r.width) * (to - from); };
  const snap = (m) => Math.round(m / DL_SNAP) * DL_SNAP;
  // Slots: drag to move, drag an edge to resize, click to edit. Empty spots: drag to make a new slot (dlDragCreate).
  const track = (e, onMove, onUp) => {
    body.setPointerCapture(e.pointerId);
    const up = (ev) => { body.removeEventListener("pointermove", onMove); body.removeEventListener("pointerup", up); onUp(ev); };
    body.addEventListener("pointermove", onMove);
    body.addEventListener("pointerup", up);
  };
  body.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    const blk = e.target.closest(".dl-pslot");
    if (e.target.closest(".dl-free")) {
      e.preventDefault();
      track(e, () => {}, () => { dayLog.sel = sel && sel.type === "free" ? null : { type: "free", ...free }; drawDayLog(currentView()); });
      return;
    }
    if (!blk) return;
    e.preventDefault();
    const x0 = e.clientX;
    const i = Number(blk.dataset.i), it = items[i];
    const grip = e.target.closest(".dl-grip");
    const mode = grip ? (grip.classList.contains("start") ? "start" : "end") : "move";
    const prevEnd = Math.max(0, ...items.filter((s, j) => j !== i && s.end <= it.start).map((s) => s.end));
    let a = it.start, b = it.end, moved = false;
    const tip = h("span", { class: "dl-tip" });
    track(e, (ev) => {
      if (!moved && Math.abs(ev.clientX - x0) < 4) return;
      if (!moved) { moved = true; blk.classList.add("dragging"); blk.append(tip); }
      const d = snap(rectAt(ev.clientX) - rectAt(x0));
      if (mode === "move") { a = Math.max(0, Math.min(24 * 60 - (it.end - it.start), it.start + d)); b = a + (it.end - it.start); }
      else if (mode === "start") a = Math.min(it.end - DL_SNAP, Math.max(prevEnd, it.start + d));
      else b = Math.min(24 * 60, Math.max(it.start + DL_SNAP, it.end + d));
      blk.style.left = `${pct(a)}%`;
      blk.style.width = `${pct(b) - pct(a)}%`;
      tip.textContent = `${dlClock(a)}–${dlClock(b)} · ${dlDur(b - a)}`;
    }, () => {
      if (!moved) { dayLog.sel = sel && sel.type === "slot" && sel.index === i ? null : { type: "slot", index: i }; drawDayLog(currentView()); return; }
      if (a === it.start && b === it.end) { drawDayLog(currentView()); return; }
      dlPlanSave(dlPlanPlace(items.filter((_, j) => j !== i), { ...it, start: a, end: b }));
    });
  });
  dlDragCreate(body, from, to, pct, "prange", ".dl-pslot, .dl-free");
  // Tickets (and lunch) dropped from the plan list: on the free block they fill it, elsewhere 30 minutes there.
  const marker = h("i", { class: "dl-dropline", hidden: true });
  body.append(marker);
  body.addEventListener("dragover", (e) => {
    if (!e.dataTransfer.types.includes(DL_DRAG_TYPE)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    marker.hidden = false;
    marker.style.left = `${pct(snap(rectAt(e.clientX)))}%`;
    marker.dataset.t = dlClock(snap(rectAt(e.clientX)));
  });
  body.addEventListener("dragleave", (e) => { if (!body.contains(e.relatedTarget)) marker.hidden = true; });
  body.addEventListener("drop", (e) => {
    const t = e.dataTransfer.getData(DL_DRAG_TYPE);
    marker.hidden = true;
    if (!t) return;
    e.preventDefault();
    const at = snap(rectAt(e.clientX));
    const onFree = free && at >= free.start && at < free.end;
    const lunch = t === "lunch";
    const item = onFree && !lunch ? { kind: "slot", ticket: t, start: free.start, end: free.end }
      : { kind: lunch ? "lunch" : "slot", ticket: lunch ? null : t, start: at, end: at + 30 };
    let list = items;
    if (lunch) list = list.filter((s) => s.kind !== "lunch");   // one lunch: dropping it again moves it
    dlPlanSave(dlPlanPlace(list, item));
  });
  return body;
}

// The editor under the lanes: for a piece of Actual work, a stretch you dragged, an overlap, or something in the plan.
function dlPanel(v) {
  const sel = dayLog.sel;
  if (!sel) {
    return h("div", { class: "dl-hint" },
      h("span", {}, h("b", {}, "Actual work: "), "click a piece to change it, drag its edges, drag on an empty spot to add work."),
      h("span", {}, h("b", {}, "Plan: "), "drag slots and lunch to move them, drag an edge to resize, drag on an empty spot for a new slot, drop a ticket on the free block."),
      v.overlaps.some((o) => !o.kept) ? h("span", { class: "dl-d-bad" }, "Red marks are two tickets at once: click one to decide.") : null);
  }
  const close = () => { dayLog.sel = null; drawDayLog(currentView()); };
  const closeBtn = h("button", { type: "button", class: "tl-dialog-x", "aria-label": "Close", onclick: close }, "×");
  if (sel.type === "slot" || sel.type === "free" || sel.type === "prange") return dlPlanPanel(v, sel, close, closeBtn);
  if (sel.type === "overlap") {
    const o = v.overlaps.find((x) => x.id === sel.id);
    if (!o) { dayLog.sel = null; return null; }
    const span = { start: dlClock(o.start), end: dlClock(o.end) };
    const other = h("input", { type: "text", list: "dl-values", placeholder: "another ticket or activity", class: "dl-val" });
    return h("div", { class: "dl-edit" },
      h("header", {}, h("strong", {}, `${span.start}–${span.end} · ${o.tickets.map(dlLabel).join(" and ")} at once`), closeBtn),
      h("p", { class: "note" }, "This time goes to neither ticket in the plan until you pick what it was."),
      h("div", { class: "dl-edit-row" },
        o.tickets.map((t) => h("button", { type: "button", class: "btn small", onclick: () => { dayLog.sel = null; dlChange("final", { ...span, value: t }); } }, h("span", { class: "dl-tk" }, h("i", { style: `background:${dlColor(t)}` }), `It was #${t}`))),
        o.kept
          ? h("button", { type: "button", class: "btn ghost small", onclick: () => { dayLog.sel = null; dlChange("unfix", { target: `check:${o.id}` }); } }, "Undo keep both")
          : h("button", { type: "button", class: "btn ghost small", title: "Both ran at the same time; leave it like this", onclick: () => { dayLog.sel = null; dlChange("fix", { target: `check:${o.id}`, action: "dismiss" }); } }, "Keep both")),
      h("form", { class: "dl-edit-row", onsubmit: (e) => { e.preventDefault(); if (other.value.trim()) { dayLog.sel = null; dlChange("final", { ...span, value: other.value.trim() }); } } },
        other, h("button", { type: "submit", class: "btn ghost small" }, "It was this")));
  }
  const piece = sel.type === "piece" ? v.pieces.find((p) => p.key === sel.key && p.start === sel.start) : null;
  if (sel.type === "piece" && !piece) { dayLog.sel = null; return null; }
  const start = piece ? piece.start : sel.start, end = piece ? piece.end : sel.end;
  const fromIn = h("input", { type: "time", step: "300", value: dlClock(start), "aria-label": "From" });
  const toIn = h("input", { type: "time", step: "300", value: dlClock(end), "aria-label": "To" });
  const valIn = h("input", { type: "text", list: "dl-values", class: "dl-val", value: piece ? dlValueText(piece.ticket) : "", placeholder: "#6402, Meeting, Release notes…", "aria-label": "It was" });
  const problem = h("p", { class: "tl-modal-problem", role: "alert", hidden: true });
  const say = (text) => { problem.textContent = text; problem.hidden = false; };
  const sigs = piece ? (piece.signals || []).map((k) => v.signals.find((s) => s.key === k)).filter(Boolean) : [];
  const session = sigs.find((s) => s.session)?.session;
  const sessionKeys = session ? v.signals.filter((s) => s.session === session && !s.hidden).map((s) => s.key) : [];
  const noneRepo = piece && String(piece.ticket).startsWith("none:") ? piece.ticket.slice(5) : null;
  const repoKeys = noneRepo !== null ? v.signals.filter((s) => !s.ticket && !s.hidden && (s.repo || "") === noneRepo).map((s) => s.key) : [];
  const scopes = [["time", "This time only"]];
  if (piece && piece.kind === "auto" && sessionKeys.length > 1) scopes.push(["session", `The whole Claude session today (${sessionKeys.length} pieces)`]);
  if (repoKeys.length > 1) scopes.push(["repo", `All work without a ticket in ${noneRepo || "this folder"} today (${repoKeys.length})`]);
  const scopeEls = scopes.length > 1 ? h("fieldset", { class: "dl-scopes" }, h("legend", {}, "Apply to"),
    scopes.map(([k, text], i) => h("label", {}, h("input", { type: "radio", name: `dl-scope-${start}`, value: k, checked: i === 0 }), text))) : null;
  const rule = noneRepo ? h("input", { type: "checkbox" }) : null;
  const save = () => {
    const value = valIn.value.trim();
    if (!value) { say("Write a ticket number or pick an activity."); return; }
    const a = fromIn.value, b = toIn.value;
    const scope = scopeEls ? (scopeEls.querySelector("input:checked") || {}).value : "time";
    const changes = [];
    if (scope === "session") changes.push({ action: "assign", keys: sessionKeys, value });
    else if (scope === "repo") changes.push({ action: "assign", keys: repoKeys, value });
    else {
      if (!a || !b || dlMinutes(b) <= dlMinutes(a)) { say("The end time must be after the start time."); return; }
      changes.push({ action: "final", start: a, end: b, value });
    }
    if (rule && rule.checked) changes.push({ action: "rule-add", field: "repo", value: noneRepo, target: value });
    dayLog.sel = null;
    dlBatch(changes);
  };
  const notWork = () => {
    const a = fromIn.value, b = toIn.value;
    if (!a || !b || dlMinutes(b) <= dlMinutes(a)) { say("The end time must be after the start time."); return; }
    dayLog.sel = null;
    dlChange("final", { start: a, end: b, value: "none" });
  };
  const head = piece
    ? [h("strong", {}, `${dlClock(start)}–${dlClock(end)}`), dlChip(piece.ticket), dlTitle(v, piece.ticket) ? h("span", { class: "note" }, dlTitle(v, piece.ticket)) : null]
    : [h("strong", {}, `New work ${dlClock(start)}–${dlClock(end)}`)];
  const source = piece ? (piece.kind === "auto"
    ? `Tracked from ${sigs.length} event${sigs.length === 1 ? "" : "s"}${piece.est ? " (estimated)" : ""}${piece.whole ? `; part of ${dlClock(piece.whole.start)}–${dlClock(piece.whole.end)}` : ""}`
    : piece.kind === "repeating" ? "Your repeating entry (a change here applies to this day only)" : "Your entry") : "Work the tracking didn't see";
  return h("form", { class: "dl-edit", style: `--c:${piece ? dlColor(piece.ticket) : "var(--accent)"}`, onsubmit: (e) => { e.preventDefault(); save(); } },
    h("header", {}, h("span", { class: "dl-edit-title" }, svgIcon(DL_ICONS.actual, 14), head), closeBtn),
    h("p", { class: "note" }, source),
    h("div", { class: "dl-edit-row" },
      h("label", { class: "dl-field" }, "From", fromIn), h("label", { class: "dl-field" }, "To", toIn),
      h("label", { class: "dl-field grow" }, "It was", valIn)),
    scopeEls,
    rule ? h("label", { class: "dl-check-line" }, rule, `Always: work without a ticket in ${noneRepo || "this folder"} is this`) : null,
    sigs.length ? h("details", { class: "dl-sigs-wrap" }, h("summary", {}, `Events (${sigs.length})`),
      h("ul", { class: "dl-sigs" }, sigs.map((s) => h("li", {},
        h("span", { class: "dl-t" }, s.end != null ? `${dlClock(s.start)}–${dlClock(s.end)}` : dlClock(s.start)),
        h("span", {}, h("i", { class: `dl-dot s-${s.src}` }), ` ${DL_SOURCES[s.src]} · ${s.what}`, s.how ? h("small", { class: "note" }, ` · ticket by ${s.how}`) : null))))) : null,
    problem,
    h("footer", {},
      h("button", { type: "submit", class: "btn" }, "Save"),
      h("button", { type: "button", class: "btn ghost", title: "That time was not work: it leaves Actual work", onclick: notWork }, "Not work"),
      piece && piece.kind !== "auto" ? h("button", { type: "button", class: "btn ghost", title: "Remove your entries here, so what was tracked counts again",
        onclick: () => { dayLog.sel = null; dlChange("final-clear", { start: dlClock(start), end: dlClock(end) }); } }, "Back to tracked") : null,
      h("span", { class: "dl-spacer" }),
      h("button", { type: "button", class: "btn ghost", onclick: close }, "Cancel")));
}

// The editor for a plan slot, the free block or a stretch you dragged in the plan lane.
function dlPlanPanel(v, sel, close, closeBtn) {
  const items = dlPlanItems(v);
  const it = sel.type === "slot" ? items[sel.index] : null;
  if (sel.type === "slot" && !it) { dayLog.sel = null; return null; }
  const start = it ? it.start : sel.start, end = it ? it.end : sel.end;
  const fromIn = h("input", { type: "time", step: "300", value: dlClock(start), "aria-label": "From" });
  const toIn = h("input", { type: "time", step: "300", value: dlClock(end), "aria-label": "To" });
  const valIn = h("input", { type: "text", list: "dl-plan-values", class: "dl-val", value: it ? (it.kind === "lunch" ? "Lunch" : `#${it.ticket}`) : "", placeholder: "#6402 or Lunch", "aria-label": "Ticket" });
  const problem = h("p", { class: "tl-modal-problem", role: "alert", hidden: true });
  const say = (text) => { problem.textContent = text; problem.hidden = false; };
  const put_ = (value) => {
    const a = dlMinutes(fromIn.value), b = dlMinutes(toIn.value);
    if (!fromIn.value || !toIn.value || b <= a) { say("The end time must be after the start time."); return; }
    const text = String(value || "").trim();
    const lunch = /^lunch$/i.test(text);
    const ticket = text.replace(/^#/, "");
    if (!lunch && !dlIsTicket(ticket)) { say("A plan slot is a ticket number (activities are spread over tickets) or Lunch."); return; }
    let list = sel.type === "slot" ? items.filter((_, j) => j !== sel.index) : items;
    if (lunch) list = list.filter((s) => s.kind !== "lunch");
    dlPlanSave(dlPlanPlace(list, { kind: lunch ? "lunch" : "slot", ticket: lunch ? null : ticket, start: a, end: b }));
  };
  const quick = [...v.plan.rows, ...v.plan.short].map((r) => r.ticket);
  const title = it ? (it.kind === "lunch" ? "Lunch" : `#${it.ticket}`) : sel.type === "free" ? `Hand out ${dlDur(end - start)}` : "New plan slot";
  return h("form", { class: "dl-edit plan", style: `--c:${it && it.kind === "slot" ? dlColor(it.ticket) : it ? "#f2a33a" : "var(--accent)"}`, onsubmit: (e) => { e.preventDefault(); put_(valIn.value); } },
    h("header", {}, h("span", { class: "dl-edit-title" }, svgIcon(DL_ICONS.plan, 14), h("strong", {}, `${dlClock(start)}–${dlClock(end)}`), h("span", {}, title),
      it && it.kind === "slot" && dlTitle(v, it.ticket) ? h("span", { class: "note" }, dlTitle(v, it.ticket)) : null), closeBtn),
    h("p", { class: "note" }, it ? "A slot of your plan. Dropping it on another slot splits that one around it; what comes after moves on." : "Pick a ticket for this time, or Lunch."),
    quick.length || !items.some((s) => s.kind === "lunch") ? h("div", { class: "dl-quick" },
      quick.map((t) => h("button", { type: "button", class: "dl-dragchip as-btn", style: `--c:${dlColor(t)}`, onclick: () => put_(`#${t}`) }, h("i"), `#${t}`)),
      h("button", { type: "button", class: "dl-dragchip as-btn", style: "--c:#f2a33a", onclick: () => put_("Lunch") }, svgIcon(DL_ICONS.cup, 12), "Lunch")) : null,
    h("div", { class: "dl-edit-row" },
      h("label", { class: "dl-field" }, "From", fromIn), h("label", { class: "dl-field" }, "To", toIn),
      h("label", { class: "dl-field grow" }, "Ticket", valIn)),
    h("datalist", { id: "dl-plan-values" }, h("option", { value: "Lunch" }), quick.map((t) => h("option", { value: `#${t}` }, dlTitle(v, t)))),
    problem,
    h("footer", {},
      h("button", { type: "submit", class: "btn" }, "Save"),
      it ? h("button", { type: "button", class: "btn ghost dl-danger", onclick: () => dlPlanSave(items.filter((_, j) => j !== sel.index)) }, "Remove from plan") : null,
      h("span", { class: "dl-spacer" }),
      h("button", { type: "button", class: "btn ghost", onclick: close }, "Cancel")));
}

// ---- the plan card: your minutes per ticket, laid out as timesheet slots ----
function dlPlan(v) {
  const p = v.plan;
  const head = h("div", { class: "dl-head" }, h("h3", {}, "Plan"),
    h("span", { class: `dl-mode${p.manual ? " manual" : ""}` }, p.manual ? "laid out by you" : "automatic layout"),
    p.left > 0 ? h("span", { class: "dl-left" }, `${dlDur(p.left)} left`)
      : p.left < 0 ? h("span", { class: "dl-left over" }, `${dlDur(-p.left)} over`)
        : v.target ? h("span", { class: "dl-left done" }, "all handed out ✓") : null,
    h("span", { class: "dl-head-right dl-acts" },
      p.manual ? h("button", { type: "button", class: "btn ghost small", title: "Lay the same minutes out again automatically", onclick: () => dlChange("plan-auto", {}) }, "Auto layout") : null,
      p.manual || p.rows.some((r) => r.edited) || p.short.some((r) => r.edited) ? h("button", { type: "button", class: "btn ghost small", title: "Every ticket back to its actual time, automatic layout", onclick: () => dlChange("plan-reset", {}) }, "Reset") : null,
      p.slots.length ? h("button", { type: "button", class: "btn small", title: "Copy every slot, one per line", onclick: () => dlCopyText(p.slots.filter((s) => s.kind === "slot").map(dlSlotLine).join("\n"), "the plan") }, "Copy all") : null));
  if (v.off) {
    return h("section", { class: "dl-panel dl-plancard" }, head, h("p", { class: "dl-clear note" }, "A day off: nothing to plan. ",
      h("button", { type: "button", class: "btn link", onclick: () => dlChange("day", { off: false }) }, "Plan this day anyway")));
  }
  const set = (t, minutes, at) => dlPlanTicket(t, minutes, at);
  const row = (r) => {
    const input = h("input", { type: "text", class: "dl-min", value: dlDur(r.minutes), "aria-label": `Minutes for #${r.ticket}`, spellcheck: "false" });
    const commit = () => {
      const m = dlParseDur(input.value);
      if (m === null) { toast("Write a time like 2h 05m, 125 or 2:05.", true); input.value = dlDur(r.minutes); return; }
      if (m !== r.minutes) set(r.ticket, m);
    };
    input.addEventListener("change", commit);
    input.addEventListener("keydown", (e) => { if (e.key === "Escape") { input.value = dlDur(r.minutes); input.blur(); } });
    const share = r.actual ? Math.min(100, (r.actual / Math.max(r.minutes, r.actual)) * 100) : 0;
    return h("li", { class: "dl-prow", style: `--c:${dlColor(r.ticket)}` },
      h("div", { class: "dl-prow-main" },
        dlDragChip(v, r.ticket),
        r.title ? h("span", { class: "dl-sheet-title", title: r.title }, r.title) : null,
        r.type ? h("span", { class: "dl-sheet-type" }, r.type) : null),
      h("div", { class: "dl-prow-bar", title: `Actual ${dlDur(r.actual)} · planned ${dlDur(r.minutes)}` },
        h("i", { style: `width:${share}%` }), h("span", {}, r.actual ? `${dlDur(r.actual)} actual` : "no trace")),
      h("div", { class: "dl-stepper" },
        h("button", { type: "button", "aria-label": "5 minutes less", onclick: () => set(r.ticket, r.minutes - 5) }, "−"),
        input,
        h("button", { type: "button", "aria-label": "5 minutes more", onclick: () => set(r.ticket, r.minutes + 5) }, "+")),
      h("div", { class: "dl-acts" },
        p.left > 0 ? h("button", { type: "button", class: "btn ghost small", title: `Give this ticket the ${dlDur(p.left)} left`, onclick: () => set(r.ticket, r.minutes + p.left) }, "Rest here") : null,
        r.edited && !p.manual ? h("button", { type: "button", class: "btn ghost small", title: `Back to its actual time (${dlDur(r.default)})`, "aria-label": "Back to its actual time", onclick: () => dlChange("plan-reset", { issue: r.ticket }) }, "↺") : null,
        h("button", { type: "button", class: "btn ghost small", title: "Take it out of the plan", "aria-label": "Take it out of the plan", onclick: () => set(r.ticket, 0) }, "×")));
  };
  const addTicket = h("input", { type: "text", list: "dl-tickets", inputmode: "numeric", placeholder: "ticket", "aria-label": "Ticket to add", class: "dl-add-t" });
  const addMin = h("input", { type: "text", placeholder: "30m", "aria-label": "Minutes", class: "dl-min" });
  const addAt = h("input", { type: "time", step: "300", "aria-label": "Around", title: "Where in the day it goes (optional)" });
  const addForm = h("form", { class: "dl-addrow", onsubmit: (e) => {
    e.preventDefault();
    const issue = addTicket.value.trim().replace(/^#/, "");
    const m = dlParseDur(addMin.value || "30");
    if (!dlIsTicket(issue)) { toast("A ticket is its number, like 6327.", true); return; }
    if (!m) { toast("Write a time like 45m or 1h.", true); return; }
    set(issue, m, addAt.value || null);
  } }, h("span", { class: "note" }, "Add a ticket without a trace"), addTicket, addMin, h("span", { class: "note" }, "around"), addAt, h("button", { type: "submit", class: "btn ghost small" }, "Add"));
  const hasLunch = p.slots.some((s) => s.kind === "lunch");
  const palette = h("div", { class: "dl-palette" }, h("span", { class: "note" }, "Drag onto the plan:"),
    p.rows.map((r) => dlDragChip(v, r.ticket)), p.short.map((r) => dlDragChip(v, r.ticket, `#${r.ticket} · ${dlDur(r.actual)}`)),
    hasLunch ? null : dlDragChip(v, "lunch"));
  const short = p.short.length ? h("p", { class: "dl-short note" }, "Not in the plan: ", p.short.flatMap((r, i) => [i ? ", " : "",
    h("button", { type: "button", class: "btn link", title: `Add #${r.ticket} with ${dlDur(Math.max(15, Math.round(r.actual / 5) * 5))}`, onclick: () => set(r.ticket, Math.max(15, Math.round(r.actual / 5) * 5)) }, `+ #${r.ticket}`),
    ` ${dlDur(r.actual)}`])) : null;
  const slots = p.slots.length ? h("ol", { class: "dl-slotlist" }, p.slots.map((s) => (s.kind === "lunch"
    ? h("li", { class: "lunch" }, h("span", { class: "dl-t" }, `${dlClock(s.start)}–${dlClock(s.end)}`), h("span", { class: "dl-lunchtag" }, svgIcon(DL_ICONS.cup, 12), "Lunch"), h("span", { class: "dl-dur" }, dlDur(s.minutes)), h("span"))
    : h("li", { style: `--c:${dlColor(s.ticket)}` }, h("span", { class: "dl-t" }, `${dlClock(s.start)}–${dlClock(s.end)}`),
      h("span", { class: "dl-sheet-task" }, dlChip(s.ticket), s.title ? h("span", { class: "dl-sheet-title" }, s.title) : null, s.type ? h("span", { class: "dl-sheet-type" }, s.type) : null),
      h("span", { class: "dl-dur" }, dlDur(s.minutes)),
      h("button", { type: "button", class: "btn ghost small", title: "Copy this slot", onclick: () => dlCopyText(dlSlotLine(s), "the slot") }, "Copy"))))) : null;
  const done = p.slots.length ? h("p", { class: "dl-slotfoot note" }, `Ends ${dlClock(p.end)}`,
    p.after >= 5 && p.left <= 0 ? ` · the laptop was on ${dlDur(p.after)} longer, not logged` : "") : null;
  return h("section", { class: "dl-panel dl-plancard", "aria-label": "Plan" }, head,
    p.rows.length ? h("ul", { class: "dl-prows" }, p.rows.map(row))
      : h("p", { class: "dl-clear note" }, "Nothing planned yet: your actual work on tickets shows up here, or add a ticket below."),
    short, palette, addForm,
    slots ? h("div", { class: "dl-subhead" }, "Timesheet slots") : null, slots, done);
}
const dlSlotLine = (s) => `${dlClock(s.start)}–${dlClock(s.end)}  #${s.ticket}${s.title ? ` ${s.title}` : ""}${s.type ? `  [${s.type}]` : ""}  ${dlDur(s.minutes)}`;

async function dlCopyText(text, what) {
  try { await navigator.clipboard.writeText(text); toast(`Copied ${what}. Paste it into your Timeline timesheet.`); }
  catch { toast(`Couldn't copy. ${text}`, true); }
}

// ---- checks: only what is worth fixing ----
const DL_LEVEL = { missing: { i: "✗", c: "var(--blocked)" }, warn: { i: "!", c: "var(--progress)" } };

function dlChecks(v) {
  const keep = async (c) => {
    const note = await askDialog({ title: "Keep as is", text: c.text, label: "Why (optional)", placeholder: "Logged under #6402, not billable, internal…", ok: "Keep as is" });
    if (note !== null) dlChange("fix", { target: `check:${c.id}`, action: "dismiss", note });
  };
  const item = (c) => {
    const lv = DL_LEVEL[c.level] || DL_LEVEL.warn;
    const acts = c.id.startsWith("miss:")
      ? [h("button", { type: "button", class: "btn small", title: "Put it in this day's plan with its actual time", onclick: () => dlChange("plan", { issue: c.issue, minutes: Math.max(15, Math.round(c.minutes / 5) * 5) }) }, "Add to plan"),
        h("button", { type: "button", class: "btn ghost small", onclick: () => keep(c) }, "Keep as is")]
      : [h("a", { class: "btn small", href: v.timesheet_url, target: "_blank", rel: "noopener noreferrer" }, "Open timesheet ↗"),
        h("button", { type: "button", class: "btn ghost small", onclick: () => keep(c) }, "Keep as is")];
    return h("li", { style: `--dl-c:${lv.c}` }, h("span", { class: "dl-st", style: `--dl-c:${lv.c}` }, lv.i),
      h("span", { class: "dl-w" }, h("b", {}, c.text), c.sub ? h("small", {}, ` · ${c.sub}`) : null), h("span", { class: "dl-acts" }, acts));
  };
  const fine = [];
  if (!v.checks.length) {
    if (v.off) fine.push("A day off.");
    else if (v.day === v.today) fine.push(v.slots.length ? "Every ticket you worked on is in your timesheet." : "Today: hand out the plan, then copy it into Timeline.");
    else if (v.status === "nothing") fine.push("Nothing recorded and no timesheet.");
    else fine.push(`Timesheet ${v.timesheet && v.timesheet.is_submitted ? "submitted" : "there"}, ${dlDur(v.totals.logged)} logged, every ticket with work is in it.`);
  }
  const overlaps = v.overlaps.filter((o) => !o.kept);
  const earlier = (v.earlier || []).filter((d) => d.day !== v.day);
  return h("section", { class: "dl-panel", "aria-label": "Checks" },
    h("div", { class: "dl-head" }, h("h3", {}, "Checks"), h("span", { class: "note" }, v.checks.length ? `${v.checks.length} to look at` : "nothing to fix")),
    h("div", { class: "dl-body dl-checks" },
      v.checks.length ? h("ul", { class: "dl-attn" }, v.checks.map(item)) : h("p", { class: "dl-clear" }, fine),
      overlaps.length ? h("div", { class: "dl-sub" }, h("h3", {}, "Two tickets at once"),
        overlaps.map((o) => h("button", { type: "button", class: "dl-ovrow", onclick: () => { dayLog.sel = { type: "overlap", id: o.id }; drawDayLog(currentView()); document.querySelector(".dl-daypanel")?.scrollIntoView({ behavior: "smooth", block: "start" }); } },
          h("span", { class: "dl-t" }, `${dlClock(o.start)}–${dlClock(o.end)}`), h("span", { class: "dl-tks" }, o.tickets.map(dlChip)), h("span", { class: "note" }, "decide")))) : null,
      v.dismissed.length ? h("div", { class: "dl-sub" }, h("h3", {}, "Kept as is"),
        v.dismissed.map((d) => h("div", { class: "dl-kept" }, h("span", {}, d.text, d.note ? h("span", { class: "note" }, ` · ${d.note}`) : null),
          h("button", { type: "button", class: "btn link", onclick: () => dlChange("unfix", { target: `check:${d.id}` }) }, "Undo")))) : null,
      earlier.length ? h("div", { class: "dl-sub" }, h("h3", {}, "Earlier days to look at"),
        h("div", { class: "dl-earlier" }, earlier.map((d) => h("a", { class: "dl-chip", href: `#/daylog/${d.day}` }, `${dlDayLabel(d.day)} · ${d.open}`)))) : null));
}

// ---- folded sections: every event, rules, corrections, note ----
function dlEventsNote(v) {
  const loose = v.signals.filter((s) => !s.ticket && !s.hidden).length;
  return `${v.signals.length} events${loose ? ` · ${loose} without a ticket` : ""}`;
}

function dlEvents(v) {
  const loose = v.signals.filter((s) => !s.ticket && !s.hidden);
  const byRepo = new Map();
  for (const s of loose) byRepo.set(s.repo || "", [...(byRepo.get(s.repo || "") || []), s.key]);
  const bulk = [...byRepo.entries()].map(([repo, keys]) => {
    const input = h("input", { type: "text", list: "dl-values", placeholder: "#6402 or an activity", class: "dl-val" });
    const always = h("input", { type: "checkbox" });
    return h("form", { class: "dl-addrow", onsubmit: (e) => {
      e.preventDefault();
      const value = input.value.trim();
      if (!value) return;
      const changes = [{ action: "assign", keys, value }];
      if (always.checked && repo) changes.push({ action: "rule-add", field: "repo", value: repo, target: value });
      dlBatch(changes);
    } }, h("span", {}, h("b", {}, `${keys.length} without a ticket`), ` in ${repo || "an unknown folder"}:`), input,
    repo ? h("label", { class: "dl-check-line" }, always, "always") : null, h("button", { type: "submit", class: "btn small" }, "Assign all"));
  });
  const entries = v.entries.map((e) => ({ manual: e, key: e.key, src: "manual", start: dlMinutes(e.start), end: dlMinutes(e.end),
    ticket: e.kind === "ticket" ? e.issue_number : e.kind, what: e.note || (e.source === "repeating" ? "Repeating entry" : "Your entry") }));
  const list = [...v.signals, ...entries].sort((a, b) => a.start - b.start || String(a.key).localeCompare(String(b.key)));
  const ticketCell = (s) => {
    if (s.manual) return h("span", {}, dlLabel(s.ticket));
    if (s.ticket) {
      return h("span", { class: "dl-ticket-cell" }, dlChip(s.ticket),
        s.assigned ? h("button", { type: "button", class: "btn link", onclick: () => dlChange("unfix", { target: `event:${s.key}` }) }, "undo") : h("small", { class: "note" }, s.how || ""));
    }
    const input = h("input", { type: "text", list: "dl-values", placeholder: "ticket", "aria-label": "Ticket or activity", class: "dl-assign-input" });
    return h("form", { class: "dl-assign", onsubmit: (e) => { e.preventDefault(); const value = input.value.trim(); if (value) dlChange("assign", { keys: [s.key], value }); } },
      input, h("button", { type: "submit", class: "btn small" }, "Assign"));
  };
  return h("div", {},
    bulk.length ? h("div", { class: "dl-body dl-bulk" }, bulk) : null,
    list.length ? h("div", { class: "dl-scroll" }, h("table", { class: "dl-table dl-events" },
      h("thead", {}, h("tr", {}, h("th", {}, "Time"), h("th", {}, "Source"), h("th", {}, "Ticket"), h("th", {}, "What"), h("th", {}))),
      h("tbody", {}, list.map((s) => h("tr", { class: s.hidden ? "hidden" : null },
        h("td", { class: "dl-t" }, s.end != null ? `${dlClock(s.start)}–${dlClock(s.end)}` : dlClock(s.start)),
        h("td", {}, h("span", { class: "dl-src" }, h("i", { class: `dl-dot s-${s.src}` }), DL_SOURCES[s.src])),
        h("td", {}, ticketCell(s)),
        h("td", {}, s.what, s.repo ? h("span", { class: "note" }, ` · ${s.repo}`) : null, s.housekeeping ? h("span", { class: "note", title: "Managing a ticket: it only widens work on the same ticket" }, " · managing") : null),
        h("td", { class: "r" }, s.manual
          ? h("button", { type: "button", class: "btn ghost small", onclick: () => dlEditor({ entry: s.manual }) }, "Edit")
          : s.hidden
            ? h("button", { type: "button", class: "btn ghost small", onclick: () => dlChange("unfix", { target: `event:${s.key}` }) }, "Restore")
            : h("button", { type: "button", class: "btn ghost small", title: "Leave this event out of the day", onclick: () => dlChange("fix", { target: `event:${s.key}`, action: "hide" }) }, "Hide")))))))
      : h("p", { class: "dl-clear note" }, "No events on this day."));
}

function dlRules(v) {
  const repos = [...new Set(v.signals.map((s) => s.repo).filter(Boolean))];
  const branches = [...new Set(v.signals.map((s) => s.branch).filter(Boolean))];
  const field = h("select", { "aria-label": "Rule for" }, h("option", { value: "repo" }, "Repo"), h("option", { value: "branch" }, "Branch"));
  const value = h("input", { type: "text", list: "dl-rule-values", placeholder: "timeline-mcp", "aria-label": "Repo or branch" });
  const target = h("input", { type: "text", list: "dl-values", placeholder: "#6402 or Other work", class: "dl-val", "aria-label": "Is" });
  const options = h("datalist", { id: "dl-rule-values" }, (field.value === "branch" ? branches : repos).map((x) => h("option", { value: x })));
  field.addEventListener("change", () => put(options, (field.value === "branch" ? branches : repos).map((x) => h("option", { value: x }))));
  return h("div", { class: "dl-body" },
    h("p", { class: "note" }, "Work without a ticket in a repo (or on a branch) gets this ticket or activity, on every day. A ticket found from the work itself always wins."),
    v.rules.length ? h("ul", { class: "dl-corr" }, v.rules.map((r) => h("li", {}, h("span", {}), h("span", {}, r.text),
      h("button", { type: "button", class: "btn link", onclick: () => dlChange("rule-delete", { id: r.id }) }, "Delete")))) : null,
    h("form", { class: "dl-addrow", onsubmit: (e) => {
      e.preventDefault();
      if (value.value.trim() && target.value.trim()) dlChange("rule-add", { field: field.value, value: value.value.trim(), target: target.value.trim() });
    } }, field, value, h("span", { class: "note" }, "is"), target, h("button", { type: "submit", class: "btn ghost small" }, "Add rule"), options));
}

function dlCorrections(v) {
  const undo = (c) => {
    const btn = (text, fn) => h("button", { type: "button", class: "btn link", onclick: fn }, text);
    if (c.undo.fix) return btn("Undo", () => dlChange("unfix", { target: c.undo.fix }));
    if (c.undo.entry) return btn("Delete", () => dlChange("entry-delete", { key: c.undo.entry }));
    if (c.undo.plan) return btn("Undo", () => dlChange("plan-reset", { issue: c.undo.plan }));
    if (c.undo.day) return btn("Undo", () => dlChange("day", { target: null, off: false }));
    if (c.undo.stop) return btn("Stop repeating", async () => {
      if (await confirmDialog({ title: "Stop repeating?", text: "It stays on the days before this one and is gone from this day on.", ok: "Stop repeating" })) dlChange("entry-stop", { key: c.undo.stop });
    });
    return null;
  };
  return v.corrections.length
    ? h("ul", { class: "dl-corr" }, v.corrections.map((c) => h("li", {}, h("span", { class: "dl-t" }, c.at ? c.at.slice(11, 16) : ""), h("span", {}, c.text), undo(c))))
    : h("p", { class: "dl-clear note" }, "No corrections on this day. They stay on this computer and never go to Timeline.");
}

function dlNote(v) {
  const note = h("textarea", { id: "dl-note", rows: "4", "aria-label": "Day note", placeholder: "For yourself: why this day looks the way it does." });
  note.value = v.review.note || "";
  note.addEventListener("blur", () => { if (note.value !== (v.review.note || "")) dlChange("review", { note: note.value }); });
  return h("div", { class: "dl-body" }, note);
}

// ---- the last two weeks, one line a day ----
function dlWeeks(v) {
  return h("section", { class: "dl-panel", "aria-labelledby": "dl-h-weeks" },
    h("div", { class: "dl-head" }, h("h3", { id: "dl-h-weeks" }, "Last two weeks"), h("span", { class: "note" }, "click a day")),
    h("div", { class: "dl-weeks" }, v.weeks.map((w) => {
      const st = DL_STATUS[w.status] || DL_STATUS.ok;
      return h("a", { class: `dl-wk${w.day === v.day ? " sel" : ""}`, href: `#/daylog/${w.day}`, title: st.text },
        h("span", { class: "dl-st", style: `--dl-c:${st.c}` }, st.i),
        h("b", {}, dlDayLabel(w.day)),
        h("span", { class: "note" }, st.text),
        h("span", { class: "dl-t" }, w.start != null ? `${dlClock(w.start)}–${dlClock(w.end)}` : "–"),
        h("span", { class: "dl-dur", title: "Actual work" }, w.actual ? dlDur(w.actual) : "–"),
        h("span", { class: "dl-dur", title: "Logged in Timeline of the target" }, `${dlDur(w.logged)} / ${w.target ? dlDur(w.target) : "–"}`),
        w.missed ? h("span", { class: "dl-d-bad" }, `${w.missed} missing`) : h("span", {}));
    })));
}

// The editor for entries you add by hand (once, or every workday) and for your own entries in Every event.
function dlEditor({ entry, isNew, ticket, start, end }) {
  const v = dayLog.view;
  const current = isNew ? ticket || "" : entry.kind === "ticket" ? entry.issue_number : entry.kind;
  const kind = entry ? entry.kind : (!current || dlIsTicket(current) ? "ticket" : current);
  const from = isNew ? start : dlMinutes(entry.start);
  const to = isNew ? end : dlMinutes(entry.end);
  const kindSel = h("select", { id: "dl-ed-kind" }, v.kinds.map(([val, label]) => h("option", { value: val, selected: val === kind }, label)));
  const ticketIn = h("input", { type: "text", id: "dl-ed-ticket", list: "dl-tickets", inputmode: "numeric", placeholder: "e.g. 6110", value: dlIsTicket(current) ? current : "" });
  const ticketField = h("label", { class: "dl-field" }, "Ticket", ticketIn);
  const sync = () => { ticketField.hidden = kindSel.value !== "ticket"; };
  kindSel.addEventListener("change", sync);
  const fromIn = h("input", { type: "time", id: "dl-ed-from", step: "300", value: dlClock(from) });
  const toIn = h("input", { type: "time", id: "dl-ed-to", step: "300", value: dlClock(to) });
  const noteIn = h("input", { type: "text", id: "dl-ed-note", placeholder: "Optional, e.g. call with the customer", value: (entry && entry.note) || "" });
  const repeat = h("input", { type: "checkbox", id: "dl-ed-repeat" });
  const problem = h("p", { class: "tl-modal-problem", role: "alert", hidden: true });
  const dialog = h("dialog", { class: "tl-dialog dl-editor", "aria-labelledby": "dl-ed-title" });
  const close = () => dialog.close();
  const done = async (action, body) => { if (await dlChange(action, body)) close(); };
  const save = () => {
    const kindVal = kindSel.value, issue = ticketIn.value.trim().replace(/^#/, "");
    const a = fromIn.value, b = toIn.value;
    if (!a || !b || dlMinutes(b) <= dlMinutes(a)) { problem.textContent = "The end time must be after the start time."; problem.hidden = false; return; }
    if (kindVal === "ticket" && !dlIsTicket(issue)) { problem.textContent = "Write the ticket number, like 6110, or pick an activity."; problem.hidden = false; return; }
    const note = noteIn.value.trim();
    if (isNew) done("entry", { kind: kindVal, issue, start: a, end: b, note, repeat: repeat.checked });
    else done("entry-update", { key: entry.key, kind: kindVal, issue, start: a, end: b, note });
  };
  const title = isNew ? "Add" : entry.source === "repeating" ? "Edit this day of a repeating entry" : "Edit your entry";
  const sub = isNew ? `${dlDayLabel(v.day, true)} · kept on this computer, not sent to Timeline`
    : entry.source === "repeating" ? "A change here applies to this day only." : `Added by you · ${dlDayLabel(v.day, true)}`;
  const extra = [];
  if (entry && entry.source === "manual") extra.push(h("button", { type: "button", class: "btn ghost dl-danger", onclick: () => done("entry-delete", { key: entry.key }) }, "Delete"));
  if (entry && entry.source === "repeating") {
    extra.push(h("button", { type: "button", class: "btn ghost", onclick: () => done("entry-delete", { key: entry.key }) }, "Skip this day"));
    extra.push(h("button", { type: "button", class: "btn ghost dl-danger", onclick: () => done("entry-stop", { key: entry.key }) }, "Stop repeating"));
  }
  const form = h("form", { onsubmit: (e) => { e.preventDefault(); save(); } },
    h("header", {}, h("h2", { id: "dl-ed-title" }, title), h("button", { type: "button", class: "tl-dialog-x", "aria-label": "Close", onclick: close }, "×")),
    h("p", { class: "note dl-ed-sub" }, sub),
    h("label", { class: "dl-field" }, "What", kindSel),
    ticketField,
    h("div", { class: "dl-row2" }, h("label", { class: "dl-field" }, "From", fromIn), h("label", { class: "dl-field" }, "To", toIn)),
    h("label", { class: "dl-field" }, "Note", noteIn),
    isNew ? h("label", { class: "dl-check-line" }, repeat, "Repeat every workday (stand-up, fixed meetings)") : null,
    problem,
    h("footer", {}, extra, h("span", { class: "dl-spacer" }),
      h("button", { type: "button", class: "btn ghost", onclick: close }, "Cancel"),
      h("button", { type: "submit", class: "btn" }, "Save")));
  dialog.append(form);
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  sync();
  dialog.showModal();
  (ticketField.hidden ? fromIn : ticketIn).focus();
}

// ---- where a page's data comes from ---------------------------------------
// Icons only: a green signal = read from Timeline when the page opens or refreshes, a blue database = our
// stored copy (SQLite), an amber branch = git and GitHub. A page that mixes sources shows each one.
const SOURCE_ICONS = {
  live: { label: "Live from Timeline: fetched when you open or refresh the page",
    path: "M5 12.55a11 11 0 0 1 14.08 0M1.42 9a16 16 0 0 1 21.16 0M8.53 16.11a6 6 0 0 1 6.95 0M12 20h.01" },
  cache: { label: "From a copy kept in memory for a few minutes: refreshed by background checks and the Refresh button",
    path: "M12 6v6l4 2M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z" },
  db: { label: "From our database: stored by the desk, not fetched from Timeline now",
    path: "M12 3c4.97 0 9 1.34 9 3s-4.03 3-9 3-9-1.34-9-3 4.03-3 9-3zM3 6v6c0 1.66 4.03 3 9 3s9-1.34 9-3V6M3 12v6c0 1.66 4.03 3 9 3s9-1.34 9-3v-6" },
  git: { label: "From git and GitHub on this computer",
    path: "M6 3v12M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 9a9 9 0 0 1-9 9" },
};
const PAGE_SOURCES = {
  today: ["live", "cache", "db", "git"], daylog: ["live", "db", "git"], planner: ["live", "cache", "db", "git"], workflows: ["live", "cache", "db", "git"], changes: ["db"],
  coverage: ["db", "git"], releases: ["live", "db", "git"], task: ["live", "db", "git"], jira: ["live", "db"],
  attention: ["live", "cache", "db"],
};

function sourceIcons(kinds) {
  return h("span", { class: "sources" }, kinds.map((k) =>
    h("span", { class: `src ${k}`, role: "img", title: SOURCE_ICONS[k].label, "aria-label": SOURCE_ICONS[k].label }, svgIcon(SOURCE_ICONS[k].path, 14))));
}

for (const tab of document.querySelectorAll(".tabs a")) {
  if (PAGE_SOURCES[tab.dataset.view]) tab.append(sourceIcons(PAGE_SOURCES[tab.dataset.view]));
}

// ---- help -----------------------------------------------------------------
// The text is in help.js; what can be configured or lives in the code (intervals, workflow steps and buttons)
// is read from /api/about, so this page shows what the running service really does.
const HELP_PAGES = HELP.pages;
const HELP_SOURCES = ["live", "cache", "db", "git"];
const HELP_SOURCE_NAME = { live: "Live from Timeline", cache: "Short-lived copy in memory", db: "Our database", git: "git and GitHub" };

const HELP_TOPIC_ICON = {
  today: "M12 2l2.4 7.2H22l-6 4.4 2.3 7.2L12 16.4 5.7 20.8 8 13.6 2 9.2h7.6z",
  attention: "M6 8a6 6 0 0 1 12 0c0 7 3 8 3 8H3s3-1 3-8M10 20a2 2 0 0 0 4 0",
  daylog: "M8 2v4M16 2v4M3 10h18M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM12 14v3l2 1",
  planner: "M3 4h18v4H3zM3 12h8v8H3zM15 12h6v8h-6z",
  workflows: "M6 3v12M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 9a9 9 0 0 1-9 9",
  changes: "M7 4 3 8l4 4M3 8h14M17 20l4-4-4-4M21 16H7",
  coverage: "M9 11l3 3 8-8M3 12a9 9 0 1 0 9-9",
  task: "M9 11l3 3 8-8M20 12v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h9",
  jira: "M4 4h5v16H4zM10 4h5v10h-5zM16 4h4v6h-4z",
  icons: "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM12 8h.01M11 12h1v4h1",
  glossary: "M4 19.5A2.5 2.5 0 0 1 6.5 17H20V3H6.5A2.5 2.5 0 0 0 4 5.5zM4 19.5V21h16",
  background: "M12 6v6l4 2M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z",
  workflow: "M5 12h14M13 6l6 6-6 6",
  setup: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 0 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 0 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 0 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 0 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z",
  safety: "M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z",
  stored: "M12 3c4.97 0 9 1.34 9 3s-4.03 3-9 3-9-1.34-9-3 4.03-3 9-3zM3 6v6c0 1.66 4.03 3 9 3s9-1.34 9-3V6M3 12v6c0 1.66 4.03 3 9 3s9-1.34 9-3v-6",
  trouble: "M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0zM12 9v4M12 17h.01",
};

function socketText(sock) {
  if (sock.state === "connected") return sock.last_event ? `connected, ${sock.events} events (last: ${sock.last_event})` : "connected, no events yet";
  return sock.error ? `${sock.state}: ${sock.error}` : sock.state;
}

function minutesText(m) { return `${Number(m)} minute${Number(m) === 1 ? "" : "s"}`; }

async function showHelp(arg) {
  const view = currentView();
  loading("Loading help…");
  const about = await api("/api/about").catch(() => null);
  const sched = about && about.schedule;
  const fill = (text) => text.replace("{planner_cache}", about ? String(about.planner_cache_minutes) : "5")
    .replace("{roadmap}", about ? String(about.roadmap_cache_minutes) : "10")
    .replace("{status_reuse}", about ? String(about.status_reuse_minutes) : "10")
    .replace("{daylog_off}", sched ? String(sched.daylog_off_hours_minutes) : "180").replace("{daylog}", sched ? String(sched.daylog_minutes) : "60")
    .replace("{coverage_off}", sched ? String(sched.coverage_off_hours_minutes) : "180").replace("{coverage}", sched ? String(sched.coverage_minutes) : "60")
    .replace("{att_sub}", sched ? String(sched.attention_subscribed_minutes) : "15").replace("{att_remind}", sched ? String(sched.attention_remind_minutes) : "30");
  const icon = (k) => h("span", { class: `src ${k}` }, svgIcon(SOURCE_ICONS[k].path, 16));
  const list = (items) => items && items.length ? h("ul", { class: "help-list" }, items.map((t) => h("li", {}, fill(t)))) : null;
  const block = (id, title, ...children) => h("section", { class: "help-page", id: `help-${id}` }, h("h3", {}, title), ...children);
  const rows = (pairs) => h("table", { class: "help-table" }, h("tbody", {}, pairs.map(([name, text]) =>
    h("tr", {}, h("th", {}, name), h("td", {}, text)))));
  const section = (p) => h("section", { class: "help-page", id: `help-${p.key}` },
    h("h3", {}, p.title, sourceIcons(p.sources), h("a", { class: "help-go", href: `#/${p.key}` }, "Open page")),
    h("p", { class: "help-purpose" }, p.purpose),
    h("table", { class: "help-table" },
      h("thead", {}, h("tr", {}, h("th", {}, "Shown"), h("th", {}, "Comes from"), h("th", {}, "Details"))),
      h("tbody", {}, p.from.map(([what, k, text]) => h("tr", {}, h("td", {}, what),
        h("td", { class: "help-src" }, icon(k), " ", HELP_SOURCE_NAME[k]), h("td", {}, fill(text)))))),
    h("dl", {},
      h("dt", {}, "How to use it"), h("dd", {}, list(p.use)),
      h("dt", {}, "When it changes"), h("dd", {}, fill(p.refresh)),
      h("dt", {}, "How it works"), h("dd", {}, fill(p.how)),
      p.know.length ? [h("dt", {}, "Good to know"), h("dd", {}, list(p.know))] : null));
  const all = h("div", { class: "help-all" },
    block("icons", "Icons",
      h("p", { class: "note" }, "Shown next to each tab. A page that mixes sources shows each one. Hover an icon for its meaning."),
      h("ul", { class: "help-legend" }, HELP_SOURCES.map((k) => h("li", {}, icon(k), h("strong", {}, HELP_SOURCE_NAME[k]), h("span", {}, SOURCE_ICONS[k].label))))),
    block("glossary", "Words used", rows(HELP.glossary)),
    block("background", "Background checks",
      h("p", { class: "note" }, "While the service runs it keeps the database current, even when no page is open. It polls in tiers so it feels live without bursts of requests."),
      sched ? h("table", { class: "help-table" }, h("tbody", {},
        [["Heartbeat", `every ${minutesText(sched.heartbeat_minutes)}`, "Reads only the Now period of your planner (1 request) and the timeline of each watched task (1 request each). Compares the planner with the last check."],
         ["Full planner check", `when the heartbeat sees a change, or at least every ${minutesText(sched.full_minutes)}`, "Fetches all three periods and saves a snapshot if your tasks differ."],
         ["Stage lookups", `on a change, or every ${minutesText(sched.stage_minutes)}`, "One request per task for the stage bars stored with snapshots."],
         ["Active hours", `weekdays ${sched.active_hours}`, `Outside them there is one full check every ${minutesText(sched.off_hours_minutes)}.`],
         ["Live socket", about.socket && about.socket.enabled ? socketText(about.socket) : "off", "Timeline's own push channel. An event makes the heartbeat run right away (at most every 15 s, active hours only); polling stays as the fallback. Turn off with --no-socket or TIMELINE_SOCKET=0; TIMELINE_SOCKET_EVENTS limits which events count."],
         ["Spacing", `waits vary by ±${sched.jitter_percent}%; at least ${about.request_gap_ms} ms between requests`, "So requests arrive as a trickle, never a burst."],
         ["In-memory planner copy", `kept up to ${minutesText(about.planner_cache_minutes)}`, "What the Planner and Workflows pages read; the Refresh button replaces it."],
         ["Last planner check", about.last_planner_check ? niceTime(about.last_planner_check) : "none yet", "Recorded even when nothing changed."]]
          .map(([name, when, text]) => h("tr", {}, h("th", {}, name), h("td", {}, when), h("td", {}, text)))))
        : h("p", { class: "error" }, "Couldn't read the schedule from the service."),
      h("p", { class: "note" }, "Failures are logged, not fatal. Change the numbers with --heartbeat, --interval, --active-hours, or TIMELINE_HEARTBEAT_MINUTES, TIMELINE_SNAPSHOT_MINUTES, TIMELINE_ACTIVE_HOURS (then restart the service).")),
    HELP_PAGES.map(section),
    block("workflow", "Workflow buttons and statuses",
      h("p", {}, "A workflow is a small flowchart per task: Init → Estimate → Re-estimate, Init or Estimate → Start / Continue working, and Complete workflow at the end. Init, Estimate, Re-estimate and the work buttons each open Claude Code in a terminal with a fixed first message; Complete workflow and Reopen change only the status. The page shows the buttons that apply now, and the server refuses anything else."),
      about && about.workflow_buttons ? h("table", { class: "help-table" }, h("tbody", {}, about.workflow_buttons.map((b) =>
        h("tr", {}, h("th", {}, b.label), h("td", {}, b.help))))) : h("p", { class: "note" }, "Couldn't read the buttons from the service."),
      about && about.workflow_statuses ? [h("h4", {}, "Statuses"), h("p", {}, about.workflow_statuses.map((r) => r.label).join(" · "),
        h("span", { class: "note" }, ". Read from what exists: a work chat or a task branch means In progress, estimate.md Estimated (Estimate is then done and Re-estimate takes its place), task.md Initialized (Init is then done). An open chat adds whether it waits for you or is working."))] : null,
      h("p", { class: "note" }, "A chat is an ordinary Claude Code session in a terminal, in the task's checkout, with Claude's normal permission prompts. Continue reopens the last chat of that kind (claude --resume). Claude never commits, pushes, opens pull requests, runs checks or changes Timeline.")),
    block("setup", "Setup", rows(HELP.setup)),
    block("safety", "Safety", list(HELP.safety)),
    block("stored", "Where things are stored", h("table", { class: "help-table" }, h("tbody", {}, [
        ["Database", about ? about.database : "database/timeline_task.db", "SQLite: planner snapshots, watchlist and task events, workflows and their chats, Jira cards, the Daily Log."],
        ["Task files", "timeline/<issue>/", "task.md and the documents a workflow writes (analysis.md, progress.md, estimate.md), in the task's repo. Kept out of git."],
        ["Request log", "logs/timeline-requests-<date>.jsonl", "One line per call to Timeline: time, path, status, duration. No credentials or query text."],
        ["Boards and repos", "timeline-desk.json", "Which Timeline board belongs to which repo, the other code repos a workflow can use (other_repos), and your name. Read again on every request."],
        ["This browser", "localStorage", "Only small conveniences: the filters and searches on each page, when you last saw the Changes page."],
      ].map(([name, where, text]) => h("tr", {}, h("th", {}, name), h("td", {}, h("code", {}, where)), h("td", {}, text)))))),
    block("trouble", "Troubleshooting", rows(HELP.trouble)));
  // The landing page is a dashboard of tiles; a tile opens that topic on its own page.
  const page = (key) => HELP_PAGES.find((p) => p.key === key);
  const TOPICS = [
    ...HELP_PAGES.map((p) => [p.key, p.title, p.purpose, HELP_TOPIC_ICON[p.key], p.sources]),
    ["icons", "Icons", "What the small icons next to each tab mean.", HELP_TOPIC_ICON.icons, HELP_SOURCES],
    ["glossary", "Words used", "Issue number, board, stage, watch, snapshot, worktree and the other terms.", HELP_TOPIC_ICON.glossary],
    ["background", "Background checks", sched ? `Keeps the database current: a check every ${minutesText(sched.heartbeat_minutes)}, a full one at least every ${minutesText(sched.full_minutes)}.` : "How the desk keeps itself current.", HELP_TOPIC_ICON.background],
    ["workflow", "Workflow buttons and statuses", "Init, Estimate, Re-estimate, Start / Continue working, Complete: what each does.", HELP_TOPIC_ICON.workflow],
    ["setup", "Setup", "Credentials, boards and repos, the service.", HELP_TOPIC_ICON.setup],
    ["safety", "Safety", "What the desk will never do, and who can reach it.", HELP_TOPIC_ICON.safety],
    ["stored", "Where things are stored", "The database, task files, logs and settings.", HELP_TOPIC_ICON.stored],
    ["trouble", "Troubleshooting", "Common problems and what to do.", HELP_TOPIC_ICON.trouble],
  ];
  const topic = arg && all.querySelector(`#help-${CSS.escape(arg)}`);
  if (topic) {
    put(view, h("div", { class: "toolbar" }, h("a", { href: "#/help", class: "back" }, "← All help")), topic);
    return;
  }
  const tile = ([key, title, blurb, path, sources]) => h("a", { class: "help-tile", href: `#/help/${key}` },
    h("span", { class: "help-tile-icon", "aria-hidden": "true" }, svgIcon(path, 26)),
    h("span", { class: "help-tile-body" }, h("strong", {}, title), h("span", {}, blurb)),
    sources ? sourceIcons(sources) : null);
  put(view,
    h("div", { class: "list-title" }, h("h2", {}, "Timeline Desk help")),
    HELP.intro.map((t) => h("p", { class: "help-intro" }, t)),
    h("p", { class: "note" }, "Click a tile to open it. The logo at the top left opens the help for the page you are on."),
    h("h3", { class: "help-group" }, "Pages"),
    h("div", { class: "help-tiles" }, TOPICS.filter(([k]) => page(k)).map(tile)),
    h("h3", { class: "help-group" }, "How it works"),
    h("div", { class: "help-tiles" }, TOPICS.filter(([k]) => !page(k)).map(tile)));
}

// ---- routing --------------------------------------------------------------
// A click on the menu is answered at once: the tab lights up and the page is replaced by its loading line
// (and the bar under the header) before anything is fetched. Each visit gets a fresh container, so a slower
// page you already left can't draw over this one, and the previous page's timers are stopped.
async function route(force) {
  const [, rawName = "today", arg] = (location.hash || "#/today").split("/");
  const name = rawName === "board" ? "planner" : rawName; // old #/board links keep working
  let label = "Today";
  clearTimeout(changesTimer);
  clearTimeout(flowListTimer);
  clearTimeout(dayLog.timer);
  for (const tab of document.querySelectorAll(".tabs a")) {
    if (tab.dataset.view === name) { tab.setAttribute("aria-current", "page"); label = tab.textContent; }
    else tab.removeAttribute("aria-current");
  }
  if (name === "help") label = "Help";
  document.getElementById("page-help").href = HELP_PAGES.some((p) => p.key === name) ? `#/help/${name}` : "#/help";
  const title = name === "task" && /^\d+$/.test(arg || "") ? `${label} #${arg}` : name === "daylog" && arg ? `${label} ${arg}` : label;
  document.title = `${title} · Timeline Desk`;
  const page = h("div", { class: "page", "data-page": name });
  pageEl = page;
  put(main, page);
  loading(`Loading ${title}…`);
  try {
    if (name === "changes") await showChanges(false, force);
    else if (name === "daylog") await showDayLog(arg);
    else if (name === "coverage") await showCoverage(force);
    else if (name === "releases") await showReleases(force);
    else if (name === "jira") await showJira();
    else if (name === "workflows") await showWorkflows(arg);
    else if (name === "help") await showHelp(arg);
    else if (name === "task") await showTask(arg ? decodeURIComponent(arg) : "", force);
    else if (name === "planner") await showPlanner(force);
    else if (name === "attention") await showAttention(arg);
    else await showToday(force);
  } catch (error) {
    if (page === pageEl) showError(error);
  }
}

// A click on the tab of the page you are on has no hash change to wait for: draw the page again instead.
for (const tab of document.querySelectorAll(".tabs a")) {
  tab.addEventListener("click", (e) => {
    if (e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;  // opening it elsewhere
    if (tab.getAttribute("href") !== location.hash) return;  // hashchange routes it
    e.preventDefault();
    route(false);
  });
}

document.getElementById("refresh").addEventListener("click", async () => {
  cache.statuses.clear();
  cache.statusesFresh = true;  // this round's stage rows come from Timeline, not the server's recent copy
  cache.planner = null;
  cache.projectTasks.clear();
  cache.workflows = null;
  cache.jiraMine = null;
  cache.jiraSupport = null;
  try {
    await route(true);
  } finally {
    cache.statusesFresh = false;
  }
  getPlanner().catch(() => {});
});

window.addEventListener("hashchange", () => route(false));
route(false);
if (!/^#\/(planner|board|today)/.test(location.hash) && location.hash) getPlanner().catch(() => {});
