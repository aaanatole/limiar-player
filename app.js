/* Limiar player: plays the MP3s exported by the Limiar Studio, kept inside the app
   (IndexedDB), organized by show and episode from the files' own ID3 tags.
   Nothing is uploaded anywhere: the files come from the phone's own storage. */
"use strict";

const $ = (s) => document.querySelector(s);
const audio = $("#audio");
const KEY = "limiar.";
const REWIND_AFTER_MS = 5 * 60 * 1000;  // resuming after a long pause: you were probably asleep
const REWIND_S = 30;
const FADE_MS = 60 * 1000;              // the sleep timer fades out over its last minute

let library = [];        // [{id, show, track, title, duration, size, added}]
let current = null;      // the episode loaded in the player
let currentUrl = null;
let sleep = { mode: 0, deadline: 0 };
let lastSave = 0;

// ---------------------------------------------------------------- storage

const db = new Promise((resolve, reject) => {
  const req = indexedDB.open("limiar", 1);
  req.onupgradeneeded = () => {
    req.result.createObjectStore("episodes", { keyPath: "id" });
    req.result.createObjectStore("blobs", { keyPath: "id" });
  };
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

async function tx(stores, mode, fn) {
  const d = await db;
  return new Promise((resolve, reject) => {
    const t = d.transaction(stores, mode);
    let out;
    Promise.resolve(fn(t)).then((v) => (out = v));
    t.oncomplete = () => resolve(out);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error("Sem espaço no celular?"));
  });
}
const reqP = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

const allEpisodes = () => tx(["episodes"], "readonly", (t) => reqP(t.objectStore("episodes").getAll()));
const getBlob = (id) => tx(["blobs"], "readonly", (t) => reqP(t.objectStore("blobs").get(id))).then((r) => r && r.blob);
const putEpisode = (meta, blob) => tx(["episodes", "blobs"], "readwrite", (t) => {
  t.objectStore("episodes").put(meta);
  t.objectStore("blobs").put({ id: meta.id, blob });
});
const deleteEpisode = (id) => tx(["episodes", "blobs"], "readwrite", (t) => {
  t.objectStore("episodes").delete(id);
  t.objectStore("blobs").delete(id);
});

const progress = (id) => JSON.parse(localStorage.getItem(KEY + "pos." + id) || "null") || { t: 0, at: 0, done: false };
const setProgress = (id, p) => localStorage.setItem(KEY + "pos." + id, JSON.stringify(p));

// ---------------------------------------------------------------- reading the files

function decodeText(bytes) {
  const enc = bytes[0], body = bytes.subarray(1);
  let s;
  if (enc === 0) s = new TextDecoder("latin1").decode(body);
  else if (enc === 1) s = new TextDecoder("utf-16").decode(body);
  else if (enc === 2) s = new TextDecoder("utf-16be").decode(body);
  else s = new TextDecoder("utf-8").decode(body);
  return s.replace(/\u0000+$/g, "").split("\u0000")[0].trim();
}

async function readTags(file) {
  const head = new Uint8Array(await file.slice(0, 10).arrayBuffer());
  if (head[0] !== 0x49 || head[1] !== 0x44 || head[2] !== 0x33) return {};  // no "ID3"
  const version = head[3];
  const size = (head[6] << 21) | (head[7] << 14) | (head[8] << 7) | head[9];
  const tag = new Uint8Array(await file.slice(10, 10 + size).arrayBuffer());
  const out = {};
  let i = 0;
  while (i + 10 <= tag.length) {
    const id = String.fromCharCode(tag[i], tag[i + 1], tag[i + 2], tag[i + 3]);
    if (!/^[A-Z0-9]{4}$/.test(id)) break;
    const len = version === 4
      ? (tag[i + 4] << 21) | (tag[i + 5] << 14) | (tag[i + 6] << 7) | tag[i + 7]
      : (tag[i + 4] << 24) | (tag[i + 5] << 16) | (tag[i + 6] << 8) | tag[i + 7];
    if (len <= 0 || i + 10 + len > tag.length) break;
    if (["TIT2", "TALB", "TRCK", "TPE1"].includes(id)) out[id] = decodeText(tag.subarray(i + 10, i + 10 + len));
    i += 10 + len;
  }
  return out;
}

const titleCase = (s) => s.toLowerCase().replace(/(^|\s)\S/g, (c) => c.toUpperCase());

function fromName(name) {
  const base = name.replace(/\.[^.]+$/, "");
  let m = base.match(/^(.+?) - (\d+) - (.+)$/);                       // "Show Name - 03 - Episode Title"
  if (m) return { show: m[1], track: +m[2], title: m[3] };
  m = base.match(/^(?:(.+?)_)?E(\d+)_(.+?)(?:_[a-z0-9]+-[a-z0-9-]+)?$/);  // "Show_Name_E03_EPISODE_TITLE_podcast-mp3"
  if (m) return { show: m[1] ? m[1].replace(/_/g, " ") : "", track: +m[2], title: titleCase(m[3].replace(/_/g, " ")) };
  m = base.match(/^(\d+)[\s._-]+(.+)$/);
  if (m) return { show: "", track: +m[1], title: m[2] };
  return { show: "", track: 0, title: base };
}

function duration(file) {
  return new Promise((resolve) => {
    const a = new Audio();
    const url = URL.createObjectURL(file);
    const done = (v) => { URL.revokeObjectURL(url); resolve(v); };
    a.preload = "metadata";
    a.onloadedmetadata = () => done(isFinite(a.duration) ? a.duration : 0);
    a.onerror = () => done(0);
    setTimeout(() => done(0), 8000);
    a.src = url;
  });
}

async function importFiles(files) {
  const list = [...files].filter((f) => /^audio\//.test(f.type) || /\.(mp3|m4a|aac|ogg|opus|wav)$/i.test(f.name));
  if (!list.length) return toast("Nenhum arquivo de áudio na seleção.");
  let added = 0, replaced = 0;
  for (const [n, file] of list.entries()) {
    toast(`Copiando ${n + 1} de ${list.length}…`, 0);
    const tags = await readTags(file).catch(() => ({}));
    const guess = fromName(file.name);
    const show = tags.TALB || guess.show || "Outros";
    const track = parseInt(tags.TRCK, 10);
    const meta = {
      id: `${show}::${isNaN(track) ? guess.track : track}::${isNaN(track) && !guess.track ? file.name : ""}`,
      show,
      track: isNaN(track) ? guess.track : track,
      title: tags.TIT2 || guess.title,
      duration: await duration(file),
      size: file.size,
      added: Date.now(),
    };
    if (library.some((e) => e.id === meta.id)) replaced++; else added++;
    try {
      await putEpisode(meta, file);
    } catch (e) {
      return toast("Não coube: falta espaço no celular. " + (added + replaced - 1) + " copiados.");
    }
    library = library.filter((e) => e.id !== meta.id).concat(meta);
  }
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
  render();
  const parts = [];
  if (added) parts.push(`${added} novo${added > 1 ? "s" : ""}`);
  if (replaced) parts.push(`${replaced} atualizado${replaced > 1 ? "s" : ""}`);
  toast(parts.join(", ") + ". Os arquivos originais já podem ser apagados.");
}

// ---------------------------------------------------------------- the list

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
function clock(s) {
  s = Math.max(0, Math.floor(s || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}` : `${m}:${String(r).padStart(2, "0")}`;
}
const minutes = (s) => (s ? `${Math.round(s / 60)} min` : "");

function shows() {
  const by = new Map();
  for (const e of library) (by.get(e.show) || by.set(e.show, []).get(e.show)).push(e);
  for (const eps of by.values()) eps.sort((a, b) => a.track - b.track || a.title.localeCompare(b.title));
  return [...by.entries()].sort((a, b) => a[0].localeCompare(b[0]));
}

function render() {
  const groups = shows();
  $("#empty").hidden = library.length > 0;
  $("#shows").innerHTML = groups.map(([show, eps]) => {
    const heard = eps.filter((e) => progress(e.id).done).length;
    return `<section class="show"><h2>${esc(show)}<span>${heard}/${eps.length} ouvidos</span></h2>` +
      eps.map((e) => {
        const p = progress(e.id);
        const pct = p.done ? 100 : e.duration ? Math.min(100, (p.t / e.duration) * 100) : 0;
        const meta = p.done ? "ouvido" : p.t > 5 ? `faltam ${minutes(e.duration - p.t)}` : minutes(e.duration);
        const cls = ["ep", p.done && "done", current && current.id === e.id && "playing"].filter(Boolean).join(" ");
        return `<div class="${cls}" data-id="${esc(e.id)}" role="button" tabindex="0">
          <span class="n">${String(e.track).padStart(2, "0")}</span>
          <span class="t">${esc(e.title)}</span>
          <span class="meta">${meta}</span>
          <button class="del" data-del="${esc(e.id)}">Apagar</button>
          ${pct > 0 && pct < 100 ? `<div class="bar"><i style="width:${pct}%"></i></div>` : ""}
        </div>`;
      }).join("") + "</section>";
  }).join("");
  renderContinue();
  renderStorage();
}

function renderContinue() {
  const box = $("#continue");
  const id = localStorage.getItem(KEY + "last");
  const e = library.find((x) => x.id === id);
  const p = e && progress(e.id);
  if (!e || p.done || p.t < 5) { box.hidden = true; return; }
  box.hidden = false;
  const pct = e.duration ? (p.t / e.duration) * 100 : 0;
  box.innerHTML = `<p class="kicker">Continuar</p>
    <p class="t">${esc(e.title)}</p>
    <p class="s">${esc(e.show)} · faltam ${minutes(e.duration - p.t)}</p>
    <button class="go" data-id="${esc(e.id)}" aria-label="Continuar">&#9654;</button>
    <div class="bar"><i style="width:${pct}%"></i></div>`;
}

async function renderStorage() {
  if (!navigator.storage || !navigator.storage.estimate) return;
  const { usage } = await navigator.storage.estimate();
  $("#storage").textContent = library.length ? `${library.length} episódios · ${(usage / 1e6).toFixed(0)} MB neste celular` : "";
}

// ---------------------------------------------------------------- playing

async function open(id, autoplay = true) {
  const e = library.find((x) => x.id === id);
  if (!e) return;
  if (!current || current.id !== id) {
    saveProgress(true);
    const blob = await getBlob(id);
    if (!blob) return toast("Arquivo não encontrado. Adicione de novo.");
    if (currentUrl) URL.revokeObjectURL(currentUrl);
    currentUrl = URL.createObjectURL(blob);
    current = e;
    audio.src = currentUrl;
    localStorage.setItem(KEY + "last", id);
    await new Promise((r) => { audio.onloadedmetadata = r; setTimeout(r, 3000); });
    const p = progress(id);
    audio.currentTime = p.done ? 0 : resumePoint(p);
    if (p.done) setProgress(id, { t: 0, at: Date.now(), done: false });
    setMediaSession();
  }
  showPlayer();
  if (autoplay) play();
}

function resumePoint(p) {
  if (p.t > REWIND_S + 10 && p.at && Date.now() - p.at > REWIND_AFTER_MS) {
    toast(`Voltou ${REWIND_S} s, pra pegar onde você cochilou.`);
    return p.t - REWIND_S;
  }
  return p.t;
}

function play() {
  if (sleep.fired) { sleep = { mode: 0, deadline: 0 }; markSleep(); }
  audio.volume = 1;
  audio.play().catch(() => {});
}

function saveProgress(force) {
  if (!current) return;
  const now = Date.now();
  if (!force && now - lastSave < 5000) return;
  lastSave = now;
  const done = audio.duration && audio.currentTime >= audio.duration - 2;
  setProgress(current.id, { t: done ? 0 : audio.currentTime, at: now, done: !!done || progress(current.id).done && audio.currentTime < 1 });
}

function nextOf(e) {
  const eps = library.filter((x) => x.show === e.show).sort((a, b) => a.track - b.track);
  return eps[eps.indexOf(eps.find((x) => x.id === e.id)) + 1];
}

audio.addEventListener("timeupdate", () => { tickSleep(); saveProgress(false); updatePlayer(); });
audio.addEventListener("play", updatePlayer);
audio.addEventListener("pause", () => { saveProgress(true); updatePlayer(); render(); });
audio.addEventListener("ended", () => {
  setProgress(current.id, { t: 0, at: Date.now(), done: true });
  const next = nextOf(current);
  const stopHere = sleep.mode === -1;
  if (stopHere) { sleep = { mode: 0, deadline: 0, fired: true }; markSleep("Desligou no fim do episódio."); }
  render();
  if (!stopHere && next && $("#autonext").checked) open(next.id, true);
});
document.addEventListener("visibilitychange", () => saveProgress(true));
window.addEventListener("pagehide", () => saveProgress(true));

// ---------------------------------------------------------------- sleep timer

function setSleep(min) {
  sleep = { mode: min, deadline: min > 0 ? Date.now() + min * 60000 : 0 };
  audio.volume = 1;
  markSleep();
}

function tickSleep() {
  if (!sleep.deadline) return;
  const left = sleep.deadline - Date.now();
  if (left <= 0) {
    audio.pause();
    audio.volume = 1;
    const at = new Date().toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
    sleep = { mode: 0, deadline: 0, fired: true };
    markSleep(`Desligou às ${at}.`);
  } else if (left < FADE_MS) {
    audio.volume = Math.max(0, left / FADE_MS);
  }
}
setInterval(() => { tickSleep(); markSleep(); }, 1000);

function markSleep(message) {
  document.querySelectorAll("#sleep-options .chip").forEach((c) => c.classList.toggle("on", +c.dataset.min === sleep.mode));
  const el = $("#sleep-status");
  if (message) { el.textContent = message; sleep.message = message; return; }
  if (sleep.deadline) {
    const at = new Date(sleep.deadline).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
    el.textContent = `Desliga às ${at} (em ${clock((sleep.deadline - Date.now()) / 1000)}), baixando o som no último minuto.`;
  } else if (sleep.mode === -1) {
    el.textContent = current ? `Desliga quando o episódio acabar (em ${clock(audio.duration - audio.currentTime)}).` : "";
  } else el.textContent = sleep.message || "";
}

// ---------------------------------------------------------------- player screen

function showPlayer() { $("#player").hidden = false; updatePlayer(); markSleep(); }
function hidePlayer() { $("#player").hidden = true; render(); }

function updatePlayer() {
  if (!current) return;
  $("#p-show").textContent = current.show;
  $("#p-title").textContent = current.title;
  const d = audio.duration || current.duration || 0;
  if (!seeking) $("#p-seek").value = d ? (audio.currentTime / d) * 1000 : 0;
  $("#p-cur").textContent = clock(audio.currentTime);
  $("#p-left").textContent = "-" + clock(d - audio.currentTime);
  $("#btn-play").innerHTML = audio.paused ? "&#9654;" : "&#10074;&#10074;";
  $("#btn-play").setAttribute("aria-label", audio.paused ? "Tocar" : "Pausar");
  if ("mediaSession" in navigator && d) {
    try { navigator.mediaSession.setPositionState({ duration: d, position: Math.min(audio.currentTime, d), playbackRate: 1 }); } catch (_) {}
  }
}

function setMediaSession() {
  if (!("mediaSession" in navigator) || !current) return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: current.title, artist: current.show, album: current.show,
    artwork: [{ src: "icons/icon-512.png", sizes: "512x512", type: "image/png" }],
  });
  const ms = navigator.mediaSession;
  ms.setActionHandler("play", play);
  ms.setActionHandler("pause", () => audio.pause());
  ms.setActionHandler("seekbackward", () => (audio.currentTime -= 30));
  ms.setActionHandler("seekforward", () => (audio.currentTime += 30));
  try { ms.setActionHandler("seekto", (d) => (audio.currentTime = d.seekTime)); } catch (_) {}
}

let seeking = false;
$("#p-seek").addEventListener("input", () => {
  seeking = true;
  const d = audio.duration || 0;
  $("#p-cur").textContent = clock(($("#p-seek").value / 1000) * d);
});
$("#p-seek").addEventListener("change", () => {
  audio.currentTime = ($("#p-seek").value / 1000) * (audio.duration || 0);
  seeking = false;
  saveProgress(true);
});
$("#btn-play").addEventListener("click", () => (audio.paused ? play() : audio.pause()));
$("#btn-back").addEventListener("click", () => (audio.currentTime = Math.max(0, audio.currentTime - 30)));
$("#btn-fwd").addEventListener("click", () => (audio.currentTime += 30));
$("#btn-close").addEventListener("click", hidePlayer);
$("#sleep-options").addEventListener("click", (ev) => {
  const b = ev.target.closest(".chip");
  if (b) { sleep.message = ""; setSleep(+b.dataset.min); }
});
$("#autonext").checked = localStorage.getItem(KEY + "autonext") === "1";
$("#autonext").addEventListener("change", () => localStorage.setItem(KEY + "autonext", $("#autonext").checked ? "1" : "0"));

// ---------------------------------------------------------------- list actions

$("#file-input").addEventListener("change", async (ev) => {
  await importFiles(ev.target.files);
  ev.target.value = "";
});
$("#btn-manage").addEventListener("click", () => {
  const on = document.body.classList.toggle("manage");
  $("#btn-manage").setAttribute("aria-pressed", on);
  $("#btn-manage").textContent = on ? "Pronto" : "Organizar";
});
$("#library").addEventListener("click", async (ev) => {
  const del = ev.target.closest("[data-del]");
  if (del) {
    ev.stopPropagation();
    if (del.dataset.armed !== "1") {         // two taps, no dialog: the first one only asks
      del.dataset.armed = "1";
      del.textContent = "Apagar mesmo?";
      setTimeout(() => { del.dataset.armed = ""; del.textContent = "Apagar"; }, 3000);
      return;
    }
    const id = del.dataset.del;
    if (current && current.id === id) { audio.pause(); audio.removeAttribute("src"); current = null; }
    await deleteEpisode(id);
    localStorage.removeItem(KEY + "pos." + id);
    library = library.filter((e) => e.id !== id);
    render();
    return;
  }
  const row = ev.target.closest("[data-id]");
  if (row && !document.body.classList.contains("manage")) open(row.dataset.id, true);
});

let toastTimer;
function toast(text, ms = 4000) {
  const t = $("#toast");
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  if (ms) toastTimer = setTimeout(() => (t.hidden = true), ms);
}

// ---------------------------------------------------------------- start

(async () => {
  library = await allEpisodes();
  render();
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js");
})();
