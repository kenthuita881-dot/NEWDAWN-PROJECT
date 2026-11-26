"use strict";

const $ = (s) => document.querySelector(s);
const pad = (n) => String(n).padStart(2, "0");
const MOOD_LABELS = ["Struggling", "Low", "Okay", "Good", "Strong"];
let overview = null;
let grids = {};
let contactsDirty = false;
let refreshTimer = null;

/* ---------- Helpers ---------- */
async function api(path, { method = "GET", body } = {}) {
  const res = await fetch("/api/" + path, {
    method,
    headers: { "Content-Type": "application/json", "X-Requested-With": "NewDawn" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) {
    const err = new Error((data && data.detail) || "Request failed.");
    err.status = res.status;
    throw err;
  }
  return data;
}

let alertTimer = null;
function showAlert(msg, isError = false) {
  const box = $("#admin-alert");
  box.textContent = msg;
  box.classList.toggle("is-error", isError);
  clearTimeout(alertTimer);
  if (msg) alertTimer = setTimeout(() => { box.textContent = ""; }, 4000);
}

async function run(task, okMsg) {
  try {
    await task();
    if (okMsg) showAlert(okMsg);
  } catch (err) {
    if (err.status === 401) { handleLoggedOut("Your session ended. Please sign in again."); return; }
    showAlert(err.message, true);
  }
}

function el(tag, text, className) {
  const n = document.createElement(tag);
  if (text !== undefined && text !== null && text !== "") n.textContent = text;
  if (className) n.className = className;
  return n;
}

// Server times are UTC ("YYYY-MM-DD HH:MM:SS"); show them in the admin's own time zone.
function fmtUtc(value) {
  if (!value) return "";
  const d = new Date(value.replace(" ", "T") + "Z");
  return isNaN(d) ? value : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function daysSince(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  const start = new Date(y, m - 1, d), now = new Date();
  now.setHours(0, 0, 0, 0);
  return Math.max(0, Math.round((now - start) / 86400000));
}

const isImage = (u) => /^(https?:\/\/|data:image\/)/i.test(u || "");

// Resize uploaded pictures in the browser so they stay small in the database.
function fileToDataUrl(input) {
  return new Promise((resolve) => {
    const file = input?.files?.[0];
    if (!file) return resolve("");
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const scale = Math.min(1, 800 / Math.max(img.width, img.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL("image/jpeg", 0.82));
    };
    img.onerror = () => { URL.revokeObjectURL(url); resolve(""); };
    img.src = url;
  });
}

/* ---------- Spreadsheet-style grid ---------- */
function csvCell(value) {
  let s = String(value ?? "");
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // stops spreadsheet formula injection from user-entered text
  return /[",\n\r]/.test(s) ? '"' + s.replaceAll('"', '""') + '"' : s;
}

function createGrid(mountId, { title, filename, columns, actions, emptyText }) {
  const mount = $("#" + mountId);
  const state = { rows: [], query: "", sortIndex: -1, sortDir: 1 };

  const heading = el("h3");
  const search = el("input");
  search.type = "search"; search.placeholder = "Search this table"; search.setAttribute("aria-label", "Search " + title);
  const count = el("span", "", "grid-count");
  const csvBtn = el("button", "Download Excel (CSV)", "admin-btn-ghost");
  csvBtn.type = "button";
  const toolbar = el("div", "", "grid-toolbar");
  toolbar.append(search, count, el("span", "", "spacer"), csvBtn);
  const sheet = el("div", "", "sheet");
  const table = el("table");
  sheet.append(table);
  mount.replaceChildren(heading, toolbar, sheet);

  const display = (col, row) => {
    const v = col.get(row);
    return col.fmt ? col.fmt(v, row) : v ?? "";
  };

  function visibleRows() {
    let rows = state.rows.map((row, i) => ({ row, i }));
    const q = state.query.trim().toLowerCase();
    if (q) rows = rows.filter(({ row }) => columns.some((c) => c.kind !== "img" && String(display(c, row)).toLowerCase().includes(q)));
    if (state.sortIndex >= 0) {
      const col = columns[state.sortIndex];
      rows.sort((a, b) => {
        const x = col.get(a.row), y = col.get(b.row);
        const cmp = typeof x === "number" && typeof y === "number" ? x - y : String(x ?? "").localeCompare(String(y ?? ""), undefined, { numeric: true });
        return cmp * state.sortDir;
      });
    }
    return rows.map((r) => r.row);
  }

  function render() {
    const rows = visibleRows();
    heading.textContent = title;
    const noun = (n) => (n === 1 ? "row" : "rows");
    count.textContent = rows.length === state.rows.length ? `${rows.length} ${noun(rows.length)}` : `${rows.length} of ${state.rows.length} ${noun(state.rows.length)}`;

    const thead = el("thead"), hr = el("tr");
    hr.append(el("th", "#", "rownum"));
    columns.forEach((col, idx) => {
      const th = el("th", col.label);
      th.scope = "col";
      if (col.kind === "num") th.style.textAlign = "right";
      if (state.sortIndex === idx) th.classList.add(state.sortDir === 1 ? "sorted-asc" : "sorted-desc");
      th.title = "Click to sort";
      th.addEventListener("click", () => {
        state.sortDir = state.sortIndex === idx ? -state.sortDir : 1;
        state.sortIndex = idx;
        render();
      });
      hr.append(th);
    });
    if (actions) hr.append(el("th", "Actions"));
    thead.append(hr);

    const tbody = el("tbody");
    rows.forEach((row, n) => {
      const tr = el("tr");
      tr.append(el("td", String(n + 1), "rownum"));
      columns.forEach((col) => {
        const td = el("td");
        const text = String(display(col, row));
        if (col.kind === "num") td.className = "num";
        if (col.kind === "wrap") td.className = "wrap";
        if (col.kind === "img") {
          const url = col.get(row);
          if (isImage(url)) { const img = el("img", "", "thumb"); img.src = url; img.alt = ""; img.loading = "lazy"; td.append(img); }
        } else if (col.pill) {
          td.append(el("span", text, "pill " + (col.pill(row) || "")));
        } else {
          td.textContent = text;
          if (text.length > 40) td.title = text;
        }
        tr.append(td);
      });
      if (actions) {
        const td = el("td", "", "acts");
        actions(row).forEach((a) => {
          const b = el("button", a.label, a.danger ? "admin-btn-danger xs" : "admin-btn-ghost xs");
          b.type = "button";
          b.addEventListener("click", () => run(a.run));
          td.append(b);
        });
        tr.append(td);
      }
      tbody.append(tr);
    });
    if (!rows.length) {
      const tr = el("tr"), td = el("td", state.rows.length ? "No rows match your search." : emptyText || "Nothing here yet.", "empty-row");
      td.colSpan = columns.length + 1 + (actions ? 1 : 0);
      tr.append(td);
      tbody.append(tr);
    }
    table.replaceChildren(thead, tbody);
  }

  search.addEventListener("input", () => { state.query = search.value; render(); });
  csvBtn.addEventListener("click", () => {
    const rows = visibleRows();
    const exportCols = columns.map((c) => ({ ...c }));
    const lines = [exportCols.map((c) => csvCell(c.label)).join(",")];
    rows.forEach((row) => lines.push(exportCols.map((c) => {
      if (c.kind === "img") return /^data:/i.test(c.get(row) || "") ? "(uploaded image)" : csvCell(c.get(row));
      return csvCell(display(c, row));
    }).join(",")));
    const blob = new Blob(["\ufeff" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    const now = new Date();
    a.href = URL.createObjectURL(blob);
    a.download = `newdawn-${filename}-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}.csv`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });

  render();
  return { setRows(rows) { state.rows = rows; render(); } };
}

/* ---------- Table definitions ---------- */
const confirmThen = (msg, fn) => async () => { if (confirm(msg)) { await fn(); await refresh(); } };
const doAndRefresh = (fn, msg) => async () => { await fn(); await refresh(); showAlert(msg); };

function buildGrids() {
  grids.users = createGrid("grid-users", {
    title: "Registered users (names & details)", filename: "users", emptyText: "No registered users yet.",
    columns: [
      { label: "ID", get: (r) => r.id, kind: "num" },
      { label: "Full name", get: (r) => r.full_name },
      { label: "Email", get: (r) => r.email },
      { label: "Phone", get: (r) => r.phone },
      { label: "Birthday", get: (r) => r.birthday },
      { label: "Registered", get: (r) => r.created_at, fmt: fmtUtc },
      { label: "Logins", get: (r) => r.login_count, kind: "num" },
      { label: "Last login", get: (r) => r.last_login || "", fmt: fmtUtc },
    ],
    actions: (r) => [{ label: "Delete", danger: true, run: confirmThen(`Delete ${r.full_name} and all of their tracking data? This cannot be undone.`, async () => { await api(`admin/users/${r.id}`, { method: "DELETE" }); showAlert("User deleted."); }) }],
  });

  grids.logins = createGrid("grid-logins", {
    title: "Login history (who logged in)", filename: "logins", emptyText: "No logins recorded yet.",
    columns: [
      { label: "Full name", get: (r) => r.full_name },
      { label: "Email", get: (r) => r.email },
      { label: "Logged in at", get: (r) => r.logged_at, fmt: fmtUtc },
    ],
  });

  grids.traffic = createGrid("grid-traffic", {
    title: "Website traffic & interactivity log", filename: "traffic", emptyText: "No traffic events yet.",
    columns: [
      { label: "Time", get: (r) => r.created_at, fmt: fmtUtc },
      { label: "Type", get: (r) => r.event_type, pill: (r) => (r.event_type === "view" ? "" : "ok") },
      { label: "Detail", get: (r) => r.detail },
    ],
  });

  grids.testimonies = createGrid("grid-testimonies", {
    title: "Testimonies & progress notes", filename: "testimonies", emptyText: "No entries yet.",
    columns: [
      { label: "ID", get: (r) => r.id, kind: "num" },
      { label: "Name shown", get: (r) => r.name },
      { label: "Account email", get: (r) => r.account_email || "" },
      { label: "Type", get: (r) => r.entry_type },
      { label: "Status", get: (r) => (r.approved ? "Published" : "Pending"), pill: (r) => (r.approved ? "ok" : "warn") },
      { label: "Entry", get: (r) => r.testimony, kind: "wrap" },
      { label: "Submitted", get: (r) => r.created_at, fmt: fmtUtc },
    ],
    actions: (r) => [
      { label: r.approved ? "Unpublish" : "Publish", run: doAndRefresh(() => api(`admin/testimonies/${r.id}/publish`, { method: "POST", body: { approved: !r.approved } }), r.approved ? "Unpublished." : "Published on the website.") },
      { label: "Delete", danger: true, run: confirmThen("Delete this entry?", async () => { await api(`admin/testimonies/${r.id}`, { method: "DELETE" }); showAlert("Deleted."); }) },
    ],
  });

  grids.trackers = createGrid("grid-trackers", {
    title: "Recovery trackers (one row per user)", filename: "trackers", emptyText: "No one has started a tracker yet.",
    columns: [
      { label: "Full name", get: (r) => r.full_name },
      { label: "Email", get: (r) => r.email },
      { label: "Stepping away from", get: (r) => r.habit },
      { label: "Start date", get: (r) => r.start_date },
      { label: "Days clean", get: (r) => daysSince(r.start_date), kind: "num" },
      { label: "Daily spend (KES)", get: (r) => r.daily_cost, kind: "num" },
      { label: "Money saved (KES)", get: (r) => daysSince(r.start_date) * r.daily_cost, kind: "num", fmt: (v) => Math.round(v).toLocaleString() },
      { label: "Check-ins", get: (r) => r.checkin_count, kind: "num" },
      { label: "Last check-in", get: (r) => r.last_checkin || "" },
      { label: "Avg mood (1-5)", get: (r) => r.avg_mood ?? "", kind: "num" },
      { label: "Avg craving (0-10)", get: (r) => r.avg_craving ?? "", kind: "num" },
      { label: "Updated", get: (r) => r.updated_at, fmt: fmtUtc },
    ],
  });

  grids.checkins = createGrid("grid-checkins", {
    title: "Daily check-ins", filename: "checkins", emptyText: "No check-ins yet.",
    columns: [
      { label: "Date", get: (r) => r.checkin_date },
      { label: "Full name", get: (r) => r.full_name },
      { label: "Email", get: (r) => r.email },
      { label: "Mood", get: (r) => r.mood, kind: "num", fmt: (v) => `${v} ${MOOD_LABELS[v - 1] || ""}` },
      { label: "Craving (0-10)", get: (r) => r.craving, kind: "num" },
      { label: "Note", get: (r) => r.note, kind: "wrap" },
      { label: "Saved", get: (r) => r.created_at, fmt: fmtUtc },
    ],
  });

  grids.counselors = createGrid("grid-counselors", {
    title: "Counselors", filename: "counselors", emptyText: "No counselors yet.",
    columns: [
      { label: "Photo", get: (r) => r.photo_url, kind: "img" },
      { label: "Name", get: (r) => r.name },
      { label: "Nationality", get: (r) => r.nationality },
      { label: "Qualification", get: (r) => r.qualification },
      { label: "Certificate", get: (r) => r.certificate },
      { label: "Date assigned", get: (r) => r.assigned_date },
      { label: "Added", get: (r) => r.created_at, fmt: fmtUtc },
    ],
    actions: (r) => [{ label: "Delete", danger: true, run: confirmThen(`Delete counselor ${r.name}?`, async () => { await api(`admin/counselors/${r.id}`, { method: "DELETE" }); showAlert("Counselor deleted."); }) }],
  });

  grids.bookings = createGrid("grid-bookings", {
    title: "Counselor bookings (KES 130 / $1 USD)", filename: "bookings", emptyText: "No bookings yet.",
    columns: [
      { label: "ID", get: (r) => r.id, kind: "num" },
      { label: "Client", get: (r) => r.client_name },
      { label: "Contact", get: (r) => r.client_contact },
      { label: "Counselor", get: (r) => r.counselor_name },
      { label: "Fee", get: (r) => r.fee },
      { label: "Session date", get: (r) => r.session_date },
      { label: "Status", get: (r) => r.status, pill: (r) => (r.status === "cancelled" ? "bad" : "ok") },
      { label: "Booked", get: (r) => r.created_at, fmt: fmtUtc },
    ],
    actions: (r) => [
      ...(r.status !== "cancelled" ? [{ label: "Cancel", run: doAndRefresh(() => api(`admin/bookings/${r.id}/cancel`, { method: "POST" }), "Booking cancelled.") }] : []),
      { label: "Delete", danger: true, run: confirmThen("Remove this booking?", async () => { await api(`admin/bookings/${r.id}`, { method: "DELETE" }); showAlert("Booking removed."); }) },
    ],
  });

  grids.meetings = createGrid("grid-meetings", {
    title: "Meetings", filename: "meetings", emptyText: "No meetings yet.",
    columns: [
      { label: "Photo", get: (r) => r.photo_url, kind: "img" },
      { label: "Title", get: (r) => r.title },
      { label: "Date", get: (r) => r.meeting_date },
      { label: "Time", get: (r) => r.meeting_time },
      { label: "Location", get: (r) => r.location },
      { label: "Added", get: (r) => r.created_at, fmt: fmtUtc },
    ],
    actions: (r) => [{ label: "Delete", danger: true, run: confirmThen(`Delete meeting "${r.title}"?`, async () => { await api(`admin/meetings/${r.id}`, { method: "DELETE" }); showAlert("Meeting deleted."); }) }],
  });

  grids.books = createGrid("grid-books", {
    title: "Books added by admin", filename: "books", emptyText: "No books added yet.",
    columns: [
      { label: "Title", get: (r) => r.title },
      { label: "Author", get: (r) => r.author },
      { label: "Description", get: (r) => r.summary, kind: "wrap" },
      { label: "Link", get: (r) => r.link || "" },
      { label: "Added", get: (r) => r.created_at, fmt: fmtUtc },
    ],
    actions: (r) => [{ label: "Delete", danger: true, run: confirmThen(`Delete "${r.title}"?`, async () => { await api(`admin/books/${r.id}`, { method: "DELETE" }); showAlert("Book deleted."); }) }],
  });
}

/* ---------- Data refresh ---------- */
function renderAll() {
  if (!overview) return;
  const s = overview.stats;
  $("#stat-views").textContent = s.views;
  $("#stat-registrations").textContent = s.registrations;
  $("#stat-logins").textContent = s.logins;
  $("#stat-interactions").textContent = s.interactions;
  $("#stat-trackers").textContent = s.trackers;
  $("#stat-bookings").textContent = s.bookings;

  const tab = document.querySelector('[data-tab="tracking"]');
  tab.textContent = tab.dataset.label + (s.pending ? ` (${s.pending} pending)` : "");

  grids.users.setRows(overview.users);
  grids.logins.setRows(overview.login_logs);
  grids.traffic.setRows(overview.traffic);
  grids.testimonies.setRows(overview.testimonies);
  grids.trackers.setRows(overview.trackers);
  grids.checkins.setRows(overview.checkins);
  grids.counselors.setRows(overview.counselors);
  grids.bookings.setRows(overview.bookings);
  grids.meetings.setRows(overview.meetings);
  grids.books.setRows(overview.books);

  if (!contactsDirty) {
    document.querySelectorAll("[data-contact]").forEach((inp) => { inp.value = overview.contacts[inp.dataset.contact] || ""; });
  }
  const now = new Date();
  $("#admin-sync").textContent = `Updated ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
}

async function refresh() {
  overview = await api("admin/overview");
  renderAll();
}

function startAutoRefresh() {
  clearInterval(refreshTimer);
  refreshTimer = setInterval(() => { if (!document.hidden) run(refresh); }, 15000);
}

/* ---------- Session ---------- */
function setLoggedIn(loggedIn) {
  $("#admin-login-panel").hidden = loggedIn;
  $("#admin-workspace").hidden = !loggedIn;
  $("#admin-nav").hidden = !loggedIn;
  $("#admin-session-controls").hidden = !loggedIn;
}

function handleLoggedOut(message) {
  clearInterval(refreshTimer);
  overview = null;
  setLoggedIn(false);
  if (message) showAlert(message, true);
}

function setupTabs() {
  const tabs = document.querySelectorAll(".admin-tab");
  const panels = document.querySelectorAll("[data-panel]");
  tabs.forEach((tab) => tab.addEventListener("click", () => {
    tabs.forEach((t) => t.setAttribute("aria-selected", String(t === tab)));
    panels.forEach((p) => { p.hidden = p.dataset.panel !== tab.dataset.tab; });
  }));
}

/* ---------- Forms ---------- */
function setupForms() {
  $("#admin-login-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const f = e.target;
    run(async () => {
      await api("admin/login", { method: "POST", body: { username: f.elements.username.value.trim(), password: f.elements.password.value } });
      f.reset();
      setLoggedIn(true);
      await refresh();
      startAutoRefresh();
    });
  });

  $("#admin-logout").addEventListener("click", async () => {
    try { await api("admin/logout", { method: "POST" }); } catch {}
    handleLoggedOut();
  });
  $("#admin-refresh").addEventListener("click", () => run(async () => { await refresh(); showAlert("Data refreshed."); }));

  $("#add-counselor-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const f = e.target;
    run(async () => {
      const uploaded = await fileToDataUrl($("#c-photo-file"));
      await api("admin/counselors", { method: "POST", body: {
        name: f.elements.name.value.trim(), photo_url: uploaded || f.elements.photoUrl.value.trim(),
        qualification: f.elements.qualification.value.trim(), certificate: f.elements.certificate.value.trim(),
        assigned_date: f.elements.assignedDate.value, nationality: f.elements.nationality.value.trim() } });
      f.reset();
      await refresh();
    }, "Counselor added. It is now live on the website.");
  });

  $("#add-meeting-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const f = e.target;
    run(async () => {
      const uploaded = await fileToDataUrl($("#m-photo-file"));
      await api("admin/meetings", { method: "POST", body: {
        title: f.elements.title.value.trim(), photo_url: uploaded || f.elements.photoUrl.value.trim(),
        meeting_date: f.elements.date.value, meeting_time: f.elements.time.value, location: f.elements.location.value.trim() } });
      f.reset();
      await refresh();
    }, "Meeting added. It is now live on the website.");
  });

  $("#add-book-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const f = e.target;
    run(async () => {
      await api("admin/books", { method: "POST", body: {
        title: f.elements.title.value.trim(), author: f.elements.author.value.trim(),
        summary: f.elements.summary.value.trim(), link: f.elements.link.value.trim() } });
      f.reset();
      await refresh();
    }, "Book added. It is now live on the website.");
  });

  document.querySelectorAll("[data-contact]").forEach((inp) => inp.addEventListener("input", () => { contactsDirty = true; }));
  $("#contacts-form").addEventListener("submit", (e) => {
    e.preventDefault();
    run(async () => {
      const contacts = {};
      document.querySelectorAll("[data-contact]").forEach((inp) => { contacts[inp.dataset.contact] = inp.value.trim(); });
      await api("admin/contacts", { method: "PUT", body: { contacts } });
      contactsDirty = false;
      await refresh();
    }, "Contact details saved. They are now live on the website.");
  });
}

/* ---------- Start ---------- */
buildGrids();
setupTabs();
setupForms();
(async () => {
  try {
    const { loggedIn } = await api("admin/session");
    setLoggedIn(loggedIn);
    if (loggedIn) { await refresh(); startAutoRefresh(); }
  } catch {
    setLoggedIn(false);
  }
})();
