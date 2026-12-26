// The Attention tab (backend/attention.py): "What happened", an event timeline with the agent's runs on it, and
// "What's next", the schedule of checks, reminders, deadlines and releases. The left column is the timeline, the
// right column the whole detail of what you picked. Loaded before app.js and uses its helpers (h, put, api,
// currentView, loading, svgIcon, rail, clock, niceDate, toast …) only when a page is drawn.
"use strict";

const ATT = { tab: "past", topic: "all", open: false, sel: null, timer: null, data: null, sched: null, jobs: null, running: null };
// The Desk's own checks on the Run tab: its existing header-guarded endpoints, then the attention part that reads
// what they produced, so the result shows up as a run.
const ATT_DESK_JOBS = [
  { name: "desk-snapshot", title: "Planner check (Desk)", path: "/api/snapshot", then: "planner",
    what: "Reads the three planner periods from Timeline and saves a snapshot when something changed (the Changes page's Refresh), then looks for planner events.",
    reads: "Timeline: planner now, next, coming up", writes: "a planner snapshot; events" },
  { name: "desk-coverage", title: "Coverage rebuild (Desk)", path: "/api/coverage", then: "code",
    what: "Rebuilds the Coverage report (git fetch of both repos, then Timeline stages), then turns its flags into events.",
    reads: "git fetch (remote branches only) and Timeline", writes: "the Coverage report; events" },
  { name: "desk-guard", title: "PR check (Desk)", path: "/api/pr-guard", then: "code",
    what: "Rebuilds the PR check (git fetch, gh pr list), then turns missing PRs, new PRs and merges into events.",
    reads: "git fetch and GitHub", writes: "the PR check report; events" },
];
const ATT_REFRESH_MS = 30000;
const ATT_TOPICS = [["all", "All"], ["qa", "QA"], ["tickets", "Tickets"], ["prs", "PRs"], ["releases", "Releases"],
  ["ops", "Ops"], ["time", "Time"], ["agent", "Agent runs"]];
const ATT_KIND = {
  "qa.finding": "QA finding", "qa.approved": "QA approved", "qa.discussion": "QA has questions", "qa.started": "QA started",
  "qa.ready": "Ready for QA", "blocked": "Blocked", "reopened": "Reopened", "status.live": "Went live", "discussion": "Discussion",
  "estimate.needed": "Estimate needed", "stage.changed": "Stage changed", "comment.new": "Comment", "comment.reply": "Reply to you",
  "comment.mention": "Mention", "comment.own": "Your comment", "deadline.changed": "Deadline", "release.set": "Release date",
  "requirements.changed": "Requirements changed", "checklist.changed": "Checklist", "field.changed": "Field changed",
  "commit": "Commit", "planner.added": "Added to planner", "planner.now": "Moved into Now", "planner.left": "Left planner",
  "task.new": "New ticket", "task.left": "Left your lists", "code.not_on_qa": "Fix not on QA", "release.passed": "Release passed",
  "release.soon": "Release soon", "code.live_not_on_prod": "Not on production", "code.approved_not_on_prod": "Approved, not on prod",
  "stage.behind": "Timeline behind", "code.shipped_not_live": "Timeline not Live", "code.dropped": "Commit dropped",
  "pr.needed": "Need to create PR", "pr.check": "PR needs a look", "pr.created": "New PR", "pr.merged": "PR merged",
  "agent.failed": "Agent failed",
};
const ATT_STAGE = { detected: "Detected", classified: "Classified", investigated: "Investigated", waiting: "Waiting for you", resolved: "Resolved" };
const ATT_SNOOZE = [[30, "30 min"], [60, "1 hour"], [180, "3 hours"], [24 * 60, "1 day"]];

const attPost = (path, body) => api(path, {
  method: "POST", headers: { "Content-Type": "application/json", "X-Timeline-Desk": "1" }, body: JSON.stringify(body || {}),
});

function attKind(kind) { return ATT_KIND[kind] || kind; }
function attTime(iso) { return iso ? String(iso).slice(11, 16) : ""; }
function attDay(iso) { return iso ? String(iso).slice(0, 10) : ""; }

// "in 3 min", "in 2 h", "Mon 28 Dec 09:30"
function attIn(iso) {
  const ms = new Date(iso).getTime() - Date.now();
  if (Number.isNaN(ms)) return "";
  const min = Math.round(ms / 60000);
  if (min <= 0) return "now";
  if (min < 60) return `in ${min} min`;
  if (min < 24 * 60) return `in ${Math.round(min / 60)} h`;
  return niceTime(iso);
}

function attBucket(iso) {
  const at = new Date(iso), now = new Date();
  const min = (at.getTime() - now.getTime()) / 60000;
  if (min <= 15) return "Next 15 minutes";
  if (min <= 60) return "Next hour";
  if (at.toDateString() === now.toDateString()) return "Later today";
  if (min <= 7 * 24 * 60) return "This week";
  return "Later";
}

async function showAttention(arg) {
  const view = currentView();
  clearTimeout(ATT.timer);
  ATT.tab = arg === "next" ? "next" : arg === "run" ? "run" : "past";
  if (ATT.tab === "past" && /^e\d+$/.test(arg || "")) ATT.sel = { type: "event", id: Number(arg.slice(1)) };
  await attLoad(view, true);
}

async function attLoad(view, first) {
  const [data, sched, jobs] = await Promise.all([api("/api/attention"), ATT.tab === "next" ? api("/api/attention/schedule") : null,
    ATT.tab === "run" ? api("/api/attention/jobs") : null]);
  if (!view.isConnected) return;
  ATT.data = data;
  ATT.sched = sched;
  ATT.jobs = jobs;
  if (ATT.tab === "run" && (!ATT.sel || ATT.sel.type !== "job")) ATT.sel = { type: "job", name: "timeline" };
  if (ATT.tab === "past" && (!ATT.sel || ATT.sel.type === "sched" || ATT.sel.type === "job")) {
    const pick = data.items.find((i) => i.type === "event" && i.state === "open") || data.items[0];
    ATT.sel = pick ? { type: pick.type, id: pick.id } : null;
  }
  if (ATT.tab === "next" && (!ATT.sel || ATT.sel.type !== "sched")) ATT.sel = sched.items.length ? { type: "sched", key: sched.items[0].key } : null;
  await attDraw(view);
  clearTimeout(ATT.timer);
  ATT.timer = setTimeout(() => {
    if (view.isConnected && location.hash.startsWith("#/attention") && !document.hidden) attLoad(view, false).catch(() => {});
  }, ATT_REFRESH_MS);
}

async function attDraw(view) {
  const data = ATT.data;
  const state = !data.enabled ? ["off", "Off"] : data.stopped ? ["stopped", "Stopped"] : ["ok", "Watching"];
  // One dot per part: a healthy part shows only its name, any other a short word; the whole detail is a tooltip.
  const SHORT = { warn: "check", bad: "problem", off: "off", stopped: "stopped" };
  const chips = h("span", { class: "att-status" }, data.health.map((x) =>
    h("span", { class: `att-chip ${x.state}`, title: `${x.name}: ${x.detail}` },
      h("i", { class: "att-dot", "aria-hidden": "true" }), x.name, SHORT[x.state] ? h("em", {}, SHORT[x.state]) : null)));
  const head = h("div", { class: "att-head" },
    h("h2", {}, "Attention"),
    h("span", { class: `att-state-pill ${state[0]}` }, h("i", { class: "att-dot", "aria-hidden": "true" }), state[1]),
    h("span", { class: "att-sub" }, niceTime(data.now)),
    chips,
    h("span", { class: "att-grow" }),
    h("button", { type: "button", class: "btn ghost small", onclick: () => attControl(view, "check"), disabled: !data.enabled || data.stopped }, "Check now"),
    data.stopped
      ? h("button", { type: "button", class: "btn small", onclick: () => attControl(view, "resume") }, "Resume")
      : h("button", { type: "button", class: "btn danger small", onclick: () => attControl(view, "stop"),
        title: "Stops checks, pop-ups and any running agent call" }, "Stop all"));
  const notes = [];
  if (!data.enabled) {
    notes.push(h("div", { class: "att-banner" }, h("strong", {}, "Attention is off. "),
      "Add TIMELINE_ATTENTION=1 to the .env file and restart the Desk (scripts/dashboard-service.sh restart). ",
      "It only reads from Timeline; pop-ups (ATTENTION_NOTIFY) and the agent (ATTENTION_AGENT=agy) have their own switches."));
  }
  if (data.stopped) {
    notes.push(h("div", { class: "att-banner bad" }, h("strong", {}, `Stopped by you ${data.stopped_at ? `at ${attTime(data.stopped_at)}` : ""}. `),
      "No checks, pop-ups or agent calls run. Items stay as they are."));
  }
  // The same tabs as the Releases page (.rel-tabs in style.css): the count on What happened is the open events,
  // red while one of them is critical.
  const open = Object.entries(data.counts || {}).filter(([lvl]) => lvl !== "info").reduce((n, [, c]) => n + c, 0);
  const tabs = h("div", { class: "rel-tabs", role: "tablist", "aria-label": "Attention page" },
    h("a", { href: "#/attention", role: "tab", "aria-selected": String(ATT.tab === "past"), class: `rel-tab${ATT.tab === "past" ? " on" : ""}`,
      title: "Events and agent runs, newest first" },
    "What happened", h("span", { class: `rel-tab-count${data.counts && data.counts.critical ? " bad" : ""}`, title: "open events" }, String(open))),
    h("a", { href: "#/attention/next", role: "tab", "aria-selected": String(ATT.tab === "next"), class: `rel-tab${ATT.tab === "next" ? " on" : ""}`,
      title: "Checks, reminders, deadlines and releases coming up" },
    "What's next", ATT.sched ? h("span", { class: "rel-tab-count", title: "scheduled" }, String(ATT.sched.items.length)) : null),
    h("a", { href: "#/attention/run", role: "tab", "aria-selected": String(ATT.tab === "run"), class: `rel-tab${ATT.tab === "run" ? " on" : ""}`,
      title: "Run each check on its own, one click each" },
    "Run", ATT.jobs ? h("span", { class: "rel-tab-count", title: "checks you can run" }, String(ATT.jobs.jobs.length + ATT_DESK_JOBS.length)) : null));
  const top = ATT.tab === "past" ? attNeeds(view) : null;
  const left = ATT.tab === "past" ? attTimeline(view) : ATT.tab === "run" ? attJobList(view) : attScheduleList(view);
  const right = h("section", { class: "att-detail", "aria-label": "Detail" }, loader("Loading…"));
  put(view, h("div", { class: "att-page" }, head, notes, tabs, top, h("div", { class: "att-grid" }, left, right)));
  await attDetail(view, right);
}

function attNeeds(view) {
  const needs = ATT.data.needs || [];
  return h("div", { class: "att-needs" },
    h("span", { class: "att-needs-label" }, "Needs you"),
    needs.length ? needs.map((n) => h("button", {
      type: "button", class: `att-need ${n.level}`, title: `${n.count} open event${n.count === 1 ? "" : "s"}`,
      onclick: () => { ATT.sel = { type: "event", id: n.ids[0] }; ATT.open = true; attDraw(view); },
    }, n.action, h("span", { class: "att-n" }, String(n.count)))) : h("span", { class: "att-sub" }, "nothing right now"));
}

function attTimeline(view) {
  const items = ATT.data.items.filter((i) => {
    if (ATT.topic === "agent") return i.type === "run" || i.topic === "agent";
    if (ATT.topic !== "all" && (i.type === "run" || i.topic !== ATT.topic)) return false;
    if (ATT.open && (i.type === "run" || i.state !== "open")) return false;
    return true;
  });
  const counts = ATT.data.topics || {};
  const filters = h("div", { class: "att-filters" },
    ATT_TOPICS.map(([key, label]) => h("button", {
      type: "button", class: "att-filter", "aria-pressed": String(ATT.topic === key),
      onclick: () => { ATT.topic = key; attDraw(view); },
    }, label, key !== "all" && counts[key] ? h("span", { class: "att-n" }, String(counts[key])) : null)),
    h("label", { class: "att-toggle" }, h("input", { type: "checkbox", checked: ATT.open, onchange: (e) => { ATT.open = e.target.checked; attDraw(view); } }), "Open only"));
  const list = h("ol", { class: "att-tl" });
  let day = null;
  for (const item of items) {
    const d = attDay(item.at);
    if (d !== day) {
      day = d;
      list.append(h("li", { class: "att-day" }, `${dayNote(d) || niceDate(d)} · ${niceDate(d, false)}`));
    }
    list.append(item.type === "run" ? attRunNode(view, item) : attEventNode(view, item));
  }
  if (!items.length) list.append(h("li", { class: "att-empty" }, ATT.data.items.length ? "Nothing for this filter." : "No events yet. They appear here as Timeline, the planner, Coverage and the PR check report changes."));
  return h("section", { class: "att-left", "aria-label": "Timeline" }, filters, list);
}

function attSelected(item) {
  return ATT.sel && ATT.sel.type === item.type && ATT.sel.id === item.id;
}

function attEventNode(view, e) {
  const pick = () => { ATT.sel = { type: "event", id: e.id }; attDraw(view); };
  return h("li", {
    class: `att-node ${e.level} st-${e.state}${attSelected(e) ? " sel" : ""}`, tabindex: "0",
    onclick: pick, onkeydown: (ev) => { if (ev.key === "Enter") pick(); },
  },
  h("span", { class: "att-pin", "aria-hidden": "true" }),
  h("div", { class: "att-l1" }, h("span", { class: "att-mono" }, attTime(e.at)), `${e.topic} · ${attKind(e.kind)}`,
    e.count > 1 ? h("span", { class: "att-n" }, `×${e.count}`) : null,
    e.state !== "open" ? h("span", { class: "att-state" }, e.state) : null),
  h("div", { class: "att-l2" }, e.title),
  e.line ? h("div", { class: "att-l3" }, e.line) : null,
  e.action && e.state === "open" ? h("span", { class: "att-act" }, e.action) : null,
  e.brief_state ? h("span", { class: `att-brief ${e.brief_state}` }, `brief ${e.brief_state}`) : null);
}

function attRunNode(view, r) {
  const pick = () => { ATT.sel = { type: "run", id: r.id }; attDraw(view); };
  return h("li", {
    class: `att-node run ${r.status}${attSelected(r) ? " sel" : ""}`, tabindex: "0",
    onclick: pick, onkeydown: (ev) => { if (ev.key === "Enter") pick(); },
  },
  h("span", { class: "att-pin", "aria-hidden": "true" }),
  h("div", { class: "att-l1" }, h("span", { class: "att-mono" }, attTime(r.at)), `agent run · ${r.kind}`, h("span", { class: "att-state" }, r.status)),
  h("div", { class: "att-l3" }, `${r.summary || ""}${r.trigger ? ` · ${r.trigger}` : ""}`));
}

function attScheduleList(view) {
  const list = h("ol", { class: "att-tl future" });
  let bucket = null;
  for (const item of ATT.sched.items) {
    const b = attBucket(item.at);
    if (b !== bucket) { bucket = b; list.append(h("li", { class: "att-day" }, b)); }
    const pick = () => { ATT.sel = { type: "sched", key: item.key }; attDraw(view); };
    const sel = ATT.sel && ATT.sel.type === "sched" && ATT.sel.key === item.key;
    list.append(h("li", { class: `att-node sched ${item.type}${sel ? " sel" : ""}`, tabindex: "0", onclick: pick,
      onkeydown: (ev) => { if (ev.key === "Enter") pick(); } },
    h("span", { class: "att-pin", "aria-hidden": "true" }),
    h("div", { class: "att-l1" }, h("span", { class: "att-mono" }, attTime(item.at)), item.type, h("span", { class: "att-grow" }), attIn(item.at)),
    h("div", { class: "att-l2" }, item.title),
    item.line ? h("div", { class: "att-l3" }, item.line) : null));
  }
  if (!ATT.sched.items.length) list.append(h("li", { class: "att-empty" }, "Nothing scheduled."));
  return h("section", { class: "att-left", "aria-label": "Schedule" },
    h("div", { class: "att-filters" }, h("span", { class: "att-sub" },
      ATT.sched.active ? "Active hours: checks every few minutes, pop-ups on" : "Quiet hours: hourly checks, no pop-ups")), list);
}

async function attDetail(view, box) {
  try {
    if (!ATT.sel) { put(box, h("p", { class: "note" }, "Pick something on the left.")); return; }
    if (ATT.sel.type === "event") put(box, attEventDetail(view, await api(`/api/attention/event/${ATT.sel.id}`)));
    else if (ATT.sel.type === "run") put(box, attRunDetail(view, await api(`/api/attention/run/${ATT.sel.id}`)));
    else if (ATT.sel.type === "job") put(box, await attJobDetail(view));
    else put(box, attSchedDetail(view, ATT.sched.items.find((i) => i.key === ATT.sel.key)));
  } catch (error) {
    if (box.isConnected) put(box, h("p", { class: "error", role: "alert" }, error.message || String(error)));
  }
}

function attKv(rows) {
  return h("dl", { class: "att-kv" }, rows.filter((r) => r && r[1] !== undefined && r[1] !== null && r[1] !== "")
    .flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)]));
}

function attSec(title, ...children) {
  return h("section", { class: "att-sec" }, h("h4", {}, title), ...children);
}

// Where the next step happens in the Desk: the agent and the rules only suggest, you click there.
function attNextLinks(e, task) {
  const id = e.issue;
  const links = [];
  if (!id) return links;
  if (["qa.finding", "reopened", "blocked", "discussion", "task.new", "planner.added", "planner.now", "estimate.needed", "requirements.changed"].includes(e.kind)) {
    links.push(["Open workflow", `#/workflows/${id}`]);
  }
  if (e.topic === "prs" || ["qa.approved", "release.passed", "release.soon"].includes(e.kind)) links.push(["Pull requests on the task page", `#/task/${id}`]);
  if (e.kind.startsWith("code.") || e.kind.startsWith("release.")) links.push(["Coverage", "#/coverage"]);
  links.push(["Task page", `#/task/${id}`]);
  if (task && task.url) links.push(["Open in Timeline ↗", task.url]);
  return links.filter((l, i, all) => all.findIndex((x) => x[1] === l[1]) === i);
}

function attEventDetail(view, d) {
  const e = d.event, data = e.data || {}, task = d.task;
  const act = async (action, minutes) => {
    try { await attPost(`/api/attention/event/${e.id}/${action}`, { minutes }); await attLoad(view, false); }
    catch (error) { toast(error.message, true); }
  };
  const snooze = h("select", { class: "att-select", "aria-label": "Snooze", onchange: (ev) => { if (ev.target.value) act("snooze", Number(ev.target.value)); } },
    h("option", { value: "" }, "Snooze…"), ATT_SNOOZE.map(([m, label]) => h("option", { value: String(m) }, label)));
  const buttons = h("div", { class: "att-buttons" },
    attNextLinks(e, task).map(([label, href]) => h("a", { class: "btn small", href, target: href.startsWith("http") ? "_blank" : null,
      rel: href.startsWith("http") ? "noopener noreferrer" : null }, label)),
    e.state === "open" || e.state === "snoozed" ? h("button", { type: "button", class: "btn ghost small", onclick: () => act("done") }, "Mark done") : null,
    e.state === "open" ? snooze : null,
    ["done", "resolved"].includes(e.state) ? h("button", { type: "button", class: "btn ghost small", onclick: () => act("reopen") }, "Reopen") : null,
    e.state !== "info" ? h("button", { type: "button", class: "btn ghost small", onclick: () => act("brief") }, "Brief me again") : null);
  const stages = h("div", { class: "att-stages" }, e.stages.map((s) => {
    const v = s.value || "";
    const state = !v ? "todo" : /^failed|queued/.test(v) ? "warn" : s.name === "resolved" ? "done" : s.name === "waiting" && !["resolved", "done"].includes(e.state) ? "wait" : "done";
    return h("div", { class: `att-stage ${state}` }, h("b", {}, ATT_STAGE[s.name]), h("span", {}, /^\d{4}-/.test(v) ? `${attTime(v)}${attDay(v) !== attDay(new Date().toISOString()) ? ` ${attDay(v).slice(5)}` : ""}` : (v || "—")));
  }));
  const brief = data.brief;
  const agentOn = (ATT.data.health || []).some((x) => x.name === "Agent" && x.state !== "off");
  const agent = brief
    ? attSec("What the agent found", h("p", { class: "att-text" }, brief.summary),
      brief.points && brief.points.length ? h("ul", { class: "att-points" }, brief.points.map((p) => h("li", {}, p))) : null,
      brief.next_step ? h("p", { class: "att-next" }, h("b", {}, "Suggested next step: "), brief.next_step) : null)
    : attSec("What the agent found", h("p", { class: "note" },
      data.brief_state === "queued" ? "Queued for a brief." : data.brief_state === "failed" ? `The brief failed: ${data.brief_error || "no answer"}.`
        : agentOn
          ? "Rules only: the agent writes briefs for critical and high events by itself. Brief me again asks it for this one."
          : "Rules only: the facts below are what was found. Turn the agent on with ATTENTION_AGENT=agy for a written brief."));
  const change = data.body ? h("blockquote", { class: "att-quote" }, data.body)
    : (data.old || data.new) ? h("p", { class: "att-text" }, `${data.field || "Change"}: ${data.old || "—"} → ${data.new || "—"}`) : null;
  const taskBox = h("div", { class: "att-card" }, h("h4", {}, "Related task"),
    task ? [h("div", { class: "att-task" }, h("a", { class: "issue", href: `#/task/${task.issue}` }, `#${task.issue}`), " ", task.title || ""),
      task.stages ? rail({ stages: task.stages }) : null,
      attKv([["Stage", task.stage], ["Planner", task.period ? `${task.period}${task.position ? ` #${task.position}` : ""}` : "not in your planner"],
        ["Deadline", task.deadline], ["Release", task.release], ["Release state", task.release_state], ["Followed", task.watched ? "yes (watchlist)" : "no"]])]
      : h("p", { class: "note" }, "No task: this event is about the system or the agent."));
  const code = d.code || {};
  const repoRows = code.coverage ? Object.entries(code.coverage.repos || {}).map(([name, r]) =>
    [name, `${r.on_qa ?? "?"}/${r.total ?? "?"} on QA · ${r.on_prod ?? "?"}/${r.total ?? "?"} on production${r.branches && r.branches.length ? ` · ${r.branches.join(", ")}` : ""}`]) : [];
  const prRows = code.prs ? Object.entries(code.prs).flatMap(([repo, bases]) => Object.entries(bases).map(([base, pr]) =>
    [`${repo} → ${base}`, pr ? `#${pr.number} ${pr.state}` : "no PR"])) : [];
  const codeBox = h("div", { class: "att-card" }, h("h4", {}, "Code, PRs and sources"),
    code.coverage || code.pr_check || code.prs
      ? attKv([["Coverage", code.coverage ? code.coverage.state : null], ...repoRows,
        ["Coverage says", code.coverage && code.coverage.flags.length ? code.coverage.flags.join(" ") : null],
        ["PR check", code.pr_check ? `${code.pr_check.level}: ${code.pr_check.summary}` : null], ...prRows])
      : h("p", { class: "note" }, "The Coverage and PR check reports have nothing on this ticket (yet)."));
  const chain = attSec("Related events, in order", h("ol", { class: "att-chain" }, d.related.map((x) => h("li", {
    class: `${x.id === e.id ? "here" : ""} st-${x.state}`, onclick: () => { ATT.sel = { type: "event", id: x.id }; attDraw(view); },
  }, h("span", { class: "att-mono" }, `${attDay(x.at).slice(5)} ${attTime(x.at)}`), h("span", {}, x.title),
  x.state !== "open" ? h("span", { class: "att-state" }, x.state) : null))));
  const runs = attSec("Agent trace", d.runs.length
    ? h("ol", { class: "att-chain" }, d.runs.map((r) => h("li", { onclick: () => { ATT.sel = { type: "run", id: r.id }; attDraw(view); } },
      h("span", { class: "att-mono" }, attTime(r.at)), h("span", {}, `${r.kind} · ${r.status}${r.error ? ` · ${r.error}` : ""}`))))
    : h("p", { class: "note" }, "No agent run for this event. The cycle that found it is on the timeline as an agent run."),
  attKv([["Source", `${e.source}${data.field ? ` · ${data.field}` : ""}`], ["Seen", `${niceTime(e.detected_at)}${e.count > 1 ? ` · ${e.count} times, last ${niceTime(e.last_at)}` : ""}`],
    ["Pop-ups", e.notify_count ? `${e.notify_count} sent, last ${niceTime(e.notified_at)}` : "none"],
    ["Resolved", e.resolved_reason ? `${e.resolved_reason} (${niceTime(e.resolved_at)})` : null],
    ["Snoozed until", e.snooze_until ? niceTime(e.snooze_until) : null], ["Event id", String(e.id)]]));
  return h("div", { class: "att-detail-body" },
    h("div", { class: "att-dhead" }, h("span", { class: "att-sub" }, `${e.topic} · ${attKind(e.kind)} · ${niceTime(e.at)}${e.by ? ` · ${e.by}` : ""}`),
      h("span", { class: "att-grow" }), h("span", { class: `att-level ${e.level}` }, e.level), e.state !== "open" ? h("span", { class: "att-state" }, e.state) : null),
    h("h3", { class: "att-title" }, e.title),
    stages, change, e.action && e.state === "open" ? h("p", { class: "att-text" }, h("b", {}, "Needs you: "), e.action) : null,
    buttons, agent, h("div", { class: "att-cards" }, taskBox, codeBox), chain, runs);
}

function attRunDetail(view, d) {
  const r = d.run, out = r.output || {};
  const steps = h("table", { class: "att-table" }, h("thead", {}, h("tr", {}, ["Step", "Took", "Input", "Output"].map((t) => h("th", {}, t)))),
    h("tbody", {}, (r.steps || []).map((s) => h("tr", { class: s.error ? "bad" : "" }, h("td", {}, s.name),
      h("td", { class: "att-mono" }, s.took_ms !== undefined ? `${s.took_ms} ms` : ""), h("td", {}, s.input || ""), h("td", {}, s.error || s.output || "")))));
  const answer = out.answer;
  return h("div", { class: "att-detail-body" },
    h("div", { class: "att-dhead" }, h("span", { class: "att-sub" }, `agent run · ${r.kind} · ${niceTime(r.at)}`), h("span", { class: "att-grow" }),
      h("span", { class: `att-level ${r.status === "ok" ? "low" : r.status === "running" ? "normal" : "critical"}` }, r.status)),
    h("h3", { class: "att-title" }, r.kind === "brief" ? `Brief: ${r.summary}` : r.trigger === "Run tab" ? r.summary : `Check: ${r.summary}`),
    attKv([["Trigger", r.trigger], ["Started", niceTime(r.at)], ["Finished", r.finished_at ? niceTime(r.finished_at) : "still running"],
      ["Took", out.seconds !== undefined ? `${out.seconds} s` : null], ["Command", out.command], ["Error", r.error]]),
    attSec("Steps · input and output", steps),
    answer ? attSec("Output", h("p", { class: "att-text" }, answer.summary),
      answer.points && answer.points.length ? h("ul", { class: "att-points" }, answer.points.map((p) => h("li", {}, p))) : null,
      answer.next_step ? h("p", { class: "att-next" }, h("b", {}, "Next step: "), answer.next_step) : null) : null,
    d.event ? attSec("Served event", h("button", { type: "button", class: "btn ghost small", onclick: () => { ATT.sel = { type: "event", id: d.event.id }; attDraw(view); } }, d.event.title)) : null,
    d.events && d.events.length ? attSec("Events this run created", h("ol", { class: "att-chain" }, d.events.map((x) => h("li", {
      onclick: () => { ATT.sel = { type: "event", id: x.id }; attDraw(view); } }, h("span", { class: "att-mono" }, attTime(x.at)), h("span", {}, x.title))))) : null);
}

function attSchedDetail(view, item) {
  if (!item) return h("p", { class: "note" }, "Pick something on the left.");
  const rows = Object.entries(item.detail || {});
  return h("div", { class: "att-detail-body" },
    h("div", { class: "att-dhead" }, h("span", { class: "att-sub" }, `${item.type} · ${niceTime(item.at)} · ${attIn(item.at)}`)),
    h("h3", { class: "att-title" }, item.title),
    item.line ? h("p", { class: "att-text" }, item.line) : null,
    attKv(rows),
    h("div", { class: "att-buttons" },
      ["cycle", "subscribed"].includes(item.key) ? h("button", { type: "button", class: "btn small", onclick: () => attControl(view, "check") }, "Run now") : null,
      item.event_id ? h("a", { class: "btn ghost small", href: `#/attention/e${item.event_id}` }, "Open the event") : null,
      item.issue ? h("a", { class: "btn ghost small", href: `#/task/${item.issue}` }, `Task #${item.issue}`) : null),
    h("p", { class: "note att-small" }, "Run now only reads. Nothing here writes to Timeline."));
}

// ---- Run tab: each check on its own, one click each -------------------------------
function attAllJobs() {
  const own = (ATT.jobs ? ATT.jobs.jobs : []).map((j) => ({ ...j, desk: false }));
  return [...own, ...ATT_DESK_JOBS.map((j) => {
    const then = own.find((o) => o.name === j.then) || {};
    return { ...j, desk: true, last_at: null, ok: null, detail: "", last_run: then.last_run };
  })];
}

function attJobList(view) {
  const list = h("ol", { class: "att-jobs" });
  const row = (j) => {
    const sel = ATT.sel && ATT.sel.type === "job" && ATT.sel.name === j.name;
    const running = ATT.running === j.name;
    const pick = () => { ATT.sel = { type: "job", name: j.name }; attDraw(view); };
    return h("li", { class: `att-job${sel ? " sel" : ""}`, tabindex: "0", onclick: pick, onkeydown: (ev) => { if (ev.key === "Enter") pick(); } },
      h("div", { class: "att-job-main" },
        h("div", { class: "att-l2" }, j.title),
        h("div", { class: "att-l3" }, j.what),
        h("div", { class: "att-l1" }, j.last_at
          ? [h("span", { class: `att-dot ${j.ok ? "ok" : "bad"}`, "aria-hidden": "true" }), `last ${niceTime(j.last_at)} · ${j.detail || ""}`]
          : (j.desk ? "a Desk check; its result shows as the follow-up run" : "not run from here yet"))),
      h("button", { type: "button", class: "btn small", disabled: Boolean(ATT.running), title: `Run ${j.title} now`,
        onclick: (ev) => { ev.stopPropagation(); attRunJob(view, j); } }, running ? "Running…" : "Run"));
  };
  const own = attAllJobs().filter((j) => !j.desk), desk = attAllJobs().filter((j) => j.desk);
  list.append(h("li", { class: "att-day" }, "Attention checks"), ...own.map(row), h("li", { class: "att-day" }, "Desk checks"), ...desk.map(row));
  const notes = [];
  if (ATT.data.stopped) notes.push(h("p", { class: "att-sub" }, "Attention is stopped: only Test pop-up and Agent test run until you resume."));
  if (ATT.jobs && !ATT.jobs.agent_found) notes.push(h("p", { class: "att-sub" }, "agy was not found on PATH: the agent test will fail."));
  return h("section", { class: "att-left", "aria-label": "Checks" },
    h("div", { class: "att-filters" }, h("span", { class: "att-sub" }, "Every check reads only. Each run is recorded and shows on What happened as an agent run.")),
    notes, list);
}

async function attJobDetail(view) {
  const j = attAllJobs().find((x) => x.name === ATT.sel.name);
  if (!j) return h("p", { class: "note" }, "Pick a check on the left.");
  const running = ATT.running === j.name;
  const head = [
    h("div", { class: "att-dhead" }, h("span", { class: "att-sub" }, j.desk ? "Desk check" : "Attention check"), h("span", { class: "att-grow" }),
      j.last_at ? h("span", { class: `att-level ${j.ok ? "low" : "critical"}` }, j.ok ? "last run ok" : "last run failed") : null),
    h("h3", { class: "att-title" }, j.title),
    h("p", { class: "att-text" }, j.what),
    attKv([["Reads", j.reads], ["Can write", j.writes], ["Last run", j.last_at ? `${niceTime(j.last_at)} · ${j.detail || ""}` : null],
      j.desk ? ["Then runs", attAllJobs().find((x) => x.name === j.then)?.title] : null,
      j.name === "agent" && ATT.jobs ? ["Agent briefs", ATT.jobs.agent_on ? "on (ATTENTION_AGENT=agy)" : "off; this test works anyway"] : null,
      j.name === "popup" && ATT.jobs ? ["Pop-ups", ATT.jobs.notify_on ? "on" : "off (ATTENTION_NOTIFY=off)"] : null]),
    h("div", { class: "att-buttons" }, h("button", { type: "button", class: "btn", disabled: Boolean(ATT.running), onclick: () => attRunJob(view, j) },
      running ? "Running…" : "Run now")),
  ];
  let last = null;
  if (j.last_run) {
    try {
      const run = await api(`/api/attention/run/${j.last_run}`);
      last = h("div", { class: "att-lastrun" }, h("h4", {}, j.desk ? `Last follow-up run (${run.run.kind})` : "Last run from here"), attRunDetail(view, run));
    } catch { last = null; }
  }
  return h("div", { class: "att-detail-body" }, head, last || h("p", { class: "note" }, "No run from here yet. Run now records one, with its steps, input and output."));
}

async function attRunJob(view, j) {
  if (ATT.running) return;
  ATT.running = j.name;
  ATT.sel = { type: "job", name: j.name };
  await attDraw(view);
  try {
    if (j.desk) {
      await api(j.path, { method: "POST", headers: { "X-Timeline-Desk": "1" } });
      await attPost(`/api/attention/job/${j.then}`);
    } else {
      const res = await attPost(`/api/attention/job/${j.name}`);
      toast(res.status === "ok" ? `${j.title}: ${res.created.length ? `${res.created.length} new events` : "done"}` : `${j.title} failed: ${res.error}`, res.status !== "ok");
    }
  } catch (error) {
    toast(`${j.title}: ${error.message}`, true);
  } finally {
    ATT.running = null;
    if (view.isConnected) await attLoad(view, false);
  }
}

async function attControl(view, action) {
  try {
    await attPost(`/api/attention/${action}`);
    if (action === "stop") toast("Attention stopped: no checks, pop-ups or agent calls until you resume.");
    if (action === "resume") toast("Attention resumed.");
    await attLoad(view, false);
  } catch (error) {
    toast(error.message, true);
  }
}
