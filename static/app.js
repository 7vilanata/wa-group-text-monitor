const VIEW_ROUTES = {
  dashboard: "/dashboard",
  priority: "/prioritas",
  "raw-data": "/raw-data",
  teacher: "/guru",
  chat: "/chat",
};

function viewFromLocation() {
  const path = window.location.pathname.replace(/\/+$/, "") || "/";
  return Object.keys(VIEW_ROUTES).find((view) => VIEW_ROUTES[view] === path) || "dashboard";
}

const state = {
  user: null,
  groups: [],
  groupsRequest: 0,
  selectedGroupId: null,
  currentView: viewFromLocation(),
  contacts: [],
  dailyChanges: [],
  dashboardDateRange: {
    from: "",
    to: "",
  },
  teacherDateRange: {
    from: "",
    to: "",
  },
  dailySort: {
    key: "report_date",
    direction: "desc",
  },
  dailyPage: 1,
  dailyPageSize: 20,
  dashboardCalendarMonth: "",
  teacherCalendarMonth: "",
  selectedTeacherKey: "",
  selectedStudentKey: "",
  selectedTeacherGroupId: "",
  teacherChatLoadedKey: "",
  teacherChatRequest: null,
  pollTimer: null,
  lastRenderedGroupId: null,
};

const $ = (selector) => document.querySelector(selector);
const GROUP_LIST_NAME_LIMIT = 24;
let groupScrollTimer;

function on(selector, eventName, handler) {
  const element = $(selector);
  if (!element) return;
  element.addEventListener(eventName, handler);
}

function show(view) {
  $("#login-view").classList.toggle("hidden", view !== "login");
  $("#app-view").classList.toggle("hidden", view !== "app");
}

function showAppLoadError(error) {
  console.error("Gagal memuat data aplikasi", error);
  const message = "Gagal memuat data. Coba refresh halaman atau login ulang.";
  const dailyStats = $("#daily-change-stats");
  const groupList = $("#group-list");
  const messageList = $("#message-list");
  if (dailyStats) dailyStats.innerHTML = `<div class="empty-state">${message}</div>`;
  if (groupList) groupList.innerHTML = `<div class="empty-state">${message}</div>`;
  if (messageList) {
    messageList.classList.add("empty-state");
    messageList.innerHTML = message;
  }
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
    ...options,
  });
  if (response.status === 204) return null;
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || `HTTP ${response.status}`);
  }
  return data;
}

function formatTime(value) {
  if (!value) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const clock = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  const today = new Date();
  const isToday =
    date.getFullYear() === today.getFullYear() &&
    date.getMonth() === today.getMonth() &&
    date.getDate() === today.getDate();
  if (isToday) return clock;
  const dateLabel = new Intl.DateTimeFormat("id-ID", {
    day: "2-digit",
    month: "short",
  }).format(date);
  return `${dateLabel} ${clock}`;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function truncate(value, length = 120) {
  const text = String(value || "");
  return text.length > length ? `${text.slice(0, length - 1)}...` : text;
}

function formatShortDate(value) {
  if (!value) return "-";
  const date = new Date(`${value}T00:00:00`);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("id-ID", {
    day: "2-digit",
    month: "short",
  }).format(date);
}

function parseIsoDate(value) {
  if (!value) return null;
  const [year, month, day] = value.split("-").map(Number);
  if (!year || !month || !day) return null;
  const date = new Date(year, month - 1, day);
  if (Number.isNaN(date.getTime())) return null;
  return date;
}

function toIsoDate(date) {
  if (!date || Number.isNaN(date.getTime())) return "";
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function addDays(date, count) {
  const next = new Date(date);
  next.setDate(next.getDate() + count);
  return next;
}

function addMonths(date, count) {
  const next = new Date(date.getFullYear(), date.getMonth() + count, 1);
  return next;
}

function startOfMonth(date) {
  return new Date(date.getFullYear(), date.getMonth(), 1);
}

function endOfMonth(date) {
  return new Date(date.getFullYear(), date.getMonth() + 1, 0);
}

function compactNumber(value) {
  return new Intl.NumberFormat("id-ID", {
    notation: Number(value || 0) >= 10000 ? "compact" : "standard",
    maximumFractionDigits: 1,
  }).format(Number(value || 0));
}

function countBy(rows, keyGetter, labelGetter) {
  const counts = new Map();
  rows.forEach((row) => {
    const key = keyGetter(row);
    if (!key) return;
    const current = counts.get(key) || {
      key,
      label: labelGetter ? labelGetter(row) : key,
      count: 0,
      latestDate: "",
      row,
    };
    current.count += 1;
    if ((row.report_date || "") > current.latestDate) current.latestDate = row.report_date || "";
    counts.set(key, current);
  });
  return Array.from(counts.values()).sort(
    (a, b) => b.count - a.count || String(a.label).localeCompare(String(b.label), "id")
  );
}

function normalizeValue(value) {
  return String(value ?? "").trim().toLowerCase();
}

function isYes(value) {
  return ["ya", "yes", "true", "1", "berubah"].includes(normalizeValue(value));
}

function isNo(value) {
  return ["tidak", "no", "false", "0", "tidak ada"].includes(normalizeValue(value));
}

function percent(part, total) {
  if (!total) return 0;
  return Math.round((Number(part || 0) / Number(total || 1)) * 100);
}

function renderStatusBadge(value, kind) {
  const raw = String(value || "-");
  const normalized = normalizeValue(raw);
  let tone = "neutral";
  if (kind === "bot") tone = isYes(raw) ? "success" : "muted";
  if (kind === "changed") tone = isYes(raw) ? "warning" : isNo(raw) ? "success" : "neutral";
  if (kind === "changer") {
    if (normalized === "guru") tone = "info";
    else if (normalized === "murid") tone = "warning";
    else if (normalized === "tidak ada") tone = "muted";
  }
  return `<span class="status-chip ${tone}">${escapeHtml(raw)}</span>`;
}

function getMessageSenderName(message) {
  return message.sender?.display_name || message.sender_name || "-";
}

function getMessageSenderKey(message) {
  return message.sender?.wa_contact_id || message.wa_contact_id || message.sender?.id || message.sender_pk || getMessageSenderName(message);
}

function getSenderTone(senderKey) {
  const colors = 20;
  const value = String(senderKey || "");
  // FNV-1a mixes the full contact ID before selecting a palette entry.
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash = Math.imul(hash ^ value.charCodeAt(index), 0x01000193);
  }
  return `tone-${((hash ^ (hash >>> 16)) >>> 0) % colors}`;
}

function renderMessageBubble(message, previousMessage) {
  const senderName = getMessageSenderName(message);
  const senderKey = getMessageSenderKey(message);
  const previousSenderKey = previousMessage ? getMessageSenderKey(previousMessage) : null;
  const isContinuation = senderKey && senderKey === previousSenderKey;
  const senderLabel = isContinuation
    ? ""
    : `<div class="message-meta"><span class="sender-name ${getSenderTone(senderKey)}">${escapeHtml(senderName)}</span></div>`;

  return `
    <article class="message ${isContinuation ? "is-continuation" : ""}" data-message-id="${message.id}">
      ${senderLabel}
      <div class="message-content">
        <div class="message-body">${escapeHtml(message.body)}</div>
        <span class="message-time">${escapeHtml(formatTime(message.wa_timestamp))}</span>
      </div>
    </article>
  `;
}

function ensureDashboardCalendarMonth() {
  if (state.dashboardCalendarMonth) return;
  const base = parseIsoDate(state.dashboardDateRange.from) || new Date();
  state.dashboardCalendarMonth = toIsoDate(startOfMonth(base));
}

function getDashboardRangeLabel() {
  const { from, to } = state.dashboardDateRange;
  if (!from && !to) return "Semua tanggal";
  if (from && !to) return `${formatShortDate(from)} - pilih akhir`;
  if (from === to) return formatShortDate(from);
  return `${formatShortDate(from)} - ${formatShortDate(to)}`;
}

function updateDashboardRangeLabel() {
  $("#dashboard-date-range-label").textContent = getDashboardRangeLabel();
}

function setDashboardRange(from, to = "", { close = false } = {}) {
  const sortedFrom = from && to && to < from ? to : from;
  const sortedTo = from && to && to < from ? from : to;
  state.dashboardDateRange = {
    from: sortedFrom || "",
    to: sortedTo || "",
  };
  if (state.dashboardDateRange.from) {
    state.dashboardCalendarMonth = toIsoDate(startOfMonth(parseIsoDate(state.dashboardDateRange.from)));
  }
  updateDashboardRangeLabel();
  renderDashboardRangePicker();
  if (close) closeDashboardRangePicker();
}

function clearDashboardRange() {
  state.dashboardDateRange = { from: "", to: "" };
  state.dashboardCalendarMonth = toIsoDate(startOfMonth(new Date()));
  updateDashboardRangeLabel();
  renderDashboardRangePicker();
}

function toggleDashboardRangePicker() {
  const popover = $("#dashboard-date-range-popover");
  const willOpen = popover.classList.contains("hidden");
  popover.classList.toggle("hidden", !willOpen);
  $("#dashboard-date-range-trigger").setAttribute("aria-expanded", String(willOpen));
  if (willOpen) renderDashboardRangePicker();
}

function closeDashboardRangePicker() {
  $("#dashboard-date-range-popover").classList.add("hidden");
  $("#dashboard-date-range-trigger").setAttribute("aria-expanded", "false");
}

function renderDashboardRangePicker() {
  const monthsContainer = $("#range-calendar-months");
  if (!monthsContainer) return;
  ensureDashboardCalendarMonth();
  const firstMonth = parseIsoDate(state.dashboardCalendarMonth) || startOfMonth(new Date());
  const secondMonth = addMonths(firstMonth, 1);
  $("#range-calendar-title").textContent = `${formatMonthTitle(firstMonth)} - ${formatMonthTitle(secondMonth)}`;
  monthsContainer.innerHTML = [firstMonth, secondMonth].map((month) => renderCalendarMonth(month)).join("");
}

function formatMonthTitle(date) {
  return new Intl.DateTimeFormat("id-ID", {
    month: "short",
    year: "numeric",
  }).format(date);
}

function renderCalendarMonth(monthDate, range = state.dashboardDateRange, dateAttribute = "data-range-date") {
  const today = toIsoDate(new Date());
  const { from, to } = range;
  const monthStart = startOfMonth(monthDate);
  const monthEnd = endOfMonth(monthDate);
  const leadingBlankCount = monthStart.getDay();
  const days = [];
  for (let index = 0; index < leadingBlankCount; index += 1) {
    days.push(`<span class="range-day blank" aria-hidden="true"></span>`);
  }
  for (let day = 1; day <= monthEnd.getDate(); day += 1) {
    const date = new Date(monthDate.getFullYear(), monthDate.getMonth(), day);
    const iso = toIsoDate(date);
    const isStart = iso === from;
    const isEnd = iso === to;
    const isSelected = isStart || isEnd || (from && !to && iso === from);
    const isInRange = from && to && iso > from && iso < to;
    const classes = [
      "range-day",
      isSelected ? "selected" : "",
      isStart ? "range-start" : "",
      isEnd ? "range-end" : "",
      isInRange ? "in-range" : "",
      iso === today ? "today" : "",
    ]
      .filter(Boolean)
      .join(" ");
    days.push(
      `<button class="${classes}" type="button" ${dateAttribute}="${iso}" aria-label="${escapeHtml(iso)}">${day}</button>`
    );
  }

  return `
    <div class="range-month">
      <strong>${escapeHtml(formatMonthTitle(monthDate))}</strong>
      <div class="range-weekdays" aria-hidden="true">
        <span>Min</span><span>Sen</span><span>Sel</span><span>Rab</span><span>Kam</span><span>Jum</span><span>Sab</span>
      </div>
      <div class="range-days">${days.join("")}</div>
    </div>
  `;
}

function chooseDashboardDate(isoDate) {
  const { from, to } = state.dashboardDateRange;
  if (!from || to) {
    setDashboardRange(isoDate);
    return;
  }
  setDashboardRange(from, isoDate, { close: true });
}

function getPresetRange(value) {
  const today = new Date();
  const endDate = addDays(today, -1);
  if (value === "yesterday") {
    const iso = toIsoDate(endDate);
    return { from: iso, to: iso };
  }
  if (value === "month") {
    return {
      from: toIsoDate(startOfMonth(endDate)),
      to: toIsoDate(endDate),
    };
  }
  const days = Number(value);
  if (days) {
    return {
      from: toIsoDate(addDays(endDate, -(days - 1))),
      to: toIsoDate(endDate),
    };
  }
  return { from: "", to: "" };
}

function applyDashboardPreset(value) {
  const range = getPresetRange(value);
  if (range.from) setDashboardRange(range.from, range.to);
}

function ensureTeacherCalendarMonth() {
  if (state.teacherCalendarMonth) return;
  const base = parseIsoDate(state.teacherDateRange.from) || new Date();
  state.teacherCalendarMonth = toIsoDate(startOfMonth(base));
}

function getTeacherRangeLabel() {
  const { from, to } = state.teacherDateRange;
  if (!from && !to) return "Semua tanggal";
  if (from && !to) return `${formatShortDate(from)} - pilih akhir`;
  if (from === to) return formatShortDate(from);
  return `${formatShortDate(from)} - ${formatShortDate(to)}`;
}

function updateTeacherRangeLabel() {
  $("#teacher-date-range-label").textContent = getTeacherRangeLabel();
}

function setTeacherRange(from, to = "", { close = false } = {}) {
  const sortedFrom = from && to && to < from ? to : from;
  const sortedTo = from && to && to < from ? from : to;
  state.teacherDateRange = {
    from: sortedFrom || "",
    to: sortedTo || "",
  };
  if (state.teacherDateRange.from) {
    state.teacherCalendarMonth = toIsoDate(startOfMonth(parseIsoDate(state.teacherDateRange.from)));
  }
  updateTeacherRangeLabel();
  renderTeacherRangePicker();
  resetTeacherSelection();
  if (close) closeTeacherRangePicker();
}

function clearTeacherRange() {
  state.teacherDateRange = { from: "", to: "" };
  state.teacherCalendarMonth = toIsoDate(startOfMonth(new Date()));
  updateTeacherRangeLabel();
  renderTeacherRangePicker();
}

function toggleTeacherRangePicker() {
  const popover = $("#teacher-date-range-popover");
  const willOpen = popover.classList.contains("hidden");
  popover.classList.toggle("hidden", !willOpen);
  $("#teacher-date-range-trigger").setAttribute("aria-expanded", String(willOpen));
  if (willOpen) renderTeacherRangePicker();
}

function closeTeacherRangePicker() {
  $("#teacher-date-range-popover").classList.add("hidden");
  $("#teacher-date-range-trigger").setAttribute("aria-expanded", "false");
}

function renderTeacherRangePicker() {
  const monthsContainer = $("#teacher-range-calendar-months");
  if (!monthsContainer) return;
  ensureTeacherCalendarMonth();
  const firstMonth = parseIsoDate(state.teacherCalendarMonth) || startOfMonth(new Date());
  const secondMonth = addMonths(firstMonth, 1);
  $("#teacher-range-calendar-title").textContent = `${formatMonthTitle(firstMonth)} - ${formatMonthTitle(secondMonth)}`;
  monthsContainer.innerHTML = [firstMonth, secondMonth]
    .map((month) => renderCalendarMonth(month, state.teacherDateRange, "data-teacher-range-date"))
    .join("");
}

function chooseTeacherDate(isoDate) {
  const { from, to } = state.teacherDateRange;
  if (!from || to) {
    setTeacherRange(isoDate);
    return;
  }
  setTeacherRange(from, isoDate, { close: true });
}

function applyTeacherPreset(value) {
  const range = getPresetRange(value);
  if (range.from) setTeacherRange(range.from, range.to);
}

async function boot() {
  const session = await api("/api/me");
  if (session.user) {
    state.user = session.user;
    show("app");
    switchView(viewFromLocation(), { load: false, history: "replace" });
    try {
      await refreshAll();
    } catch (error) {
      showAppLoadError(error);
    }
    startPolling();
  } else {
    show("login");
  }
}

async function login(event) {
  event.preventDefault();
  $("#login-error").classList.add("hidden");
  try {
    const data = await api("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({
        email: $("#email").value,
        password: $("#password").value,
      }),
    });
    state.user = data.user;
    show("app");
    switchView(viewFromLocation(), { load: false, history: "replace" });
    try {
      await refreshAll();
    } catch (error) {
      showAppLoadError(error);
    }
    startPolling();
  } catch (error) {
    show("login");
    $("#login-error").textContent = "Email atau password tidak valid.";
    $("#login-error").classList.remove("hidden");
  }
}

async function logout() {
  await api("/api/auth/logout", { method: "POST" });
  state.user = null;
  state.selectedGroupId = null;
  setGroupNameEditing(false);
  renderGroupHeader();
  switchView(state.currentView, { load: false, history: "none" });
  stopPolling();
  show("login");
}

async function refreshAll() {
  await loadGroups();
  if (state.selectedGroupId) {
    await Promise.all([loadContacts(state.selectedGroupId), loadMessages({ preserveScroll: true })]);
  }
  if (state.currentView === "dashboard" || state.currentView === "priority" || state.currentView === "raw-data" || state.currentView === "teacher") {
    await loadDailyChanges();
  }
}

function startPolling() {
  stopPolling();
  state.pollTimer = setInterval(() => {
    refreshAll().catch(() => {});
  }, 5000);
}

function stopPolling() {
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}

async function loadGroups() {
  const request = ++state.groupsRequest;
  const query = encodeURIComponent($("#group-search").value.trim());
  const data = await api(`/api/groups?q=${query}`);
  if (request !== state.groupsRequest) return;
  state.groups = data.groups;
  const selected = state.groups.find((group) => Number(group.id) === Number(state.selectedGroupId));
  if (selected) renderGroupHeader(selected);
  renderGroups();
  renderDashboardGroupFilter();
  if (!state.selectedGroupId && state.groups.length) {
    await selectGroup(state.groups[0].id);
  }
}

function renderGroups() {
  const container = $("#group-list");
  if (!state.groups.length) {
    container.innerHTML = `<div class="empty-state">Belum ada pesan teks grup yang masuk.</div>`;
    return;
  }
  container.innerHTML = state.groups
    .map((group) => {
      const characters = Array.from(group.name);
      const name = characters.length > GROUP_LIST_NAME_LIMIT
        ? `${characters.slice(0, GROUP_LIST_NAME_LIMIT - 1).join("")}…`
        : group.name;
      return `
        <button class="group-item ${Number(state.selectedGroupId) === Number(group.id) ? "active" : ""}"
          data-group-id="${group.id}">
          <span class="group-row">
            <span class="group-name" title="${escapeHtml(group.name)}">${escapeHtml(name)}</span>
            <span class="group-time">${escapeHtml(formatTime(group.last_message_at))}</span>
          </span>
          <span class="last-message">${escapeHtml(truncate(group.last_message || "Belum ada pesan", 150))}</span>
          <span class="group-time">${Number(group.messages_today || 0)} pesan hari ini</span>
        </button>
      `;
    })
    .join("");
  container.querySelectorAll(".group-item").forEach((button) => {
    button.addEventListener("click", () => selectGroup(button.dataset.groupId));
  });
}

function renderGroupHeader(group) {
  $("#selected-group-name").textContent = group ? group.name : "Percakapan";
  $("#selected-group-wa-id").textContent = group?.wa_chat_id || "";
  $("#selected-group-meta").classList.toggle("hidden", !group?.wa_chat_id);
  $("#edit-group-name").classList.toggle("hidden", !group || state.user?.role !== "admin");
}

function setGroupNameEditing(editing) {
  $("#group-title-row").classList.toggle("hidden", editing);
  $("#group-name-form").classList.toggle("hidden", !editing);
  $("#group-name-error").textContent = "";
  if (editing) {
    const input = $("#group-name-input");
    input.value = $("#selected-group-name").textContent;
    input.focus();
    input.select();
  }
}

async function saveGroupName(event) {
  event.preventDefault();
  const groupId = Number(state.selectedGroupId);
  const input = $("#group-name-input");
  const saveButton = $("#save-group-name");
  if (!groupId || saveButton.disabled) return;
  $("#group-name-error").textContent = "";
  const editButton = $("#edit-group-name");
  const cancelButton = $("#cancel-group-name");
  saveButton.disabled = editButton.disabled = cancelButton.disabled = input.readOnly = true;
  let saved = false;
  try {
    const { name } = await api(`/api/groups/${groupId}/name`, {
      method: "POST",
      body: JSON.stringify({ name: input.value }),
    });
    const group = state.groups.find((item) => item.id === groupId);
    if (group) group.name = name;
    if (Number(state.selectedGroupId) === groupId) {
      $("#selected-group-name").textContent = name;
      setGroupNameEditing(false);
    }
    renderGroups();
    saved = true;
    loadGroups().catch(() => {});
  } catch (error) {
    if (Number(state.selectedGroupId) === groupId) {
      $("#group-name-error").textContent = error.message;
    }
  } finally {
    saveButton.disabled = editButton.disabled = cancelButton.disabled = input.readOnly = false;
    if (Number(state.selectedGroupId) === groupId) {
      if (saved) editButton.focus();
      else input.focus();
    }
  }
}

async function selectGroup(groupId, fallbackGroup) {
  if (Number(state.selectedGroupId) !== Number(groupId)) setGroupNameEditing(false);
  state.selectedGroupId = groupId;
  const group = state.groups.find((item) => Number(item.id) === Number(groupId)) || fallbackGroup;
  renderGroupHeader(group);
  renderGroups();
  await Promise.all([loadContacts(groupId), loadMessages({ preserveScroll: false })]);
}

async function loadContacts(groupId) {
  const data = await api(`/api/contacts?group_id=${encodeURIComponent(groupId)}`);
  if (Number(state.selectedGroupId) !== Number(groupId)) return;
  state.contacts = data.contacts;
  renderMembers();
}

function formatWhatsAppNumber(value) {
  const raw = String(value || "").trim();
  if (!raw) return "-";
  const withoutDomain = raw.includes("@") ? raw.split("@")[0] : raw;
  return withoutDomain || raw;
}

function renderMembers() {
  const container = $("#member-list");
  const empty = $("#member-empty");
  container.classList.toggle("hidden", !state.contacts.length);
  empty.classList.toggle("hidden", Boolean(state.contacts.length));
  empty.textContent = "Belum ada anggota dari pesan yang masuk.";
  container.innerHTML = state.contacts
    .map(
      (contact) => `
        <li class="member-item">
          <span class="member-name ${getSenderTone(contact.wa_contact_id || contact.id)}">${escapeHtml(contact.display_name || "-")}</span>
          <span class="member-number">${escapeHtml(formatWhatsAppNumber(contact.wa_contact_id))}</span>
        </li>
      `
    )
    .join("");
}

function dateToIsoStart(value) {
  return value ? `${value}T00:00:00+00:00` : "";
}

function dateToIsoEnd(value) {
  return value ? `${value}T23:59:59+00:00` : "";
}

async function loadMessages({ preserveScroll = true } = {}) {
  if (!state.selectedGroupId) return;
  const params = new URLSearchParams();
  params.set("limit", "120");
  if ($("#message-keyword").value.trim()) params.set("q", $("#message-keyword").value.trim());
  if ($("#from-filter").value) params.set("from", dateToIsoStart($("#from-filter").value));
  if ($("#to-filter").value) params.set("to", dateToIsoEnd($("#to-filter").value));
  const data = await api(`/api/groups/${state.selectedGroupId}/messages?${params.toString()}`);
  renderMessages(data.messages, { preserveScroll });
}

function renderMessages(messages, { preserveScroll = true } = {}) {
  const container = $("#message-list");
  const previousScrollTop = container.scrollTop;
  const distanceFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
  const wasNearBottom = distanceFromBottom < 80;
  const isNewGroup = Number(state.lastRenderedGroupId) !== Number(state.selectedGroupId);

  container.classList.toggle("empty-state", !messages.length);
  if (!messages.length) {
    container.innerHTML = "Tidak ada pesan teks untuk filter ini.";
    state.lastRenderedGroupId = state.selectedGroupId;
    return;
  }
  container.innerHTML = messages.map((message, index) => renderMessageBubble(message, messages[index - 1])).join("");

  if (!preserveScroll || isNewGroup || wasNearBottom) {
    container.scrollTop = container.scrollHeight;
  } else {
    container.scrollTop = previousScrollTop;
  }
  state.lastRenderedGroupId = state.selectedGroupId;
}

function switchView(view, { load = true, history = "push" } = {}) {
  state.currentView = view;
  const path = VIEW_ROUTES[view];
  if (history !== "none" && window.location.pathname !== path) {
    const method = history === "replace" ? "replaceState" : "pushState";
    window.history[method](null, "", path);
  }
  const isDashboard = view === "dashboard";
  const isPriority = view === "priority";
  const isRawData = view === "raw-data";
  const isTeacher = view === "teacher";
  const isChat = view === "chat";
  const isDailyView = isDashboard || isPriority || isRawData;
  const isWideView = isDailyView || isTeacher;
  $("#app-view").classList.toggle("dashboard-mode", isWideView);
  Object.keys(VIEW_ROUTES).forEach((name) => {
    const tab = $(`#${name}-tab`);
    const active = name === view;
    tab.classList.toggle("active", active);
    if (active) tab.setAttribute("aria-current", "page");
    else tab.removeAttribute("aria-current");
  });
  $(".sidebar").classList.toggle("hidden", isWideView);
  $("#chat-sidebar-tools").classList.toggle("hidden", isWideView);
  $("#chat-view").classList.toggle("hidden", !isChat);
  $("#inspector-view").classList.toggle("hidden", isWideView);
  $("#dashboard-view").classList.toggle("hidden", !isDailyView);
  $("#dashboard-summary-section").classList.toggle("hidden", !isDashboard);
  $("#dashboard-priority-section").classList.toggle("hidden", !isPriority);
  $("#dashboard-raw-section").classList.toggle("hidden", !isRawData);
  $("#teacher-view").classList.toggle("hidden", !isTeacher);
  if (isTeacher) {
    const chat = $("#teacher-chat-messages");
    chat.scrollTop = chat.scrollHeight;
  }
  if (isWideView && load) {
    loadDailyChanges().catch(() => {});
  }
}

function renderDashboardGroupFilter() {
  const current = $("#dashboard-group-filter").value;
  $("#dashboard-group-filter").innerHTML = `
    <option value="">Semua grup</option>
    ${state.groups
      .map((group) => `<option value="${group.id}">${escapeHtml(group.name)} (${escapeHtml(group.wa_chat_id)})</option>`)
      .join("")}
  `;
  $("#dashboard-group-filter").value = current;
}

function resetTeacherSelection() {
  state.teacherChatRequest?.abort();
  state.selectedTeacherKey = "";
  state.selectedStudentKey = "";
  state.selectedTeacherGroupId = "";
  state.teacherChatLoadedKey = "";
}

function appendDashboardFilters(params) {
  if ($("#dashboard-group-filter").value) params.set("group_id", $("#dashboard-group-filter").value);
  if (state.dashboardDateRange.from) params.set("from", state.dashboardDateRange.from);
  if (state.dashboardDateRange.to) params.set("to", state.dashboardDateRange.to);
  if ($("#dashboard-keyword-filter").value.trim()) params.set("q", $("#dashboard-keyword-filter").value.trim());
}

function appendTeacherFilters(params) {
  const teacherName = $("#teacher-name-filter")?.value.trim();
  const { from, to } = state.teacherDateRange;
  if (teacherName) params.set("teacher_name", teacherName);
  if (from) params.set("from", from);
  if (to) params.set("to", to);
}

async function loadDailyChanges() {
  const params = new URLSearchParams();
  params.set("limit", "500");
  if (state.currentView === "teacher") appendTeacherFilters(params);
  else appendDashboardFilters(params);
  const data = await api(`/api/daily-changes?${params.toString()}`);
  state.dailyChanges = data.daily_changes || [];
  state.dailyPage = 1;
  const summary = summarizeDailyChanges(state.dailyChanges, data.totals || {}, data.pagination || {});
  renderDailyChangeStats(summary);
  renderDashboardInsights(summary);
  renderDailyChangeChart(summary);
  renderDashboardBreakdowns(summary);
  renderTeacherDashboard();
  renderDailyChanges(state.dailyChanges);
}

function summarizeDailyChanges(rows, totals, pagination) {
  const dailyMap = new Map();
  rows.forEach((row) => {
    const date = row.report_date || "-";
    const current = dailyMap.get(date) || { date, count: 0, yes: 0, no: 0, unknown: 0, botActive: 0 };
    current.count += 1;
    if (isYes(row.changed)) current.yes += 1;
    else if (isNo(row.changed)) current.no += 1;
    else current.unknown += 1;
    if (isYes(row.bot)) current.botActive += 1;
    dailyMap.set(date, current);
  });
  const dailySeries = Array.from(dailyMap.values()).sort((a, b) => a.date.localeCompare(b.date));
  const groups = countBy(
    rows,
    (row) => row.group_id,
    (row) => row.group_name || row.wa_chat_id || row.group_id
  );
  const changedRows = rows.filter((row) => isYes(row.changed));
  const unchangedRows = rows.filter((row) => isNo(row.changed));
  const botActiveRows = rows.filter((row) => isYes(row.bot));
  const botInactiveRows = rows.filter((row) => isNo(row.bot));
  const bots = countBy(rows, (row) => row.bot || "-", (row) => row.bot || "-");
  const changers = countBy(rows, (row) => row.changed_by || "-", (row) => row.changed_by || "-");
  const changeTypes = countBy(rows, (row) => row.changed || "-", (row) => row.changed || "-");
  const teachers = countBy(rows, (row) => row.teacher_name || "-", (row) => row.teacher_name || "-");
  const changedTeachers = countBy(changedRows, (row) => row.teacher_name || "-", (row) => row.teacher_name || "-");
  const students = countBy(rows, (row) => row.student_name || "-", (row) => row.student_name || "-");
  const changedGroups = countBy(
    changedRows,
    (row) => row.group_id,
    (row) => row.group_name || row.wa_chat_id || row.group_id
  );
  const missingChatGroups = buildMissingChatGroupList(rows);
  const latestPoint = dailySeries[dailySeries.length - 1] || { date: "", count: 0 };
  const previousPoint = dailySeries[dailySeries.length - 2] || { date: "", count: 0 };
  const peakPoint = dailySeries.reduce(
    (peak, point) => (point.yes > peak.yes ? point : peak),
    { date: "", count: 0, yes: 0, no: 0, unknown: 0 }
  );
  const totalRows = Number(totals.rows || rows.length || 0);
  const changedCount = changedRows.length;
  const unchangedCount = unchangedRows.length;
  const botActiveCount = botActiveRows.length;
  const botInactiveCount = botInactiveRows.length;

  return {
    rows,
    totals,
    pagination,
    dailySeries,
    recentSeries: dailySeries.slice(-14),
    groups,
    bots,
    changers,
    changeTypes,
    teachers,
    changedTeachers,
    students,
    changedGroups,
    missingChatGroups,
    latestPoint,
    previousPoint,
    peakPoint,
    latestDelta: (latestPoint.yes || 0) - (previousPoint.yes || 0),
    totalRows,
    changedCount,
    unchangedCount,
    botActiveCount,
    botInactiveCount,
    changedRate: percent(changedCount, rows.length),
    botActiveRate: percent(botActiveCount, rows.length),
    isTruncated: Number(pagination.returned || rows.length) < totalRows,
  };
}

function renderDailyChangeStats(summary) {
  const latestLabel = summary.latestPoint.date ? formatShortDate(summary.latestPoint.date) : "-";
  $("#daily-change-stats").innerHTML = [
    [compactNumber(summary.totalRows), "Catatan dicek", summary.isTruncated ? "Agregasi memakai data terbaru" : `${compactNumber(summary.groups.length)} grup dalam filter`],
    [`${summary.changedRate}%`, "Berubah = Ya", `${compactNumber(summary.changedCount)} Ya, ${compactNumber(summary.unchangedCount)} Tidak`],
    [`${summary.botActiveRate}%`, "Bot aktif", `${compactNumber(summary.botActiveCount)} true, ${compactNumber(summary.botInactiveCount)} false`],
    [compactNumber(summary.latestPoint.yes || 0), `Ya pada ${latestLabel}`, formatDelta(summary.latestDelta)],
  ]
    .map(
      ([value, label, helper]) => `
        <div class="stat dashboard-stat">
          <span class="stat-value">${escapeHtml(value)}</span>
          <span class="stat-label">${escapeHtml(label)}</span>
          <span class="stat-helper">${escapeHtml(helper)}</span>
        </div>
      `
    )
    .join("");
}

function formatDelta(value) {
  if (!value) return "Sama dengan hari sebelumnya";
  return `${value > 0 ? "+" : ""}${compactNumber(value)} dari hari sebelumnya`;
}

function renderDashboardInsights(summary) {
  const topChangedGroup = summary.changedGroups[0] || summary.groups[0];
  const topChangedTeacher = summary.changedTeachers[0] || summary.teachers[0];
  const topChanger = summary.changers[0];
  const peakPoint = summary.peakPoint;
  if (!summary.rows.length) {
    $("#dashboard-insights").innerHTML = `
      <div class="insight-empty">
        Belum ada data perubahan harian untuk filter ini.
      </div>
    `;
    return;
  }

  $("#dashboard-insights").innerHTML = `
    <div class="insight-item">
      <span class="insight-kicker">Puncak berubah</span>
      <strong>${escapeHtml(formatShortDate(peakPoint.date))}</strong>
      <span>${compactNumber(peakPoint.yes)} Ya dari ${compactNumber(peakPoint.count)} catatan</span>
    </div>
    <div class="insight-item">
      <span class="insight-kicker">Guru paling sering berubah</span>
      <strong>${escapeHtml(truncate(topChangedTeacher?.label || "-", 46))}</strong>
      <span>${compactNumber(topChangedTeacher?.count || 0)} catatan Berubah = Ya</span>
    </div>
    <div class="insight-item">
      <span class="insight-kicker">Grup prioritas</span>
      <strong>${escapeHtml(truncate(topChangedGroup?.label || "-", 46))}</strong>
      <span>${escapeHtml(truncate(topChanger?.label || "-", 32))} pengubah paling dominan</span>
    </div>
  `;
}

function renderDailyChangeChart(summary) {
  const container = $("#daily-change-chart");
  const caption = $("#daily-change-chart-caption");
  if (!summary.recentSeries.length) {
    container.classList.add("empty-state");
    container.innerHTML = "Belum ada data untuk chart harian.";
    caption.textContent = "";
    return;
  }

  const maxCount = Math.max(...summary.recentSeries.map((point) => point.count), 1);
  container.classList.remove("empty-state");
  container.innerHTML = `
    <div class="daily-chart-bars" style="--chart-count: ${summary.recentSeries.length}">
      ${summary.recentSeries
        .map((point) => {
          const height = Math.max(8, Math.round((point.count / maxCount) * 100));
          const yesShare = percent(point.yes, point.count);
          const noShare = percent(point.no, point.count);
          const unknownShare = Math.max(0, 100 - yesShare - noShare);
          return `
            <button class="daily-bar" type="button" data-date="${escapeHtml(point.date)}"
              style="--bar-height: ${height}%"
              aria-label="${escapeHtml(`${point.yes} Ya, ${point.no} Tidak pada ${point.date}`)}">
              <span class="daily-bar-value">${compactNumber(point.yes)} Ya</span>
              <span class="daily-bar-fill stacked-bar">
                <span class="stack-segment yes" style="height: ${Math.max(point.yes ? 8 : 0, yesShare)}%"></span>
                <span class="stack-segment no" style="height: ${Math.max(point.no ? 8 : 0, noShare)}%"></span>
                <span class="stack-segment unknown" style="height: ${Math.max(point.unknown ? 8 : 0, unknownShare)}%"></span>
              </span>
              <span class="daily-bar-label">${escapeHtml(formatShortDate(point.date))}</span>
            </button>
          `;
        })
        .join("")}
    </div>
    <div class="chart-legend" aria-hidden="true">
      <span><i class="yes"></i>Ya</span>
      <span><i class="no"></i>Tidak</span>
      <span><i class="unknown"></i>Kosong</span>
    </div>
  `;
  caption.textContent = summary.isTruncated
    ? "300 catatan terbaru"
    : `${compactNumber(summary.changedCount)} Ya dari ${compactNumber(summary.rows.length)} catatan`;
}

function renderDashboardBreakdowns(summary) {
  const container = $("#dashboard-breakdowns");
  if (!summary.rows.length) {
    container.classList.remove("missing-chat-list");
    container.innerHTML = `<div class="empty-state breakdown-empty">Belum ada data harian untuk filter ini.</div>`;
    return;
  }

  container.classList.add("missing-chat-list");
  container.innerHTML = renderMissingChatGroups(summary.missingChatGroups);
}

function buildMissingChatGroupList(rows) {
  const grouped = new Map();
  rows
    .filter((row) => !row.chat_group_id)
    .forEach((row) => {
      const key = String(row.group_id || "-").trim() || "-";
      const current = grouped.get(key) || {
        key,
        latestDate: "",
        count: 0,
        pairs: [],
        pairKeys: new Set(),
      };
      const teacher = row.teacher_name || "-";
      const student = row.student_name || "-";
      const pairKey = `${teacher}\n${student}`;
      current.count += 1;
      if (!current.latestDate || String(row.report_date || "").localeCompare(current.latestDate) > 0) {
        current.latestDate = row.report_date || "";
      }
      if (!current.pairKeys.has(pairKey)) {
        current.pairKeys.add(pairKey);
        current.pairs.push({ teacher, student });
      }
      grouped.set(key, current);
    });

  return Array.from(grouped.values())
    .sort((left, right) => {
      const byDate = String(right.latestDate || "").localeCompare(String(left.latestDate || ""));
      if (byDate) return byDate;
      return right.count - left.count;
    })
    .map(({ pairKeys, ...item }) => item);
}

function renderMissingChatGroups(items) {
  if (!items.length) {
    return `
      <div class="empty-state breakdown-empty missing-chat-empty">
        Semua Group ID pada filter ini sudah ketemu di tabel chat.
      </div>
    `;
  }

  return `
    <div class="breakdown-column missing-chat-column">
      <h4>Group ID tidak ketemu di tabel chat</h4>
      <div class="missing-chat-rows">
        ${items
          .map((item, index) => {
            const visiblePairs = item.pairs.slice(0, 3);
            const hiddenPairCount = Math.max(0, item.pairs.length - visiblePairs.length);
            return `
              <div class="rank-row missing-chat-row">
                <span class="rank-index">${index + 1}</span>
                <span class="rank-copy missing-chat-copy">
                  <strong>${escapeHtml(item.key)}</strong>
                  <span class="missing-chat-meta">${compactNumber(item.count)} catatan | terakhir ${escapeHtml(formatShortDate(item.latestDate))}</span>
                  <span class="missing-chat-pairs">
                    ${visiblePairs
                      .map(
                        (pair) => `
                          <span class="missing-chat-pair">
                            <b>Guru:</b> ${escapeHtml(pair.teacher)} <b>Murid:</b> ${escapeHtml(pair.student)}
                          </span>
                        `
                      )
                      .join("")}
                    ${hiddenPairCount ? `<span class="missing-chat-more">+${compactNumber(hiddenPairCount)} pasangan lain</span>` : ""}
                  </span>
                </span>
              </div>
            `;
          })
          .join("")}
      </div>
    </div>
  `;
}

function getDailySortValue(row, key) {
  return String(row[key] ?? "").trim();
}

function sortDailyChanges(rows) {
  const { key, direction } = state.dailySort;
  const multiplier = direction === "asc" ? 1 : -1;
  const collator = new Intl.Collator("id", {
    numeric: true,
    sensitivity: "base",
  });
  return rows
    .map((row, index) => ({ row, index }))
    .sort((leftItem, rightItem) => {
      const left = getDailySortValue(leftItem.row, key);
      const right = getDailySortValue(rightItem.row, key);
      const result = collator.compare(left, right);
      if (result) return result * multiplier;
      return leftItem.index - rightItem.index;
    })
    .map((item) => item.row);
}

function updateDailySortHeaders() {
  document.querySelectorAll("[data-daily-sort]").forEach((button) => {
    const isActive = button.dataset.dailySort === state.dailySort.key;
    button.classList.toggle("active", isActive);
    button.classList.toggle("asc", isActive && state.dailySort.direction === "asc");
    button.classList.toggle("desc", isActive && state.dailySort.direction === "desc");
    button.setAttribute("aria-pressed", String(isActive));
    const header = button.closest("th");
    if (header) {
      header.setAttribute("aria-sort", isActive ? (state.dailySort.direction === "asc" ? "ascending" : "descending") : "none");
    }
  });
}

function updateDailyPagination(totalRows) {
  const pageCount = Math.max(1, Math.ceil(totalRows / state.dailyPageSize));
  state.dailyPage = Math.min(Math.max(state.dailyPage, 1), pageCount);
  const start = totalRows ? (state.dailyPage - 1) * state.dailyPageSize + 1 : 0;
  const end = Math.min(state.dailyPage * state.dailyPageSize, totalRows);
  $("#daily-page-size").value = String(state.dailyPageSize);
  $("#daily-page-info").textContent = totalRows
    ? `${start}-${end} dari ${totalRows} data | Halaman ${state.dailyPage}/${pageCount}`
    : "0 data";
  $("#daily-prev-page").disabled = state.dailyPage <= 1;
  $("#daily-next-page").disabled = state.dailyPage >= pageCount;
}

function renderDailyChanges(rows) {
  const container = $("#daily-change-table");
  updateDailySortHeaders();
  updateDailyPagination(rows.length);
  if (!rows.length) {
    container.innerHTML = `<tr><td colspan="7" class="table-empty">Belum ada data harian untuk filter ini.</td></tr>`;
    return;
  }
  const startIndex = (state.dailyPage - 1) * state.dailyPageSize;
  const visibleRows = sortDailyChanges(rows).slice(startIndex, startIndex + state.dailyPageSize);
  container.innerHTML = visibleRows
    .map(
      (row) => `
        <tr>
          <td>
            <button class="daily-group-button" type="button" data-group-id="${escapeHtml(row.group_id)}">
              ${escapeHtml(row.group_id)}
            </button>
          </td>
          <td class="date-cell">${escapeHtml(row.report_date || "-")}</td>
          <td>${escapeHtml(row.teacher_name || "-")}</td>
          <td>${escapeHtml(row.student_name || "-")}</td>
          <td>${renderStatusBadge(row.bot, "bot")}</td>
          <td>${renderStatusBadge(row.changed, "changed")}</td>
          <td>${renderStatusBadge(row.changed_by, "changer")}</td>
        </tr>
      `
    )
    .join("");
}

function getTeacherKey(row) {
  return String(row.teacher_name || "-").trim() || "-";
}

function getStudentKey(row) {
  return String(row.student_name || "-").trim() || "-";
}

function buildTeacherSummaries(rows) {
  const summaries = new Map();
  rows.forEach((row) => {
    const key = getTeacherKey(row);
    const current = summaries.get(key) || {
      key,
      label: key,
      totalCount: 0,
      changedCount: 0,
      latestDate: "",
      studentCount: new Set(),
    };
    current.totalCount += 1;
    if (isYes(row.changed)) current.changedCount += 1;
    if ((row.report_date || "") > current.latestDate) current.latestDate = row.report_date || "";
    current.studentCount.add(getStudentKey(row));
    summaries.set(key, current);
  });
  return Array.from(summaries.values()).sort(
    (a, b) =>
      b.changedCount - a.changedCount ||
      b.totalCount - a.totalCount ||
      String(a.label).localeCompare(String(b.label), "id")
  );
}

function buildStudentSummaries(rows, teacherKey) {
  const summaries = new Map();
  rows
    .filter((row) => getTeacherKey(row) === teacherKey)
    .forEach((row) => {
      const key = getStudentKey(row);
      const current = summaries.get(key) || {
        key,
        label: key,
        totalCount: 0,
        changedCount: 0,
        latestDate: "",
        latestRow: null,
      };
      current.totalCount += 1;
      if (isYes(row.changed)) current.changedCount += 1;
      if (!current.latestRow || (row.report_date || "") > (current.latestRow.report_date || "")) {
        current.latestRow = row;
      }
      if ((row.report_date || "") > current.latestDate) current.latestDate = row.report_date || "";
      summaries.set(key, current);
    });
  return Array.from(summaries.values()).sort(
    (a, b) =>
      b.changedCount - a.changedCount ||
      b.totalCount - a.totalCount ||
      String(a.label).localeCompare(String(b.label), "id")
  );
}

function getTeacherChatRangeQuery() {
  const params = new URLSearchParams();
  params.set("limit", "120");
  return params;
}

function getTeacherChatLoadedKey() {
  return [
    state.selectedTeacherKey || "",
    state.selectedStudentKey || "",
    state.selectedTeacherGroupId || "",
  ].join("|");
}

function renderTeacherDashboard() {
  const teacherContainer = $("#teacher-list");
  const studentContainer = $("#teacher-student-list");
  if (!teacherContainer || !studentContainer) return;

  const teachers = buildTeacherSummaries(state.dailyChanges);
  if (!teachers.length) {
    resetTeacherSelection();
    teacherContainer.classList.add("empty-state");
    teacherContainer.innerHTML = "Belum ada data guru untuk filter ini.";
    studentContainer.classList.add("empty-state");
    studentContainer.innerHTML = "Pilih guru untuk melihat murid.";
    renderTeacherChatEmpty("Pilih murid untuk melihat chat.");
    return;
  }

  if (!teachers.some((teacher) => teacher.key === state.selectedTeacherKey)) {
    state.selectedTeacherKey = teachers[0].key;
    state.selectedStudentKey = "";
    state.selectedTeacherGroupId = "";
  }

  teacherContainer.classList.remove("empty-state");
  teacherContainer.innerHTML = teachers
    .map((teacher) => {
      return `
        <button class="teacher-list-item ${teacher.key === state.selectedTeacherKey ? "active" : ""}" type="button"
          aria-pressed="${teacher.key === state.selectedTeacherKey}"
          data-teacher-key="${escapeHtml(teacher.key)}">
          <span class="teacher-item-main">
            <strong>${escapeHtml(truncate(teacher.label, 54))}</strong>
            <span>${compactNumber(teacher.studentCount.size)} murid | ${compactNumber(teacher.totalCount)} catatan | ${compactNumber(teacher.changedCount)} berubah</span>
          </span>
        </button>
      `;
    })
    .join("");

  renderTeacherStudents();
}

function renderTeacherStudents() {
  const container = $("#teacher-student-list");
  if (!container) return;
  const students = buildStudentSummaries(state.dailyChanges, state.selectedTeacherKey);

  if (!students.length) {
    state.selectedStudentKey = "";
    state.selectedTeacherGroupId = "";
    container.classList.add("empty-state");
    container.innerHTML = "Belum ada murid untuk guru ini.";
    renderTeacherChatEmpty("Pilih murid untuk melihat chat.");
    return;
  }

  if (!students.some((student) => student.key === state.selectedStudentKey)) {
    state.selectedStudentKey = students[0].key;
    state.selectedTeacherGroupId = students[0].latestRow?.group_id || "";
  }

  container.classList.remove("empty-state");
  container.innerHTML = students
    .map((student) => {
      const row = student.latestRow || {};
      const isActive =
        student.key === state.selectedStudentKey && String(row.group_id || "") === String(state.selectedTeacherGroupId || "");
      return `
        <button class="teacher-list-item ${isActive ? "active" : ""}" type="button"
          aria-pressed="${isActive}"
          data-student-key="${escapeHtml(student.key)}"
          data-group-id="${escapeHtml(row.group_id || "")}">
          <span class="teacher-item-main">
            <strong>${escapeHtml(truncate(student.label, 54))}</strong>
            <span>${compactNumber(student.totalCount)} catatan | ${compactNumber(student.changedCount)} berubah</span>
          </span>
        </button>
      `;
    })
    .join("");

  loadTeacherChatIfNeeded();
}

function renderTeacherChatEmpty(message) {
  const container = $("#teacher-chat-messages");
  container.classList.add("empty-state");
  container.innerHTML = escapeHtml(message);
}

function renderTeacherChatMessages(messages) {
  const container = $("#teacher-chat-messages");
  container.classList.toggle("empty-state", !messages.length);
  if (!messages.length) {
    container.innerHTML = "Belum ada pesan teks untuk filter ini.";
    return;
  }
  container.innerHTML = messages.map((message, index) => renderMessageBubble(message, messages[index - 1])).join("");
  container.scrollTop = container.scrollHeight;
}

async function loadTeacherChatIfNeeded() {
  const loadedKey = getTeacherChatLoadedKey();
  if (state.currentView !== "teacher" || loadedKey === state.teacherChatLoadedKey) return;
  state.teacherChatLoadedKey = loadedKey;
  state.teacherChatRequest?.abort();
  if (!state.selectedTeacherGroupId) {
    renderTeacherChatEmpty("Chat untuk murid ini belum ditemukan.");
    return;
  }
  const container = $("#teacher-chat-messages");
  container.classList.add("empty-state");
  container.innerHTML = "Memuat percakapan...";
  const params = getTeacherChatRangeQuery();
  params.set("group_id", state.selectedTeacherGroupId);
  const request = new AbortController();
  state.teacherChatRequest = request;
  try {
    const data = await api(`/api/chats?${params.toString()}`, { signal: request.signal });
    if (!request.signal.aborted) renderTeacherChatMessages(data.messages || []);
  } catch {
    if (!request.signal.aborted) renderTeacherChatEmpty("Chat untuk murid ini belum ditemukan.");
  } finally {
    if (state.teacherChatRequest === request) state.teacherChatRequest = null;
  }
}

function closeChatModal() {
  $("#chat-modal").classList.add("hidden");
}

function renderChatModalMessages(messages) {
  const container = $("#chat-modal-messages");
  container.classList.toggle("empty-state", !messages.length);
  if (!messages.length) {
    container.innerHTML = "Belum ada pesan teks untuk grup ini.";
    return;
  }
  container.innerHTML = messages.map((message, index) => renderMessageBubble(message, messages[index - 1])).join("");
  container.scrollTop = container.scrollHeight;
}

async function openDashboardChat(groupId) {
  const modal = $("#chat-modal");
  const messagesContainer = $("#chat-modal-messages");
  $("#chat-modal-title").textContent = "Percakapan";
  $("#chat-modal-meta").textContent = groupId;
  messagesContainer.classList.add("empty-state");
  messagesContainer.innerHTML = "Memuat percakapan...";
  modal.classList.remove("hidden");

  try {
    const data = await api(`/api/chats?group_id=${encodeURIComponent(groupId)}&limit=120`);
    const group = data.group || {};
    $("#chat-modal-title").textContent = group.name || "Percakapan";
    $("#chat-modal-meta").textContent = group.wa_chat_id || groupId;
    renderChatModalMessages(data.messages || []);
  } catch (error) {
    messagesContainer.classList.add("empty-state");
    messagesContainer.innerHTML = "Chat untuk Group ID ini belum ditemukan.";
  }
}

async function runGlobalSearch() {
  const keyword = $("#global-search").value.trim();
  if (!keyword) {
    $("#search-results").innerHTML = "";
    return;
  }
  const data = await api(`/api/search?q=${encodeURIComponent(keyword)}`);
  renderSearchResults(data.results);
}

function renderSearchResults(results) {
  const container = $("#search-results");
  if (!results.length) {
    container.innerHTML = `<div class="result-context">Tidak ada hasil.</div>`;
    return;
  }
  container.innerHTML = results
    .map(
      (result) => `
        <div class="search-result" data-group-id="${result.group_id}">
          <div class="result-context">
            ${escapeHtml(result.group_name)} | ${escapeHtml(result.sender_name)} | ${escapeHtml(formatTime(result.wa_timestamp))}
          </div>
          <div class="result-body">${escapeHtml(truncate(result.body, 180))}</div>
        </div>
      `
    )
    .join("");
  container.querySelectorAll(".search-result").forEach((item, index) => {
    item.addEventListener("click", async () => {
      await selectGroup(item.dataset.groupId, { name: results[index].group_name });
    });
  });
}

on("#login-form", "submit", login);
on("#logout-button", "click", logout);
Object.keys(VIEW_ROUTES).forEach((view) => {
  on(`#${view}-tab`, "click", (event) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    switchView(view);
  });
});
window.addEventListener("popstate", () => {
  switchView(viewFromLocation(), { load: Boolean(state.user), history: "none" });
});
on("#refresh-button", "click", () => refreshAll());
on("#group-search", "input", () => loadGroups().catch(() => {}));
on("#group-list", "scroll", ({ currentTarget }) => {
  currentTarget.classList.add("is-scrolling");
  clearTimeout(groupScrollTimer);
  groupScrollTimer = setTimeout(() => currentTarget.classList.remove("is-scrolling"), 650);
});
on("#edit-group-name", "click", () => setGroupNameEditing(true));
on("#cancel-group-name", "click", () => {
  setGroupNameEditing(false);
  $("#edit-group-name").focus();
});
on("#group-name-form", "submit", saveGroupName);
on("#message-keyword", "keydown", (event) => {
  if (event.key === "Enter") loadMessages({ preserveScroll: false });
});
on("#from-filter", "change", () => loadMessages({ preserveScroll: false }));
on("#to-filter", "change", () => loadMessages({ preserveScroll: false }));
on("#reset-filter", "click", () => {
  $("#message-keyword").value = "";
  $("#from-filter").value = "";
  $("#to-filter").value = "";
  loadMessages({ preserveScroll: false });
});
on("#global-search-button", "click", runGlobalSearch);
on("#global-search", "keydown", (event) => {
  if (event.key === "Enter") runGlobalSearch();
});
on("#dashboard-apply-filter", "click", () => loadDailyChanges());
on("#dashboard-reset-filter", "click", () => {
  $("#dashboard-group-filter").value = "";
  clearDashboardRange();
  $("#dashboard-keyword-filter").value = "";
  resetTeacherSelection();
  loadDailyChanges();
});
on("#dashboard-keyword-filter", "keydown", (event) => {
  if (event.key === "Enter") loadDailyChanges();
});
on("#teacher-apply-filter", "click", () => {
  resetTeacherSelection();
  loadDailyChanges();
});
on("#teacher-name-filter", "keydown", (event) => {
  if (event.key === "Enter") {
    resetTeacherSelection();
    loadDailyChanges();
  }
});
on("#teacher-reset-filter", "click", () => {
  $("#teacher-name-filter").value = "";
  clearTeacherRange();
  resetTeacherSelection();
  loadDailyChanges();
});
document.querySelectorAll("[data-daily-sort]").forEach((button) => {
  button.addEventListener("click", () => {
    const key = button.dataset.dailySort;
    if (state.dailySort.key === key) {
      state.dailySort.direction = state.dailySort.direction === "asc" ? "desc" : "asc";
    } else {
      state.dailySort = { key, direction: "asc" };
    }
    state.dailyPage = 1;
    renderDailyChanges(state.dailyChanges);
  });
});
on("#daily-page-size", "change", () => {
  state.dailyPageSize = Number($("#daily-page-size").value) || 20;
  state.dailyPage = 1;
  renderDailyChanges(state.dailyChanges);
});
on("#daily-prev-page", "click", () => {
  state.dailyPage -= 1;
  renderDailyChanges(state.dailyChanges);
});
on("#daily-next-page", "click", () => {
  state.dailyPage += 1;
  renderDailyChanges(state.dailyChanges);
});
on("#dashboard-date-range-trigger", "click", toggleDashboardRangePicker);
on("#range-prev-month", "click", () => {
  ensureDashboardCalendarMonth();
  state.dashboardCalendarMonth = toIsoDate(addMonths(parseIsoDate(state.dashboardCalendarMonth), -1));
  renderDashboardRangePicker();
});
on("#range-next-month", "click", () => {
  ensureDashboardCalendarMonth();
  state.dashboardCalendarMonth = toIsoDate(addMonths(parseIsoDate(state.dashboardCalendarMonth), 1));
  renderDashboardRangePicker();
});
on("#dashboard-date-range-popover", "click", (event) => {
  event.stopPropagation();
  const presetButton = event.target.closest("[data-range-preset]");
  if (presetButton) {
    applyDashboardPreset(presetButton.dataset.rangePreset);
    return;
  }

  const dateButton = event.target.closest("[data-range-date]");
  if (dateButton) chooseDashboardDate(dateButton.dataset.rangeDate);
});
on("#teacher-date-range-trigger", "click", toggleTeacherRangePicker);
on("#teacher-range-prev-month", "click", () => {
  ensureTeacherCalendarMonth();
  state.teacherCalendarMonth = toIsoDate(addMonths(parseIsoDate(state.teacherCalendarMonth), -1));
  renderTeacherRangePicker();
});
on("#teacher-range-next-month", "click", () => {
  ensureTeacherCalendarMonth();
  state.teacherCalendarMonth = toIsoDate(addMonths(parseIsoDate(state.teacherCalendarMonth), 1));
  renderTeacherRangePicker();
});
on("#teacher-date-range-popover", "click", (event) => {
  event.stopPropagation();
  const presetButton = event.target.closest("[data-teacher-range-preset]");
  if (presetButton) {
    applyTeacherPreset(presetButton.dataset.teacherRangePreset);
    return;
  }

  const dateButton = event.target.closest("[data-teacher-range-date]");
  if (dateButton) chooseTeacherDate(dateButton.dataset.teacherRangeDate);
});
on("#dashboard-view", "click", (event) => {
  const bar = event.target.closest(".daily-bar");
  if (bar) {
    setDashboardRange(bar.dataset.date, bar.dataset.date);
    loadDailyChanges();
    return;
  }

  const chatButton = event.target.closest(".dashboard-chat-link, .daily-group-button");
  if (chatButton) openDashboardChat(chatButton.dataset.groupId);
});
on("#teacher-view", "click", (event) => {
  const teacherButton = event.target.closest("[data-teacher-key]");
  if (teacherButton) {
    state.selectedTeacherKey = teacherButton.dataset.teacherKey;
    state.selectedStudentKey = "";
    state.selectedTeacherGroupId = "";
    renderTeacherDashboard();
    return;
  }

  const studentButton = event.target.closest("[data-student-key]");
  if (studentButton) {
    state.selectedStudentKey = studentButton.dataset.studentKey;
    state.selectedTeacherGroupId = studentButton.dataset.groupId;
    state.teacherChatLoadedKey = "";
    renderTeacherStudents();
  }
});
on("#chat-modal-close", "click", closeChatModal);
on("#chat-modal", "click", (event) => {
  if (event.target.id === "chat-modal") closeChatModal();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") closeDashboardRangePicker();
  if (event.key === "Escape") closeTeacherRangePicker();
  if (event.key === "Escape" && !$("#chat-modal").classList.contains("hidden")) {
    closeChatModal();
  }
});
document.addEventListener("click", (event) => {
  if (!event.target.closest("#dashboard-date-range")) closeDashboardRangePicker();
  if (!event.target.closest("#teacher-date-range")) closeTeacherRangePicker();
});

clearDashboardRange();
clearTeacherRange();
boot().catch(() => show("login"));
