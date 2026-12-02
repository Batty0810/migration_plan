import { createClient } from "https://cdn.jsdelivr.net/npm/@neon/neon-js@0.10.2/supabase/+esm";
import { NEON_AUTH_URL, NEON_DATA_API_URL } from "./config.js";
import { parsePlan, KINDS } from "./plan-parse.js";

const configured = !NEON_AUTH_URL.startsWith("PASTE") && !NEON_DATA_API_URL.startsWith("PASTE");
const sb = configured ? createClient({ auth: { url: NEON_AUTH_URL }, dataApi: { url: NEON_DATA_API_URL } }) : null;

// Vox network change freeze (Read me sheet): no cutovers in this window.
const FREEZE = { from: "2026-12-10", until: "2027-01-11" };
const SOON_DAYS = 14;
const PAGE = 30;

const state = {
  user: null, me: null,                  // me = app_users row
  customers: [], byId: new Map(),
  meetings: [], attendees: [], vms: [], imports: [], users: [],
  shown: PAGE,
  loaded: false,
};
const canEdit = () => ["admin", "editor"].includes(state.me?.role);
const isAdmin = () => state.me?.role === "admin";

// ---------- helpers ----------
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const icon = (name, cls = "ico ico-sm") => `<svg class="${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const pct = (n) => `${Math.round(n * 100)}%`;
/** "Mrs Atreya Christiany" and "atreya christiany" are the same person: ignore titles, case and extra spaces. */
const nameKey = (s) => String(s || "").toLowerCase().replace(/^\s*(mr|mrs|ms|miss|dr|prof)\.?\s+/, "").replace(/\s+/g, " ").trim();
/** Gives up on a database call that hangs (e.g. a stalled sign-in token after the laptop slept) instead of waiting forever. */
const STALL_MSG = "No answer from the server. Your sign-in may have lapsed: reload the page (Ctrl+F5) and try again.";
function withTimeout(promise, ms = 20000) {
  let t;
  return Promise.race([promise, new Promise((_, rej) => (t = setTimeout(() => rej(new Error(STALL_MSG)), ms)))]).finally(() => clearTimeout(t));
}
const plural = (n, one, many = one + "s") => `${n.toLocaleString("en-ZA")} ${n === 1 ? one : many}`;
const fmtN = (n) => Number(n || 0).toLocaleString("en-ZA");
const pad = (n) => String(n).padStart(2, "0");
const isoLocal = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const todayIso = () => isoLocal(new Date());
const parseIso = (s) => new Date(s + "T00:00:00");
const daysBetween = (a, b) => Math.round((parseIso(b) - parseIso(a)) / 86400000);
const fmtDate = (s, opts = {}) => s ? parseIso(s.slice(0, 10)).toLocaleDateString("en-ZA", { day: "numeric", month: "short", ...opts }) : "";
const fmtDateY = (s) => fmtDate(s, { year: "numeric" });
const fmtWhen = (ts) => new Date(ts).toLocaleString("en-ZA", { weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
const fmtTime = (ts) => new Date(ts).toLocaleTimeString("en-ZA", { hour: "2-digit", minute: "2-digit" });
const mondayOf = (iso) => { const d = parseIso(iso); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return isoLocal(d); };
const addDays = (iso, n) => { const d = parseIso(iso); d.setDate(d.getDate() + n); return isoLocal(d); };
const routeText = (from, to) => `${esc(from || "")} ${icon("chevron", "ico ico-sm route-ico")} ${esc(to || "")}`;

function setStatus(msg, isError = false) {
  $("status").textContent = msg || "";
  $("status").classList.toggle("err", isError);
}
let toastTimer;
function toast(msg, isError = false) {
  const t = $("toast");
  t.innerHTML = `${icon(isError ? "alert" : "check")}<span>${esc(msg)}</span>`;
  t.classList.toggle("err", isError);
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 3200);
}

/** Reads every row of a table, 1000 at a time (the Data API caps a single response). */
async function fetchAll(table, cols, mod = (q) => q) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await mod(sb.from(table).select(cols)).order("id").range(from, from + 999);
    if (error) throw new Error(`${table}: ${error.message}`);
    out.push(...data);
    if (data.length < 1000) return out;
  }
}

// ---------- derived customer state ----------
function meetingState(c) {
  const live = c.meetings.filter((m) => m.status !== "cancelled");
  if (live.some((m) => m.status === "held")) return "held";
  if (live.length) return "scheduled";
  return "none";
}
function urgency(c) {
  if (c.state === "held" || !c.notify_by) return null;
  const d = daysBetween(todayIso(), c.notify_by);
  if (d < 0) return "overdue";
  if (d <= SOON_DAYS) return "soon";
  return null;
}
function refreshDerived(c) {
  c.meetings.sort((a, b) => b.meeting_at.localeCompare(a.meeting_at));
  c.state = meetingState(c);
  c.urgency = urgency(c);
}

// ---------- load ----------
async function load() {
  setStatus("Loading the migration plan...");
  try {
    const [customers, migrations, meetings, attendees, vms, imports] = await Promise.all([
      fetchAll("customers", "id,name,accounts,customer_type,comms_contact,reseller,account_manager,account_type,billing_hq", (q) => q.eq("in_plan", true)),
      fetchAll("migrations", "id,customer_id,moves_to,moves_from,migration_path,what_happens,vm_count,data_tb,notify_by,preparation_from,cutover_from,cutover_until,cutover_window,hypercare_until,dr_reprotected_by,things_to_know,plan_status", (q) => q.eq("in_plan", true)),
      fetchAll("meetings", "id,customer_id,attendee,meeting_at,status,notes,created_by,updated_by,updated_at"),
      sb.from("nymbis_attendees").select("*").order("name").then(({ data, error }) => { if (error) throw error; return data; }),
      fetchAll("vms", "id,customer_id,vm_name,moves_to,wave,planned_cutover", (q) => q.eq("in_plan", true)),
      sb.from("plan_imports").select("*").order("imported_at", { ascending: false }).limit(20).then(({ data, error }) => { if (error) throw error; return data; }),
    ]);

    const byId = new Map();
    for (const c of customers) byId.set(c.id, { ...c, migrations: [], meetings: [], vmNames: [] });
    for (const m of migrations) byId.get(m.customer_id)?.migrations.push(m);
    for (const m of meetings) byId.get(m.customer_id)?.meetings.push(m);
    for (const v of vms) byId.get(v.customer_id)?.vmNames.push(v.vm_name);
    for (const c of byId.values()) {
      c.migrations.sort((a, b) => (a.cutover_from || "").localeCompare(b.cutover_from || ""));
      const dates = (k) => c.migrations.map((m) => m[k]).filter(Boolean).sort();
      c.notify_by = dates("notify_by")[0] || null;
      c.first_cutover = dates("cutover_from")[0] || null;
      c.prep_from = dates("preparation_from")[0] || null;
      c.last_cutover = dates("cutover_until").at(-1) || null;
      c.vm_count = c.migrations.reduce((t, m) => t + (m.vm_count || 0), 0);
      c.data_tb = c.migrations.reduce((t, m) => t + Number(m.data_tb || 0), 0);
      c.am = c.account_manager || "(none on file)";
      c.search = [c.name, ...(c.accounts || []), c.comms_contact, c.reseller, c.account_manager, ...c.vmNames].join(" ").toLowerCase();
      refreshDerived(c);
    }

    Object.assign(state, {
      byId, customers: [...byId.values()], meetings, attendees, vms, imports, loaded: true,
    });
    setStatus("");
    fillFilterOptions();
    renderAll();
    $("last-updated").textContent = `Updated ${new Date().toLocaleTimeString("en-ZA", { hour: "2-digit", minute: "2-digit" })}`;
  } catch (e) {
    setStatus(`Could not load data: ${e.message}`, true);
  }
}

function renderAll() {
  renderPlanStamp();
  renderDashboard();
  renderCustomers();
  renderMeetings();
  if (isAdmin()) renderAdmin();
}

function renderPlanStamp() {
  const last = state.imports[0];
  $("plan-stamp").innerHTML = last
    ? `<span>Plan dated</span><strong>${esc(fmtDateY(last.plan_date || last.imported_at))}</strong><span>Loaded ${esc(fmtDateY(last.imported_at))}</span>`
    : `<span>No plan loaded yet</span>`;
  $("side-foot").hidden = false;
}

// ---------- dashboard ----------
function amSummary() {
  const by = new Map();
  for (const c of state.customers) {
    if (!by.has(c.am)) by.set(c.am, { am: c.am, customers: 0, booked: 0, held: 0, overdue: 0, next: null });
    const r = by.get(c.am);
    r.customers++;
    if (c.state !== "none") r.booked++;
    if (c.state === "held") r.held++;
    if (c.urgency === "overdue") r.overdue++;
    if (c.state !== "held" && c.notify_by && c.notify_by >= todayIso() && (!r.next || c.notify_by < r.next)) r.next = c.notify_by;
  }
  return [...by.values()].sort((a, b) => b.customers - a.customers || a.am.localeCompare(b.am));
}

function renderDashboard() {
  const cs = state.customers;
  const n = cs.length;
  const booked = cs.filter((c) => c.state !== "none").length;
  const held = cs.filter((c) => c.state === "held").length;
  const overdue = cs.filter((c) => c.urgency === "overdue").length;
  const soon = cs.filter((c) => c.urgency === "soon").length;
  const migs = cs.reduce((t, c) => t + c.migrations.length, 0);

  const kpi = (label, value, sub, tone = "", ic = "", notify = "") =>
    `<${notify ? `button type="button" data-notify="${notify}"` : "div"} class="kpi ${tone} ${notify ? "kpi-link" : ""}"><div class="kpi-label">${ic ? icon(ic) : ""}${label}</div><div class="kpi-value">${value}</div><div class="kpi-sub">${sub}</div></${notify ? "button" : "div"}>`;
  $("kpis").innerHTML = [
    kpi("Customers", fmtN(n), `${plural(migs, "migration")} · ${plural(state.vms.length, "VM")}`, "is-hero"),
    kpi("Meetings booked", fmtN(booked), `${pct(n ? booked / n : 0)} of customers`, "", "calendar"),
    kpi("Meetings held", fmtN(held), `${pct(n ? held / n : 0)} of customers`, "is-ok", "check"),
    kpi("Notice overdue", fmtN(overdue), "Notify-by date passed, no meeting held", overdue ? "is-danger" : "", "alert", "overdue"),
    kpi(`Notice due in ${SOON_DAYS} days`, fmtN(soon), "No meeting held yet", soon ? "is-warn" : "", "clock", "d14"),
  ].join("");

  const rows = amSummary();
  const tot = rows.reduce((t, r) => ({ customers: t.customers + r.customers, booked: t.booked + r.booked, held: t.held + r.held, overdue: t.overdue + r.overdue }), { customers: 0, booked: 0, held: 0, overdue: 0 });
  $("am-rows").innerHTML = rows.map((r) => `<tr>
      <td><button class="am-link" data-am="${esc(r.am)}">${esc(r.am)}</button></td>
      <td class="num">${fmtN(r.customers)}</td><td class="num">${fmtN(r.booked)}</td><td class="num">${fmtN(r.held)}</td>
      <td class="num">${pct(r.customers ? r.held / r.customers : 0)}</td>
      <td class="num ${r.overdue ? "cell-warn" : ""}">${fmtN(r.overdue)}</td>
      <td class="num">${r.next ? esc(fmtDateY(r.next)) : "-"}</td></tr>`).join("") +
    `<tr class="total"><td>Total</td><td class="num">${fmtN(tot.customers)}</td><td class="num">${fmtN(tot.booked)}</td>
      <td class="num">${fmtN(tot.held)}</td><td class="num">${pct(tot.customers ? tot.held / tot.customers : 0)}</td>
      <td class="num">${fmtN(tot.overdue)}</td><td></td></tr>`;

  renderDeadlineChart();
  renderAmMeetingsChart();
  renderAttendeeChart();
  renderCutoverChart();
}

const legend = (el, series) => ($(el).innerHTML = series.map((s) => `<span><i class="swatch" style="background:${s.color}"></i>${esc(s.label)}</span>`).join(""));

function renderDeadlineChart() {
  const series = [
    { key: "held", label: "Meeting held", color: "var(--c-held)" },
    { key: "scheduled", label: "Booked, not yet held", color: "var(--c-booked)" },
    { key: "none", label: "Not booked", color: "var(--c-rest)" },
  ];
  legend("deadline-legend", series);
  const weeks = new Map();
  for (const c of state.customers) {
    if (!c.notify_by) continue;
    const w = mondayOf(c.notify_by);
    if (!weeks.has(w)) weeks.set(w, { held: 0, scheduled: 0, none: 0 });
    weeks.get(w)[c.state]++;
  }
  const data = weekRange(weeks, { held: 0, scheduled: 0, none: 0 });
  stackedWeeks($("deadline-chart"), data, series, {
    label: "Customers by notice week",
    unit: ["customer", "customers"],
  });
  $("deadline-table").innerHTML = weekTable(data, series, "Notice week");
}

function renderCutoverChart() {
  const tos = [...new Set(state.vms.map((v) => v.moves_to))].sort();
  const color = (to) => (/cape/i.test(to) ? "var(--c-cpt)" : "var(--c-jb1)");
  const series = tos.map((to) => ({ key: to, label: to, color: color(to) }));
  legend("cutover-legend", series);
  const weeks = new Map();
  for (const v of state.vms) {
    if (!v.planned_cutover) continue;
    const w = mondayOf(v.planned_cutover);
    if (!weeks.has(w)) weeks.set(w, Object.fromEntries(tos.map((t) => [t, 0])));
    weeks.get(w)[v.moves_to]++;
  }
  const data = weekRange(weeks, Object.fromEntries(tos.map((t) => [t, 0])));
  stackedWeeks($("cutover-chart"), data, series, { label: "VM cutovers per week", unit: ["VM", "VMs"], freeze: FREEZE });
  const freezeShown = data.length && data[0].week <= FREEZE.until && addDays(data.at(-1).week, 6) >= FREEZE.from;
  $("cutover-note").textContent = `Planned VM cutovers by destination. No cutovers during the Vox network freeze, ${fmtDate(FREEZE.from)} to ${fmtDateY(FREEZE.until)}${freezeShown ? " (shaded)" : ""}.`;
  $("cutover-table").innerHTML = weekTable(data, series, "Week");
}

/** Fills gaps so every week between the first and last appears (and the freeze, if it touches the range). */
function weekRange(map, zero) {
  if (!map.size) return [];
  const keys = [...map.keys()].sort();
  const out = [];
  for (let w = keys[0]; w <= keys.at(-1); w = addDays(w, 7)) out.push({ week: w, ...(map.get(w) || { ...zero }) });
  return out;
}

function weekTable(data, series, first) {
  return `<table class="data"><thead><tr><th>${first}</th>${series.map((s) => `<th class="num">${esc(s.label)}</th>`).join("")}<th class="num">Total</th></tr></thead><tbody>` +
    data.map((d) => `<tr><td>${esc(fmtDateY(d.week))}</td>${series.map((s) => `<td class="num">${fmtN(d[s.key])}</td>`).join("")}<td class="num">${fmtN(series.reduce((t, s) => t + d[s.key], 0))}</td></tr>`).join("") +
    `</tbody></table>`;
}

function niceStep(max, target = 5) {
  const raw = max / target;
  const mag = 10 ** Math.floor(Math.log10(raw || 1));
  return [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) || mag * 10;
}

/** Stacked weekly columns. Segments sit on the baseline in series order with a 2px surface gap; only the top segment is rounded. */
function stackedWeeks(el, data, series, opts) {
  if (!data.length) { el.innerHTML = `<p class="empty-chart">Nothing to show yet.</p>`; return; }
  const W = opts.compact ? 560 : 1000, H = opts.compact ? 250 : 270;
  const L = 40, R = 8, T = 18, B = 30, r = 4, gap = 2;
  const pw = W - L - R, ph = H - T - B;
  const totals = data.map((d) => series.reduce((t, s) => t + d[s.key], 0));
  const step = niceStep(Math.max(...totals, 1));
  const yMax = Math.ceil(Math.max(...totals, 1) / step) * step;
  const band = pw / data.length;
  const bw = Math.max(4, Math.min(30, band * 0.68));
  const x = (i) => L + i * band + (band - bw) / 2;
  const y = (v) => T + ph - (v / yMax) * ph;

  const grid = [], axis = [];
  for (let v = 0; v <= yMax; v += step) {
    grid.push(`<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/>`);
    axis.push(`<text x="${L - 8}" y="${y(v)}" dy=".32em" text-anchor="end">${fmtN(v)}</text>`);
  }
  const every = Math.ceil(data.length / (opts.compact ? 7 : 14));
  const xl = data.map((d, i) => (i % every === 0 ? `<text class="xlab" x="${x(i) + bw / 2}" y="${H - 10}" text-anchor="middle">${esc(fmtDate(d.week))}</text>` : "")).join("");

  // freeze band and today marker
  let freeze = "";
  if (opts.freeze) {
    const i0 = data.findIndex((d) => addDays(d.week, 6) >= opts.freeze.from);
    let i1 = -1;
    data.forEach((d, i) => { if (d.week <= opts.freeze.until) i1 = i; });
    if (i0 >= 0 && i1 >= i0) {
      const fx = L + i0 * band, fw = (i1 - i0 + 1) * band;
      freeze = `<g class="freeze"><rect x="${fx}" y="${T}" width="${fw}" height="${ph}" rx="4"/><text x="${fx + 6}" y="${T + 12}">Network freeze</text></g>`;
    }
  }
  const t = todayIso();
  const ti = data.findIndex((d) => t >= d.week && t <= addDays(d.week, 6));
  const today = ti >= 0 ? `<g class="today"><line x1="${x(ti) + bw / 2}" x2="${x(ti) + bw / 2}" y1="${T - 6}" y2="${T + ph}"/><text x="${x(ti) + bw / 2 + 4}" y="${T - 8}">Today</text></g>` : "";

  const cols = data.map((d, i) => {
    let acc = 0;
    const visible = series.filter((s) => d[s.key] > 0);
    const segs = visible.map((s, k) => {
      const y0 = y(acc), y1 = y(acc + d[s.key]);
      acc += d[s.key];
      const top = k === visible.length - 1;
      const yy = y1, h = Math.max(0, y0 - y1 - (k > 0 ? gap : 0));
      if (h <= 0) return "";
      if (!top || h < r) return `<rect x="${x(i)}" y="${yy}" width="${bw}" height="${h}" fill="${s.color}"/>`;
      return `<path d="M${x(i)},${yy + h} v-${h - r} a${r},${r} 0 0 1 ${r},-${r} h${bw - 2 * r} a${r},${r} 0 0 1 ${r},${r} v${h - r} z" fill="${s.color}"/>`;
    }).join("");
    return `<g class="col" tabindex="0" data-i="${i}"><rect class="hit" x="${L + i * band}" y="${T}" width="${band}" height="${ph}"/>${segs}</g>`;
  }).join("");

  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(opts.label)}">
    <g class="grid">${grid.join("")}</g>${freeze}<g class="axis">${axis.join("")}</g>${xl}${cols}${today}</svg>`;

  el.querySelectorAll(".col").forEach((g) => {
    const d = data[+g.dataset.i];
    bindTooltip(g, () => {
      const total = series.reduce((tt, s) => tt + d[s.key], 0);
      return `<strong>Week of ${esc(fmtDateY(d.week))}</strong>` +
        series.map((s) => `<div class="t-row"><i class="swatch" style="background:${s.color}"></i>${esc(s.label)}<b>${fmtN(d[s.key])}</b></div>`).join("") +
        `<div class="t-row">Total<b>${plural(total, ...opts.unit)}</b></div>`;
    });
  });
}

const MEETING_SERIES = [
  { key: "held", label: "Held", color: "var(--c-held)" },
  { key: "scheduled", label: "Booked, not yet held", color: "var(--c-booked)" },
];

/** Meetings (not cancelled) per account manager, counted against the customer's account manager in the plan. */
function renderAmMeetingsChart() {
  legend("ammeet-legend", MEETING_SERIES);
  const by = new Map();
  for (const c of state.customers) {
    if (!by.has(c.am)) by.set(c.am, { name: c.am, held: 0, scheduled: 0, customers: 0 });
    const r = by.get(c.am);
    r.customers++;
    for (const m of c.meetings) if (m.status === "held" || m.status === "scheduled") r[m.status]++;
  }
  const rows = [...by.values()].map((r) => ({ ...r, total: r.held + r.scheduled }))
    .filter((r) => r.total || r.name !== "(none on file)")
    .sort((a, b) => b.total - a.total || b.customers - a.customers || a.name.localeCompare(b.name));
  hbars($("ammeet-chart"), rows, MEETING_SERIES, "Meetings per account manager", (d) => `${plural(d.customers, "customer")}`, "am");
  $("ammeet-table").innerHTML = `<table class="data"><thead><tr><th>Account manager</th><th class="num">Held</th><th class="num">Booked, not yet held</th><th class="num">Total</th><th class="num">Customers</th></tr></thead><tbody>` +
    rows.map((r) => `<tr><td>${esc(r.name)}</td><td class="num">${fmtN(r.held)}</td><td class="num">${fmtN(r.scheduled)}</td><td class="num">${fmtN(r.total)}</td><td class="num">${fmtN(r.customers)}</td></tr>`).join("") + `</tbody></table>`;
}

function renderAttendeeChart() {
  legend("attendee-legend", MEETING_SERIES);
  const rows = state.attendees.map((a) => {
    const list = state.meetings.filter((m) => m.attendee === a.name && m.status !== "cancelled");
    return { name: a.name, held: list.filter((m) => m.status === "held").length, scheduled: list.filter((m) => m.status === "scheduled").length };
  }).map((r) => ({ ...r, total: r.held + r.scheduled }))
    .filter((r) => r.total || state.attendees.find((a) => a.name === r.name)?.active)
    .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
  hbars($("attendee-chart"), rows, MEETING_SERIES, "Meetings per Nymbis attendee");
}

/** Horizontal stacked bars (held, then booked) with a total at the end. linkAm: clicking a row opens that AM's customers. */
function hbars(el, rows, series, ariaLabel, extra = null, linkAm = "") {
  if (!rows.some((r) => r.total)) { el.innerHTML = `<p class="empty-chart">No meetings booked yet.</p>`; return; }
  const W = 560, labelW = 170, valW = 44, rowH = 32, barH = 14, top = 6, axisH = 22, gap = 2, r = 4;
  const pw = W - labelW - valW;
  const H = top + rows.length * rowH + axisH;
  const max = Math.max(...rows.map((d) => d.total));
  const step = niceStep(max, 4), xMax = Math.ceil(max / step) * step;
  const x = (v) => labelW + (v / xMax) * pw;
  const ticks = [];
  for (let v = 0; v <= xMax; v += step) ticks.push(v);
  const seg = (color, yy, a, b, round) => {
    if (b <= a) return "";
    const x0 = x(a) + (a > 0 ? gap : 0), w = x(b) - x0;
    if (w <= 0) return "";
    if (!round || w < r) return `<rect x="${x0}" y="${yy}" width="${w}" height="${barH}" fill="${color}"/>`;
    return `<path d="M${x0},${yy} h${w - r} a${r},${r} 0 0 1 ${r},${r} v${barH - 2 * r} a${r},${r} 0 0 1 -${r},${r} h-${w - r} z" fill="${color}"/>`;
  };
  const short = (s) => (s.length > 22 ? `${s.slice(0, 21)}...` : s);
  const bars = rows.map((d, i) => {
    const yy = top + i * rowH + (rowH - barH) / 2;
    return `<g class="col ${linkAm ? "is-link" : ""}" tabindex="0" data-i="${i}"><rect class="hit" x="0" y="${top + i * rowH}" width="${W}" height="${rowH}"/>
      <text class="cat" x="${labelW - 10}" y="${yy + barH / 2}" dy=".35em" text-anchor="end">${esc(short(d.name))}</text>
      ${seg(series[0].color, yy, 0, d.held, d.scheduled === 0)}${seg(series[1].color, yy, d.held, d.total, true)}
      <text class="val" x="${x(d.total) + 6}" y="${yy + barH / 2}" dy=".35em">${d.total}</text></g>`;
  }).join("");
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(ariaLabel)}">
    <g class="grid">${ticks.map((v) => `<line x1="${x(v)}" x2="${x(v)}" y1="${top}" y2="${H - axisH}"/>`).join("")}</g>
    <g class="axis">${ticks.map((v) => `<text x="${x(v)}" y="${H - 6}" text-anchor="middle">${v}</text>`).join("")}</g>${bars}</svg>`;
  el.querySelectorAll(".col").forEach((g) => {
    const d = rows[+g.dataset.i];
    bindTooltip(g, () => `<strong>${esc(d.name)}</strong>` + series.map((s) => `<div class="t-row"><i class="swatch" style="background:${s.color}"></i>${s.label}<b>${d[s.key]}</b></div>`).join("")
      + (extra ? `<div class="t-row">${esc(extra(d))}</div>` : ""));
    if (linkAm) {
      const open = () => document.querySelector(`#am-rows .am-link[data-am="${CSS.escape(d.name)}"]`)?.click();
      g.addEventListener("click", open);
      g.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(); } });
    }
  });
}

function bindTooltip(el, html) {
  const tip = $("tooltip");
  const show = (ev) => {
    tip.innerHTML = html();
    tip.hidden = false;
    const p = ev.type === "focus" ? el.getBoundingClientRect() : { left: ev.clientX, top: ev.clientY };
    tip.style.left = `${Math.min(p.left + 14, window.innerWidth - 310)}px`;
    tip.style.top = `${p.top + 16}px`;
  };
  el.addEventListener("mousemove", show);
  el.addEventListener("focus", show);
  el.addEventListener("mouseleave", () => (tip.hidden = true));
  el.addEventListener("blur", () => (tip.hidden = true));
}

// ---------- customers ----------
function fillFilterOptions() {
  const opts = (vals) => vals.map((v) => `<option value="${esc(v)}">${esc(v)}</option>`).join("");
  const ams = [...new Set(state.customers.map((c) => c.am))].sort();
  const tos = [...new Set(state.customers.flatMap((c) => c.migrations.map((m) => m.moves_to)))].sort();
  const types = [...new Set(state.customers.map((c) => c.customer_type).filter(Boolean))].sort();
  const set = (id, first, values) => { const v = $(id).value; $(id).innerHTML = `<option value="">${first}</option>` + opts(values); $(id).value = v; };
  set("f-am", "All account managers", ams);
  set("f-to", "All destinations", tos);
  set("f-type", "All customer types", types);
  set("m-am", "All account managers", ams);
  set("m-attendee", "All Nymbis attendees", state.attendees.map((a) => a.name));
  $("f-mine").hidden = !state.me?.plan_name;
  fillNotifyOptions();
  $("plan-names").innerHTML = opts([...new Set(state.customers.flatMap((c) => [c.account_manager, c.comms_contact]).filter(Boolean))].sort());
}

// "Notify by" choices: overdue, next 14 / 30 days, then each week that has customers (with counts).
function fillNotifyOptions() {
  const t = todayIso();
  const open = state.customers.filter((c) => c.notify_by && c.state !== "held");
  const count = (fn) => open.filter(fn).length;
  const weeks = new Map();
  for (const c of state.customers) if (c.notify_by) {
    const w = mondayOf(c.notify_by);
    weeks.set(w, (weeks.get(w) || 0) + 1);
  }
  const quick = [
    ["overdue", `Overdue, no meeting held (${count((c) => c.notify_by < t)})`],
    ["d14", `Next 14 days (${count((c) => c.notify_by >= t && c.notify_by <= addDays(t, 14))})`],
    ["d30", `Next 30 days (${count((c) => c.notify_by >= t && c.notify_by <= addDays(t, 30))})`],
  ];
  const v = $("f-notify").value;
  $("f-notify").innerHTML = `<option value="">Any date</option>` +
    quick.map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join("") +
    `<optgroup label="Week starting">` +
    [...weeks].sort(([a], [b]) => a.localeCompare(b)).map(([w, n]) => `<option value="w:${w}">${esc(fmtDateY(w))} (${n})</option>`).join("") +
    `</optgroup>`;
  $("f-notify").value = v;
}

function notifyMatch(c, sel, from, until) {
  if (!sel && !from && !until) return true;
  const d = c.notify_by;
  if (!d) return false;
  if (from && d < from) return false;
  if (until && d > until) return false;
  const t = todayIso();
  if (sel === "overdue") return d < t && c.state !== "held";
  if (sel === "d14") return d >= t && d <= addDays(t, 14);
  if (sel === "d30") return d >= t && d <= addDays(t, 30);
  if (sel.startsWith("w:")) return d >= sel.slice(2) && d <= addDays(sel.slice(2), 6);
  return true;
}

function filtered() {
  const q = $("f-search").value.trim().toLowerCase();
  const am = $("f-am").value, ms = $("f-meeting").value, to = $("f-to").value, type = $("f-type").value;
  const nsel = $("f-notify").value, from = $("f-from").value, until = $("f-until").value, sort = $("f-sort").value;
  const mine = $("f-mine").getAttribute("aria-pressed") === "true" && nameKey(state.me?.plan_name);
  const key = { notify: "notify_by", cutover: "first_cutover" }[sort];
  return state.customers.filter((c) =>
    (!q || c.search.includes(q)) &&
    (!am || c.am === am) &&
    (!ms || c.state === ms) &&
    notifyMatch(c, nsel, from, until) &&
    (!to || c.migrations.some((m) => m.moves_to === to)) &&
    (!type || c.customer_type === type) &&
    (!mine || nameKey(c.account_manager) === mine || nameKey(c.comms_contact) === mine)
  ).sort((a, b) => key
    // customers whose meeting is already held drop to the bottom, so the list reads "who to meet next"
    ? (a.state === "held") - (b.state === "held") || (a[key] || "9").localeCompare(b[key] || "9") || a.name.localeCompare(b.name)
    : a.name.localeCompare(b.name));
}

function relDays(iso) {
  const d = daysBetween(todayIso(), iso);
  if (d === 0) return "today";
  if (d === 1) return "tomorrow";
  if (d === -1) return "yesterday";
  return d > 0 ? `in ${d} days` : `${-d} days ago`;
}

function keyDates(c) {
  const notifyTone = c.urgency === "overdue" ? "danger" : c.urgency === "soon" ? "warn" : c.state === "held" ? "ok" : "";
  const notifySub = !c.notify_by ? "" : c.state === "held" ? "Meeting held" : c.urgency === "overdue" ? `${-daysBetween(todayIso(), c.notify_by)} days overdue` : relDays(c.notify_by);
  const cut = !c.first_cutover ? "-" : c.first_cutover === c.last_cutover ? fmtDateY(c.first_cutover) : `${fmtDate(c.first_cutover)} – ${fmtDateY(c.last_cutover)}`;
  const tile = (label, value, sub, tone = "", ic = "") => `<div class="kd ${tone}">
      <span class="kd-label">${ic ? icon(ic) : ""}${label}</span><span class="kd-date">${esc(value)}</span>${sub ? `<span class="kd-sub">${esc(sub)}</span>` : ""}</div>`;
  return `<div class="key-dates">
    ${tile("Notify customer by", c.notify_by ? fmtDateY(c.notify_by) : "-", notifySub, notifyTone, c.state === "held" ? "check" : c.urgency === "overdue" ? "alert" : "clock")}
    ${tile("Technical prep from", c.prep_from ? fmtDateY(c.prep_from) : "-", c.prep_from ? `${relDays(c.prep_from)} · technical team` : "", "internal")}
    ${tile("Cutover", cut, c.first_cutover ? relDays(c.first_cutover) : "")}
  </div>`;
}

function stateBadge(c) {
  if (c.state === "held") return `<span class="badge ok">${icon("check")}Meeting held</span>`;
  if (c.state === "scheduled") {
    const next = c.meetings.find((m) => m.status === "scheduled");
    return `<span class="badge info">${icon("calendar")}Booked ${next ? esc(fmtDate(next.meeting_at.slice(0, 10))) : ""}</span>`;
  }
  return `<span class="badge neutral"><span class="status-dot"></span>Not booked</span>`;
}
function custCard(c) {
  const meta = [
    c.accounts?.length ? `Account ${c.accounts.map(esc).join(", ")}` : "",
    esc(c.customer_type),
    c.account_manager ? `AM ${esc(c.account_manager)}` : "No account manager on file",
    c.comms_contact && c.comms_contact !== c.account_manager ? `Contact ${esc(c.comms_contact)}` : "",
    c.reseller ? `Reseller ${esc(c.reseller)}` : "",
  ].filter(Boolean).join(" · ");

  const multi = c.migrations.length > 1;
  const dests = c.migrations.map((m) => {
    const know = (m.things_to_know || "").split(/;\s*/).filter(Boolean);
    const kv = [
      ...(multi ? [
        ["Notify by", fmtDateY(m.notify_by)],
        ["Technical prep", fmtDateY(m.preparation_from)],
        ["Cutover", m.cutover_from === m.cutover_until ? fmtDateY(m.cutover_from) : `${fmtDate(m.cutover_from)} – ${fmtDateY(m.cutover_until)}`],
      ] : []),
      ["Window", m.cutover_window],
      ["Hypercare until", fmtDateY(m.hypercare_until)],
      ["DR re-protected", fmtDateY(m.dr_reprotected_by)],
      ["Size", `${plural(m.vm_count || 0, "VM")} · ${Number(m.data_tb || 0).toLocaleString("en-ZA")} TB`],
    ].filter(([, v]) => v);
    return `<div class="dest">
      <div class="dest-title">${routeText(m.moves_from, m.moves_to)}</div>
      <div class="muted">${esc(m.what_happens)}</div>
      <dl class="kv">${kv.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join("")}</dl>
      ${know.length ? `<div class="know">Things to know<ul>${know.map((k) => `<li>${esc(k)}</li>`).join("")}</ul></div>` : ""}
    </div>`;
  }).join("");

  return `<article class="cust" data-id="${c.id}">
    <div class="cust-head">
      <div><div class="cust-name">${esc(c.name)}</div><div class="cust-meta">${meta}</div></div>
      <div class="cust-badges">${stateBadge(c)}</div>
    </div>
    ${keyDates(c)}
    <div class="dest-grid">${dests}</div>
    <details class="more" data-plan><summary>${icon("chevron")}VMs and migration steps</summary><div class="plan-body"><p class="muted">Loading...</p></div></details>
    <div class="meetings">${meetingsBlock(c)}</div>
  </article>`;
}

function meetingsBlock(c) {
  const rows = c.meetings.map((m) => {
    const badge = m.status === "held" ? `<span class="badge ok">${icon("check")}Held</span>`
      : m.status === "cancelled" ? `<span class="badge neutral">Cancelled</span>`
      : `<span class="badge info">${icon("calendar")}Booked</span>`;
    return `<div class="meeting-row" data-mid="${m.id}">
      <span class="meeting-when">${esc(fmtWhen(m.meeting_at))}</span>
      <span>with ${esc(m.attendee)}</span>${badge}
      ${canEdit() ? `<button class="link-btn" data-act="edit-meeting" data-mid="${m.id}">Edit</button>` : ""}
      <span class="meeting-by">${m.updated_by ? `Updated by ${esc(m.updated_by)}` : ""}</span>
      ${m.notes ? `<div class="meeting-notes">${esc(m.notes)}</div>` : ""}
    </div>`;
  }).join("");
  const add = canEdit() ? `<div><button class="btn btn-outline btn-sm" data-act="new-meeting">${icon("plus")}${c.meetings.length ? "Book a follow-up" : "Book a meeting"}</button></div>` : "";
  return (rows || `<p class="muted">No meeting yet.</p>`) + add;
}

function meetingForm(c, m) {
  const active = state.attendees.filter((a) => a.active || a.name === m?.attendee);
  const d = m ? new Date(m.meeting_at) : null;
  const date = d ? isoLocal(d) : "";
  const time = d ? `${pad(d.getHours())}:${pad(d.getMinutes())}` : "10:00";
  const st = m?.status || "scheduled";
  return `<form class="meeting-form" data-mid="${m?.id || ""}">
    <label>Nymbis attendee<select name="attendee" required>
      <option value="">Choose...</option>${active.map((a) => `<option ${a.name === m?.attendee ? "selected" : ""}>${esc(a.name)}</option>`).join("")}
    </select></label>
    <label>Date<input type="date" name="date" required value="${date}"></label>
    <label>Time<input type="time" name="time" required value="${time}" step="900"></label>
    <label>Status<select name="status">
      ${[["scheduled", "Booked"], ["held", "Held"], ["cancelled", "Cancelled"]].map(([v, l]) => `<option value="${v}" ${v === st ? "selected" : ""}>${l}</option>`).join("")}
    </select></label>
    <label class="wide">Notes from the meeting (required once held)<textarea name="notes" placeholder="What was agreed, questions raised, follow-ups for the technical team">${esc(m?.notes || "")}</textarea></label>
    <p class="form-err"></p>
    <div class="actions">
      ${m ? `<button type="button" class="btn btn-danger btn-sm" data-act="delete-meeting">Delete</button>` : ""}
      <button type="button" class="btn btn-ghost btn-sm" data-act="cancel-form">Cancel</button>
      <button type="submit" class="btn btn-primary btn-sm">Save</button>
    </div>
  </form>`;
}

function renderCustomers() {
  const list = filtered();
  const shown = list.slice(0, state.shown);
  $("f-count").textContent = `${plural(list.length, "customer")}${list.length > shown.length ? `, showing ${shown.length}` : ""}`;
  $("customer-list").innerHTML = shown.length ? shown.map(custCard).join("") : `<p class="empty-chart">No customers match these filters.</p>`;
  $("more-btn").hidden = list.length <= shown.length;
  $("readonly-note").hidden = canEdit();
}

function rerenderCard(c) {
  const el = document.querySelector(`.cust[data-id="${c.id}"]`);
  if (!el) return;
  const open = el.querySelector("details[data-plan]")?.open;
  el.outerHTML = custCard(c);
  if (open) {
    const d = document.querySelector(`.cust[data-id="${c.id}"] details[data-plan]`);
    d.open = true;
    loadPlan(c, d);
  }
}

async function loadPlan(c, details) {
  const body = details.querySelector(".plan-body");
  if (body.dataset.loaded) return;
  const ids = c.migrations.map((m) => m.id);
  const [vmsRes, stepsRes] = await Promise.all([
    sb.from("vms").select("vm_name,moves_to,wave,planned_cutover,cutover_window,vcpu,ram_gb,disk_gb,os").eq("customer_id", c.id).eq("in_plan", true).order("planned_cutover"),
    sb.from("migration_steps").select("migration_id,step_no,step,customer_part,who,date_from,date_until").in("migration_id", ids).eq("in_plan", true),
  ]);
  if (vmsRes.error || stepsRes.error) {
    body.innerHTML = `<p class="error">Could not load: ${esc((vmsRes.error || stepsRes.error).message)}</p>`;
    return;
  }
  const num = (s) => parseFloat(s) || 0;
  const vmTable = `<div class="sub-h">VMs</div><div class="table-wrap"><table class="data"><thead><tr>
      <th>VM</th><th>To</th><th>Wave</th><th>Cutover</th><th>Window</th><th class="num">vCPU</th><th class="num">RAM GB</th><th class="num">Disk GB</th><th>OS</th></tr></thead><tbody>
      ${vmsRes.data.map((v) => `<tr><td>${esc(v.vm_name)}</td><td>${esc(v.moves_to)}</td><td>${esc(v.wave)}</td><td>${esc(fmtDateY(v.planned_cutover))}</td>
        <td>${esc(v.cutover_window)}</td><td class="num">${fmtN(v.vcpu)}</td><td class="num">${fmtN(v.ram_gb)}</td><td class="num">${fmtN(v.disk_gb)}</td><td>${esc(v.os)}</td></tr>`).join("")}
    </tbody></table></div>`;
  const steps = c.migrations.map((m) => {
    const rows = stepsRes.data.filter((s) => s.migration_id === m.id).sort((a, b) => num(a.step_no) - num(b.step_no) || a.step_no.localeCompare(b.step_no));
    return `<div class="sub-h">Steps: ${esc(m.moves_to)}</div><div class="table-wrap"><table class="data"><thead><tr>
      <th class="num">No.</th><th>Step</th><th>Customer's part</th><th>Who</th><th>When</th></tr></thead><tbody>
      ${rows.map((s) => `<tr><td class="num">${esc(s.step_no)}</td><td>${esc(s.step)}</td><td>${esc(s.customer_part)}</td><td>${esc(s.who)}</td>
        <td class="num">${s.date_from === s.date_until ? esc(fmtDateY(s.date_from)) : `${esc(fmtDate(s.date_from))} – ${esc(fmtDateY(s.date_until))}`}</td></tr>`).join("")}
    </tbody></table></div>`;
  }).join("");
  body.innerHTML = vmTable + steps;
  body.dataset.loaded = "1";
}

// customer list interactions (event delegation)
$("customer-list").addEventListener("toggle", (ev) => {
  const d = ev.target;
  if (d.matches?.("details[data-plan]") && d.open) loadPlan(state.byId.get(+d.closest(".cust").dataset.id), d);
}, true);

$("customer-list").addEventListener("click", async (ev) => {
  const btn = ev.target.closest("[data-act]");
  if (!btn) return;
  const card = btn.closest(".cust");
  const c = state.byId.get(+card.dataset.id);
  const box = card.querySelector(".meetings");
  const act = btn.dataset.act;
  if (act === "new-meeting") {
    box.insertAdjacentHTML("beforeend", meetingForm(c, null));
    btn.parentElement.remove();
  } else if (act === "edit-meeting") {
    const m = c.meetings.find((x) => x.id === +btn.dataset.mid);
    btn.closest(".meeting-row").outerHTML = meetingForm(c, m);
  } else if (act === "cancel-form") {
    box.innerHTML = meetingsBlock(c);
  } else if (act === "delete-meeting") {
    const id = +btn.closest("form").dataset.mid;
    if (!confirm("Delete this meeting? Its notes will be lost.")) return;
    let error;
    try { ({ error } = await withTimeout(sb.from("meetings").delete().eq("id", id))); } catch (e) { error = e; }
    if (error) return toast(`Could not delete: ${error.message}`, true);
    c.meetings = c.meetings.filter((m) => m.id !== id);
    state.meetings = state.meetings.filter((m) => m.id !== id);
    afterMeetingChange(c, "Meeting deleted");
  }
});

$("customer-list").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const form = ev.target;
  const c = state.byId.get(+form.closest(".cust").dataset.id);
  const f = Object.fromEntries(new FormData(form));
  const err = form.querySelector(".form-err");
  if (f.status === "held" && !f.notes.trim()) { err.textContent = "Add notes from the meeting before marking it held."; return; }
  const row = {
    customer_id: c.id, attendee: f.attendee, status: f.status, notes: f.notes.trim() || null,
    meeting_at: new Date(`${f.date}T${f.time}`).toISOString(),
  };
  const id = +form.dataset.mid || null;
  const btn = form.querySelector("[type=submit]");
  btn.disabled = true;
  btn.textContent = "Saving...";
  err.textContent = "";
  let data, error;
  try {
    const q = id ? sb.from("meetings").update(row).eq("id", id) : sb.from("meetings").insert(row);
    ({ data, error } = await withTimeout(q.select("id,customer_id,attendee,meeting_at,status,notes,created_by,updated_by,updated_at").single()));
  } catch (e) {
    error = e;
  }
  if (error || !data) {
    err.textContent = `Could not save: ${error?.message || "the meeting wasn't returned. Reload the page and check whether it saved."}`;
    btn.disabled = false;
    btn.textContent = "Save";
    return;
  }
  c.meetings = c.meetings.filter((m) => m.id !== data.id).concat(data);
  state.meetings = state.meetings.filter((m) => m.id !== data.id).concat(data);
  afterMeetingChange(c, id ? "Meeting updated" : "Meeting booked");
});

function afterMeetingChange(c, msg) {
  refreshDerived(c);
  rerenderCard(c);
  renderDashboard();
  renderMeetings();
  toast(msg);
}

["f-search", "f-am", "f-meeting", "f-notify", "f-from", "f-until", "f-sort", "f-to", "f-type"].forEach((id) =>
  $(id).addEventListener(id === "f-search" ? "input" : "change", () => { state.shown = PAGE; renderCustomers(); }));
$("f-mine").addEventListener("click", () => {
  const on = $("f-mine").getAttribute("aria-pressed") !== "true";
  $("f-mine").setAttribute("aria-pressed", String(on));
  state.shown = PAGE;
  renderCustomers();
});
$("f-clear").addEventListener("click", () => {
  ["f-search", "f-am", "f-meeting", "f-notify", "f-from", "f-until", "f-to", "f-type"].forEach((id) => ($(id).value = ""));
  $("f-sort").value = "notify";
  $("f-mine").setAttribute("aria-pressed", "false");
  state.shown = PAGE;
  renderCustomers();
});
$("more-btn").addEventListener("click", () => { state.shown += PAGE; renderCustomers(); });
$("kpis").addEventListener("click", (ev) => {
  const b = ev.target.closest("[data-notify]");
  if (!b) return;
  $("f-clear").click();
  $("f-notify").value = b.dataset.notify;
  renderCustomers();
  showView("customers");
});
$("am-rows").addEventListener("click", (ev) => {
  const b = ev.target.closest("[data-am]");
  if (!b) return;
  $("f-clear").click();
  $("f-am").value = b.dataset.am;
  renderCustomers();
  showView("customers");
});

// ---------- meeting calendar ----------
function renderMeetings() {
  const range = $("m-range").value, att = $("m-attendee").value, am = $("m-am").value;
  const now = new Date().toISOString();
  const list = state.meetings
    .filter((m) => (range === "all") || (range === "upcoming" ? m.meeting_at >= now.slice(0, 10) : m.meeting_at < now))
    .filter((m) => !att || m.attendee === att)
    .filter((m) => !am || state.byId.get(m.customer_id)?.am === am)
    .sort((a, b) => range === "past" ? b.meeting_at.localeCompare(a.meeting_at) : a.meeting_at.localeCompare(b.meeting_at));
  if (!list.length) { $("meeting-list").innerHTML = `<p class="empty-chart">No meetings here yet.</p>`; return; }
  const days = new Map();
  for (const m of list) {
    const k = isoLocal(new Date(m.meeting_at));
    if (!days.has(k)) days.set(k, []);
    days.get(k).push(m);
  }
  const t = todayIso();
  $("meeting-list").innerHTML = [...days].map(([day, ms]) => `<div class="day-group">
      <h3 class="day-head ${day === t ? "today" : ""}">${day === t ? "Today · " : ""}${esc(parseIso(day).toLocaleDateString("en-ZA", { weekday: "long", day: "numeric", month: "long", year: "numeric" }))}</h3>
      ${ms.map((m) => {
        const c = state.byId.get(m.customer_id);
        const badge = m.status === "held" ? `<span class="badge ok">${icon("check")}Held</span>` : m.status === "cancelled" ? `<span class="badge neutral">Cancelled</span>` : `<span class="badge info">Booked</span>`;
        return `<div class="cal-item"><span class="cal-time">${esc(fmtTime(m.meeting_at))}</span>
          <div><button class="am-link" data-cust="${esc(c?.name || "")}">${esc(c?.name || "Customer no longer in plan")}</button>
          <div class="cal-sub">with ${esc(m.attendee)} · AM ${esc(c?.am || "")}</div></div>${badge}</div>`;
      }).join("")}</div>`).join("");
}
["m-range", "m-attendee", "m-am"].forEach((id) => $(id).addEventListener("change", renderMeetings));
$("meeting-list").addEventListener("click", (ev) => {
  const b = ev.target.closest("[data-cust]");
  if (!b) return;
  $("f-clear").click();
  $("f-search").value = b.dataset.cust;
  renderCustomers();
  showView("customers");
});

// ---------- admin ----------
// Sign-ins are Neon Auth (Better Auth) users. The admin plugin's endpoints need the caller's Neon Auth
// role to be 'admin', which db/migrations/003_signins.sql keeps in step with app_users.
const authAdmin = () => sb.auth?._betterAuth?.admin;
const adminErr = (e) => /forbidden|not allowed|unauthori[sz]ed|permission/i.test(`${e?.message} ${e?.code} ${e?.status}`)
  ? "Your admin rights are not active in Neon Auth yet. Sign out and sign in again, then retry."
  : e?.message || "Something went wrong.";

function genPassword() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(15));
  const p = [...bytes].map((b) => chars[b % chars.length]).join("");
  return `${p.slice(0, 5)}-${p.slice(5, 10)}-${p.slice(10)}`;
}

async function renderAdmin() {
  const [{ data: users, error }, signins] = await Promise.all([
    sb.from("app_users").select("*").order("email"),
    sb.rpc("admin_signins").then(({ data, error: e }) => (e ? [] : data || [])),
  ]);
  if (error) return toast(`Could not load users: ${error.message}`, true);
  const byEmail = new Map(signins.map((x) => [x.email, x]));
  state.users = users.map((u) => ({ ...u, signin: byEmail.get(u.email) || null }));
  $("user-rows").innerHTML = state.users.map((u) => {
    const si = u.signin;
    const status = !si ? `<span class="badge neutral"><span class="status-dot"></span>No sign-in</span>`
      : si.banned ? `<span class="badge danger">${icon("alert")}Blocked</span>`
      : !si.email_verified ? `<span class="badge warn">${icon("clock")}Email not confirmed</span>`
      : `<span class="badge ok">${icon("check")}${si.last_seen ? `Last sign-in ${esc(fmtDate(si.last_seen.slice(0, 10)))}` : "Not used yet"}</span>`;
    const self = u.email === state.me.email;
    return `<tr data-email="${esc(u.email)}">
      <td>${esc(u.email)}</td><td>${esc(u.display_name)}</td>
      <td><select data-field="role" ${self ? 'disabled title="You can\'t change your own role"' : ""}>${["admin", "editor", "viewer"].map((r) => `<option ${r === u.role ? "selected" : ""}>${r}</option>`).join("")}</select></td>
      <td><input data-field="plan_name" list="plan-names" value="${esc(u.plan_name)}" placeholder="-"></td>
      <td>${status}</td>
      <td><div class="row-actions">
        ${si && !si.email_verified ? `<button class="link-btn" data-act="confirm-email">Confirm email</button>` : ""}
        ${si ? `<button class="link-btn" data-act="reset-pw">Reset password</button>` : `<button class="link-btn" data-act="create-signin">Create sign-in</button>`}
        ${self ? "" : `<button class="link-btn" data-act="remove-user">Remove</button>`}
      </div></td></tr>`;
  }).join("");
  $("attendee-admin").innerHTML = state.attendees.map((a) => `<span class="person-chip ${a.active ? "" : "inactive"}">${esc(a.name)}
      <button class="icon-btn" data-attendee="${esc(a.name)}" title="${a.active ? "Remove from the list" : "Add back to the list"}" aria-label="${a.active ? "Deactivate" : "Reactivate"} ${esc(a.name)}">${icon(a.active ? "x" : "plus")}</button></span>`).join("");
  $("import-rows").innerHTML = `<table class="data"><thead><tr><th>Loaded</th><th>Plan date</th><th>File</th><th>By</th><th class="num">Customers</th><th class="num">VMs</th><th class="num">No longer in plan</th></tr></thead><tbody>` +
    state.imports.map((i) => `<tr><td>${esc(fmtWhen(i.imported_at))}</td><td>${esc(fmtDateY(i.plan_date))}</td><td>${esc(i.source_file)}</td><td>${esc(i.imported_by)}</td>
      <td class="num">${fmtN(i.counts.customers)}</td><td class="num">${fmtN(i.counts.vms)}</td><td class="num">${fmtN(i.counts.customers_no_longer_in_plan)}</td></tr>`).join("") + `</tbody></table>`;
}

// ---------- import a new migration plan (admin) ----------
// The workbook is read in the browser, its rows are uploaded in chunks to a staging table,
// then one database call applies the whole plan (all or nothing). Same rules as `npm run import`.
let pendingImport = null;

/** SheetJS sheet -> rows of plain values; date cells become YYYY-MM-DD (from the Excel serial, so no time-zone shift). */
function sheetGrid(wb, name) {
  const ws = wb.Sheets[name];
  if (!ws) return null;
  if (!ws["!ref"]) return [];
  const date1904 = !!wb.Workbook?.WBProps?.date1904;
  const r = XLSX.utils.decode_range(ws["!ref"]);
  const grid = [];
  for (let y = r.s.r; y <= r.e.r; y++) {
    const row = [];
    for (let x = r.s.c; x <= r.e.c; x++) {
      const c = ws[XLSX.utils.encode_cell({ r: y, c: x })];
      let v = c ? c.v : null;
      if (c?.t === "e") v = null;
      else if (c?.t === "d") v = new Date(c.v).toISOString().slice(0, 10);
      else if (c?.t === "n" && c.z && XLSX.SSF.is_date(c.z)) {
        const days = Math.floor(c.v) + (date1904 ? 1462 : 0);
        v = new Date(Date.UTC(1899, 11, 30) + days * 86400000).toISOString().slice(0, 10);
      }
      row.push(v);
    }
    grid.push(row);
  }
  return grid;
}

function importProgress(msg, isError = false) {
  $("import-progress").textContent = msg || "";
  $("import-progress").classList.toggle("err", isError);
}
function closeImport() {
  pendingImport = null;
  $("import-panel").hidden = true;
  $("import-file").value = "";
  importProgress("");
}

$("import-btn").addEventListener("click", () => $("import-file").click());
$("import-cancel").addEventListener("click", closeImport);

$("import-file").addEventListener("change", async () => {
  const file = $("import-file").files[0];
  if (!file) return;
  if (!window.XLSX) return toast("The Excel library is still loading, try again in a moment.", true);
  pendingImport = null;
  $("import-panel").hidden = false;
  $("import-summary").innerHTML = "";
  $("import-actions").hidden = true;
  importProgress(`Reading ${file.name}...`);
  try {
    const wb = XLSX.read(await file.arrayBuffer(), { type: "array", cellDates: false, cellNF: true });
    const plan = parsePlan((name) => sheetGrid(wb, name));
    const d = plan.data;
    const current = new Set(state.customers.map((c) => c.name));
    const incoming = new Set(d.customers.map((c) => c.name));
    const added = [...incoming].filter((n) => !current.has(n));
    const dropped = [...current].filter((n) => !incoming.has(n));
    const list = (names) => esc(names.slice(0, 8).join(", ")) + (names.length > 8 ? ` and ${fmtN(names.length - 8)} more` : "");
    $("import-summary").innerHTML = `
      <h3>${esc(file.name)}</h3>
      <p class="muted">${plan.planDate ? `Plan dated ${esc(fmtDateY(plan.planDate))}. ` : ""}Check the numbers, then select Import. Meetings, notes and test results are kept.</p>
      <div class="import-facts">
        <div><span>Customers</span><strong>${fmtN(d.customers.length)}</strong></div>
        <div><span>Migrations</span><strong>${fmtN(d.migrations.length)}</strong></div>
        <div><span>VMs</span><strong>${fmtN(d.vms.length)}</strong></div>
        <div><span>New customers</span><strong>${fmtN(added.length)}</strong></div>
        <div><span>No longer in plan</span><strong>${fmtN(dropped.length)}</strong></div>
      </div>
      ${added.length ? `<p class="import-names"><b>New:</b> ${list(added)}</p>` : ""}
      ${dropped.length ? `<p class="import-names"><b>No longer in plan:</b> ${list(dropped)}. Their meetings are kept.</p>` : ""}`;
    pendingImport = { file: file.name, plan };
    importProgress("");
    $("import-go").disabled = false;
  } catch (e) {
    importProgress(`This file can't be imported: ${e.message}`, true);
    $("import-go").disabled = true;
  }
  $("import-actions").hidden = false;
});

$("import-go").addEventListener("click", async () => {
  if (!pendingImport) return;
  const { file, plan } = pendingImport;
  const batch = crypto.randomUUID();
  const chunks = [];
  for (const kind of KINDS) {
    const rows = plan.data[kind];
    for (let i = 0, seq = 0; i < rows.length; i += 2000, seq++) chunks.push({ kind, seq, rows: rows.slice(i, i + 2000) });
  }
  for (const id of ["import-go", "import-cancel", "import-btn"]) $(id).disabled = true;
  try {
    let done = 0;
    importProgress("Uploading... 0%");
    const queue = [...chunks];
    const worker = async () => {
      for (let c; (c = queue.shift()); ) {
        const { error } = await sb.rpc("import_plan_stage", { p_batch: batch, p_kind: c.kind, p_seq: c.seq, p_rows: c.rows });
        if (error) throw new Error(error.message);
        importProgress(`Uploading... ${Math.round((++done / chunks.length) * 100)}%`);
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    importProgress("Applying the plan...");
    const { data: counts, error } = await sb.rpc("import_plan_finish", { p_batch: batch, p_source_file: file, p_plan_date: plan.planDate });
    if (error) throw new Error(/timeout|canceling statement/i.test(error.message)
      ? "The database took too long. Try again, or use npm run import on your PC."
      : error.message);
    closeImport();
    toast(`Plan imported: ${fmtN(counts.customers)} customers, ${fmtN(counts.vms)} VMs`);
    await load();
  } catch (e) {
    sb.rpc("import_plan_discard", { p_batch: batch }).then(() => {}, () => {});
    importProgress(`Import failed, nothing was changed. ${e.message}`, true);
  } finally {
    $("import-go").disabled = !pendingImport;
    $("import-cancel").disabled = false;
    $("import-btn").disabled = false;
  }
});

/** Creates the Neon Auth sign-in for a person on the access list. Returns an error message, or null when it worked. */
async function createSignin(u, password) {
  const admin = authAdmin();
  if (!admin) return "Sign-in management isn't available in this browser session.";
  const { error } = await admin.createUser({ email: u.email, password, name: u.display_name || u.email, role: u.role === "admin" ? "admin" : "user", data: { emailVerified: true } });
  if (error && !/already exists|already registered|USER_ALREADY_EXISTS/i.test(`${error.message} ${error.code}`)) return adminErr(error);
  return null;
}

$("user-rows").addEventListener("change", async (ev) => {
  const field = ev.target.dataset.field;
  if (!field) return;
  const email = ev.target.closest("tr").dataset.email;
  const { error } = await sb.from("app_users").update({ [field]: ev.target.value.trim() || null }).eq("email", email);
  toast(error ? `Could not save: ${error.message}` : "Saved", !!error);
});

// Temporary-password dialog, shared by "Create sign-in" and "Reset password".
let signinTarget = null;
function openSignin(u, mode) {
  signinTarget = { u, mode };
  $("signin-title").textContent = mode === "create" ? "Create sign-in" : "Reset password";
  $("signin-text").textContent = mode === "create"
    ? `${u.email} will sign in with this temporary password. Send it to them and ask them to change it with the key icon after signing in.`
    : `Set a new temporary password for ${u.email}. They are signed out everywhere else.`;
  $("signin-password").value = genPassword();
  $("signin-msg").textContent = "";
  $("signin-save").disabled = false;
  $("signin-dialog").showModal();
}
$("signin-gen").addEventListener("click", () => ($("signin-password").value = genPassword()));
$("signin-cancel").addEventListener("click", () => $("signin-dialog").close());
$("signin-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const { u, mode } = signinTarget;
  const password = $("signin-password").value;
  $("signin-save").disabled = true;
  let msg = null;
  if (mode === "create") {
    msg = await createSignin(u, password);
  } else {
    const { error } = await authAdmin().setUserPassword({ userId: u.signin.user_id, newPassword: password });
    if (error) msg = adminErr(error);
    else await authAdmin().revokeUserSessions?.({ userId: u.signin.user_id });
  }
  if (msg) { $("signin-msg").textContent = msg; $("signin-save").disabled = false; return; }
  try { await navigator.clipboard.writeText(password); } catch { /* clipboard blocked */ }
  $("signin-dialog").close();
  toast(mode === "create" ? `Sign-in created for ${u.email}. Password copied.` : `Password reset for ${u.email}. Password copied.`);
  renderAdmin();
});

$("user-rows").addEventListener("click", async (ev) => {
  const act = ev.target.dataset.act;
  if (!act) return;
  const u = state.users.find((x) => x.email === ev.target.closest("tr").dataset.email);
  if (act === "create-signin") return openSignin(u, "create");
  if (act === "confirm-email") {
    if (!confirm(`Confirm ${u.email} without the emailed code? Only do this if you know this person set up the account.`)) return;
    const { error } = await sb.rpc("admin_confirm_email", { target: u.email });
    if (error) return toast(`Could not confirm: ${error.message}`, true);
    toast(`${u.email} confirmed. They can sign in now.`);
    return renderAdmin();
  }
  if (act === "reset-pw") return openSignin(u, "reset");
  if (act === "remove-user") {
    if (!confirm(`Remove ${u.email}? They lose access to the dashboard${u.signin ? " and their sign-in is deleted" : ""}. Meetings they recorded are kept.`)) return;
    if (u.signin) {
      const { error } = await authAdmin().removeUser({ userId: u.signin.user_id });
      if (error) return toast(`Could not delete the sign-in: ${adminErr(error)}`, true);
    }
    const { error } = await sb.from("app_users").delete().eq("email", u.email);
    if (error) return toast(`Could not remove: ${error.message}`, true);
    toast(`${u.email} removed`);
    renderAdmin();
  }
});

$("gen-pw").addEventListener("click", () => ($("user-form").elements.password.value = genPassword()));
$("user-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const form = ev.target;
  const f = Object.fromEntries(new FormData(form));
  const row = { email: f.email.trim().toLowerCase(), display_name: f.display_name.trim() || null, role: f.role, plan_name: f.plan_name.trim() || null };
  const { error } = await sb.from("app_users").insert(row);
  if (error) return toast(`Could not add: ${/duplicate|unique/i.test(error.message) ? "that email is already on the list" : error.message}`, true);
  const msg = await createSignin(row, f.password);
  if (msg) {
    toast(`${row.email} was added, but the sign-in could not be created: ${msg}`, true);
  } else {
    try { await navigator.clipboard.writeText(f.password); } catch { /* clipboard blocked */ }
    toast(`${row.email} added. Temporary password copied.`);
  }
  form.reset();
  renderAdmin();
});
$("attendee-admin").addEventListener("click", async (ev) => {
  const b = ev.target.closest("[data-attendee]");
  if (!b) return;
  const a = state.attendees.find((x) => x.name === b.dataset.attendee);
  const { error } = await sb.from("nymbis_attendees").update({ active: !a.active }).eq("name", a.name);
  if (error) return toast(`Could not update: ${error.message}`, true);
  a.active = !a.active;
  fillFilterOptions();
  renderAdmin();
});
$("attendee-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const f = Object.fromEntries(new FormData(ev.target));
  const row = { name: f.name.trim(), email: f.email.trim() || null, active: true };
  const { error } = await sb.from("nymbis_attendees").insert(row);
  if (error) return toast(`Could not add: ${error.message}`, true);
  state.attendees.push(row);
  state.attendees.sort((a, b) => a.name.localeCompare(b.name));
  ev.target.reset();
  fillFilterOptions();
  renderAdmin();
  toast(`${row.name} added`);
});

// ---------- export ----------
$("export-btn").addEventListener("click", () => {
  if (!window.XLSX) return toast("The Excel library is still loading, try again in a moment.", true);
  const customers = [];
  for (const c of state.customers) {
    const last = c.meetings.find((m) => m.status !== "cancelled");
    for (const m of c.migrations) {
      customers.push({
        Customer: c.name, Account: (c.accounts || []).join(", "), "Customer type": c.customer_type,
        "Account manager": c.account_manager, "Comms contact": c.comms_contact, Reseller: c.reseller,
        "Moves from": m.moves_from, "Moves to": m.moves_to, VMs: m.vm_count, "Data (TB)": Number(m.data_tb || 0),
        "Notify customer by": m.notify_by, "Cutover from": m.cutover_from, "Cutover until": m.cutover_until, "Cutover window": m.cutover_window,
        Meeting: { none: "Not booked", scheduled: "Booked", held: "Held" }[c.state],
        "Meeting date": last ? fmtWhen(last.meeting_at) : "", "Nymbis attendee": last?.attendee || "", "Meeting notes": last?.notes || "",
        "Notice overdue": c.urgency === "overdue" ? "Yes" : "",
      });
    }
  }
  const meetings = state.meetings.map((m) => {
    const c = state.byId.get(m.customer_id);
    return { Customer: c?.name, "Account manager": c?.account_manager, When: fmtWhen(m.meeting_at), "Nymbis attendee": m.attendee,
      Status: m.status, Notes: m.notes, "Booked by": m.created_by, "Last updated by": m.updated_by };
  });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(customers), "Customers");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(meetings), "Meetings");
  XLSX.writeFile(wb, `Phoenix migration meetings ${todayIso()}.xlsx`);
});

// ---------- views ----------
const TITLES = { dashboard: "Dashboard", customers: "Customers & meetings", meetings: "Meeting calendar", admin: "Admin" };
function showView(v) {
  document.querySelectorAll(".view").forEach((s) => (s.hidden = s.id !== `view-${v}`));
  document.querySelectorAll(".nav-item").forEach((b) => {
    b.classList.toggle("active", b.dataset.view === v);
    b.toggleAttribute("aria-current", b.dataset.view === v);
  });
  $("view-title").textContent = TITLES[v];
  $("sidebar").classList.remove("open");
  if (v === "admin") renderAdmin();
  if (location.hash !== `#${v}`) history.replaceState(null, "", `#${v}`);
  window.scrollTo({ top: 0 });
}
document.querySelectorAll(".nav-item").forEach((b) => b.addEventListener("click", () => showView(b.dataset.view)));
window.addEventListener("hashchange", () => {
  const v = location.hash.slice(1);
  if (state.me && TITLES[v] && (v !== "admin" || isAdmin())) showView(v);
});
$("menu-btn").addEventListener("click", () => $("sidebar").classList.toggle("open"));

$("refresh-btn").addEventListener("click", async () => {
  $("refresh-btn").disabled = true;
  await load();
  $("refresh-btn").disabled = false;
});

// ---------- auth ----------
// Neon Auth (Better Auth). Anyone can create an account, so access needs two things:
// a confirmed email (6-digit code from Neon Auth) and that email on the access list (app_users).
const ba = () => sb.auth?._betterAuth;
const msgOf = (e, fallback) => e?.message || fallback;
const codeOf = (v) => String(v || "").replace(/\D/g, "").slice(-6);
const netMsg = (e) => `Couldn't reach the sign-in service (${e?.message || "network error"}). Check your connection, or try another browser, then try again.`;

function setGate(mode, title, text) {
  $("gate-title").textContent = title;
  $("gate-text").textContent = text;
  $("gate-signin").hidden = mode !== "signed-out";
  $("verify-form").hidden = mode !== "verify";
  $("gate-signout").hidden = !["verify", "no-access"].includes(mode);
  $("gate-diag").textContent = "";
  $("gate").hidden = false;
  document.querySelectorAll(".view").forEach((s) => (s.hidden = true));
  document.querySelector(".side-nav").hidden = true;
  ["refresh-btn", "export-btn"].forEach((id) => ($(id).hidden = true));
}

/** Re-reads the session from Neon Auth (bypassing caches) and routes the user. */
async function refreshSession() {
  const { data } = await sb.auth.getSession({ forceFetch: true });
  await onSession(data?.session, true);
}

async function onSession(session, force = false) {
  const user = session?.user || null;
  if (!force && user && state.user && user.email === state.user.email && state.loaded) return;
  state.user = user;
  state.loaded = false;
  $("user-menu").hidden = !user;
  $("user-email").textContent = user?.email || "";
  if (!user) return setGate("signed-out", "Sign in to continue", "This dashboard is only available to approved Nymbis users.");

  // Confirmed email? (Better Auth's own session has emailVerified.)
  if (state.justVerified !== user.email) {
    const full = await ba()?.getSession?.({ query: { disableCookieCache: true } });
    const verified = full?.data?.user?.emailVerified ?? !!(user.email_confirmed_at || user.confirmed_at);
    if (!verified) return showVerify(user.email);
  }

  const { data: me, error } = await sb.from("app_users").select("*").eq("email", user.email.toLowerCase()).maybeSingle();
  if (error || !me) {
    setGate("no-access", "No access yet", `You are signed in as ${user.email}, but this email has not been given access. Ask the dashboard admin to add you.`);
    // Diagnostic line for the admin: what the database saw for this request.
    const who = await sb.rpc("whoami");
    $("gate-diag").textContent = `Details: ${error ? `${error.code || ""} ${error.message}` : "no access entry"} · ${who.error ? `whoami failed: ${who.error.message}` : JSON.stringify(who.data)}`;
    console.warn("access check", { error, who });
    return;
  }
  state.me = me;
  if (me.role === "admin") {
    const { data: claimed } = await sb.rpc("claim_auth_admin");
    if (claimed) await ba()?.getSession?.({ query: { disableCookieCache: true } });
  }
  $("gate").hidden = true;
  document.querySelector(".side-nav").hidden = false;
  document.querySelector('[data-view="admin"]').hidden = !isAdmin();
  $("refresh-btn").hidden = false;
  $("export-btn").hidden = !isAdmin();
  let v = location.hash.slice(1);
  if (!TITLES[v] || (v === "admin" && !isAdmin())) v = "dashboard";
  showView(v);
  await load();
  if (me.plan_name && !state.mineDefaulted) {
    state.mineDefaulted = true;
    $("f-mine").setAttribute("aria-pressed", "true");
    renderCustomers();
  }
}

// --- confirm email ---
let verifyEmail = null;
async function sendVerifyCode(email) {
  try {
    const { error } = await ba().emailOtp.sendVerificationOtp({ email, type: "email-verification" });
    $("verify-msg").textContent = error ? msgOf(error, "Could not send the code.") : "";
    return !error;
  } catch (e) {
    $("verify-msg").textContent = netMsg(e);
    return false;
  }
}
async function showVerify(email) {
  setGate("verify", "Confirm your email", `We sent a 6-digit code to ${email}. Enter it below. It can take a minute to arrive; check junk mail too.`);
  $("verify-code").value = "";
  if (verifyEmail !== email) {
    verifyEmail = email;
    await sendVerifyCode(email);
  }
  $("verify-code").focus();
}
$("verify-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const otp = codeOf($("verify-code").value);
  if (otp.length !== 6) { $("verify-msg").textContent = "Enter the 6-digit code from the email."; return; }
  const btn = $("verify-submit");
  btn.disabled = true;
  btn.textContent = "Checking...";
  $("verify-msg").textContent = "";
  try {
    const { error } = await ba().emailOtp.verifyEmail({ email: verifyEmail, otp });
    if (error) {
      $("verify-msg").textContent = /attempt|expired|invalid/i.test(`${error.message} ${error.code}`)
        ? "That code didn't work or has expired. Select Send a new code and use the newest email."
        : msgOf(error, "That code didn't work. Check it, or send a new one.");
      return;
    }
    toast("Email confirmed");
    state.justVerified = verifyEmail;
    await refreshSession();
  } catch (e) {
    $("verify-msg").textContent = netMsg(e);
  } finally {
    btn.disabled = false;
    btn.textContent = "Confirm";
  }
});
$("verify-resend").addEventListener("click", async () => {
  if (await sendVerifyCode(verifyEmail)) toast("New code sent");
});
$("gate-signout").addEventListener("click", () => $("signout-btn").click());

// --- sign in ---
function openLogin() {
  $("login-error").textContent = "";
  $("login-dialog").showModal();
  $("login-email").focus();
}
$("gate-btn").addEventListener("click", openLogin);
$("login-cancel").addEventListener("click", () => $("login-dialog").close());
$("login-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  $("login-error").textContent = "";
  const { data, error } = await sb.auth.signInWithPassword({ email: $("login-email").value.trim().toLowerCase(), password: $("login-password").value });
  if (error) { $("login-error").textContent = "Sign-in failed. Check your email and password, or use Forgot password."; return; }
  $("login-dialog").close();
  $("login-password").value = "";
  onSession(data.session, true);
});
$("signout-btn").addEventListener("click", async () => {
  await sb.auth.signOut();
  state.user = null; state.me = null; state.loaded = false; verifyEmail = null;
  onSession(null);
});

// --- set up an account (first time) ---
$("setup-btn").addEventListener("click", () => {
  $("setup-form").reset();
  $("setup-msg").textContent = "";
  $("setup-dialog").showModal();
});
$("setup-cancel").addEventListener("click", () => $("setup-dialog").close());
$("setup-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const f = Object.fromEntries(new FormData(ev.target));
  if (f.password !== f.confirm) { $("setup-msg").textContent = "The passwords do not match."; return; }
  const email = f.email.trim().toLowerCase();
  const { error } = await ba().signUp.email({ email, password: f.password, name: f.name.trim() });
  if (error) {
    $("setup-msg").textContent = /exist/i.test(`${error.message} ${error.code}`)
      ? "There is already an account for this email. Sign in, or use Forgot password."
      : msgOf(error, "Could not create the account.");
    return;
  }
  $("setup-dialog").close();
  // Sign-up signs in straight away; the email still has to be confirmed before any data shows.
  const { data } = await sb.auth.signInWithPassword({ email, password: f.password });
  if (data?.session) await onSession(data.session, true);
  else await refreshSession();
});

// --- forgot password (code by email) ---
let resetEmail = null;
$("forgot-btn").addEventListener("click", () => {
  $("login-dialog").close();
  $("reset-form").reset();
  $("reset-msg").textContent = "";
  $("reset-step2").hidden = true;
  $("reset-send").hidden = false;
  $("reset-email").value = $("login-email").value;
  $("reset-dialog").showModal();
});
$("reset-cancel").addEventListener("click", () => $("reset-dialog").close());
$("reset-send").addEventListener("click", async () => {
  resetEmail = $("reset-email").value.trim().toLowerCase();
  if (!resetEmail) { $("reset-msg").textContent = "Enter your email."; return; }
  const api = ba().emailOtp;
  const { error } = api.requestPasswordReset
    ? await api.requestPasswordReset({ email: resetEmail })
    : await api.sendVerificationOtp({ email: resetEmail, type: "forget-password" });
  if (error) { $("reset-msg").textContent = msgOf(error, "Could not send the code."); return; }
  $("reset-msg").textContent = "";
  $("reset-step2").hidden = false;
  $("reset-send").hidden = true;
  $("reset-code").focus();
});
$("reset-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  if ($("reset-step2").hidden) return $("reset-send").click();
  const password = $("reset-new").value;
  if (password !== $("reset-confirm").value) { $("reset-msg").textContent = "The passwords do not match."; return; }
  const { error } = await ba().emailOtp.resetPassword({ email: resetEmail, otp: codeOf($("reset-code").value), password });
  if (error) { $("reset-msg").textContent = msgOf(error, "That code didn't work. Check it, or send a new one."); return; }
  $("reset-dialog").close();
  toast("Password changed");
  const { data } = await sb.auth.signInWithPassword({ email: resetEmail, password });
  if (data?.session) await onSession(data.session, true);
});

// --- change password (signed in) ---
$("pw-btn").addEventListener("click", () => {
  $("pw-msg").textContent = "";
  $("pw-form").reset();
  $("pw-username").value = state.user?.email || "";
  $("pw-dialog").showModal();
});
$("pw-cancel").addEventListener("click", () => $("pw-dialog").close());
$("pw-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const cur = $("pw-current").value, nw = $("pw-new").value;
  if (nw !== $("pw-confirm").value) { $("pw-msg").textContent = "The new passwords do not match."; return; }
  const res = await ba().changePassword({ currentPassword: cur, newPassword: nw, revokeOtherSessions: true });
  if (res?.error) { $("pw-msg").textContent = msgOf(res.error, "Could not change the password."); return; }
  $("pw-dialog").close();
  toast("Password changed");
});

// ---------- light / dark view ----------
function applyThemeLabel() {
  const light = document.documentElement.dataset.theme === "light";
  const label = light ? "Switch to dark view" : "Switch to light view";
  $("theme-btn").setAttribute("aria-label", label);
  $("theme-btn").title = label;
}
$("theme-btn").addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem("theme", next); } catch { /* storage unavailable */ }
  applyThemeLabel();
});
applyThemeLabel();

// ---------- start ----------
if (!configured) {
  setGate("not-configured", "Not connected yet", "Add the Neon Auth URL and Data API URL to web/config.js to connect this dashboard to the database.");
} else {
  sb.auth.onAuthStateChange((_event, session) => onSession(session));
  sb.auth.getSession().then(({ data }) => onSession(data?.session));
}
