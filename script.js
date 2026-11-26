"use strict";
document.documentElement.classList.add("js");

const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);
const pad = (n) => String(n).padStart(2, "0");
const DAY_MS = 86400000;
const CIRC = 2 * Math.PI * 100;

const MILESTONES = [
  { d: 1, label: "1 day", c: "#d98a1b" }, { d: 3, label: "3 days", c: "#e0653b" },
  { d: 7, label: "1 week", c: "#c94f6d" }, { d: 14, label: "2 weeks", c: "#8e5bb5" },
  { d: 30, label: "1 month", c: "#2f7fb8" }, { d: 60, label: "2 months", c: "#25796f" },
  { d: 90, label: "3 months", c: "#4f8f3a" }, { d: 180, label: "6 months", c: "#1d5c58" },
  { d: 365, label: "1 year", c: "#a8690d" }, { d: 730, label: "2 years", c: "#14423f" },
];
const MOODS = [["Struggling", "#d6523f"], ["Low", "#ee9b4d"], ["Okay", "#f2cf5b"], ["Good", "#8bc06c"], ["Strong", "#2f8f83"]];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const CHECK_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';

let currentUser = null;
let tracker = null;
let checkins = [];
let trackerLoaded = false;
let editing = false;
let cache = {};
let timers = [];

/* ---------- Basics ---------- */
async function api(path, { method = "GET", body } = {}) {
  const res = await fetch("/api/" + path, {
    method,
    headers: { "Content-Type": "application/json", "X-Requested-With": "NewDawn" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) {
    const err = new Error((data && data.detail) || "Something went wrong. Please try again.");
    err.status = res.status;
    if (res.status === 401 && !path.startsWith("auth/") && currentUser) sessionEnded();
    throw err;
  }
  return data;
}

function track(event_type, detail) {
  api("traffic", { method: "POST", body: { event_type, detail } }).catch(() => {});
}

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

const iso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = () => iso(new Date());
const parseISO = (s) => { const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d); };
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const startOfToday = () => { const t = new Date(); t.setHours(0, 0, 0, 0); return t; };
const fmtKES = (n) => "KES " + Math.round(n).toLocaleString("en-KE");

function fmtDate(value) {
  if (!value) return "";
  const d = /^\d{4}-\d{2}-\d{2}$/.test(value) ? parseISO(value) : new Date(value.replace(" ", "T") + "Z");
  return isNaN(d) ? value : d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

function fmtTime(value) {
  const m = /^(\d{2}):(\d{2})/.exec(value || "");
  if (!m) return value || "";
  const h = Number(m[1]);
  return `${h % 12 || 12}:${m[2]} ${h < 12 ? "AM" : "PM"}`;
}

const safeImage = (url) => (/^(https?:\/\/|data:image\/)/i.test(url || "") ? url : "");

/* ---------- Login gate ---------- */
function applyAuthState() {
  const loggedIn = Boolean(currentUser);
  $("#nav-toggle").hidden = !loggedIn;
  $("#menu").hidden = !loggedIn;
  $("#main-nav-links").hidden = !loggedIn;
  $("#user-session-bar").hidden = !loggedIn;
  $("#footer-nav-links").hidden = !loggedIn;
  $("#auth-gate").hidden = loggedIn;
  $("#member-content").hidden = !loggedIn;

  timers.forEach(clearInterval);
  timers = [];

  if (!loggedIn) {
    $("#menu").classList.remove("open");
    $("#nav-toggle").setAttribute("aria-expanded", "false");
    $("#user-greeting").textContent = "";
    tracker = null; checkins = []; trackerLoaded = false; editing = false; cache = {};
    return;
  }

  $("#user-greeting").textContent = `Signed in: ${currentUser.name}`;
  showPage((location.hash || "#home").replace(/^#/, ""), false);
  loadPublicData();
  loadTracker();
  timers.push(setInterval(tick, 1000));
  timers.push(setInterval(() => { if (!document.hidden) loadPublicData(); }, 30000));
}

function sessionEnded() {
  currentUser = null;
  applyAuthState();
  const r = $("#login-form .result");
  if (r) r.textContent = "Your session ended. Please log in again.";
}

/* ---------- Pages ---------- */
function showPage(pageName, record = true) {
  if (!currentUser) return;
  const views = $$("[data-view]");
  let matched = false;
  views.forEach((v) => { const on = v.dataset.view === pageName; v.hidden = !on; if (on) matched = true; });
  if (!matched) { pageName = "home"; views.forEach((v) => { v.hidden = v.dataset.view !== "home"; }); }

  $$("[data-page]").forEach((link) => {
    if (link.dataset.page === pageName) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  });
  $("#menu").classList.remove("open");
  $("#nav-toggle").setAttribute("aria-expanded", "false");
  window.scrollTo(0, 0);

  if (record) {
    track("interaction", `Opened ${pageName} page`);
    loadPublicData();
    if (pageName === "tracking") loadTracker();
  }
  tick();
}

function navigate(page) {
  history.replaceState(null, "", "#" + page);
  showPage(page, true);
}

function setupNavigation() {
  $("#nav-toggle").addEventListener("click", () => {
    if (!currentUser) return;
    const open = $("#menu").classList.toggle("open");
    $("#nav-toggle").setAttribute("aria-expanded", String(open));
  });

  document.addEventListener("click", (e) => {
    const scroller = e.target.closest("[data-scroll]");
    if (scroller) {
      e.preventDefault();
      const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
      $("#" + scroller.dataset.scroll)?.scrollIntoView({ behavior: calm ? "auto" : "smooth" });
      return;
    }
    const link = e.target.closest("[data-page]");
    if (link) { e.preventDefault(); if (currentUser) navigate(link.dataset.page); }
  });

  window.addEventListener("hashchange", () => {
    if (currentUser) showPage((location.hash || "#home").replace(/^#/, ""), true);
  });
  document.addEventListener("visibilitychange", () => { if (!document.hidden && currentUser) loadPublicData(); });

  $("#user-logout-btn").addEventListener("click", async () => {
    try { await api("auth/logout", { method: "POST" }); } catch {}
    currentUser = null;
    history.replaceState(null, "", location.pathname);
    applyAuthState();
  });
}

/* ---------- Sun dial, clock and milestones ---------- */
function computeState() {
  if (!tracker) return null;
  const elapsed = Math.max(0, Date.now() - parseISO(tracker.start_date).getTime());
  const daysF = elapsed / DAY_MS;
  const days = Math.floor(daysF);
  const rem = elapsed % DAY_MS;
  let prev = 0, next = null;
  for (const m of MILESTONES) { if (daysF >= m.d) prev = m.d; else { next = m; break; } }
  return {
    days, daysF, next, prev,
    h: Math.floor(rem / 3600000), m: Math.floor((rem % 3600000) / 60000), s: Math.floor((rem % 60000) / 1000),
    progress: next ? (daysF - prev) / (next.d - prev) : 1,
    totalHours: Math.floor(elapsed / 3600000),
  };
}

function dialSVG(uid) {
  let ticks = "";
  for (let i = 0; i < 60; i++) {
    const a = (i * 6 * Math.PI) / 180, long = i % 5 === 0, r1 = long ? 112 : 117, r2 = 126;
    ticks += `<line x1="${(140 + r1 * Math.sin(a)).toFixed(1)}" y1="${(140 - r1 * Math.cos(a)).toFixed(1)}" x2="${(140 + r2 * Math.sin(a)).toFixed(1)}" y2="${(140 - r2 * Math.cos(a)).toFixed(1)}"/>`;
  }
  return `<svg class="dial" viewBox="0 0 280 280" role="img" aria-label="Progress toward your next milestone">
    <defs><linearGradient id="g-${uid}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ffd37a"/><stop offset="1" stop-color="#ff7e5f"/></linearGradient></defs>
    <g class="dial-ticks">${ticks}</g>
    <circle class="dial-track" cx="140" cy="140" r="100"/>
    <circle class="dial-arc" cx="140" cy="140" r="100" stroke="url(#g-${uid})" stroke-dasharray="${CIRC}" stroke-dashoffset="${CIRC}" transform="rotate(-90 140 140)"/>
    <circle class="dial-sun" cx="140" cy="40" r="11"/>
    <text class="dial-num" x="140" y="152">0</text>
    <text class="dial-label" x="140" y="180">days clean</text>
  </svg>`;
}

function updateDial(svg, st) {
  const p = st ? st.progress : 0;
  const ang = p * 2 * Math.PI - Math.PI / 2;
  svg.querySelector(".dial-arc").setAttribute("stroke-dashoffset", String(CIRC * (1 - p)));
  const sun = svg.querySelector(".dial-sun");
  sun.setAttribute("cx", (140 + 100 * Math.cos(ang)).toFixed(1));
  sun.setAttribute("cy", (140 + 100 * Math.sin(ang)).toFixed(1));
  const days = st ? st.days : 0;
  svg.querySelector(".dial-num").textContent = String(days);
  svg.querySelector(".dial-label").textContent = days === 1 ? "day clean" : "days clean";
}

function nextText(st) {
  if (!st) return "";
  if (!st.next) return "You have passed every milestone. Keep going, one day at a time.";
  const left = Math.max(1, Math.ceil(st.next.d - st.daysF));
  return `${left} more ${left === 1 ? "day" : "days"} to reach ${st.next.label}.`;
}

function tick() {
  const st = computeState();
  $$("svg.dial").forEach((svg) => updateDial(svg, st));
  if (!st) return;
  const html = `${st.days}<small>d</small>${pad(st.h)}<small>h</small>${pad(st.m)}<small>m</small>${pad(st.s)}<small>s</small>`;
  $$("[data-live-clock]").forEach((n) => { n.innerHTML = html; });
  const sub = $("#dial-sub");
  if (sub && sub.textContent !== nextText(st)) sub.textContent = nextText(st);
}

function streakDays() {
  const have = new Set(checkins.map((c) => c.checkin_date));
  let d = startOfToday();
  if (!have.has(iso(d))) d = addDays(d, -1);
  let n = 0;
  while (have.has(iso(d))) { n++; d = addDays(d, -1); }
  return n;
}

function tileHTML(color, big, label) {
  return `<div class="tile" style="--c:${color}"><b>${big}</b><span>${label}</span></div>`;
}

function renderStats(st) {
  const cost = Number(tracker.daily_cost) || 0;
  $("#stat-tiles").innerHTML =
    tileHTML("#d98a1b", st.days.toLocaleString(), st.days === 1 ? "day clean" : "days clean") +
    tileHTML("#25796f", st.totalHours.toLocaleString(), "hours reclaimed") +
    tileHTML("#c94f6d", cost > 0 ? fmtKES(st.days * cost) : "Not set", cost > 0 ? "saved so far" : "Add your daily spend to see savings") +
    tileHTML("#2f7fb8", String(streakDays()), "day check-in streak");
}

function renderRoad(st) {
  const road = $("#milestone-road");
  road.replaceChildren(...MILESTONES.map((m) => {
    const done = st.daysF >= m.d, isNext = st.next === m;
    const li = el("li", "", done ? "done" : isNext ? "next" : "");
    li.style.setProperty("--c", m.c);
    const node = el("div", "", "node");
    if (done) node.innerHTML = CHECK_SVG; else node.textContent = String(m.d);
    li.append(node, el("div", m.label));
    if (isNext) li.append(el("div", `in ${Math.max(1, Math.ceil(m.d - st.daysF))}d`, "meta"));
    li.setAttribute("aria-label", `${m.label}: ${done ? "reached" : isNext ? "next milestone" : "ahead"}`);
    return li;
  }));
}

/* ---------- Charts and calendar ---------- */
const checkinMap = () => Object.fromEntries(checkins.map((c) => [c.checkin_date, c]));
const lastDays = (n) => { const t = startOfToday(); return Array.from({ length: n }, (_, i) => addDays(t, i - (n - 1))); };
const cravingColor = (v) => (v <= 2 ? "#2f8f83" : v <= 4 ? "#8bc06c" : v <= 6 ? "#f2cf5b" : v <= 8 ? "#ee9b4d" : "#d6523f");

function moodChart() {
  const days = lastDays(14), map = checkinMap();
  const W = 600, H = 190, L = 30, R = 12, T = 12, B = 26, iw = W - L - R, ih = H - T - B;
  const x = (i) => L + (iw / 13) * i, y = (v) => T + ((5 - v) / 4) * ih;
  let s = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Mood for each of the last 14 days"><g class="axis">`;
  for (let v = 1; v <= 5; v++) s += `<line class="grid-line" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/><text x="${L - 8}" y="${y(v) + 4}" text-anchor="end">${v}</text>`;
  days.forEach((d, i) => { s += `<text x="${x(i)}" y="${H - 8}" text-anchor="middle">${d.getDate()}</text>`; });
  if (!checkins.length) s += `<text x="${W / 2}" y="${H / 2}" text-anchor="middle">Save a check-in to see your mood here</text>`;
  s += "</g>";
  let run = [];
  const flush = () => { if (run.length > 1) s += `<polyline fill="none" stroke="#2f8f83" stroke-width="3" stroke-linejoin="round" stroke-linecap="round" points="${run.join(" ")}"/>`; run = []; };
  days.forEach((d, i) => { const c = map[iso(d)]; if (c) run.push(`${x(i)},${y(c.mood)}`); else flush(); });
  flush();
  days.forEach((d, i) => {
    const c = map[iso(d)];
    if (c) s += `<circle cx="${x(i)}" cy="${y(c.mood)}" r="7" fill="${MOODS[c.mood - 1][1]}" stroke="#fff" stroke-width="2.5"><title>${iso(d)}: ${MOODS[c.mood - 1][0]}</title></circle>`;
  });
  return `<p class="chart-title">Mood (1 = struggling, 5 = strong)</p>${s}</svg>`;
}

function cravingChart() {
  const days = lastDays(14), map = checkinMap();
  const W = 600, H = 170, L = 30, R = 12, T = 10, B = 26, iw = W - L - R, ih = H - T - B;
  const step = iw / 14, bw = step * 0.62, y = (v) => T + ((10 - v) / 10) * ih;
  let s = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Craving level for each of the last 14 days"><g class="axis">`;
  [0, 5, 10].forEach((v) => { s += `<line class="grid-line" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/><text x="${L - 8}" y="${y(v) + 4}" text-anchor="end">${v}</text>`; });
  days.forEach((d, i) => { s += `<text x="${L + step * i + step / 2}" y="${H - 8}" text-anchor="middle">${d.getDate()}</text>`; });
  s += "</g>";
  days.forEach((d, i) => {
    const c = map[iso(d)];
    if (!c) return;
    const h = Math.max(3, y(0) - y(c.craving));
    s += `<rect x="${L + step * i + (step - bw) / 2}" y="${y(0) - h}" width="${bw}" height="${h}" rx="4" fill="${cravingColor(c.craving)}"><title>${iso(d)}: craving ${c.craving} of 10</title></rect>`;
  });
  return `<p class="chart-title">Cravings (0 = none, 10 = very strong)</p>${s}</svg>`;
}

function heatmap() {
  const map = checkinMap(), t = startOfToday();
  const start = addDays(t, -((t.getDay() + 6) % 7) - 7 * 11);
  const size = 20, gap = 4, L = 30, T = 20, W = L + 12 * (size + gap), H = T + 7 * (size + gap);
  let s = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Check-in calendar for the last 12 weeks"><g class="axis">`;
  ["Mon", "Wed", "Fri"].forEach((n, i) => { s += `<text x="0" y="${T + i * 2 * (size + gap) + 14}">${n}</text>`; });
  for (let w = 0; w < 12; w++) {
    const d = addDays(start, w * 7);
    if (w === 0 || d.getDate() <= 7) s += `<text x="${L + w * (size + gap)}" y="12">${MONTHS[d.getMonth()]}</text>`;
  }
  s += "</g>";
  for (let w = 0; w < 12; w++) {
    for (let r = 0; r < 7; r++) {
      const d = addDays(start, w * 7 + r);
      if (d > t) continue;
      const c = map[iso(d)];
      const label = c ? `${MOODS[c.mood - 1][0]}, craving ${c.craving} of 10` : "no check-in";
      s += `<rect x="${L + w * (size + gap)}" y="${T + r * (size + gap)}" width="${size}" height="${size}" rx="5" fill="${c ? MOODS[c.mood - 1][1] : "#e6eeea"}"${iso(d) === iso(t) ? ' stroke="#14423f" stroke-width="2.5"' : ""}><title>${iso(d)}: ${label}</title></rect>`;
    }
  }
  return s + "</svg>";
}

/* ---------- Tracker: load, render, forms ---------- */
async function loadTracker() {
  if (!currentUser) return;
  try {
    const data = await api("me/tracker");
    tracker = data.tracker;
    checkins = data.checkins;
    trackerLoaded = true;
    renderTracker();
  } catch {}
}

function renderTracker() {
  const showSetup = trackerLoaded && (!tracker || editing);
  $("#tracker-setup").hidden = !showSetup;
  $("#tracker-dashboard").hidden = !(tracker && !editing);
  $("#setup-title").textContent = tracker ? "Edit your details" : "Start your count";
  $("#cancel-setup").hidden = !tracker;
  $("#stop-tracking").hidden = !tracker;

  if (showSetup) {
    const f = $("#counter-form");
    f.elements["habit"].value = tracker ? tracker.habit : "";
    f.elements["start-date"].value = tracker ? tracker.start_date : "";
    f.elements["daily-cost"].value = tracker && tracker.daily_cost ? tracker.daily_cost : "";
  }

  if (tracker && !editing) {
    const st = computeState();
    $("#main-dial").innerHTML = dialSVG("main");
    $("#live-clock").dataset.liveClock = "";
    renderStats(st);
    renderRoad(st);
    $("#chart-mood").innerHTML = moodChart();
    $("#chart-craving").innerHTML = cravingChart();
    $("#heatmap").innerHTML = heatmap();
    $("#heat-legend").replaceChildren(...[...MOODS, ["No check-in", "#e6eeea"]].map(([label, color]) => {
      const li = el("li", label); li.style.setProperty("--c", color); return li;
    }));
    fillCheckinForm();
  }
  renderJourney();
  tick();
}

function fillCheckinForm() {
  const f = $("#checkin-form"), mine = checkinMap()[today()];
  f.querySelectorAll('input[name="mood"]').forEach((r) => { r.checked = Boolean(mine) && Number(r.value) === mine.mood; });
  f.elements.craving.value = mine ? mine.craving : 0;
  $("#craving-out").textContent = f.elements.craving.value;
  f.elements.note.value = mine ? mine.note : "";
  $("#checkin-state").textContent = mine ? "You checked in today. You can update it until midnight." : "How are you today?";
  $("#checkin-save").textContent = mine ? "Update today's check-in" : "Save today's check-in";
}

function renderJourney() {
  const box = $("#home-journey-body");
  if (!box) return;
  const st = computeState();
  const card = el("div", "", "journey-card");
  const dial = el("div");
  dial.innerHTML = dialSVG("home");
  const info = el("div");

  const open = el("a", st ? "Open my tracker" : "Start counting", "btn btn-sm");
  open.href = "#tracking"; open.dataset.page = "tracking";
  const actions = el("div", "", "actions");
  actions.append(open);

  if (!st) {
    info.append(
      el("h3", "Your sun is ready to rise"),
      el("p", "Choose a start date and New Dawn will count your days, hours and minutes, light up milestones, and let you check in each day."),
      actions
    );
  } else {
    const clock = el("p", "", "clock");
    clock.dataset.liveClock = "";
    const cost = Number(tracker.daily_cost) || 0;
    const chips = el("ul", "", "chips");
    [["#ffd37a", st.totalHours.toLocaleString(), "hours reclaimed"],
     ["#ff9d7a", cost > 0 ? fmtKES(st.days * cost) : "Not set", cost > 0 ? "saved" : "savings"],
     ["#9bd0ee", String(streakDays()), "day check-in streak"]].forEach(([c, b, l]) => {
      const li = el("li"); li.style.setProperty("--c", c);
      li.innerHTML = `<b>${b}</b> ${l}`;
      chips.append(li);
    });
    const pips = el("ul", "", "pips");
    pips.setAttribute("aria-hidden", "true");
    MILESTONES.forEach((m) => { const li = el("li", "", st.daysF >= m.d ? "done" : ""); li.style.setProperty("--c", "#ffd37a"); pips.append(li); });
    const check = el("a", "Daily check-in", "btn btn-outline btn-sm");
    check.href = "#tracking"; check.dataset.page = "tracking";
    actions.append(check);
    info.append(
      el("h3", tracker.habit ? `Staying away from ${tracker.habit}` : "Your recovery so far"),
      clock, chips, pips, el("p", nextText(st)), actions
    );
  }
  card.append(dial, info);
  box.replaceChildren(card);
}

function setupTracker() {
  const form = $("#counter-form"), start = $("#start-date");
  start.max = today();

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const result = $("#setup-result");
    result.textContent = "";
    const date = start.value;
    const cost = form.elements["daily-cost"].value.trim();
    const dateMsg = !date ? "Choose your start date." : date > today() || date < "1900-01-01" ? "Choose a date that is today or earlier." : "";
    const costMsg = cost !== "" && (isNaN(Number(cost)) || Number(cost) < 0) ? "Enter an amount of 0 or more." : "";
    setError(start, dateMsg);
    setError(form.elements["daily-cost"], costMsg);
    if (dateMsg || costMsg) return;
    try {
      await api("me/tracker", { method: "PUT", body: { start_date: date, habit: form.elements.habit.value.trim(), daily_cost: Number(cost || 0) } });
      editing = false;
      await loadTracker();
    } catch (err) { result.textContent = err.message; }
  });

  $("#cancel-setup").addEventListener("click", () => { editing = false; renderTracker(); });
  $("#edit-tracker").addEventListener("click", () => { editing = true; renderTracker(); $("#habit").focus(); });

  $("#stop-tracking").addEventListener("click", async () => {
    if (!confirm("Stop tracking and remove your start date? Your check-in history stays saved.")) return;
    try { await api("me/tracker", { method: "DELETE" }); editing = false; await loadTracker(); }
    catch (err) { $("#setup-result").textContent = err.message; }
  });

  $("#restart-tracker").addEventListener("click", async () => {
    if (!tracker || !confirm("Restart your counter from today? Your check-in history stays saved. A new day is always allowed.")) return;
    try {
      await api("me/tracker", { method: "PUT", body: { start_date: today(), habit: tracker.habit, daily_cost: tracker.daily_cost } });
      await loadTracker();
    } catch (err) { alert(err.message); }
  });

  const checkinForm = $("#checkin-form");
  checkinForm.elements.craving.addEventListener("input", (e) => { $("#craving-out").textContent = e.target.value; });
  checkinForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const result = $("#checkin-result");
    result.textContent = "";
    const mood = checkinForm.querySelector('input[name="mood"]:checked');
    $("#mood-error").textContent = mood ? "" : "Pick how you feel today.";
    if (!mood) return;
    try {
      await api("me/checkins", { method: "POST", body: { checkin_date: today(), mood: Number(mood.value), craving: Number(checkinForm.elements.craving.value), note: checkinForm.elements.note.value.trim() } });
      await loadTracker();
      $("#checkin-result").textContent = "Saved. Well done for checking in.";
    } catch (err) { result.textContent = err.message; }
  });
}

/* ---------- Stories, counselors, meetings, books, contacts ---------- */
function storyCard(t) {
  const fig = el("figure", "", "story");
  fig.append(el("blockquote", t.testimony));
  const cap = el("figcaption");
  const who = el("span");
  who.append(el("strong", t.name || "Anonymous"), " on " + fmtDate(t.created_at));
  cap.append(who, el("span", t.entry_type === "tracking" ? "Progress note" : "Testimony", "badge"));
  fig.append(cap);
  return fig;
}

async function fetchCached(key, path, render) {
  try {
    const data = await api(path);
    const sig = JSON.stringify(data);
    if (cache[key] === sig) return;
    cache[key] = sig;
    render(data);
  } catch {}
}

function loadPublicData() {
  if (!currentUser) return;

  fetchCached("counselors", "counselors", (counselors) => {
    $("#counselor-list").replaceChildren(...counselors.map((c) => {
      const card = el("li", "", "card");
      if (safeImage(c.photo_url)) {
        const img = el("img", "", "card-img");
        img.src = c.photo_url; img.alt = c.name; img.loading = "lazy";
        img.addEventListener("error", () => img.remove());
        card.append(img);
      }
      card.append(el("h3", c.name), el("p", `Qualification: ${c.qualification}`), el("p", `Certificate: ${c.certificate}`),
        el("p", `Nationality: ${c.nationality}`), el("p", `Assigned: ${fmtDate(c.assigned_date)}`, "meta"), el("p", "Fee: KES 130 or $1 USD", "note"));
      const btn = el("button", "Book (KES 130 / $1)", "btn btn-sm");
      btn.type = "button";
      btn.addEventListener("click", () => openBooking(c));
      const actions = el("div", "", "actions");
      actions.append(btn);
      card.append(actions);
      return card;
    }));
    $("#counselor-status").hidden = counselors.length > 0;
  });

  fetchCached("meetings", "meetings", (meetings) => {
    const upcoming = meetings.filter((m) => m.meeting_date >= today());
    $("#meeting-list").replaceChildren(...upcoming.map((m) => {
      const card = el("li", "", "card");
      if (safeImage(m.photo_url)) {
        const img = el("img", "", "card-img");
        img.src = m.photo_url; img.alt = m.title; img.loading = "lazy";
        img.addEventListener("error", () => img.remove());
        card.append(img);
      }
      card.append(el("h3", m.title), el("p", `Date: ${fmtDate(m.meeting_date)}`), el("p", `Time: ${fmtTime(m.meeting_time)}`), el("p", `Location: ${m.location}`));
      return card;
    }));
    $("#meeting-status").hidden = upcoming.length > 0;
  });

  fetchCached("books", "books", (books) => {
    const list = $("#book-list");
    list.querySelectorAll("[data-admin-book]").forEach((n) => n.remove());
    books.forEach((b) => {
      const card = el("li", "", "card book");
      card.dataset.adminBook = "1";
      card.append(el("h3", b.title), el("p", b.author, "author"), el("p", b.summary));
      if (/^https?:\/\//i.test(b.link || "")) {
        const a = el("a", "Open link", "btn btn-outline btn-sm");
        a.href = b.link; a.target = "_blank"; a.rel = "noopener noreferrer";
        const actions = el("div", "", "actions");
        actions.append(a);
        card.append(actions);
      }
      list.prepend(card);
    });
  });

  fetchCached("stories", "testimonies", (stories) => {
    $("#testimony-list").replaceChildren(...stories.map(storyCard));
    $("#testimony-status").hidden = stories.length > 0;
    $("#home-testimony-list").replaceChildren(...stories.slice(0, 6).map(storyCard));
    $("#home-testimony-status").hidden = stories.length > 0;
  });

  fetchCached("contacts", "contacts", renderContacts);
}

function contactHref(label, value) {
  if (label === "Email") return "mailto:" + value;
  if (label === "Phone") return "tel:" + value.replace(/[^\d+]/g, "");
  if (label === "WhatsApp") return "https://wa.me/" + value.replace(/\D/g, "");
  return /^https?:\/\//i.test(value) ? value : "";
}

function renderContacts(contacts) {
  $$("[data-contacts]").forEach((list) => {
    list.replaceChildren(...Object.entries(contacts).map(([label, value]) => {
      const item = el("li");
      item.append(el("strong", label + ": "));
      if (!value) { item.append("to be added"); return item; }
      const href = contactHref(label, value);
      if (!href) { item.append(value); return item; }
      const a = el("a", value);
      a.href = href;
      if (!href.startsWith("mailto:") && !href.startsWith("tel:")) { a.target = "_blank"; a.rel = "noopener noreferrer"; }
      item.append(a);
      return item;
    }));
  });
}

/* ---------- Booking modal ---------- */
let selectedCounselor = null;

function openBooking(counselor) {
  selectedCounselor = counselor;
  $("#booking-counselor-info").textContent = `${counselor.name}, ${counselor.qualification} (${counselor.nationality})`;
  const name = $("#book-client-name");
  if (currentUser && !name.value) name.value = currentUser.name || "";
  $("#book-date").min = today();
  $("#booking-result").textContent = "";
  $("#booking-modal").hidden = false;
  name.focus();
  track("interaction", `Opened booking for ${counselor.name}`);
}

function setupBooking() {
  const modal = $("#booking-modal"), form = $("#booking-form");
  const close = () => { modal.hidden = true; };
  $("#close-booking").addEventListener("click", close);
  modal.addEventListener("click", (e) => { if (e.target === modal) close(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !modal.hidden) close(); });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const result = $("#booking-result");
    const clientName = form.elements.clientName.value.trim();
    const clientContact = form.elements.clientContact.value.trim();
    const fee = form.elements.currency.value;
    const sessionDate = form.elements.sessionDate.value;
    if (!clientName || !clientContact || !sessionDate) { result.textContent = "Please fill in all fields."; return; }
    if (sessionDate < today()) { result.textContent = "Choose today or a later date."; return; }
    const btn = form.querySelector('button[type="submit"]');
    btn.disabled = true;
    try {
      await api("bookings", { method: "POST", body: { counselor_id: selectedCounselor.id, client_name: clientName, client_contact: clientContact, fee, session_date: sessionDate } });
      form.reset();
      result.textContent = `Booking confirmed for ${selectedCounselor.name} (${fee}) on ${fmtDate(sessionDate)}.`;
    } catch (err) { result.textContent = err.message; }
    btn.disabled = false;
  });
}

/* ---------- Account forms ---------- */
function setError(input, message) {
  input.setAttribute("aria-invalid", String(Boolean(message)));
  const errEl = $("#" + input.id + "-error");
  if (errEl) errEl.textContent = message;
}

function validate(form, rules) {
  let firstBad = null;
  for (const [id, rule] of Object.entries(rules)) {
    const input = form.querySelector("#" + id);
    if (!input) continue;
    const msg = rule(input.value, form);
    setError(input, msg);
    if (msg && !firstBad) firstBad = input;
  }
  if (firstBad) firstBad.focus();
  return !firstBad;
}

const required = (v) => (v.trim() ? "" : "This field is required.");
const emailRule = (v) => required(v) || (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim()) ? "" : "Enter a valid email address.");
const phoneRule = (v) => required(v) || (/^\+?[\d\s()-]{7,20}$/.test(v.trim()) ? "" : "Enter a valid phone number.");

function setupAccountForms() {
  const regForm = $("#register-form");
  regForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const result = regForm.querySelector(".result");
    result.textContent = "";
    const ok = validate(regForm, {
      "reg-name": required, "reg-email": emailRule, "reg-phone": phoneRule,
      "reg-birthday": (v) => required(v) || (v > today() ? "Birthday cannot be in the future." : ""),
      "reg-password": (v) => required(v) || (v.length < 8 ? "Use at least 8 characters." : ""),
      "reg-confirm": (v, f) => required(v) || (v === f.querySelector("#reg-password").value ? "" : "Passwords do not match."),
    });
    if (!ok) return;
    const email = regForm.elements.email.value.trim();
    try {
      const res = await api("auth/register", { method: "POST", body: {
        name: regForm.elements.name.value.trim(), email, phone: regForm.elements.phone.value.trim(),
        birthday: regForm.elements.birthday.value, password: regForm.elements.password.value } });
      regForm.reset();
      $("#login-email").value = email;
      result.textContent = (res.message || "Registered.") + " Please log in using the Login form.";
    } catch (err) { result.textContent = err.message; }
  });

  const loginForm = $("#login-form");
  loginForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const result = loginForm.querySelector(".result");
    result.textContent = "";
    if (!validate(loginForm, { "login-email": emailRule, "login-phone": phoneRule, "login-password": required })) return;
    try {
      const res = await api("auth/login", { method: "POST", body: {
        email: loginForm.elements.email.value.trim(), phone: loginForm.elements.phone.value.trim(), password: loginForm.elements.password.value } });
      loginForm.reset();
      currentUser = { name: res.name, email: res.email };
      applyAuthState();
    } catch (err) { result.textContent = err.message; }
  });
}

function setupTestimonyForm() {
  const form = $("#testimony-form");
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const result = form.querySelector(".result");
    result.textContent = "";
    if (!validate(form, { "testimony-text": (v) => required(v) || (v.trim().length < 20 ? "Please write at least 20 characters." : "") })) return;
    try {
      const res = await api("testimonies", { method: "POST", body: {
        name: form.elements.name.value.trim(), entry_type: form.elements.entryType.value, testimony: form.elements.testimony.value.trim() } });
      form.reset();
      result.textContent = res.message || "Submitted.";
    } catch (err) { result.textContent = err.message; }
  });
}

/* ---------- Start ---------- */
async function init() {
  setupNavigation();
  setupBooking();
  setupAccountForms();
  setupTracker();
  setupTestimonyForm();
  track("view", "Main page load");
  try {
    const s = await api("auth/session");
    currentUser = s.loggedIn ? { name: s.name, email: s.email } : null;
  } catch { currentUser = null; }
  applyAuthState();
}

init();
