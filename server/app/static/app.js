"use strict";

const $ = (sel, root = document) => root.querySelector(sel);
const COLORS = ["#ea580c", "#2563eb", "#16a34a", "#9333ea"];
const STALE_S = 90;

const state = { heaters: {}, agentOnline: null, alarms: [], es: null, cards: {} };

// ------------------------------------------------------------------ API
async function api(path, opts = {}) {
  const res = await fetch(path, {
    credentials: "same-origin",
    headers: opts.body ? { "Content-Type": "application/json" } : {},
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* leer */ }
  if (res.status === 401 && path !== "/api/login") { showLogin(); throw new Error("Nicht angemeldet"); }
  if (!res.ok) throw new Error((data && (data.detail || data.message)) || `Fehler ${res.status}`);
  return data;
}

function toast(msg, bad = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = "toast" + (bad ? " bad" : "");
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => (t.hidden = true), 5000);
}

// --------------------------------------------------------------- Login
function showLogin() {
  if (state.es) { state.es.close(); state.es = null; }
  $("#app-view").hidden = true;
  $("#login-view").hidden = false;
}

$("#login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const err = $("#login-error");
  err.hidden = true;
  try {
    await api("/api/login", { method: "POST", body: { username: f.get("username"), password: f.get("password") } });
    e.target.reset();
    startApp();
  } catch (ex) {
    err.textContent = ex.message;
    err.hidden = false;
  }
});

$("#logout").addEventListener("click", async () => {
  await api("/api/logout", { method: "POST" }).catch(() => {});
  showLogin();
});

// ----------------------------------------------------------------- App
async function startApp() {
  $("#login-view").hidden = true;
  $("#app-view").hidden = false;
  connectEvents();
  loadHistory();
  initPush();
}

function connectEvents() {
  if (state.es) state.es.close();
  const es = new EventSource("/api/events");
  state.es = es;
  es.addEventListener("snapshot", (e) => {
    const s = JSON.parse(e.data);
    state.agentOnline = s.agent_online;
    state.heaters = {};
    for (const h of s.heaters) state.heaters[h.id] = h;
    state.alarms = s.alarms;
    renderAll();
  });
  es.onmessage = (e) => {
    const ev = JSON.parse(e.data);
    if (ev.type === "heater") { state.heaters[ev.data.id] = ev.data; renderHeater(ev.data); }
    else if (ev.type === "agent") { state.agentOnline = ev.online; renderAgent(); renderAll(); }
    else if (ev.type === "alarm") { state.alarms.unshift(ev.data); renderEvents(); renderBanner(); }
  };
  es.onerror = async () => {
    // Bei abgelaufener Sitzung liefert /api/me 401 -> Login.
    es.close();
    try { await api("/api/me"); setTimeout(connectEvents, 3000); } catch { /* Login angezeigt */ }
  };
}

function renderAll() {
  renderAgent();
  renderBanner();
  renderEvents();
  for (const h of Object.values(state.heaters)) renderHeater(h);
}

function renderAgent() {
  const p = $("#agent-pill");
  if (state.agentOnline === true) { p.textContent = "Werkstatt online"; p.className = "pill ok"; }
  else if (state.agentOnline === false) { p.textContent = "Werkstatt offline"; p.className = "pill bad"; }
  else { p.textContent = "unbekannt"; p.className = "pill"; }
}

function renderBanner() {
  const b = $("#banner");
  const now = Date.now() / 1000;
  const recent = state.alarms.find((a) => a.level === "critical" && now - a.ts < 3600);
  if (recent) { b.textContent = "⚠ " + recent.message; b.hidden = false; }
  else if (state.agentOnline === false) { b.textContent = "Werkstatt-PC ist offline – keine Steuerung möglich."; b.hidden = false; }
  else b.hidden = true;
}

const fmtTime = (ts) => new Date(ts * 1000).toLocaleString("de-DE", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

function renderEvents() {
  const ul = $("#events");
  ul.replaceChildren();
  if (!state.alarms.length) { ul.innerHTML = '<li class="muted">Keine Ereignisse</li>'; return; }
  for (const a of state.alarms.slice(0, 15)) {
    const li = document.createElement("li");
    const t = document.createElement("time");
    t.textContent = fmtTime(a.ts);
    const span = document.createElement("span");
    span.className = a.level || "";
    span.textContent = (a.name ? a.name + ": " : "") + a.message;
    li.append(t, span);
    ul.append(li);
  }
}

// -------------------------------------------------------------- Heizung
const MODES = {
  temperatur: { label: "Temperatur", min: 8, max: 36, def: 20,
    hint: "Die Heizung regelt ihre Leistung selbst, bis die Raumtemperatur erreicht ist." },
  vollgas: { label: "Vollgas", maxMinutes: 120,
    hint: "Volle Heizleistung. Die Heizung beendet Vollgas nach spätestens 2 h selbst – für länger Temperatur 36 °C wählen." },
  lueften: { label: "Lüften", min: 1, max: 10, def: 5,
    hint: "Nur Gebläse, Brenner aus. Eingestellt wird die Lüftergeschwindigkeit." },
};

function card(id) {
  if (state.cards[id]) return state.cards[id];
  const el = $("#heater-tpl").content.firstElementChild.cloneNode(true);
  el.dataset.id = id;
  el.id = "heater-" + id;
  // Auswahl im Formular (wie am Bedienteil): Modus + ein Wert je Modus
  el._ui = { mode: null, temp: MODES.temperatur.def, fan: MODES.lueften.def, dirty: false };

  el.querySelectorAll(".tab").forEach((tab) => {
    tab.onclick = () => { el._ui.mode = tab.dataset.mode; el._ui.dirty = true; renderHeater(state.heaters[id]); };
  });
  el.querySelectorAll(".stepper[data-for] .step").forEach((b) => {
    b.onclick = () => {
      const mode = b.closest(".stepper").dataset.for;
      const key = mode === "temperatur" ? "temp" : "fan";
      const m = MODES[mode];
      el._ui[key] = Math.min(m.max, Math.max(m.min, el._ui[key] + Number(b.dataset.delta)));
      el._ui.dirty = true;
      renderHeater(state.heaters[id]);
    };
  });
  $(".h-apply", el).onclick = () => {
    const h = state.heaters[id], s = h && h.status, ui = el._ui;
    const running = !!(s && s.on);
    // Läuft die Heizung schon, behält ein Moduswechsel die Restlaufzeit
    const minutes = running && h.remaining_min ? Math.max(5, Math.ceil(h.remaining_min)) : Number($(".h-minutes", el).value);
    const body = { mode: ui.mode, minutes };
    if (ui.mode === "temperatur") body.temp = ui.temp;
    if (ui.mode === "lueften") body.level = ui.fan;
    command(id, "start", body, el);
  };
  el.querySelectorAll(".h-extend").forEach((b) => {
    b.onclick = () => command(id, "extend", { minutes: Number(b.dataset.min) }, el);
  });
  $(".h-stop", el).onclick = () => {
    if (confirm("Heizung ausschalten?")) command(id, "stop", null, el);
  };
  const list = $("#heaters");
  list.append(el);
  [...list.children].sort((a, b) => a.dataset.id.localeCompare(b.dataset.id)).forEach((c) => list.append(c));
  state.cards[id] = el;
  return el;
}

function heaterBadge(h) {
  const s = h.status;
  const stale = !h.ts || Date.now() / 1000 - h.ts > STALE_S || state.agentOnline === false;
  let label = "Aus", cls = "";
  if (!h.connected || !s) { label = "Nicht verbunden"; cls = "bad"; }
  else if (s.error_code) { label = "Fehler " + (s.error_text ? s.error_text.split(" – ")[0] : s.error_code); cls = "bad"; }
  else if (s.on) {
    label = s.mode === "lueften" ? "Lüftet" : s.phase === "zuendung" ? "Zündet" : s.phase === "selbsttest" ? "Startet" : "Heizt";
    cls = "heat";
  } else if (s.cooling_down) { label = "Kühlt ab"; cls = "warn"; }
  return { label: stale ? label + " (veraltet)" : label, cls };
}

function renderHeater(h) {
  if (!h) return;
  const el = card(h.id);
  const s = h.status, ui = el._ui;
  const busy = el.dataset.busy === "1";
  const online = state.agentOnline !== false && h.connected && !!s;
  const running = !!(online && s.on);
  $(".h-name", el).textContent = h.name || "Heizung " + h.id;

  const b = heaterBadge(h);
  const badge = $(".h-badge", el);
  badge.textContent = b.label;
  badge.className = "pill h-badge " + b.cls;

  const fmt = (v, unit, digits = 0) => (v === null || v === undefined ? "–" : Number(v).toFixed(digits) + unit);
  $(".h-room", el).textContent = s ? fmt(s.room_temp, " °C") : "–";
  $(".h-gear", el).textContent = running && s.gear != null ? `${s.gear} / 10` : "–";
  $(".h-case", el).textContent = s ? fmt(s.case_temp, " °C") : "–";
  $(".h-voltage", el).textContent = s ? fmt(s.voltage, " V", 1) : "–";

  // Auswahl mit dem Ist-Zustand abgleichen, solange der Nutzer nichts verändert hat
  if (s && (!ui.dirty || !ui.mode)) {
    if (MODES[s.mode]) ui.mode = s.mode;
    if (s.set_temp != null) ui.temp = s.set_temp;
    if (s.fan_level != null) ui.fan = s.fan_level;
    ui.mode = ui.mode || "temperatur";
  }
  ui.mode = ui.mode || "temperatur";

  let note = "";
  if (s && s.error_code) note = s.error_text || "Fehler " + s.error_code;
  else if (h.last_error) note = "Verbindung: " + h.last_error;
  else if (running && h.off_at) {
    const off = new Date(h.off_at * 1000).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
    note = `Läuft noch ${fmtMinutes(h.remaining_min)} · aus um ${off}`;
  } else if (s && s.cooling_down) note = "Kühlt ab – in ein paar Minuten wieder startbereit";
  else if (s && !s.on && MODES[s.mode]) {
    note = "Aus · zuletzt " + (s.mode === "temperatur" ? `Temperatur ${s.set_temp} °C`
      : s.mode === "lueften" ? `Lüften Stufe ${s.fan_level}` : "Vollgas");
  }
  $(".h-note", el).textContent = note;

  // Betriebsart-Auswahl
  el.querySelectorAll(".tab").forEach((tab) => {
    const m = tab.dataset.mode;
    tab.setAttribute("aria-checked", String(m === ui.mode));
    tab.classList.toggle("running", running && s.mode === m);
    tab.disabled = busy;
  });
  el.querySelectorAll(".stepper").forEach((st) => st.classList.toggle("show", st.dataset.for === ui.mode));
  $(".h-temp-val", el).textContent = `${ui.temp} °C`;
  $(".h-fan-val", el).textContent = `Stufe ${ui.fan}`;
  el.querySelectorAll(".stepper .step").forEach((bt) => (bt.disabled = busy));
  let hint = MODES[ui.mode].hint;
  if (ui.mode === "lueften" && !running) hint += " Lüften lässt sich nur bei laufender Heizung wählen.";
  $(".h-mode-hint", el).textContent = hint;

  // Haupt-Button: Einschalten / Übernehmen
  const same = running && s.mode === ui.mode
    && (ui.mode !== "temperatur" || s.set_temp === ui.temp) && (ui.mode !== "lueften" || s.fan_level === ui.fan);
  const apply = $(".h-apply", el);
  if (running) {
    apply.textContent = same ? `${MODES[ui.mode].label} läuft` : "Übernehmen";
    apply.disabled = same || busy;
  } else {
    apply.textContent = "Einschalten";
    apply.disabled = busy || !online || s.cooling_down || ui.mode === "lueften";
  }
  $(".h-runtime", el).hidden = running;
  // Vollgas: Laufzeit-Auswahl auf die Werksgrenze (2 h) beschränken
  const sel = $(".h-minutes", el), maxMin = MODES[ui.mode].maxMinutes || Infinity;
  [...sel.options].forEach((o) => (o.disabled = Number(o.value) > maxMin));
  if (Number(sel.value) > maxMin) sel.value = String(maxMin);
  $(".extend-row", el).hidden = !running;
  el.querySelectorAll(".h-extend").forEach((bt) => (bt.disabled = busy || !online));
  const stop = $(".h-stop", el);
  stop.hidden = !running;
  stop.disabled = busy;

  renderOverview();
}

function renderOverview() {
  const nav = $("#overview");
  const heaters = Object.values(state.heaters).sort((a, b) => a.id.localeCompare(b.id));
  nav.hidden = heaters.length < 2;
  if (nav.hidden) return;
  nav.replaceChildren(...heaters.map((h) => {
    const b = heaterBadge(h);
    const chip = document.createElement("button");
    chip.className = "ov-chip";
    const dot = document.createElement("i");
    dot.className = "ov-dot " + b.cls;
    const text = document.createElement("div");
    const name = document.createElement("b");
    name.textContent = h.name || "Heizung " + h.id;
    const sub = document.createElement("span");
    const room = h.status && h.status.room_temp != null ? ` · ${Math.round(h.status.room_temp)} °C` : "";
    sub.textContent = b.label + room;
    text.append(name, sub);
    chip.append(dot, text);
    chip.onclick = () => document.getElementById("heater-" + h.id).scrollIntoView({ behavior: "smooth", block: "start" });
    return chip;
  }));
}

function fmtMinutes(m) {
  m = Math.round(m);
  return m >= 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")}` : `${m} min`;
}

async function command(id, action, body, el) {
  el.dataset.busy = "1";
  el.querySelectorAll("button").forEach((b) => (b.disabled = true));
  toast({ stop: "Schalte aus …", extend: "Verlängere …" }[action] || "Starte …");
  try {
    const r = await api(`/api/heater/${encodeURIComponent(id)}/${action}`, { method: "POST", body: body || undefined });
    toast(r.message || (r.ok ? "OK" : "Fehlgeschlagen"), !r.ok);
  } catch (ex) {
    toast(ex.message, true);
  } finally {
    el.dataset.busy = "";
    el._ui.dirty = false; // danach wieder dem Ist-Zustand folgen
    renderHeater(state.heaters[id]);
  }
}

// ---------------------------------------------------------------- Chart
async function loadHistory() {
  const hours = Number($("#range").value);
  try {
    const data = await api(`/api/history?hours=${hours}`);
    drawChart(data.series, hours);
  } catch { /* egal */ }
}
$("#range").addEventListener("change", loadHistory);
setInterval(() => { if (!$("#app-view").hidden) loadHistory(); }, 60_000);

function drawChart(series, hours) {
  const box = $("#chart");
  const W = box.clientWidth || 600, H = box.clientHeight || 220, L = 34, R = 8, T = 8, B = 22;
  const now = Date.now() / 1000, t0 = now - hours * 3600;
  const pts = Object.values(series).flat().filter((p) => p[1] != null);
  if (!pts.length) { box.innerHTML = '<p class="muted">Noch keine Messwerte.</p>'; $("#legend").replaceChildren(); return; }
  let lo = Math.min(...pts.map((p) => p[1])), hi = Math.max(...pts.map((p) => p[1]));
  lo = Math.floor(lo / 5) * 5; hi = Math.ceil((hi + 0.1) / 5) * 5;
  const x = (t) => L + ((t - t0) / (now - t0)) * (W - L - R);
  const y = (v) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);

  let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Raumtemperatur-Verlauf">`;
  for (let v = lo; v <= hi; v += 5) {
    svg += `<line class="grid" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/>`;
    svg += `<text class="axis" x="${L - 6}" y="${y(v) + 4}" text-anchor="end">${v}°</text>`;
  }
  const ticks = hours <= 24 ? 6 : 7;
  for (let i = 0; i <= ticks; i++) {
    const t = t0 + (i / ticks) * (now - t0);
    const d = new Date(t * 1000);
    const lbl = hours <= 24 ? d.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" }) : d.toLocaleDateString("de-DE", { weekday: "short" });
    const anchor = i === 0 ? "start" : i === ticks ? "end" : "middle";
    svg += `<text class="axis" x="${x(t)}" y="${H - 6}" text-anchor="${anchor}">${lbl}</text>`;
  }
  const legend = [];
  Object.entries(series).forEach(([id, rows], i) => {
    const color = COLORS[i % COLORS.length];
    // Heizphasen als Fläche
    let start = null;
    const band = (a, b) => `<rect x="${x(a)}" y="${T}" width="${Math.max(1, x(b) - x(a))}" height="${H - T - B}" fill="${color}" opacity=".08"/>`;
    rows.forEach((r, j) => {
      if (r[2] && start === null) start = r[0];
      if ((!r[2] || j === rows.length - 1) && start !== null) { svg += band(start, r[0]); start = null; }
    });
    const d = rows.filter((r) => r[1] != null).map((r, j) => `${j ? "L" : "M"}${x(r[0]).toFixed(1)},${y(r[1]).toFixed(1)}`).join("");
    svg += `<path d="${d}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round"/>`;
    const name = state.heaters[id]?.name || "Heizung " + id;
    legend.push(`<span><i style="background:${color}"></i>${escapeHtml(name)}</span>`);
  });
  box.innerHTML = svg + "</svg>";
  $("#legend").innerHTML = legend.join("") + '<span class="muted">Fläche = Heizung an</span>';
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

// Restlaufzeit/„veraltet“ regelmäßig neu berechnen
setInterval(() => Object.values(state.heaters).forEach(renderHeater), 30_000);

// ----------------------------------------------------------- Web Push
const pushSupported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent);
const isStandalone = window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;

function b64ToBytes(b64) {
  const s = atob((b64 + "=".repeat((4 - (b64.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

async function currentSubscription() {
  const reg = await navigator.serviceWorker.ready;
  return reg.pushManager.getSubscription();
}

async function renderPush() {
  const pill = $("#push-pill"), hint = $("#push-hint"), btn = $("#push-toggle"), test = $("#push-test");
  const set = (label, cls, text, btnText, showTest, disabled = false) => {
    pill.textContent = label; pill.className = "pill " + cls; hint.textContent = text;
    btn.textContent = btnText; btn.disabled = disabled; test.hidden = !showTest;
  };
  if (!pushSupported) {
    if (isIOS && !isStandalone) {
      return set("nicht verfügbar", "", "Auf dem iPhone zuerst über „Teilen → Zum Home-Bildschirm“ installieren und die App von dort öffnen.", "Aktivieren", false, true);
    }
    return set("nicht verfügbar", "", "Dieser Browser unterstützt keine Push-Benachrichtigungen.", "Aktivieren", false, true);
  }
  if (Notification.permission === "denied") {
    return set("blockiert", "bad", "Benachrichtigungen sind für diese Seite in den Browser-Einstellungen blockiert.", "Aktivieren", false, true);
  }
  const sub = await currentSubscription();
  if (sub && Notification.permission === "granted") {
    set("aktiv", "ok", "Dieses Gerät bekommt Alarme, Offline-Meldungen und die Erinnerung vor der Abschaltung.", "Deaktivieren", true);
  } else {
    set("aus", "", "Alarme und Erinnerungen direkt auf dieses Gerät schicken.", "Auf diesem Gerät aktivieren", false);
  }
}

async function enablePush() {
  if ((await Notification.requestPermission()) !== "granted") throw new Error("Benachrichtigungen wurden nicht erlaubt");
  const { key } = await api("/api/push/key");
  if (!key) throw new Error("Web Push ist auf dem Server nicht eingerichtet (PUBLIC_URL)");
  const reg = await navigator.serviceWorker.ready;
  const old = await reg.pushManager.getSubscription();
  if (old) await old.unsubscribe(); // frisch abonnieren (z. B. falls sich der Server-Schlüssel geändert hat)
  // Hängt der Push-Dienst des Browsers (Google/Apple/Mozilla), nicht ewig warten.
  const sub = await Promise.race([
    reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(key) }),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("Push-Dienst des Browsers antwortet nicht – später erneut versuchen")), 20000),
    ),
  ]);
  await api("/api/push/subscribe", { method: "POST", body: sub.toJSON() });
}

async function disablePush() {
  const sub = await currentSubscription();
  if (sub) {
    await api("/api/push/unsubscribe", { method: "POST", body: { endpoint: sub.endpoint } }).catch(() => {});
    await sub.unsubscribe();
  }
}

async function initPush() {
  if (!pushSupported) return renderPush();
  try {
    await navigator.serviceWorker.register("sw.js");
    // Bestehendes Abo dem Server erneut mitteilen (z. B. nach Server-Neuinstallation)
    const sub = await currentSubscription();
    if (sub && Notification.permission === "granted") {
      await api("/api/push/subscribe", { method: "POST", body: sub.toJSON() }).catch(() => {});
    }
  } catch (ex) {
    console.warn("Service Worker:", ex);
  }
  renderPush();
}

$("#push-toggle").addEventListener("click", async () => {
  const btn = $("#push-toggle");
  btn.disabled = true;
  try {
    if ((await currentSubscription()) && Notification.permission === "granted") {
      await disablePush();
      toast("Benachrichtigungen auf diesem Gerät deaktiviert");
    } else {
      await enablePush();
      toast("Benachrichtigungen aktiviert");
    }
  } catch (ex) {
    toast(ex.message, true);
  } finally {
    btn.disabled = false;
    renderPush();
  }
});

$("#push-test").addEventListener("click", async () => {
  try {
    const r = await api("/api/push/test", { method: "POST" });
    toast(r.ok ? "Test gesendet – kommt gleich an" : "Kein Gerät erreicht", !r.ok);
  } catch (ex) {
    toast(ex.message, true);
  }
});

// ---------------------------------------------------------------- Start
api("/api/me").then(startApp).catch(() => showLogin());
