"use strict";
// Pixel Messenger - aplikacja na telefon (PWA).
// Łączy się z serwerem MQTT (EMQX) przez szyfrowany WebSocket i wysyła ustawienia do ekranów.
// Dane dostępu przychodzą w linku / kodzie QR (#h=...&u=...&p=...&e=...) i zostają tylko w tym telefonie.

const APP_VERSION = "0.1.1";
const STORE_KEY = "pm_access";
const DEVICE_KEY = "pm_device";

// Pulpity, które umie pokazać ekran (identyfikatory zgodne z programem płytki)
const PULPITS = {
  zegar:   { name: "Zegar i wiadomość", desc: "Główny pulpit: godzina, data, wiadomość" },
  wynik:   { name: "Wynik meczu",       desc: "Herby i wynik ostatniego meczu" },
  zdjecie: { name: "Zdjęcie",           desc: "Ostatnie wysłane zdjęcie" },
  qr:      { name: "Kod QR",            desc: "Zeskanuj telefonem, żeby otworzyć tę aplikację" },
};
const DEFAULT_ORDER = ["zegar", "wynik", "zdjecie", "qr"];

// Znane ekrany - nazwy przyjazne dla ludzi
const KNOWN = { "6474": "Ekran niebieski", "6300": "Ekran różowy" };

const $ = (id) => document.getElementById(id);
const state = {
  client: null,
  connected: false,
  device: null,
  devices: {},            // id -> {online, version, ...}
  items: DEFAULT_ORDER.map((id) => ({ id, on: true })),
  haveConfig: false,
  sortable: null,
};

// ---------- dostęp (z linku albo z pamięci telefonu) ----------

function readAccess() {
  // Kod QR z ekranu: sam numer ekranu, np. ".../#6474"
  if (/^#\d+$/.test(location.hash)) {
    localStorage.setItem(DEVICE_KEY, location.hash.slice(1));
    history.replaceState(null, "", location.pathname);
  }
  const hash = new URLSearchParams(location.hash.slice(1));
  if (hash.get("h") && hash.get("u") && hash.get("p")) {
    const acc = { h: hash.get("h"), u: hash.get("u"), p: hash.get("p") };
    localStorage.setItem(STORE_KEY, JSON.stringify(acc));
    if (hash.get("e")) localStorage.setItem(DEVICE_KEY, hash.get("e"));
    history.replaceState(null, "", location.pathname);  // usuń hasło z paska adresu
    return acc;
  }
  if (hash.get("e")) {  // sam numer ekranu (np. z tagu NFC)
    localStorage.setItem(DEVICE_KEY, hash.get("e"));
    history.replaceState(null, "", location.pathname);
  }
  try { return JSON.parse(localStorage.getItem(STORE_KEY)); } catch (e) { return null; }
}

function deviceName(id) {
  return KNOWN[id] || `Ekran ${id}`;
}

// ---------- połączenie z serwerem ----------

function connect(acc) {
  const client = mqtt.connect(`wss://${acc.h}:8084/mqtt`, {
    username: acc.u,
    password: acc.p,
    clientId: "app-" + Math.random().toString(16).slice(2, 10),
    reconnectPeriod: 3000,
    connectTimeout: 10000,
    clean: true,
  });
  state.client = client;

  client.on("connect", () => {
    state.connected = true;
    client.subscribe("pm/dev/+/status", { qos: 1 });
    if (state.device) client.subscribe(`pm/dev/${state.device}/pulpits`, { qos: 1 });
    renderConn();
  });
  client.on("close", () => { state.connected = false; renderConn(); });
  client.on("error", (e) => { console.warn("MQTT", e); });

  client.on("message", (topic, payload) => {
    const parts = topic.split("/");  // pm/dev/<id>/<what>
    const id = parts[2], what = parts[3];
    let data;
    try { data = JSON.parse(new TextDecoder().decode(payload)); } catch (e) { return; }

    if (what === "status") {
      state.devices[id] = data;
      if (!state.device && data.online) selectDevice(id);  // pierwszy ekran, jaki się zgłosi
      renderDevices();
      renderHeader();
    } else if (what === "pulpits" && id === state.device) {
      applyConfig(data);
    }
  });
}

function selectDevice(id) {
  if (state.client && state.device) state.client.unsubscribe(`pm/dev/${state.device}/pulpits`);
  state.device = id;
  localStorage.setItem(DEVICE_KEY, id);
  state.items = DEFAULT_ORDER.map((p) => ({ id: p, on: true }));
  state.haveConfig = false;
  if (state.client && state.connected) state.client.subscribe(`pm/dev/${id}/pulpits`, { qos: 1 });
  renderList();
  renderHeader();
  renderDevices();
}

// Konfiguracja przyszła z serwera (zapamiętana dla tego ekranu)
function applyConfig(data) {
  if (!data || !Array.isArray(data.items)) return;
  const seen = new Set();
  const items = [];
  for (const it of data.items) {
    if (PULPITS[it.id] && !seen.has(it.id)) {
      seen.add(it.id);
      items.push({ id: it.id, on: it.on !== false });
    }
  }
  for (const id of DEFAULT_ORDER) if (!seen.has(id)) items.push({ id, on: true });
  state.items = items;
  state.haveConfig = true;
  renderList();
}

let saveTimer = null;
function save() {
  if (!state.device) return;
  if (!state.items.some((i) => i.on)) {  // przynajmniej jeden pulpit musi zostać włączony
    toast("Przynajmniej jeden pulpit musi być włączony");
    state.items.find((i) => i.id === "zegar").on = true;
    renderList();
  }
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    if (!state.client) return;
    const msg = JSON.stringify({ items: state.items });
    // retained: ekran dostanie ustawienia także po włączeniu, nawet jeśli był offline
    state.client.publish(`pm/dev/${state.device}/pulpits`, msg, { qos: 1, retain: true }, (err) => {
      toast(err ? "Nie udało się zapisać" : "Zapisano na ekranie ✓");
    });
  }, 300);
}

// ---------- widoki ----------

const CHECK_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="#fff" d="M9 16.2 4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4z"/></svg>';

function renderList() {
  const ul = $("pulpit-list");
  ul.innerHTML = "";
  for (const it of state.items) {
    const p = PULPITS[it.id];
    const li = document.createElement("li");
    li.className = "item" + (it.on ? "" : " off");
    li.dataset.id = it.id;
    li.innerHTML = `
      <span class="handle" aria-label="Przeciągnij, aby zmienić kolejność">⠿</span>
      <div class="item-body">
        <div class="item-name"></div>
        <div class="item-desc"></div>
      </div>
      <label class="check" aria-label="Pokazuj ten pulpit">
        <input type="checkbox" ${it.on ? "checked" : ""}>
        <span class="box">${CHECK_SVG}</span>
      </label>`;
    li.querySelector(".item-name").textContent = p.name;
    li.querySelector(".item-desc").textContent = p.desc;
    li.querySelector("input").addEventListener("change", (e) => {
      it.on = e.target.checked;
      li.classList.toggle("off", !it.on);
      save();
    });
    ul.appendChild(li);
  }
}

function setupSortable() {
  state.sortable = Sortable.create($("pulpit-list"), {
    handle: ".handle",
    animation: 160,
    ghostClass: "sortable-ghost",
    chosenClass: "sortable-chosen",
    onEnd: () => {
      const order = [...$("pulpit-list").children].map((li) => li.dataset.id);
      state.items.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
      save();
    },
  });
}

function renderHeader() {
  const d = state.device ? state.devices[state.device] : null;
  $("dev-name").textContent = state.device ? deviceName(state.device) : "Wybierz ekran w ustawieniach";
  $("dev-dot").classList.toggle("on", !!(d && d.online && state.connected));
}

function renderConn() {
  $("conn-dot").classList.toggle("on", state.connected);
  $("conn-text").textContent = state.connected ? "Połączono z serwerem" : "Łączenie z serwerem…";
  $("offline-note").classList.toggle("hidden", state.connected);
  renderHeader();
}

function renderDevices() {
  const ul = $("device-list");
  ul.innerHTML = "";
  const ids = new Set([...Object.keys(KNOWN), ...Object.keys(state.devices)]);
  for (const id of ids) {
    const d = state.devices[id];
    const li = document.createElement("li");
    li.className = "item device" + (id === state.device ? " selected" : "");
    li.innerHTML = `<span class="radio"></span>
      <div class="item-body"><div class="item-name"></div><div class="item-desc"></div></div>
      <span class="dot"></span>`;
    li.querySelector(".item-name").textContent = deviceName(id);
    li.querySelector(".item-desc").textContent = d && d.online
      ? `Online · wersja ${d.version || "?"}${d.temp_board ? ` · ${d.temp_board.toFixed(1)} °C` : ""}`
      : "Offline";
    li.querySelector(".dot").classList.toggle("on", !!(d && d.online));
    li.addEventListener("click", () => { selectDevice(id); toast(`Sterujesz: ${deviceName(id)}`); });
    ul.appendChild(li);
  }
}

function show(view) {
  for (const v of ["view-main", "view-settings", "view-nokey"]) $(v).classList.toggle("hidden", v !== view);
  window.scrollTo(0, 0);
}

let toastTimer = null;
function toast(text) {
  const t = $("toast");
  t.textContent = text;
  t.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add("hidden"), 1800);
}

// ---------- start ----------

function init() {
  $("app-version").textContent = APP_VERSION;
  $("btn-settings").addEventListener("click", () => { renderDevices(); show("view-settings"); });
  $("btn-back").addEventListener("click", () => show("view-main"));
  $("btn-forget").addEventListener("click", () => {
    if (!confirm("Usunąć dostęp do ekranów z tego telefonu? Żeby wrócić, trzeba będzie znowu zeskanować kod QR.")) return;
    localStorage.removeItem(STORE_KEY);
    localStorage.removeItem(DEVICE_KEY);
    if (state.client) state.client.end(true);
    show("view-nokey");
  });

  const acc = readAccess();
  if (!acc) { show("view-nokey"); return; }

  state.device = localStorage.getItem(DEVICE_KEY);
  renderList();
  setupSortable();
  renderHeader();
  renderConn();
  show("view-main");
  connect(acc);

  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
}

init();
