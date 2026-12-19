"use strict";
/* Say It Together — static speaking game.
   Progress lives only in this browser (localStorage). No server, no account. */

const DATA = window.DATA;
const BLOCKS = DATA.blocks;                 // 36 blocks x 8 sentences
const TOTAL_BLOCKS = BLOCKS.length;
const sentenceById = new Map();
BLOCKS.flat().forEach((s) => sentenceById.set(s.id, s));

const STORE_KEY = "say-it-together-v1";
const freshState = () => ({
  theme: null,               // "girls" | "boys" (null = not chosen yet)
  currentBlock: 1,           // next main block (TOTAL_BLOCKS + 1 = all done)
  currentIndex: 0,           // sentences done in the current main block
  stars: 0,                  // spendable stars (shared between themes)
  totalPoints: 0,            // lifetime points (2 per judged sentence)
  review: [],                // [{id, reason: "ng" | "hint"}] in queue order
  ngCounts: {},              // sentenceId -> times judged NG (parent list)
  lastNgAt: {},              // sentenceId -> ISO date of last NG (parent list)
  unlocked: [],              // block numbers whose friend/vehicle arrived
  ownedGirls: [],            // Treasures item ids
  ownedBoys: [],             // Tasty Japan item ids
  scheduledBlock: null,      // parent reservation: play this block next time
  scheduledIndex: 0,
  speechRatePercent: 100,
  hintReview: true,          // hinted OK sentences return for review
});

let state = loadState();
function loadState() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) return Object.assign(freshState(), JSON.parse(raw));
  } catch (e) { /* storage unavailable: play without saving */ }
  return freshState();
}
function save() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch (e) {}
}
const isZeroProgress = () =>
  state.currentBlock === 1 && state.currentIndex === 0 &&
  state.totalPoints === 0 && state.unlocked.length === 0 &&
  state.review.length === 0 && state.scheduledBlock === null;

// ------------------------------------------------------------------ speech
/* Playback strategy based on the original app (speech.ts), hardened
   for iPhone Safari (the shared version runs in Safari, not the
   original's WKWebView):
   - ONE reusable DOM-attached (not display:none) audio element,
     unlocked by playing a silent clip inside a tap. Safari blocks
     timer-fired play() on a brand-new element even after a tap, but
     an element that already played inside a gesture may play again
     later (sentence 2 stem fires on a timer). The original used a
     fresh element per tap because reusing one dropped playback in
     WKWebView; here src swaps are guarded (pause + load + one
     AbortError retry) instead.
   - Clips play from Blob URLs built from bytes we fetched ourselves
     (preloaded at session start), sidestepping file-URL MIME /
     byte-range failures that make play() reject.
   - Fallback: WebAudio decoded buffer (context resumed in the tap;
     can be muted by the silent switch, so only when the element
     path fails). Speech synthesis is last resort.
   - A superseded request resolves true; only genuine failure of
     every path resolves false, so manual buttons can show a notice. */
const SILENT_WAV =
  "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=";
const clipCache = new Map();    // url -> {bytes, blobUrl, buffer}
const clipLoading = new Map();  // url -> Promise<clip>
let audioCtx = null;
let speechToken = 0;
let stopCurrent = null;
let sharedEl = null;      // the one unlocked media element
let audioUnlocked = false;
let speaking = false;
let soundOk = false;
function setSpeaking(v) {
  speaking = v;
  const h = document.querySelector(".hear-btn");
  if (h) h.textContent = (v ? "\u266a " : "") + "Hear it!";
  const l = document.querySelector('[data-action="listen"]');
  if (l) l.classList.toggle("speaking", v);
}

function ensureContext() {
  try {
    if (!audioCtx) {
      const Ctor = window.AudioContext || window.webkitAudioContext;
      if (!Ctor) return null;
      audioCtx = new Ctor();
    }
    if (audioCtx.state === "suspended") audioCtx.resume();
    return audioCtx;
  } catch (e) { return null; }
}
function decodeClip(data) {
  if (data.buffer) return Promise.resolve(data.buffer);
  const ctx = ensureContext();
  if (!ctx) return Promise.resolve(null);
  // decodeAudioData detaches its input; pass a copy.
  return ctx.decodeAudioData(data.bytes.slice(0))
    .then((buf) => { data.buffer = buf; return buf; })
    .catch(() => null);
}
function loadClip(url) {
  const cached = clipCache.get(url);
  if (cached) return Promise.resolve(cached);
  const pending = clipLoading.get(url);
  if (pending) return pending;
  const promise = fetch(url).then((res) => {
    if (!res.ok) throw new Error("clip fetch " + res.status);
    const type = res.headers.get("content-type") || "";
    if (type.includes("text/html")) throw new Error("clip fetch returned a page");
    return res.arrayBuffer();
  }).then((bytes) => {
    if (bytes.byteLength < 512) throw new Error("clip too small");
    const data = {
      bytes,
      blobUrl: URL.createObjectURL(new Blob([bytes], { type: "audio/mpeg" })),
      buffer: null,
    };
    clipCache.set(url, data);
    if (audioCtx) decodeClip(data);
    return data;
  });
  clipLoading.set(url, promise);
  promise.catch(() => clipLoading.delete(url));
  return promise;
}
function getSharedEl() {
  if (!sharedEl) {
    sharedEl = document.createElement("audio");
    sharedEl.preload = "auto";
    sharedEl.setAttribute("playsinline", "");
    sharedEl.playsInline = true;
    sharedEl.setAttribute("aria-hidden", "true");
    sharedEl.style.cssText =
      "position:absolute;width:1px;height:1px;opacity:0;pointer-events:none;";
    sharedEl.muted = false;
    sharedEl.volume = 1;
    document.body.appendChild(sharedEl);
  }
  return sharedEl;
}
function playOnElement(src, token, rate) {
  return new Promise((resolve) => {
    const el = getSharedEl();
    const applyRate = () => {
      el.playbackRate = rate;
      el.preservesPitch = true;
      el.webkitPreservesPitch = true;
    };
    let settled = false;
    const cleanup = () => {
      el.removeEventListener("ended", onEnded);
      el.removeEventListener("error", onError);
      el.removeEventListener("loadedmetadata", applyRate);
    };
    const done = (ok) => {
      cleanup();
      if (!settled) { settled = true; resolve(ok); }
    };
    const onEnded = () => { if (token === speechToken) setSpeaking(false); done(true); };
    const onError = () => { if (token === speechToken) setSpeaking(false); done(token !== speechToken); };
    el.addEventListener("ended", onEnded);
    el.addEventListener("error", onError);
    el.addEventListener("loadedmetadata", applyRate);
    stopCurrent = () => { try { el.pause(); } catch (e) {} done(true); };
    const attempt = (retriesLeft) => {
      try { el.pause(); } catch (e) {}
      el.src = src;
      applyRate();
      el.load();
      el.play().then(() => {
        if (token !== speechToken) { try { el.pause(); } catch (e) {} done(true); return; }
        audioUnlocked = true;
        setSpeaking(true);
        if (!settled) { settled = true; resolve(true); }
      }, (err) => {
        // Swapping src can abort a pending play(); retry once.
        if (retriesLeft > 0 && token === speechToken &&
            err && err.name === "AbortError") { attempt(retriesLeft - 1); return; }
        done(token !== speechToken);
      });
    };
    attempt(1);
  });
}
function playBuffer(data, token, rate) {
  const ctx = ensureContext();
  if (!ctx) return Promise.resolve(token !== speechToken);
  return decodeClip(data).then((buffer) => {
    if (!buffer || token !== speechToken) return true;
    const start = () => {
      if (token !== speechToken) return true;
      try {
        const source = ctx.createBufferSource();
        source.buffer = buffer;
        source.playbackRate.value = rate;
        const gain = ctx.createGain();
        gain.gain.value = 1;
        source.connect(gain);
        gain.connect(ctx.destination);
        stopCurrent = () => { try { source.stop(); } catch (e) {} setSpeaking(false); };
        source.onended = () => setSpeaking(false);
        source.start(0);
        setSpeaking(true);
        return true;
      } catch (e) { return token !== speechToken; }
    };
    if (ctx.state === "suspended") return ctx.resume().then(start, start);
    return start();
  });
}
/* Prime audio inside a user gesture: resume the AudioContext and
   play a silent clip on the shared element so timer-fired auto-audio
   (sentence 2 stem) is allowed later. Safe to call on every tap. */
function unlockAudio() {
  ensureContext();
  if (audioUnlocked) return;
  const el = getSharedEl();
  if (!el.paused && el.src && !el.src.startsWith("data:")) return;
  el.src = SILENT_WAV;
  el.play().then(() => {
    audioUnlocked = true;
    el.pause();
  }).catch(() => { /* next tap retries */ });
}
/* Download clips about to be needed so timer-fired auto-audio can
   start Blob playback immediately. Celebration lines ride along. */
function preloadClips(texts) {
  ensureContext();
  const all = texts.concat(["Great job!", "Wow! A new friend!", "Wow! A new vehicle!"]);
  all.forEach((text) => {
    const file = DATA.audio[text];
    if (file) loadClip("assets/audio/" + file).catch(() => {});
  });
}
function stopSpeaking() {
  speechToken++;
  setSpeaking(false);
  if (stopCurrent) { stopCurrent(); stopCurrent = null; }
  if (window.speechSynthesis) speechSynthesis.cancel();
}
/* Play the pre-recorded clip for a text. Resolves true when playback
   started (or was superseded); false only when every path failed. */
function speak(text, ratePercent) {
  const token = ++speechToken;
  if (stopCurrent) { stopCurrent(); stopCurrent = null; }
  if (window.speechSynthesis) speechSynthesis.cancel();
  ensureContext();
  const rate = Math.max(0.5, Math.min(1.5, (ratePercent ?? state.speechRatePercent) / 100));
  const file = DATA.audio[text];
  if (!file) return speakSynth(text, rate);
  const url = "assets/audio/" + file;
  const cached = clipCache.get(url);
  if (cached) {
    return playOnElement(cached.blobUrl, token, rate).then((ok) => {
      if (ok || token !== speechToken) return true;
      return playBuffer(cached, token, rate);
    });
  }
  // Not preloaded: try the file URL now while bytes download.
  const loading = loadClip(url).catch(() => null);
  return playOnElement(url, token, rate).then((ok) => {
    if (ok || token !== speechToken) return true;
    return loading.then((data) => {
      if (!data) return token !== speechToken ? true : speakSynth(text, rate);
      return playOnElement(data.blobUrl, token, rate).then((ok2) => {
        if (ok2 || token !== speechToken) return true;
        return playBuffer(data, token, rate);
      });
    });
  });
}
function speakSynth(text, rate) {
  return new Promise((resolve) => {
    if (!window.speechSynthesis) { resolve(false); return; }
    const u = new SpeechSynthesisUtterance(text);
    u.lang = "en-US";
    u.rate = Math.max(0.5, Math.min(1.5, rate));
    const voice = speechSynthesis.getVoices().find((v) => v.lang.startsWith("en"));
    if (voice) u.voice = voice;
    u.onstart = () => setSpeaking(true);
    u.onend = () => { setSpeaking(false); resolve(true); };
    u.onerror = () => { setSpeaking(false); resolve(false); };
    speechSynthesis.speak(u);
  });
}

// ------------------------------------------------------------------ helpers
const app = document.getElementById("app");
const noticeEl = document.getElementById("notice");
let noticeTimer = null;
function notice(msg) {
  noticeEl.textContent = msg;
  noticeEl.hidden = !msg;
  clearTimeout(noticeTimer);
  if (msg) noticeTimer = setTimeout(() => { noticeEl.hidden = true; }, 3500);
}
const esc = (s) => String(s).replace(/[&<>"']/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const theme = () => state.theme || "girls";
const guide = () => theme() === "boys"
  ? { img: "assets/images/boys/captain-dog.webp", name: "Captain Dog",
      hello: "Hello! I'm Captain Dog.", tapHello: "All aboard!" }
  : { img: "assets/images/girls/violet.webp", name: "Violet",
      hello: "Hello! I'm Violet.", tapHello: "Hello! Let's talk!" };
const collection = () => theme() === "boys"
  ? { label: "My Vehicles", items: DATA.vehicles, dir: "assets/images/boys/" }
  : { label: "Friends", items: DATA.companions, dir: "assets/images/girls/" };
const itemSeries = () => theme() === "boys" ? DATA.boysItems : DATA.girlsItems;
const itemDir = () => theme() === "boys" ? "assets/images/boys/" : "assets/images/girls/";
const ownedIds = () => theme() === "boys" ? state.ownedBoys : state.ownedGirls;
const allItems = () => itemSeries().flatMap((s) => s.items);
const starPill = () =>
  `<div class="star-pill"><img src="assets/images/common/star-coin.webp" alt="Stars">${state.stars}</div>`;

/* Magic bottle: same shape and fill rule as the original app
   (progress within the current block of 8, full on completion).
   Colors follow the theme (girls pink/purple, boys sky/red). */
let bottleSeq = 0;
function bottleSvg(fill, cls) {
  fill = Math.max(0, Math.min(1, fill));
  const y = 114 - fill * 68;
  const id = "b" + (++bottleSeq);
  return `<svg class="bottle ${cls || ""}" viewBox="0 0 100 120" role="img" aria-label="Magic bottle">
    <defs>
      <linearGradient id="${id}g" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" style="stop-color:var(--accent2)"/>
        <stop offset="100%" style="stop-color:var(--accent)"/>
      </linearGradient>
      <clipPath id="${id}c"><circle cx="50" cy="78" r="34"/></clipPath>
    </defs>
    <path d="M50 22 C45 12 30 13 30 23 C30 31 42 36 50 43 C58 36 70 31 70 23 C70 13 55 12 50 22 Z"
      style="fill:var(--accent)" stroke="white" stroke-width="2.5"/>
    <ellipse cx="41" cy="22" rx="6" ry="3.5" fill="white" opacity="0.65" transform="rotate(-20 41 22)"/>
    <rect x="38" y="40" width="24" height="10" rx="4" fill="rgba(255,255,255,.75)" stroke="rgba(0,0,0,.12)" stroke-width="2"/>
    <circle cx="50" cy="78" r="34" fill="rgba(255,255,255,0.45)" stroke="rgba(255,255,255,.9)" stroke-width="3"/>
    <g clip-path="url(#${id}c)">
      <rect x="14" y="${y}" width="72" height="${120 - y}" fill="url(#${id}g)" opacity="0.9" class="bottle-liquid"/>
      ${fill > 0.05 ? `<circle cx="38" cy="102" r="3.5" fill="white" opacity="0.7" class="anim-bubble"/>
      <circle cx="58" cy="106" r="2.6" fill="white" opacity="0.7" class="anim-bubble" style="animation-delay:.8s"/>
      <circle cx="48" cy="108" r="2" fill="white" opacity="0.7" class="anim-bubble" style="animation-delay:1.5s"/>
      <path d="M42 86 l2.2 4.6 4.6 2.2 -4.6 2.2 -2.2 4.6 -2.2 -4.6 -4.6 -2.2 4.6 -2.2 Z" fill="#ffe066"/>
      <path d="M62 94 l1.7 3.6 3.6 1.7 -3.6 1.7 -1.7 3.6 -1.7 -3.6 -3.6 -1.7 3.6 -1.7 Z" fill="#ffe066" opacity="0.9"/>` : ""}
    </g>
    <ellipse cx="36" cy="62" rx="8" ry="14" fill="white" opacity="0.5" transform="rotate(-18 36 62)"/>
  </svg>`;
}
function sparkles(count) {
  const spots = [[6,12],[88,8],[16,78],[92,70],[50,4],[28,30],[74,34],[44,88],[10,48],[96,44],[62,16],[36,62]];
  return `<div class="sparkles" aria-hidden="true">${spots.slice(0, count || 8).map(([l,t],i) =>
    `<svg viewBox="0 0 24 24" class="anim-twinkle" style="left:${l}%;top:${t}%;width:${i%3===0?22:15}px;animation-delay:${i*0.28}s">
     <path d="M12 0 L14.5 9.5 L24 12 L14.5 14.5 L12 24 L9.5 14.5 L0 12 L9.5 9.5 Z" fill="${i%2?"#ffd93d":"var(--sparkle)"}"/></svg>`).join("")}</div>`;
}
let shelfSeq = 0;
function shelfBar() {
  const id = "cloud" + (++shelfSeq);
  const puffs = [[24,24,20],[58,28,23],[98,24,21],[140,29,24],[182,24,21],[224,29,24],[266,24,21],[306,28,23],[340,24,19]];
  return `<svg class="shelf-bar" viewBox="0 0 360 46" preserveAspectRatio="none" aria-hidden="true">
    <defs><linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="46">
      <stop offset="0%" stop-color="#ffffff"/><stop offset="55%" stop-color="#fdf4ff"/>
      <stop offset="100%" stop-color="#dfe6ff"/></linearGradient></defs>
    <rect x="4" y="6" width="352" height="20" rx="10" fill="url(#${id})"/>
    ${puffs.map(([cx,cy,r]) => `<circle cx="${cx}" cy="${cy}" r="${r}" fill="url(#${id})"/>`).join("")}
    <ellipse cx="90" cy="13" rx="52" ry="6" fill="white" opacity="0.9"/>
    <ellipse cx="262" cy="13" rx="58" ry="6" fill="white" opacity="0.9"/></svg>`;
}
const ICONS = {
  home: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 3 L22 12 H19 V21 H14 V15 H10 V21 H5 V12 H2 Z"/></svg>',
  play: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 4.5 v15 l13-7.5 Z"/></svg>',
  shop: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M11 9 H4 v11 a1 1 0 0 0 1 1 h6 Z M20 9 h-7 v12 h6 a1 1 0 0 0 1-1 Z M12 3 a2.6 2.6 0 1 1 2.6 2.6 H12 Z M12 3 a2.6 2.6 0 1 0-2.6 2.6 H12 Z M3 6 h18 v3 H3 Z"/></svg>',
  speaker: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M16.5 8.5 a5 5 0 0 1 0 7 M19 6 a8.5 8.5 0 0 1 0 12" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round"/><path d="M4 9 v6 h4 l6 5 V4 L8 9 Z" fill="currentColor"/></svg>',
  bulb: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2 a7 7 0 0 1 4 12.7 V17 a1 1 0 0 1-1 1 h-6 a1 1 0 0 1-1-1 v-2.3 A7 7 0 0 1 12 2 Z M9 20 h6 v1 a2 2 0 0 1-2 2 h-2 a2 2 0 0 1-2-2 Z"/></svg>',
  close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round" aria-hidden="true"><path d="M5 5 L19 19 M19 5 L5 19"/></svg>',
  chevron: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 15.5 L4.5 8 a1.4 1.4 0 0 1 2-2 L12 11.5 L17.5 6 a1.4 1.4 0 0 1 2 2 Z"/></svg>',
  person: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 8.5 a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7 Z M4 21 a8 8 0 0 1 16 0 Z"/></svg>',
  check: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M9 16.2 L4.8 12 l-1.4 1.4 L9 19 21 7 l-1.4-1.4 Z"/></svg>',
  replay: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 5 V1 L7 6 l5 5 V7 c3.31 0 6 2.69 6 6 s-2.69 6-6 6-6-2.69-6-6 H4 c0 4.42 3.58 8 8 8 s8-3.58 8-8-3.58-8-8-8 Z"/></svg>',
};
function blankPrompt(s) {
  if (s.bubbleTokens) return `${s.bubblePrefix || s.prompt} ${s.bubbleTokens.join(" ")}.`;
  return `${s.prompt} ${sentenceBlanks(s).join(" ")}.`;
}

function themeTabs() {
  return `<nav class="theme-tabs" aria-label="Choose a theme">
    <button type="button" data-action="theme" data-theme-button="girls">for girls</button>
    <button type="button" data-action="theme" data-theme-button="boys">for boys</button>
  </nav>`;
}
function bottomNav(active) {
  const canPlay = state.currentBlock <= TOTAL_BLOCKS ||
    state.review.length > 0 || state.scheduledBlock !== null;
  return `<nav class="bottom-nav"><div class="inner">
    <button type="button" class="nav-round nav-home ${active === "home" ? "active" : ""}" data-action="home" aria-label="Home">${ICONS.home}<span>Home</span></button>
    <button type="button" class="nav-play" data-action="play" aria-label="Play" ${canPlay ? "" : "disabled"}>${ICONS.play}<span>Play</span></button>
    <button type="button" class="nav-round nav-shop ${active === "shop" ? "active" : ""}" data-action="shop" aria-label="Shop">${ICONS.shop}<span>Shop</span></button>
  </div></nav>`;
}

// ------------------------------------------------------------------ screens
let screen = state.theme ? "home" : "choose";
let session = null;   // {queue:[{sentence,mode}], pos, starsEarned, unlockedBlock, replayBlock}
let playUi = null;    // per-card UI state
let modal = null;     // {html} overlay
let showAllCollection = false;  // shelf folding, like the original app
let homeBubble = null;          // guide bubble text on Home (null = greeting)
let modalKind = "center";       // center | sheet | confirm
let shopError = "";
let shopShake = false;

function render() {
  app.dataset.theme = theme();
  document.querySelector('meta[name="theme-color"]').content =
    theme() === "boys" ? "#dff3ff" : "#fff0f7";
  ({ choose: renderChoose, home: renderHome, shop: renderShop,
     play: renderPlay, celebrate: renderCelebrate, parent: renderParent })[screen]();
  if (modal) {
    const div = document.createElement("div");
    div.className = "modal-back" + (modalKind === "sheet" ? " sheet-back" : "");
    div.innerHTML = `<div class="modal modal-${modalKind}" role="dialog" aria-modal="true">${modal}</div>`;
    div.addEventListener("pointerdown", (e) => {
      if (e.target === div && modalKind !== "confirm") { modal = null; modalYes = null; render(); }
    });
    app.appendChild(div);
  }
}

function renderChoose() {
  app.innerHTML = `<div class="wrap choose">
    <h1>Say It Together</h1>
    <p class="muted" style="font-weight:800">Who is playing today?</p>
    <div class="cards">
      <button type="button" class="choose-card" data-action="choose" data-theme-button="girls">
        <img src="assets/images/girls/violet.webp" alt="Violet">
        <div class="big">for girls</div><div class="small">Friends &amp; Treasures</div>
      </button>
      <button type="button" class="choose-card" data-action="choose" data-theme-button="boys">
        <img src="assets/images/boys/captain-dog.webp" alt="Captain Dog">
        <div class="big">for boys</div><div class="small">My Vehicles &amp; Tasty Japan</div>
      </button>
    </div>
  </div>`;
}

function renderHome() {
  const g = guide();
  const col = collection();
  const unlocked = new Set(state.unlocked);
  const next = col.items.find((c) => !unlocked.has(c.index));
  const owned = ownedIds().map((id) => allItems().find((i) => i.id === id)).filter(Boolean);
  const allDone = state.currentBlock > TOTAL_BLOCKS;
  const bubble = homeBubble ?? g.hello;
  const rows = [];
  for (let i = 0; i < col.items.length; i += 6) rows.push(col.items.slice(i, i + 6));
  const hasHiddenRows = rows.some((row) => !row.some((c) => unlocked.has(c.index)));
  const noun = theme() === "boys" ? "vehicles" : "friends";
  const itemLabel = theme() === "boys" ? "Tasty Japan" : "Treasures";
  const itemSlots = Math.max(6, Math.ceil(owned.length / 6) * 6);

  /* Next-sentence preview card, same as the original: a half-finished
     main block is previewed even while a replay is scheduled; between
     main blocks the scheduled block is previewed instead. */
  let preview = "";
  if (state.scheduledBlock !== null || state.currentBlock <= TOTAL_BLOCKS) {
    const mainInProgress = state.currentBlock <= TOTAL_BLOCKS && state.currentIndex > 0;
    const scheduled = mainInProgress ? null : state.scheduledBlock;
    const block = scheduled ?? state.currentBlock;
    const index = scheduled !== null ? state.scheduledIndex : state.currentIndex;
    const nextSentence = BLOCKS[block - 1]?.[index];
    if (nextSentence) {
      preview = `<button type="button" class="preview-card" data-action="play" aria-label="Keep playing">
        <img src="assets/images/common/${nextSentence.pic}" alt="">
        <span class="preview-text">
          <span class="preview-kicker">${scheduled !== null
            ? (index === 0 ? "Play again next time!" : "Keep going!")
            : (index === 0 ? "Next story" : "Keep going!")}</span>
          <span class="preview-sentence">${esc(nextSentence.index === 0 ? nextSentence.text : blankPrompt(nextSentence))}</span>
          <span class="preview-chip">Block ${block}${scheduled !== null ? " again" : ""} · ${index + 1} / 8</span>
        </span></button>`;
    }
  }

  app.innerHTML = `<div class="wrap home-wrap">
    ${sparkles(6)}
    ${themeTabs()}
    <div class="home-head">
      <button type="button" class="guide-btn" data-action="guide" aria-label="Say hi to ${esc(g.name)}">
        <img src="${g.img}" alt="${esc(g.name)}">
      </button>
      <div class="bubble">${esc(bubble)}</div>
      <div class="head-right">
        ${starPill()}
        <div class="bottle-row">${bottleSvg(allDone ? 1 : state.currentIndex / 8)}
          ${next ? `<img class="next-sil" src="${col.dir}${next.img}" alt="${theme() === "boys" ? "Next vehicle" : "Next friend"}">` : ""}
        </div>
      </div>
    </div>

    <section class="shelf" aria-label="${esc(col.label)}">
      <div class="shelf-head"><h2>${esc(col.label)}</h2>
        <span class="count">${unlocked.size} / ${col.items.length}</span></div>
      <div class="shelf-rows">
      ${rows.map((row) => {
        const hasArrived = row.some((c) => unlocked.has(c.index));
        if (!showAllCollection && !hasArrived) return "";
        return `<div class="grid">${row.map((c) => {
          const has = unlocked.has(c.index);
          return `<button type="button" class="cell friend-cell ${has ? "" : "locked"}"
            data-action="big-collection" data-index="${c.index}" aria-haspopup="dialog"
            aria-label="${has ? esc(c.name) : theme() === "boys" ? "Vehicle to come" : "Friend to come"}">
            <img loading="lazy" src="${col.dir}${c.img}" alt=""></button>`;
        }).join("")}</div>`;
      }).join("")}
      </div>
      ${shelfBar()}
      ${hasHiddenRows ? `<div class="shelf-toggle-row">
        <button type="button" class="shelf-toggle" data-action="toggle-shelf"
          aria-expanded="${showAllCollection}"
          aria-label="${showAllCollection ? `Hide ${noun} to come` : `Show all ${noun}`}">
          ${showAllCollection ? "Hide" : "Show all"}
          <span class="chev ${showAllCollection ? "up" : ""}" aria-hidden="true">${ICONS.chevron}</span>
        </button></div>` : ""}
    </section>

    <section class="shelf" aria-label="${itemLabel}">
      <div class="shelf-head"><h2>${itemLabel}</h2>
        <span class="count">${owned.length} / ${allItems().length}</span></div>
      <div class="grid">${Array.from({ length: itemSlots }, (_, i) => {
        const item = owned[i];
        if (!item) return `<div class="cell empty-slot" aria-hidden="true">?</div>`;
        return `<button type="button" class="cell item-cell" data-action="big-item" data-id="${item.id}"
          aria-haspopup="dialog" aria-label="${esc(item.name)}">
          <img loading="lazy" src="${itemDir()}${item.img}" alt=""></button>`;
      }).join("")}</div>
      ${shelfBar()}
      ${owned.length === 0 ? `<p class="empty-note">Collect stars and get ${theme() === "boys" ? "yummy food" : "treasures"} at the shop!</p>` : ""}
    </section>

    ${preview}

    ${allDone ? `<section class="shelf" aria-label="Play again">
      <div class="shelf-head"><h2>Play again</h2></div>
      <div class="replay-grid">
        ${BLOCKS.map((sentences, i) => `
          <button type="button" data-action="replay" data-block="${i + 1}"
            class="${state.scheduledBlock === i + 1 ? "scheduled" : ""}"
            aria-label="Play block ${i + 1} again${state.scheduledBlock === i + 1 ? " (set for next time)" : ""}">
            <img src="assets/images/common/${sentences[0].pic}" alt="">
            <span>${i + 1}</span>
            ${state.scheduledBlock === i + 1 ? `<span class="sched-check">✓</span>` : ""}
          </button>`).join("")}
      </div></section>` : ""}

    <div class="parent-link-row">
      <button type="button" class="parent-link" data-action="parent" aria-label="For Parents">
        ${ICONS.person}For Parents</button>
    </div>
  </div>
  ${bottomNav("home")}`;
}

function renderShop() {
  const owned = new Set(ownedIds());
  const g = guide();
  app.innerHTML = `<div class="wrap shop-wrap">
    ${themeTabs()}
    <div class="shop-star-sticky">${starPill()}</div>
    <div class="shop-head">
      <img src="${g.img}" alt="${esc(g.name)}">
      <h1>Shop</h1>
    </div>
    ${itemSeries().map((series) => `<section class="series">
      <h2>${esc(series.label)}</h2>
      <div class="shop-grid">
        ${series.items.map((i) => {
          const has = owned.has(i.id);
          const afford = state.stars >= i.price;
          return `<button type="button" class="shop-cell ${has ? "owned" : afford ? "" : "cant"}"
            data-action="buy" data-id="${i.id}"
            aria-label="${esc(i.name)} ${has ? "got it" : i.price + " stars"}">
            <span class="shop-img"><img loading="lazy" src="${itemDir()}${i.img}" alt=""></span>
            <span class="name">${esc(i.name)}</span>
            ${has ? `<span class="got-pill">Got it!</span>`
                  : `<span class="price"><img src="assets/images/common/star-coin.webp" alt="">${i.price}</span>`}
          </button>`;
        }).join("")}
      </div>
      ${shelfBar()}
    </section>`).join("")}
  </div>
  ${bottomNav("shop")}`;
}

function shopSheet(i) {
  const has = ownedIds().includes(i.id);
  modalKind = "sheet";
  modal = `${sparkles(5)}
    <button type="button" class="sheet-close" data-action="modal-close" aria-label="Close">×</button>
    <div class="sheet-body">
      <span class="sheet-img"><img src="${itemDir()}${i.img}" alt=""></span>
      <p class="sheet-name">${esc(i.name)}</p>
      ${has ? `<p class="sheet-got">You got it!</p>
        <button type="button" class="pill-btn" data-action="modal-close">Yay!</button>`
      : `<div class="sheet-price">
          <img src="assets/images/common/star-coin.webp" alt="">
          <span class="sheet-price-num">${i.price}</span>
          <span class="sheet-have">(you have ${state.stars})</span></div>
        ${shopError ? `<p role="alert" class="sheet-error">${esc(shopError)}</p>` : ""}
        <button type="button" class="pill-btn ${state.stars >= i.price ? "" : "dim"} ${shopShake ? "anim-shake" : ""}"
          data-action="buy-confirm" data-id="${i.id}"
          aria-label="Get the ${esc(i.name)}">Get it!</button>`}
    </div>`;
  render();
}

// ------------------------------------------------------------------ play
/* Queue order (same as the original game): NG review first, then the
   main block remainder, then a parent-reserved block. A reserved block
   waits while a main block is half-finished; between main blocks (or
   after all main blocks) it comes right after review. */
function startSession(replayBlock) {
  let queue = [];
  let sessionReplay = replayBlock;
  if (replayBlock !== null) {
    queue = BLOCKS[replayBlock - 1].map((sentence) => ({ sentence, mode: "replay" }));
  } else {
    const review = state.review
      .map((r) => sentenceById.get(r.id)).filter(Boolean)
      .map((sentence) => ({ sentence, mode: "review" }));
    const mainInProgress = state.currentBlock <= TOTAL_BLOCKS && state.currentIndex > 0;
    if (state.scheduledBlock !== null && !mainInProgress) {
      sessionReplay = state.scheduledBlock;
      const replay = BLOCKS[state.scheduledBlock - 1]
        .slice(state.scheduledIndex)
        .map((sentence) => ({ sentence, mode: "replay" }));
      queue = [...review, ...replay];
    } else {
      const main = state.currentBlock <= TOTAL_BLOCKS
        ? BLOCKS[state.currentBlock - 1].slice(state.currentIndex)
            .map((sentence) => ({ sentence, mode: "main" }))
        : [];
      queue = [...review, ...main];
    }
  }
  if (!queue.length) { notice("Nothing to play right now."); return; }
  stopSpeaking();
  unlockAudio();
  preloadClips(queue.flatMap((item) => [item.sentence.text, item.sentence.prompt]));
  session = { queue, pos: 0, starsEarned: 0, unlockedBlock: null, replayBlock: sessionReplay };
  screen = "play";
  newCard();
  render();
}

function newCard() {
  playUi = { phase: "prompt", hint: 0, bubbleAnswer: false, dragX: 0, lastDragAbs: 0, burst: false, judging: false };
  const item = session.queue[session.pos];
  if (!item) return;
  const s = item.sentence;
  const guided = s.guided || item.mode === "review";
  const isModel = item.mode === "main" && s.index === 0;
  /* Auto-audio: sentence 1 of a new block = full model; sentence 2
     (and review cards) = stem only; sentences 3-8 = no auto-audio. */
  if (isModel || guided) {
    const text = isModel ? s.text : s.prompt;
    setTimeout(() => { if (screen === "play" && session.queue[session.pos] === item) speak(text); }, 450);
  }
}

function sentenceBlanks(s) {
  const dropped = s.prompt === "There is" ? ["a", "an"] : ["a", "an", "the"];
  return s.text.replace(/\.$/, "").slice(s.prompt.length).trim().toLowerCase()
    .replace(/\bice cream\b/g, "ice-cream").split(/\s+/)
    .filter((w) => w && !dropped.includes(w)).map(() => "___");
}

function renderPlay() {
  const item = session.queue[session.pos];
  const sentence = item.sentence;
  const isModel = item.mode === "main" && sentence.index === 0;
  const guided = sentence.guided || item.mode === "review";
  const showAnswer = playUi.phase === "answer" || playUi.bubbleAnswer || isModel;
  const tokens = sentence.bubbleTokens || sentenceBlanks(sentence);
  const bubble = showAnswer
    ? `${esc(sentence.frame)} <span class="target">${esc(sentence.target)}</span>.`
    : `${esc(sentence.bubblePrefix || sentence.prompt)} ${tokens.map((t, i) =>
        i === 0 && playUi.hint > 0
          ? `<span class="hint-letter">${esc(sentence.hintLetter || sentence.target.charAt(0))}${t}</span>`
          : t).join(" ")}.`;
  const g = guide();
  const sub = playUi.phase === "answer" ? "Listen and say it again!"
    : isModel ? `Listen and say it with ${g.name}!`
    : guided ? `Say it with ${g.name}!` : "Look and say it!";
  const dots = session.queue.length > 8
    ? `<div class="progress-bar" role="progressbar" aria-valuenow="${session.pos + 1}"
         aria-valuemin="1" aria-valuemax="${session.queue.length}"
         aria-label="${session.pos + 1} / ${session.queue.length}">
         <div style="width:${((session.pos + 1) / session.queue.length) * 100}%"></div></div>`
    : `<div class="dots" aria-label="${session.pos + 1} / ${session.queue.length}">${session.queue.map((_, i) =>
        `<span class="${i < session.pos ? "done" : i === session.pos ? "now" : ""}"></span>`).join("")}</div>`;
  const glowR = Math.max(0, Math.min(1, playUi.dragX / 90));
  const glowL = Math.max(0, Math.min(1, -playUi.dragX / 90));
  app.innerHTML = `<div class="play-wrap" id="play-wrap">
    <div class="edge-glow glow-right" style="opacity:${glowR}" aria-hidden="true"></div>
    <div class="edge-glow glow-left" style="opacity:${glowL}" aria-hidden="true"></div>
    <span class="mode-label">${item.mode === "review" ? "Review"
      : item.mode === "replay" ? `Block ${sentence.block} again` : `Block ${sentence.block}`}</span>
    <header class="play-head">
      <button type="button" class="icon-btn" data-action="exit-play" aria-label="Back home">${ICONS.home}</button>
      <button type="button" class="icon-btn help-btn" data-action="help" aria-label="How to play">?</button>
      ${dots}
      <div class="play-head-right">
        ${bottleSvg(item.mode === "main" || item.mode === "replay"
          ? (sentence.index + (playUi.phase === "answer" ? 0.5 : 0)) / 8
          : state.currentIndex / 8)}
        ${starPill()}
      </div>
    </header>
    <div class="card" id="card">
      ${sparkles(5)}
      <div class="card-pic-wrap" style="transform:translateX(${playUi.dragX * 0.35}px) rotate(${playUi.dragX * 0.02}deg)">
        <img class="card-pic" src="assets/images/common/${sentence.pic}" alt="${esc(sentence.target)}">
        ${playUi.burst ? `<span class="star-burst"><span class="star-burst-pill"><img src="assets/images/common/star-coin.webp" alt=""><span>+2</span></span></span>` : ""}
      </div>
      <div class="bubble-row">
        <img class="guide-img" src="${g.img}" alt="${esc(g.name)}">
        <button type="button" class="sentence-bubble" data-action="bubble"
          aria-label="${isModel ? `Say: ${esc(sentence.text)}` : playUi.bubbleAnswer ? "Hide the answer" : "Show the answer"}"
          ${isModel ? "" : `aria-pressed="${playUi.bubbleAnswer}"`}>
          <div class="sentence">${bubble}</div>
          <div class="sub">${esc(sub)}</div>
        </button>
      </div>
    </div>
    <div class="play-controls">
      <div class="round-row">
        <button type="button" class="round-btn listen ${speaking ? "speaking" : ""}" data-action="listen"
          aria-label="${isModel || playUi.phase === "answer" ? "Hear the whole sentence" : "Hear the start"}">
          ${ICONS.speaker}<span>Listen</span>
          ${soundOk ? `<span class="sound-ok" aria-label="Sound is on">✓</span>` : ""}
        </button>
        <button type="button" class="round-btn hint ${playUi.hint > 0 ? "on" : ""}" data-action="hint"
          aria-label="Hint" aria-pressed="${playUi.hint > 0}" ${isModel ? "disabled" : ""}>
          ${ICONS.bulb}<span>Hint</span>
        </button>
      </div>
      <button type="button" class="hear-btn" data-action="hear" aria-label="Hear the answer">${speaking ? "♪ " : ""}Hear it!</button>
      <p class="swipe-next">${playUi.phase === "answer" ? "Swipe for the next one!" : ""}</p>
      <p class="swipe-note">For Mom: swipe right / left anytime for next</p>
    </div>
  </div>`;
  attachSwipe();
}

function helpModal() {
  const g = guide();
  modalKind = "center";
  modal = `<div class="help-body">
    <h2>How to play</h2>
    <ul>
      <li>The <span class="hl-purple">first sentence</span> of each block is a model: ${esc(g.name)} says the whole sentence — listen and say it together.</li>
      <li>After that, the bubble shows blanks for the words to say, like <span class="hl-purple">I see ___ ___.</span> for a color and an animal.</li>
      <li><span class="hl-blue">Listen</span> — hear the sentence start again (the whole sentence on the first one).</li>
      <li><span class="hl-orange">Hint</span> — see the first letter of the missing word, like f___.</li>
      <li><span class="hl-pink">Hear it!</span> — hear the whole answer, then say it again.</li>
      <li>Tap <span class="hl-purple">${esc(g.name)}'s bubble</span> — see the whole answer sentence. Tap again to hide it.</li>
      <li>For Mom: swipe <span class="hl-green">right</span> when it is said, <span class="hl-pink">left</span> to try it again next time. You can swipe anytime.</li>
      <li>Every sentence gives 2 stars, even with a hint.</li>
    </ul>
    <button type="button" class="pill-btn help-ok" data-action="modal-close">OK!</button>
  </div>`;
  render();
}

function attachSwipe() {
  const wrap = document.getElementById("play-wrap");
  if (!wrap) return;
  let startX = null;
  wrap.addEventListener("pointerdown", (e) => { startX = e.clientX; });
  wrap.addEventListener("pointermove", (e) => {
    if (startX === null) return;
    playUi.dragX = e.clientX - startX;
    const pic = wrap.querySelector(".card-pic-wrap");
    if (pic) pic.style.transform =
      `translateX(${playUi.dragX * 0.35}px) rotate(${playUi.dragX * 0.02}deg)`;
    const gr = wrap.querySelector(".glow-right");
    const gl = wrap.querySelector(".glow-left");
    if (gr) gr.style.opacity = Math.max(0, Math.min(1, playUi.dragX / 90));
    if (gl) gl.style.opacity = Math.max(0, Math.min(1, -playUi.dragX / 90));
  });
  const end = () => {
    if (startX === null) return;
    const dx = playUi.dragX;
    playUi.lastDragAbs = Math.abs(dx);
    startX = null; playUi.dragX = 0;
    if (Math.abs(dx) > 70) judge(dx > 0 ? "ok" : "ng");
    else if (Math.abs(dx) > 2) render();
  };
  wrap.addEventListener("pointerup", end);
  wrap.addEventListener("pointercancel", end);
}

function judge(result) {
  if (!session || playUi.judging) return;
  const item = session.queue[session.pos];
  const s = item.sentence;
  playUi.judging = true;
  stopSpeaking();

  /* Review queue: NG always returns; a hinted OK returns only when the
     parent setting is on; a clean OK clears the sentence. */
  state.review = state.review.filter((r) => r.id !== s.id);
  if (result === "ng" || (playUi.hint > 0 && state.hintReview)) {
    state.review.push({ id: s.id, reason: result === "ng" ? "ng" : "hint" });
  }
  if (result === "ng") { state.ngCounts[s.id] = (state.ngCounts[s.id] || 0) + 1; state.lastNgAt[s.id] = new Date().toISOString(); }

  if (item.mode === "main" && s.block === state.currentBlock && s.index === state.currentIndex) {
    if (s.index < 7) {
      state.currentIndex = s.index + 1;
    } else {
      if (!state.unlocked.includes(s.block)) state.unlocked.push(s.block);
      session.unlockedBlock = s.block;
      state.currentBlock = Math.min(TOTAL_BLOCKS + 1, s.block + 1);
      state.currentIndex = 0;
    }
  }
  if (item.mode === "replay" && state.scheduledBlock === s.block &&
      s.index === state.scheduledIndex) {
    if (s.index < 7) state.scheduledIndex = s.index + 1;
    else { state.scheduledBlock = null; state.scheduledIndex = 0; }
  }
  state.stars += 2;
  state.totalPoints += 2;
  session.starsEarned += 2;
  save();

  playUi.burst = true;
  render();
  const isLast = session.pos >= session.queue.length - 1;
  setTimeout(() => {
    if (isLast) { screen = "celebrate"; render(); celebrateAudio(); }
    else { session.pos++; newCard(); render(); }
  }, 750);
}

function celebrateAudio() {
  speak(session.unlockedBlock !== null
    ? (theme() === "boys" ? "Wow! A new vehicle!" : "Wow! A new friend!")
    : "Great job!");
}

function renderCelebrate() {
  const col = collection();
  const unlocked = session.unlockedBlock !== null
    ? col.items.find((c) => c.index === session.unlockedBlock) : null;
  const allDone = state.currentBlock > TOTAL_BLOCKS;
  const hasNext = state.scheduledBlock !== null || state.review.length > 0 || !allDone;
  const g = guide();
  app.innerHTML = `<div class="wrap celebrate">
    ${sparkles(12)}
    <div class="celebrate-main">
    ${unlocked ? `
      <p class="phrase">${theme() === "boys" ? "A new vehicle!" : "A new friend!"}</p>
      <img class="big-img anim-pop-in" src="${col.dir}${unlocked.img}" alt="${esc(unlocked.name)}">
      <p class="who">${esc(unlocked.name)}</p>`
    : `
      <p class="phrase">${allDone && session.replayBlock === null ? "All done!" : "You did it!"}</p>
      <img class="big-img anim-floaty" src="${g.img}" alt="${esc(g.name)}">
      <p class="great-job">Great job!</p>`}
    <div class="celebrate-row">
      ${bottleSvg(unlocked || allDone || session.replayBlock !== null ? 1 : state.currentIndex / 8, "bottle-big")}
      <div class="earned-pill"><img src="assets/images/common/star-coin.webp" alt="">
        <span>+${session.starsEarned}</span></div>
    </div>
    </div>
    <div class="celebrate-btns">
      ${hasNext ? `<button type="button" class="pill-btn next-btn" data-action="next">Next block</button>` : ""}
      <div class="btns">
        <button type="button" class="pill-btn alt" data-action="shop">Shop</button>
        <button type="button" class="pill-btn ghost2" data-action="home">Home</button>
      </div>
    </div>
  </div>`;
}

// ------------------------------------------------------------------ parent
/* Parent screen follows the original layout: Overall Progress against
   the full plan (5 phases / 15 sets / 90 blocks / 720 sentences),
   1. Sets & Blocks, 2. Weak Sentences, 3. Voice Speed,
   4. Next Block Preview — plus the shared version's decided
   5. Starting Block and 6. Reset. */
const PLAN = { phases: 5, sets: 15, blocks: 90, sentences: 720 };
let openSets = null;      // Set of open set numbers (null = default)
let openBlocks = new Set();
let trialPercent = null;  // preview try-only speed
let speedSaveStatus = ""; // "", "saved"

function speedControl(id, label, percent, action) {
  const aSpeed = Math.round(110 * percent / 100);
  const otherSpeed = Math.round(100 * percent / 100);
  return `<div class="speed-control">
    <div class="speed-head"><label for="${id}">${label}</label>
      <span class="speed-value">${(percent / 100).toFixed(2)}x</span></div>
    <div class="speed-row">
      <button type="button" class="step-btn" data-action="${action}-step" data-delta="-5"
        aria-label="${label}: slower" ${percent <= 70 ? "disabled" : ""}>−</button>
      <input type="range" id="${id}" min="70" max="130" step="5" value="${percent}"
        aria-label="${label}" aria-valuetext="${(percent / 100).toFixed(2)}x">
      <button type="button" class="step-btn" data-action="${action}-step" data-delta="5"
        aria-label="${label}: faster" ${percent >= 130 ? "disabled" : ""}>+</button>
    </div>
    <div class="speed-scale"><span>Slow</span><span>Fast</span></div>
    <p class="speed-note">Sentences with a/an: <span class="hl-pink">${aSpeed}</span> · Other sentences: <span class="hl-pink">${otherSpeed}</span></p>
  </div>`;
}
const playBtn = (label, aria, action, extra) =>
  `<button type="button" class="play-sample ${extra || ""}" data-action="${action}" aria-label="${esc(aria)}">${ICONS.play}${esc(label)}</button>`;

function renderParent() {
  const releasedBlocks = TOTAL_BLOCKS;
  const releasedSets = Math.ceil(releasedBlocks / 6);
  const releasedSentences = releasedBlocks * 8;
  const releasedDone = state.currentBlock > releasedBlocks;
  const completed = Math.max(0, Math.min(PLAN.sentences,
    (state.currentBlock - 1) * 8 + state.currentIndex));
  const progressPercent = completed / PLAN.sentences * 100;
  const nextBlock = releasedDone ? null
    : state.currentIndex === 0 ? state.currentBlock
    : state.currentBlock + 1 <= releasedBlocks ? state.currentBlock + 1 : null;
  const previewSentences = nextBlock ? BLOCKS[nextBlock - 1] : [];
  const previewInfo = nextBlock ? DATA.blockInfo[nextBlock - 1] : null;
  if (openSets === null) {
    openSets = new Set([Math.min(releasedSets,
      Math.ceil(Math.min(state.currentBlock, releasedBlocks) / 6))]);
  }
  if (trialPercent === null) trialPercent = state.speechRatePercent;
  const scheduledBlock = state.scheduledBlock;
  const scheduledIndex = state.scheduledIndex;
  const scheduledInfo = scheduledBlock !== null ? DATA.blockInfo[scheduledBlock - 1] : null;
  const weak = Object.entries(state.ngCounts)
    .map(([id, count]) => ({ s: sentenceById.get(id), count,
      inReview: state.review.some((r) => r.id === id && r.reason === "ng"),
      lastNgAt: state.lastNgAt[id] }))
    .filter((x) => x.s)
    .sort((a, b) => b.count - a.count || a.s.block - b.s.block || a.s.index - b.s.index);
  const zero = isZeroProgress();
  const g = guide();

  app.innerHTML = `<div class="wrap narrow parent-wrap">
    <header class="parent-head">
      <button type="button" class="icon-btn" data-action="home" aria-label="Back home">${ICONS.home}</button>
      <div><h1>For Parents</h1>
      <p class="parent-sub">Progress, weak sentences, voice speed, and the next block.</p></div>
    </header>

    <details class="panel guide-panel">
      <summary><h2>使い方（親向け）</h2></summary>
      <div class="guide-body" lang="ja">
        <h3>■ これは何？</h3>
        <p>絵を見て、英語の文を声に出して言う親子向けのゲームです。全部で288文（8文×36ブロック）あります。画面は全部英語ですが、操作はシンプルです。</p>
        <h3>■ 最初に</h3>
        <p>for girls / for boys を選んでください。英語の文はどちらも同じで、集めるものが違います（girlsは仲間と宝物、boysは乗り物と日本の食べ物）。進捗は共通なので、あとから切り替えても大丈夫です。</p>
        <figure class="guide-figs">
          <span><img src="./assets/images/guide/home-girls.webp" alt="for girls ホーム画面" loading="lazy"><figcaption>for girls ホーム</figcaption></span>
          <span><img src="./assets/images/guide/home-boys.webp" alt="for boys ホーム画面" loading="lazy"><figcaption>for boys ホーム</figcaption></span>
        </figure>
        <h3>■ 遊び方</h3>
        <ol>
          <li>Playを押すと、絵と文が出ます。</li>
          <li>1文目は全文の音声が流れます。まねして言ってみてください。</li>
          <li>2文目は文の頭だけ音声が流れます。続きを自分で言ってみてください。</li>
          <li>3文目からは音声なしです。絵を見て自分で言ってみてください。</li>
          <li>言えたかどうかは親が判定します。画面を右にスワイプでOK、左にスワイプでNGです。</li>
          <li>NGだった文は、次に遊ぶとき最初にもう一度出てきます。</li>
        </ol>
        <figure class="guide-fig"><img src="./assets/images/guide/play.webp" alt="プレイ画面" loading="lazy"><figcaption>プレイ画面。絵を見て文を言います</figcaption></figure>
        <h3>■ 困ったときのボタン</h3>
        <ul>
          <li>スピーカー（Listen）：文の頭の音声をもう一度聞けます。</li>
          <li>Hear it!：答えの全文を聞けます。文も全部表示されます。</li>
          <li>電球（Hint）：空欄の最初の文字が出ます。</li>
        </ul>
        <h3>■ ごほうび</h3>
        <ul>
          <li>1文言うごとに星が2つもらえます。</li>
          <li>星はShopでアイテムと交換できます。</li>
          <li>8文終わるごとに、新しい仲間（girls）／乗り物（boys）が増えます。</li>
        </ul>
        <figure class="guide-figs">
          <span><img src="./assets/images/guide/shop.webp" alt="Shop画面" loading="lazy"><figcaption>Shopで星と交換</figcaption></span>
          <span><img src="./assets/images/guide/celebrate.webp" alt="新しい仲間が増えた画面" loading="lazy"><figcaption>8文終わると仲間が増えます</figcaption></span>
        </figure>
        <h3>■ 親向け画面（For Parents）</h3>
        <ul>
          <li>進捗の確認、苦手な文の一覧</li>
          <li>音声の速さの調整</li>
          <li>次に遊ぶブロックの予約</li>
          <li>進捗のリセット</li>
          <li>開始ブロックの設定（進捗がゼロのときだけ。履歴が消えたときに途中から再開できます）</li>
        </ul>
        <h3>■ 注意</h3>
        <ul>
          <li>進捗はその端末のブラウザの中だけに保存されます。ブラウザのデータを消すと進捗も消えます。消えてしまったときは、親向け画面の開始ブロック設定で、途中から再開できます。</li>
          <li>音が出ないときは、端末の消音スイッチと音量を確認してください。</li>
        </ul>
      </div>
    </details>

    <section class="panel" aria-label="Overall progress">
      <div class="panel-head"><h2>Overall Progress</h2>
        <span class="progress-pct">${progressPercent.toFixed(1)}%</span></div>
      <div class="progress-track" role="progressbar" aria-valuenow="${Math.round(progressPercent)}"
        aria-valuemin="0" aria-valuemax="100" aria-label="${completed} of ${PLAN.sentences} sentences done">
        <div style="width:${progressPercent}%"></div></div>
      <p class="panel-text">${completed >= PLAN.sentences
        ? `All ${PLAN.phases} phases done — ${PLAN.sentences} sentences.`
        : releasedDone
          ? `${completed} of ${PLAN.sentences} sentences done. All released blocks (Blocks 1–${releasedBlocks}) are done; more blocks are coming.`
          : `${completed} of ${PLAN.sentences} sentences done. Next: Block ${state.currentBlock} of ${PLAN.blocks}, sentence ${state.currentIndex + 1} of 8.`}</p>
      ${scheduledBlock !== null ? `<p class="scheduled-banner">
        Set for next time: Block ${scheduledBlock} again${scheduledIndex > 0
          ? ` — ${scheduledIndex} / 8 done, continues from sentence ${scheduledIndex + 1}` : ""}.
        ${state.currentIndex > 0 && !releasedDone
          ? `Block ${state.currentBlock}'s remaining sentences come first; this block comes up after Block ${state.currentBlock} is finished.`
          : releasedDone ? "It comes up at the next play session."
          : "It comes up at the next play session, before the next main block."}</p>` : ""}
      <div class="plan-box">
        <p class="plan-title">Full plan: ${PLAN.phases} phases · ${PLAN.sets} sets · ${PLAN.blocks} blocks · ${PLAN.sentences} sentences</p>
        <p>Released so far: Sets 1–${releasedSets} · Blocks 1–${releasedBlocks} · ${releasedSentences} sentences.</p>
        <p>What the ${PLAN.phases} phases are based on: Cambridge Pre A1 Starters
          (about 500 words) as the base, moving toward A1 Movers, cross-checked
          against English taught in Japanese elementary schools. About 300 words
          that can be shown in pictures are practiced across the ${PLAN.sentences} sentences.</p>
        <p>Progress is saved only in this browser, on this device. Nothing is sent anywhere.</p>
      </div>
    </section>

    <section class="panel"><h2>1. Sets &amp; Blocks</h2>
      <p class="panel-note">What each block covers: its sentence pattern and word range. Tap a block to see its 8 sentences.
        Tap <span class="hl-pink">Play next time</span> to set that block to come up again —
        play does not start right away. NG review sentences still come first. If your child is in the middle of
        a main block, its remaining sentences come next, and the set block comes up after that main block
        is finished, before the next new main block; between main blocks, the set block comes up at the
        next play session. Main progress does not move during the replay, and stars are earned as usual.
        If the replay itself is stopped in the middle, its remaining sentences come up next time (after
        any half-finished main block). Tap the set block again to cancel, or tap another block to
        replace it.
        Sets 1–${releasedSets} are released so far, out of ${PLAN.sets} sets in the full plan.</p>
      ${scheduledBlock !== null ? `<div class="scheduled-row">
        <p>Next time: Block ${scheduledBlock} again
          ${scheduledInfo ? `<span class="scheduled-pattern">${esc(scheduledInfo.pattern)}</span>` : ""}
          ${scheduledIndex > 0 ? `<span class="scheduled-pattern">${scheduledIndex} / 8 done — continues from sentence ${scheduledIndex + 1}</span>` : ""}</p>
        <button type="button" class="cancel-btn" data-action="schedule" data-block="${scheduledBlock}"
          aria-label="Cancel playing block ${scheduledBlock} next time">Cancel</button>
      </div>` : ""}
      <div class="set-list">
      ${DATA.setThemes.map((themeName, setIndex) => {
        const setNumber = setIndex + 1;
        const firstBlock = setIndex * 6 + 1;
        const open = openSets.has(setNumber);
        return `<div class="set-card">
          <button type="button" class="set-head" data-action="toggle-set" data-set="${setNumber}"
            aria-expanded="${open}" aria-label="Set ${setNumber}, blocks ${firstBlock} to ${firstBlock + 5}">
            <span class="set-head-text">
              <span class="set-title">Set ${setNumber}<span class="set-range">Blocks ${firstBlock}–${firstBlock + 5}</span></span>
              <span class="set-theme">${esc(themeName)}</span>
            </span>
            <span class="chev ${open ? "up" : ""}" aria-hidden="true">${ICONS.chevron}</span>
          </button>
          ${open ? `<div class="block-list">
            ${DATA.blockInfo.slice(setIndex * 6, setIndex * 6 + 6).map((info, i) => {
              const block = firstBlock + i;
              const blockOpen = openBlocks.has(block);
              const scheduled = scheduledBlock === block;
              const status = block < state.currentBlock ? "Done"
                : block === state.currentBlock
                  ? (state.currentIndex === 0 ? "Next" : `Playing now · ${state.currentIndex} / 8`)
                  : "Not yet";
              return `<div class="block-card">
                <button type="button" class="block-head" data-action="toggle-block" data-block="${block}"
                  aria-expanded="${blockOpen}" aria-label="Block ${block}: ${esc(info.pattern)}">
                  <span class="block-num">${block}</span>
                  <span class="block-head-text">
                    <span class="pattern">${esc(info.pattern)}</span>
                    <span class="coverage">${esc(info.coverage)}</span>
                  </span>
                  <span class="chev ${blockOpen ? "up" : ""}" aria-hidden="true">${ICONS.chevron}</span>
                </button>
                <div class="block-foot">
                  <span class="status ${block === state.currentBlock ? "now" : ""}">${status}</span>
                  ${scheduled ? `<span class="tag review">Set for next time${scheduledIndex > 0 ? ` · ${scheduledIndex} / 8 done` : ""}</span>` : ""}
                  <button type="button" class="small-btn schedule-btn ${scheduled ? "on" : ""}"
                    data-action="schedule" data-block="${block}" aria-pressed="${scheduled}"
                    aria-label="${scheduled ? `Cancel playing block ${block} next time` : `Play block ${block} next time`}">
                    ${scheduled ? ICONS.check + "Next time" : ICONS.replay + "Play next time"}</button>
                </div>
                ${blockOpen ? `<ol class="block-sentences">
                  ${BLOCKS[block - 1].map((sentence) =>
                    `<li>${sentence.index + 1}. ${esc(sentence.text)}</li>`).join("")}
                </ol>` : ""}
              </div>`;
            }).join("")}
          </div>` : ""}
        </div>`;
      }).join("")}
      </div>
    </section>

    <section class="panel"><h2>2. Weak Sentences</h2>
      <p class="panel-note">Sentences judged NG, most NG first.</p>
      ${weak.length === 0
        ? `<p class="empty-box">No NG sentences yet. Nice work!</p>`
        : `<ul class="weak-list">${weak.map(({ s, count, inReview, lastNgAt }) => `
          <li class="weak-item">
            <img src="assets/images/common/${s.pic}" alt="" loading="lazy">
            <div class="weak-text">
              <p class="weak-sentence">${esc(s.text)}</p>
              <p class="weak-meta">Block ${s.block} · NG ×${count}${lastNgAt
                ? ` · Last NG ${new Date(lastNgAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}` : ""}</p>
              ${inReview ? `<span class="tag review">In review now</span>` : ""}
            </div>
          </li>`).join("")}</ul>`}
    </section>

    <section class="panel"><h2>3. Voice Speed</h2>
      <p class="panel-note">Speed is a multiplier of the recorded baseline. Sentences with a/an were
        recorded faster (110) than the others (100) so a/an stays weak; changing
        the multiplier keeps that gap.</p>
      ${speedControl("voice-speed", "Voice speed", state.speechRatePercent, "speed")}
      <div class="row">
        ${playBtn("“I see a cat.”", "Play sample with a: I see a cat", "preview-speed-a")}
        ${playBtn("“I am happy.”", "Play sample without a: I am happy", "preview-speed-b")}
        <button type="button" class="small-btn ghost" data-action="reset-speed"
          ${state.speechRatePercent === 100 ? "disabled" : ""}>Reset to 1.00x</button>
      </div>
      <p role="status" class="save-status">${speedSaveStatus === "saved" ? "Saved." : ""}</p>
    </section>

    <section class="panel"><h2>4. Next Block Preview</h2>
      ${scheduledBlock !== null ? `<p class="scheduled-banner">
        Block ${scheduledBlock} is set to play again next time, so it comes up
        ${state.currentIndex > 0 && !releasedDone
          ? `after Block ${state.currentBlock} is finished and before the next new block previewed here.`
          : "before the next new block previewed here."}</p>` : ""}
      ${nextBlock === null
        ? `<p class="empty-box">${releasedDone
            ? "All released blocks are done, so there is no next block to preview yet."
            : `Block ${releasedBlocks} is the last released block, so there is no next block to preview yet.`}</p>`
        : `<p class="panel-text">Block ${nextBlock}${previewInfo
            ? ` · <span class="preview-pattern">${esc(previewInfo.pattern)}</span>
               <span class="preview-coverage">${esc(previewInfo.coverage)}</span>` : ""}</p>
          <div class="trial-box">
            ${speedControl("preview-speed", "Preview speed (try only)", trialPercent, "trial")}
            <p class="panel-note">This speed is only for listening here. To keep a speed, set it in
              Voice Speed above.</p>
          </div>
          <ul class="weak-list">${previewSentences.map((sentence) => `
            <li class="weak-item">
              <img class="preview-pic" src="assets/images/common/${sentence.pic}" alt="${esc(sentence.target)}" loading="lazy">
              <div class="weak-text">
                <p class="weak-sentence">${sentence.index + 1}. ${esc(sentence.text)}</p>
                <p class="weak-meta">Sentence start: “${esc(sentence.prompt)}…”</p>
                <div class="row preview-btns">
                  ${playBtn("Full sentence", `Play full sentence: ${sentence.text}`, "preview-full", "")}
                  <button type="button" class="play-sample light" data-action="preview-start"
                    data-text="${esc(sentence.prompt)}"
                    aria-label="Play sentence start: ${esc(sentence.prompt)}">${ICONS.play}Sentence start</button>
                </div>
              </div>
            </li>`).join("")}</ul>`}
    </section>

    <section class="panel"><h2>5. Starting Block</h2>
      <p class="panel-note">If progress was lost (for example on a new device), start
        from a later block. Friends and vehicles from earlier blocks appear
        right away, stars start from 0, and bought items are not
        restored.
        ${zero ? "" : "<strong>Available only when progress is zero.</strong>"}</p>
      <div class="row">
        <label style="font-weight:800">Start at Block
          <select id="start-block" ${zero ? "" : "disabled"}>
            ${BLOCKS.map((_, i) => `<option value="${i + 1}">${i + 1}</option>`).join("")}
          </select></label>
        <button type="button" class="small-btn" data-action="set-start" ${zero ? "" : "disabled"}>
          Set starting block</button>
      </div>
    </section>

    <section class="panel"><h2>6. Reset</h2>
      <p class="panel-note">Erase all progress on this device: blocks, stars, points,
        review sentences, friends, vehicles and bought items. The theme choice
        and voice speed are kept.</p>
      <div class="row">
        <button type="button" class="small-btn danger" data-action="reset">Reset all progress</button>
      </div>
    </section>

    <button type="button" class="pill-btn ghost2 back-home" data-action="home">Back Home</button>
  </div>`;

  /* Preview full-sentence buttons carry their text via closure index. */
  document.querySelectorAll('[data-action="preview-full"]').forEach((btn, i) => {
    btn.dataset.text = previewSentences[i]?.text || "";
  });
  const speed = document.getElementById("voice-speed");
  speed.addEventListener("input", () => {
    state.speechRatePercent = Number(speed.value);
    speedSaveStatus = "saved";
    save();
    renderParent();
  });
  const trial = document.getElementById("preview-speed");
  if (trial) trial.addEventListener("input", () => {
    trialPercent = Number(trial.value);
    renderParent();
  });
}

// ------------------------------------------------------------------ actions
function confirmModal(html, yesLabel, onYes) {
  modalKind = "confirm";
  modal = `${html}<div class="btns">
    <button type="button" class="pill-btn ghost" data-action="modal-close">Cancel</button>
    <button type="button" class="pill-btn" data-action="modal-yes">${esc(yesLabel)}</button></div>`;
  modalYes = onYes;
  render();
}
let modalYes = null;

document.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-action]");
  if (!btn || btn.disabled) return;
  const action = btn.dataset.action;
  if (action === "choose" || action === "theme") {
    unlockAudio();
    state.theme = btn.dataset.themeButton;
    homeBubble = null;
    save();
    if (screen === "choose") screen = "home";
    render();
  } else if (action === "home") { stopSpeaking(); screen = "home"; render(); }
  else if (action === "shop") { stopSpeaking(); screen = "shop"; render(); }
  else if (action === "parent") {
    stopSpeaking();
    const nb = state.currentBlock > TOTAL_BLOCKS ? null
      : state.currentIndex === 0 ? state.currentBlock
      : state.currentBlock + 1 <= TOTAL_BLOCKS ? state.currentBlock + 1 : null;
    preloadClips(["I see a cat.", "I am happy.",
      ...(nb ? BLOCKS[nb - 1].flatMap((x) => [x.text, x.prompt]) : [])]);
    screen = "parent"; render();
  }
  else if (action === "play" || action === "next") startSession(null);
  else if (action === "replay") startSession(Number(btn.dataset.block));
  else if (action === "exit-play") { stopSpeaking(); screen = "home"; render(); }
  else if (action === "toggle-shelf") {
    showAllCollection = !showAllCollection;
    render();
  } else if (action === "guide") {
    homeBubble = guide().tapHello;
    render();
    speak(guide().tapHello);
  } else if (action === "help") {
    helpModal();
  } else if (action === "big-collection") {
    const col = collection();
    const c = col.items.find((x) => x.index === Number(btn.dataset.index));
    const has = state.unlocked.includes(c.index);
    const who = theme() === "boys" ? "What is next?" : "Who is next?";
    homeBubble = has ? c.name : who;
    modalKind = "center";
    modal = `${sparkles(6)}
      <div class="big-view friend-view"><img src="${col.dir}${c.img}" alt="${has ? esc(c.name) : ""}"
        class="${has ? "" : "silhouette"}"></div>
      <p class="big-name">${has ? esc(c.name) : who}</p>
      <button type="button" class="modal-close-x" data-action="modal-close" aria-label="Close">${ICONS.close}</button>`;
    render();
  } else if (action === "big-item") {
    const i = allItems().find((x) => x.id === btn.dataset.id);
    homeBubble = i.name;
    modalKind = "center";
    modal = `${sparkles(6)}
      <div class="big-view item-view"><img class="anim-floaty" src="${itemDir()}${i.img}" alt="${esc(i.name)}"></div>
      <p class="big-name">${esc(i.name)}</p>
      <button type="button" class="modal-close-x" data-action="modal-close" aria-label="Close">${ICONS.close}</button>`;
    render();
  } else if (action === "buy") {
    const i = allItems().find((x) => x.id === btn.dataset.id);
    shopError = ""; shopShake = false;
    shopSheet(i);
  } else if (action === "buy-confirm") {
    const i = allItems().find((x) => x.id === btn.dataset.id);
    if (ownedIds().includes(i.id)) { shopSheet(i); return; }
    if (state.stars < i.price) {
      shopError = "Not enough stars. Play more to collect stars!";
      shopShake = true;
      shopSheet(i);
      setTimeout(() => { shopShake = false; }, 700);
      return;
    }
    state.stars -= i.price;
    ownedIds().push(i.id);
    shopError = "";
    save();
    shopSheet(i);
  } else if (action === "bubble") {

    const item = session.queue[session.pos];
    const isModel = item.mode === "main" && item.sentence.index === 0;
    if (playUi.lastDragAbs > 10 || isModel) return;
    if (playUi.phase === "prompt") {
      playUi.bubbleAnswer = !playUi.bubbleAnswer;
      render();
    }
  } else if (action === "listen") {
    const item = session.queue[session.pos];
    const s = item.sentence;
    const isModel = item.mode === "main" && s.index === 0;
    speak(isModel || playUi.phase === "answer" ? s.text : s.prompt)
      .then((ok) => {
        if (ok) { if (!soundOk) { soundOk = true; render(); } }
        else notice("Sound didn't play. Tap Listen again!");
      });
  } else if (action === "hear") {
    const s = session.queue[session.pos].sentence;
    playUi.phase = "answer";
    render();
    speak(s.text).then((ok) => {
      if (ok) { if (!soundOk) { soundOk = true; render(); } }
      else notice("Sound didn't play. Tap Listen again!");
    });
  } else if (action === "hint") {
    const item = session.queue[session.pos];
    if (item.mode === "main" && item.sentence.index === 0) return;
    playUi.hint = 1;
    render();
  } else if (action === "schedule") {
    const block = Number(btn.dataset.block);
    if (state.scheduledBlock === block) {
      state.scheduledBlock = null; state.scheduledIndex = 0;
      notice("Cleared — nothing is set for next time.");
    } else {
      state.scheduledBlock = block; state.scheduledIndex = 0;
      notice(state.currentBlock <= TOTAL_BLOCKS && state.currentIndex > 0
        ? `Block ${block} is set for next time. It will come up after Block ${state.currentBlock} is finished.`
        : `Block ${block} is set for next time. It will come up when Play is tapped.`);
    }
    save(); render();
  } else if (action === "toggle-set") {
    const n = Number(btn.dataset.set);
    if (openSets.has(n)) openSets.delete(n); else openSets.add(n);
    render();
  } else if (action === "toggle-block") {
    const n = Number(btn.dataset.block);
    if (openBlocks.has(n)) openBlocks.delete(n); else openBlocks.add(n);
    render();
  } else if (action === "speed-step") {
    state.speechRatePercent = Math.max(70, Math.min(130,
      state.speechRatePercent + Number(btn.dataset.delta)));
    speedSaveStatus = "saved";
    save(); render();
  } else if (action === "trial-step") {
    trialPercent = Math.max(70, Math.min(130,
      trialPercent + Number(btn.dataset.delta)));
    render();
  } else if (action === "preview-speed-a") {
    speak("I see a cat.", state.speechRatePercent)
      .then((ok) => { if (!ok) notice("Sound didn't play. Tap play again!"); });
  } else if (action === "preview-speed-b") {
    speak("I am happy.", state.speechRatePercent)
      .then((ok) => { if (!ok) notice("Sound didn't play. Tap play again!"); });
  } else if (action === "preview-full" || action === "preview-start") {
    speak(btn.dataset.text, trialPercent)
      .then((ok) => { if (!ok) notice("Sound didn't play. Tap play again!"); });
  } else if (action === "reset-speed") {
    state.speechRatePercent = 100; speedSaveStatus = "saved"; save(); render();
  } else if (action === "set-start") {
    if (!isZeroProgress()) return;
    const n = Number(document.getElementById("start-block").value);
    confirmModal(
      `<h2>Start at Block ${n}?</h2>
       <p style="font-weight:700">Friends and vehicles from Blocks 1–${n - 1} will
       appear, stars start from 0, and bought items stay empty.</p>`,
      "Start here",
      () => {
        state.unlocked = Array.from({ length: n - 1 }, (_, i) => i + 1);
        state.currentBlock = n;
        state.currentIndex = 0;
        state.stars = 0;
        state.totalPoints = (n - 1) * 16;
        state.ownedGirls = []; state.ownedBoys = [];
        state.review = []; state.ngCounts = {};
        state.scheduledBlock = null; state.scheduledIndex = 0;
        save();
        notice(`Starting at Block ${n}.`);
      });
  } else if (action === "reset") {
    confirmModal(
      `<h2>Reset all progress?</h2>
       <p style="font-weight:700">Blocks, stars, points, review sentences,
       friends, vehicles and bought items on this device will be erased.
       This cannot be undone.</p>`,
      "Reset",
      () => {
        const keep = { theme: state.theme, speechRatePercent: state.speechRatePercent,
                       hintReview: state.hintReview };
        state = Object.assign(freshState(), keep);
        save();
        notice("Progress was reset.");
      });
  } else if (action === "modal-close") {
    modal = null; modalYes = null; render();
  } else if (action === "modal-yes") {
    const fn = modalYes;
    modal = null; modalYes = null;
    if (fn) fn();
    render();
  }
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && modal && modalKind !== "confirm") {
    modal = null; modalYes = null; render(); return;
  }
  if (screen !== "play" || modal) return;
  if (e.key === "ArrowRight") judge("ok");
  if (e.key === "ArrowLeft") judge("ng");
});

document.addEventListener("pointerdown", () => {
  if (!audioUnlocked) unlockAudio();
  else ensureContext();
}, { capture: true });
preloadClips(["Hello! Let's talk!", "All aboard!"]);

render();
