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
    const onEnded = () => done(true);
    const onError = () => done(token !== speechToken);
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
        stopCurrent = () => { try { source.stop(); } catch (e) {} };
        source.start(0);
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
  if (stopCurrent) { stopCurrent(); stopCurrent = null; }
  if (window.speechSynthesis) speechSynthesis.cancel();
}
/* Play the pre-recorded clip for a text. Resolves true when playback
   started (or was superseded); false only when every path failed. */
function speak(text) {
  const token = ++speechToken;
  if (stopCurrent) { stopCurrent(); stopCurrent = null; }
  if (window.speechSynthesis) speechSynthesis.cancel();
  ensureContext();
  const rate = Math.max(0.5, Math.min(1.5, state.speechRatePercent / 100));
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
    u.onend = () => resolve(true);
    u.onerror = () => resolve(false);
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
  ? { img: "assets/images/boys/captain-dog.webp", name: "Captain Dog", hello: "All aboard!" }
  : { img: "assets/images/girls/violet.webp", name: "Violet", hello: "Hello! I'm Violet." };
const collection = () => theme() === "boys"
  ? { label: "My Vehicles", items: DATA.vehicles, dir: "assets/images/boys/" }
  : { label: "Friends", items: DATA.companions, dir: "assets/images/girls/" };
const itemSeries = () => theme() === "boys" ? DATA.boysItems : DATA.girlsItems;
const itemDir = () => theme() === "boys" ? "assets/images/boys/" : "assets/images/girls/";
const ownedIds = () => theme() === "boys" ? state.ownedBoys : state.ownedGirls;
const allItems = () => itemSeries().flatMap((s) => s.items);
const starPill = () =>
  `<div class="star-pill"><img src="assets/images/common/star-coin.webp" alt="Stars">${state.stars}</div>`;

/* Magic bottle, same rule as the original app: fill shows progress
   within the current block (8 sentences), full on completion. */
function bottleSvg(fill) {
  fill = Math.max(0, Math.min(1, fill));
  const y = 108 - fill * 78;
  return `<svg class="bottle" viewBox="0 0 100 120" role="img" aria-label="Magic bottle">
    <defs><clipPath id="bclip"><path d="M38 8 h24 v18 c14 8 22 20 22 38 v34 a14 14 0 0 1 -14 14 h-40 a14 14 0 0 1 -14 -14 v-34 c0 -18 8 -30 22 -38 Z"/></clipPath></defs>
    <g clip-path="url(#bclip)">
      <rect x="0" y="0" width="100" height="120" fill="rgba(255,255,255,.55)"/>
      <rect x="0" y="${y}" width="100" height="${120 - y}" fill="var(--accent2)" opacity=".85"/>
    </g>
    <path d="M38 8 h24 v18 c14 8 22 20 22 38 v34 a14 14 0 0 1 -14 14 h-40 a14 14 0 0 1 -14 -14 v-34 c0 -18 8 -30 22 -38 Z"
      fill="none" stroke="rgba(255,255,255,.95)" stroke-width="5"/>
    <rect x="34" y="2" width="32" height="10" rx="4" fill="var(--accent)"/>
  </svg>`;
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
    <button type="button" class="nav-round" data-action="home" aria-label="Home">⌂<br>Home</button>
    <button type="button" class="nav-play" data-action="play" ${canPlay ? "" : "disabled"}>▶ Play</button>
    <button type="button" class="nav-round" data-action="shop" aria-label="Shop">🛍<br>Shop</button>
  </div></nav>`;
}

// ------------------------------------------------------------------ screens
let screen = state.theme ? "home" : "choose";
let session = null;   // {queue:[{sentence,mode}], pos, starsEarned, unlockedBlock, replayBlock}
let playUi = null;    // per-card UI state
let modal = null;     // {html} overlay
let showAllCollection = false;  // shelf folding, like the original app

function render() {
  app.dataset.theme = theme();
  document.querySelector('meta[name="theme-color"]').content =
    theme() === "boys" ? "#dff3ff" : "#fff0f7";
  ({ choose: renderChoose, home: renderHome, shop: renderShop,
     play: renderPlay, celebrate: renderCelebrate, parent: renderParent })[screen]();
  if (modal) {
    const div = document.createElement("div");
    div.className = "modal-back";
    div.innerHTML = `<div class="modal" role="dialog">${modal}</div>`;
    div.addEventListener("pointerdown", (e) => {
      if (e.target === div) { modal = null; render(); }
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
  app.innerHTML = `<div class="wrap">
    ${themeTabs()}
    <div class="home-head">
      <button type="button" class="guide-btn" data-action="guide" aria-label="Say hi to ${esc(g.name)}">
        <img src="${g.img}" alt="${esc(g.name)}">
      </button>
      <div class="bubble">${esc(g.hello)}</div>
      <div class="head-right">
        ${starPill()}
        <div class="bottle-row">${bottleSvg(allDone ? 1 : state.currentIndex / 8)}
          ${next ? `<img class="next-sil" src="${col.dir}${next.img}" alt="Next surprise">` : ""}
        </div>
        <div class="total-points">${state.totalPoints} points</div>
      </div>
    </div>

    ${(() => {
      /* Shelf folding, same as the original app: rows of 6; rows with
         no arrived member stay hidden until "Show all" is tapped. */
      const rows = [];
      for (let i = 0; i < col.items.length; i += 6) rows.push(col.items.slice(i, i + 6));
      const hasHiddenRows = rows.some((row) => !row.some((c) => unlocked.has(c.index)));
      const noun = theme() === "boys" ? "vehicles" : "friends";
      return `<section class="shelf" aria-label="${esc(col.label)}">
      <div class="shelf-head"><h2>${esc(col.label)}</h2>
        <span class="count">${unlocked.size} / ${col.items.length}</span></div>
      ${rows.map((row) => {
        const hasArrived = row.some((c) => unlocked.has(c.index));
        if (!showAllCollection && !hasArrived) return "";
        return `<div class="grid">${row.map((c) => {
          const has = unlocked.has(c.index);
          return `<button type="button" class="cell ${has ? "" : "locked"}"
            data-action="big-collection" data-index="${c.index}"
            aria-label="${has ? esc(c.name) : theme() === "boys" ? "Vehicle to come" : "Friend to come"}">
            <img loading="lazy" src="${col.dir}${c.img}" alt=""></button>`;
        }).join("")}</div>`;
      }).join("")}
      ${hasHiddenRows ? `<div class="shelf-toggle-row">
        <button type="button" class="shelf-toggle" data-action="toggle-shelf"
          aria-expanded="${showAllCollection}"
          aria-label="${showAllCollection ? `Hide ${noun} to come` : `Show all ${noun}`}">
          ${showAllCollection ? "Hide" : "Show all"}
          <span class="chev ${showAllCollection ? "up" : ""}" aria-hidden="true">▾</span>
        </button></div>` : ""}
    </section>`;
    })()}

    ${(() => {
      /* Treasures shelf, same as the original: owned items in rows of
         6, empty slots shown as "?", no name labels. */
      const slots = Math.max(6, Math.ceil(owned.length / 6) * 6);
      return `<section class="shelf" aria-label="${theme() === "boys" ? "Tasty Japan" : "Treasures"}">
      <div class="shelf-head"><h2>${theme() === "boys" ? "Tasty Japan" : "Treasures"}</h2>
        <span class="count">${owned.length} / ${allItems().length}</span></div>
      <div class="grid">${Array.from({ length: slots }, (_, i) => {
        const item = owned[i];
        if (!item) return `<div class="cell empty-slot" aria-hidden="true">?</div>`;
        return `<button type="button" class="cell" data-action="big-item" data-id="${item.id}"
          aria-label="${esc(item.name)}">
          <img loading="lazy" src="${itemDir()}${item.img}" alt=""></button>`;
      }).join("")}</div>
      ${owned.length === 0 ? `<p class="empty-note">Collect stars and get ${theme() === "boys" ? "yummy food" : "treasures"} at the shop!</p>` : ""}
    </section>`;
    })()}

    ${allDone ? `<section class="shelf" aria-label="Play again">
      <div class="shelf-head"><h2>Play again</h2></div>
      <p class="muted" style="padding:0 6px;font-weight:700">You finished all ${TOTAL_BLOCKS} blocks. Pick a block to play again!</p>
      <div class="replay-grid">
        ${BLOCKS.map((_, i) => `<button type="button" data-action="replay" data-block="${i + 1}">${i + 1}</button>`).join("")}
      </div></section>` : ""}

    <button type="button" class="parent-link" data-action="parent">For Parents</button>
  </div>
  ${bottomNav("home")}`;
}

function renderShop() {
  const owned = new Set(ownedIds());
  app.innerHTML = `<div class="wrap">
    ${themeTabs()}
    <div class="home-head">
      <h1 style="text-align:left">Shop</h1>
      <div class="head-right">${starPill()}</div>
    </div>
    <p class="muted" style="font-weight:800">${theme() === "boys"
      ? "Tasty Japan — yummy food from all over Japan!"
      : "Treasures for your shelf!"}</p>
    ${itemSeries().map((s) => `<section class="series">
      <h2>${esc(s.label)}</h2>
      <div class="shop-grid">
        ${s.items.map((i) => {
          const has = owned.has(i.id);
          const afford = state.stars >= i.price;
          return `<button type="button" class="shop-cell ${has ? "owned" : afford ? "" : "cant"}"
            data-action="buy" data-id="${i.id}"
            aria-label="${esc(i.name)} ${has ? "got it" : i.price + " stars"}">
            <img loading="lazy" src="${itemDir()}${i.img}" alt="">
            <div class="name">${esc(i.name)}</div>
            ${has ? `<div class="price">✓ Got it!</div>`
                  : `<div class="price"><img src="assets/images/common/star-coin.webp" alt="">${i.price}</div>`}
          </button>`;
        }).join("")}
      </div></section>`).join("")}
  </div>
  ${bottomNav("shop")}`;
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
  playUi = { phase: "prompt", hint: 0, bubbleAnswer: false, dragX: 0, burst: false, judging: false };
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
  const s = item.sentence;
  const isModel = item.mode === "main" && s.index === 0;
  const guided = s.guided || item.mode === "review";
  const showAnswer = playUi.phase === "answer" || playUi.bubbleAnswer || isModel;
  const tokens = s.bubbleTokens || sentenceBlanks(s);
  const bubble = showAnswer
    ? `${esc(s.frame)} <span class="target">${esc(s.target)}</span>.`
    : `${esc(s.bubblePrefix || s.prompt)} ${tokens.map((t, i) =>
        i === 0 && playUi.hint > 0
          ? `<span class="hint-letter">${esc(s.hintLetter || s.target.charAt(0))}</span>${t}`
          : t).join(" ")}.`;
  const sub = playUi.phase === "answer" ? "Listen and say it again!"
    : isModel ? `Listen and say it with ${guide().name}!`
    : guided ? `Say it with ${guide().name}!` : "Look and say it!";
  const dots = session.queue.length > 8
    ? `<div class="progress-bar" role="progressbar" aria-valuenow="${session.pos + 1}"
         aria-valuemax="${session.queue.length}">
         <div style="width:${((session.pos + 1) / session.queue.length) * 100}%"></div></div>`
    : `<div class="dots">${session.queue.map((_, i) =>
        `<span class="${i < session.pos ? "done" : i === session.pos ? "now" : ""}"></span>`).join("")}</div>`;
  app.innerHTML = `<div class="play-wrap">
    <div class="play-head">
      <button type="button" class="icon-btn" data-action="exit-play" aria-label="Back home">⌂</button>
      ${dots}
      ${bottleSvg(item.mode === "main" || item.mode === "replay"
        ? (s.index + (playUi.phase === "answer" ? 0.5 : 0)) / 8
        : state.currentIndex / 8)}
      ${starPill()}
    </div>
    <div class="mode-label">${item.mode === "review" ? "Review"
      : item.mode === "replay" ? `Block ${s.block} again` : `Block ${s.block}`}</div>
    <div class="card" id="card">
      <img class="card-pic" src="assets/images/common/${s.pic}" alt="${esc(s.target)}"
        style="transform:translateX(${playUi.dragX * 0.35}px) rotate(${playUi.dragX * 0.02}deg)">
      <button type="button" class="sentence-bubble" data-action="bubble"
        aria-label="${showAnswer ? "Hide the answer" : "Show the answer"}">
        <div class="sentence">${bubble}</div>
        <div class="sub">${esc(sub)}</div>
      </button>
    </div>
    <div class="play-controls">
      <button type="button" class="round-btn" data-action="listen" aria-label="Listen">🔊</button>
      <button type="button" class="hear-btn" data-action="hear">♪ Hear it!</button>
      <button type="button" class="round-btn hint" data-action="hint" aria-label="Hint"
        ${isModel ? "disabled" : ""}>💡</button>
    </div>
    <div class="judge-row">
      <button type="button" class="judge-btn" data-action="judge" data-result="ng">← NG</button>
      <button type="button" class="judge-btn" data-action="judge" data-result="ok">OK →</button>
    </div>
    <p class="swipe-note">For parents: swipe right for OK, left for NG — anytime.</p>
    ${playUi.burst ? `<div class="star-burst">★</div>` : ""}
  </div>`;
  attachSwipe();
}

function attachSwipe() {
  const card = document.getElementById("card");
  if (!card) return;
  let startX = null;
  card.addEventListener("pointerdown", (e) => { startX = e.clientX; });
  card.addEventListener("pointermove", (e) => {
    if (startX === null) return;
    playUi.dragX = e.clientX - startX;
    const pic = card.querySelector(".card-pic");
    if (pic) pic.style.transform =
      `translateX(${playUi.dragX * 0.35}px) rotate(${playUi.dragX * 0.02}deg)`;
  });
  const end = () => {
    if (startX === null) return;
    const dx = playUi.dragX;
    startX = null; playUi.dragX = 0;
    if (Math.abs(dx) > 70) judge(dx > 0 ? "ok" : "ng");
    else render();
  };
  card.addEventListener("pointerup", end);
  card.addEventListener("pointercancel", end);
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
  if (result === "ng") state.ngCounts[s.id] = (state.ngCounts[s.id] || 0) + 1;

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
    ${unlocked ? `
      <img class="big-img" src="${col.dir}${unlocked.img}" alt="${esc(unlocked.name)}">
      <p class="phrase">${theme() === "boys" ? "A new vehicle!" : "A new friend!"}</p>
      <p class="who">${esc(unlocked.name)}</p>`
    : `
      <p class="phrase">${allDone && session.replayBlock === null ? "All done!" : "You did it!"}</p>
      <img class="big-img" src="${g.img}" alt="${esc(g.name)}">`}
    <p class="stars-line">★ +${session.starsEarned} stars &nbsp;·&nbsp; ${state.stars} stars</p>
    ${bottleSvg(unlocked || allDone || session.replayBlock !== null ? 1 : state.currentIndex / 8)}
    <div class="btns">
      ${hasNext ? `<button type="button" class="pill-btn" data-action="next">Next block</button>` : ""}
      <button type="button" class="pill-btn alt" data-action="shop">Shop</button>
      <button type="button" class="pill-btn ghost" data-action="home">Home</button>
    </div>
  </div>`;
}

// ------------------------------------------------------------------ parent
function renderParent() {
  const doneBlocks = Math.min(state.currentBlock - 1, TOTAL_BLOCKS);
  const doneSentences = doneBlocks * 8 + (state.currentBlock <= TOTAL_BLOCKS ? state.currentIndex : 0);
  const ngList = Object.entries(state.ngCounts)
    .map(([id, count]) => ({ s: sentenceById.get(id), count,
      inReview: state.review.some((r) => r.id === id && r.reason === "ng") }))
    .filter((x) => x.s)
    .sort((a, b) => b.count - a.count || a.s.block - b.s.block || a.s.index - b.s.index);
  const zero = isZeroProgress();
  app.innerHTML = `<div class="wrap narrow">
    <div class="home-head">
      <button type="button" class="icon-btn" data-action="home" aria-label="Back home">⌂</button>
      <h1 style="text-align:left">For Parents</h1>
    </div>

    <section class="panel"><h2>Overall Progress</h2>
      <div class="kv"><span>Blocks finished</span><span>${doneBlocks} / ${TOTAL_BLOCKS}</span></div>
      <div class="kv"><span>Sentences done</span><span>${doneSentences} / ${TOTAL_BLOCKS * 8}</span></div>
      <div class="kv"><span>Now</span><span>${state.currentBlock > TOTAL_BLOCKS
        ? "All blocks finished" : `Block ${state.currentBlock}, sentence ${state.currentIndex + 1} / 8`}</span></div>
      <div class="kv"><span>Stars to spend</span><span>${state.stars}</span></div>
      <div class="kv"><span>Total points</span><span>${state.totalPoints}</span></div>
      <div class="kv"><span>Review sentences waiting</span><span>${state.review.length}</span></div>
      ${state.scheduledBlock !== null
        ? `<div class="kv"><span>Set for next time</span><span>Block ${state.scheduledBlock} again${state.scheduledIndex ? ` (${state.scheduledIndex} / 8 done)` : ""}</span></div>` : ""}
      <p class="muted">Progress is saved only in this browser, on this device.
        Nothing is sent anywhere.</p>
    </section>

    <section class="panel"><h2>Voice Speed</h2>
      <div class="kv"><span>Model voice</span><span id="speed-label">${(state.speechRatePercent / 100).toFixed(2)}x</span></div>
      <input type="range" id="speed" min="70" max="130" step="5" value="${state.speechRatePercent}"
        aria-label="Voice speed">
      <div class="row">
        <button type="button" class="small-btn ghost" data-action="preview-speed">▶ “I see a cat.”</button>
        <button type="button" class="small-btn ghost" data-action="reset-speed">Reset to 1.00x</button>
      </div>
      <label class="switch-row">
        <input type="checkbox" id="hint-review" ${state.hintReview ? "checked" : ""}>
        Sentences said with a hint come back for review
      </label>
    </section>

    <section class="panel"><h2>NG Sentences</h2>
      ${ngList.length ? ngList.map(({ s, count, inReview }) => `
        <div class="ng-item"><span style="flex:1">${esc(s.text)}
          <span class="muted">(Block ${s.block})</span></span>
          <span class="tag">NG × ${count}</span>
          ${inReview ? `<span class="tag review">in review</span>` : ""}</div>`).join("")
      : `<p class="muted">No NG sentences yet.</p>`}
    </section>

    <section class="panel"><h2>Sets &amp; Blocks</h2>
      <p class="muted">Tap “Play next time” to set a block to come up again.
        Review sentences always come first; a reserved block waits until a
        half-finished main block is done.</p>
      ${DATA.setThemes.map((themeName, setIndex) => `
        <h3>Set ${setIndex + 1} <span class="muted">— ${esc(themeName)}</span></h3>
        ${DATA.blockInfo.slice(setIndex * 6, setIndex * 6 + 6).map((info, i) => {
          const block = setIndex * 6 + i + 1;
          const status = block < state.currentBlock ? "Done"
            : block === state.currentBlock
              ? (state.currentIndex === 0 ? "Next" : `Playing now · ${state.currentIndex} / 8`)
              : "Not yet";
          const scheduled = state.scheduledBlock === block;
          return `<div class="block-row">
            <div class="block-num">${block}</div>
            <div class="info"><div class="pattern">${esc(info.pattern)}</div>
              <div class="coverage">${esc(info.coverage)}</div>
              <div class="status">${status}${scheduled ? " · Set for next time" : ""}</div></div>
            <button type="button" class="small-btn ${scheduled ? "on" : ""}"
              data-action="schedule" data-block="${block}" aria-pressed="${scheduled}">
              ${scheduled ? "✓ Next time" : "Play next time"}</button>
          </div>`;
        }).join("")}`).join("")}
    </section>

    <section class="panel"><h2>Starting Block</h2>
      <p class="muted">If progress was lost (for example on a new device), start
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

    <section class="panel"><h2>Reset</h2>
      <p class="muted">Erase all progress on this device: blocks, stars, points,
        review sentences, friends, vehicles and bought items. The theme choice
        and voice speed are kept.</p>
      <div class="row">
        <button type="button" class="small-btn danger" data-action="reset">Reset all progress</button>
      </div>
    </section>
  </div>`;

  const speed = document.getElementById("speed");
  speed.addEventListener("input", () => {
    state.speechRatePercent = Number(speed.value);
    document.getElementById("speed-label").textContent =
      (state.speechRatePercent / 100).toFixed(2) + "x";
    save();
  });
  document.getElementById("hint-review").addEventListener("change", (e) => {
    state.hintReview = e.target.checked;
    save();
  });
}

// ------------------------------------------------------------------ actions
function confirmModal(html, yesLabel, onYes) {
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
    save();
    if (screen === "choose") screen = "home";
    render();
  } else if (action === "home") { stopSpeaking(); screen = "home"; render(); }
  else if (action === "shop") { stopSpeaking(); screen = "shop"; render(); }
  else if (action === "parent") { stopSpeaking(); preloadClips(["I see a cat."]); screen = "parent"; render(); }
  else if (action === "play" || action === "next") startSession(null);
  else if (action === "replay") startSession(Number(btn.dataset.block));
  else if (action === "exit-play") { stopSpeaking(); screen = "home"; render(); }
  else if (action === "toggle-shelf") {
    showAllCollection = !showAllCollection;
    render();
  } else if (action === "guide") {
    speak(theme() === "boys" ? "All aboard!" : "Hello! Let's talk!");
  } else if (action === "big-collection") {
    const col = collection();
    const c = col.items.find((x) => x.index === Number(btn.dataset.index));
    const has = state.unlocked.includes(c.index);
    modal = has
      ? `<img class="big" src="${col.dir}${c.img}" alt="">
         <h2>${esc(c.name)}</h2>
         <div class="btns"><button type="button" class="pill-btn" data-action="modal-close">OK!</button></div>`
      : `<img class="big" src="${col.dir}${c.img}" alt="" style="filter:brightness(0);opacity:.25">
         <h2>${theme() === "boys" ? "What is next?" : "Who is next?"}</h2><p class="muted" style="font-weight:800">Finish Block ${c.index} to meet ${theme() === "boys" ? "this vehicle" : "this friend"}!</p>
         <div class="btns"><button type="button" class="pill-btn" data-action="modal-close">OK!</button></div>`;
    render();
  } else if (action === "big-item") {
    const i = allItems().find((x) => x.id === btn.dataset.id);
    modal = `<img class="big" src="${itemDir()}${i.img}" alt=""><h2>${esc(i.name)}</h2>
      <div class="btns"><button type="button" class="pill-btn" data-action="modal-close">OK!</button></div>`;
    render();
  } else if (action === "buy") {
    const i = allItems().find((x) => x.id === btn.dataset.id);
    if (ownedIds().includes(i.id)) return;
    if (state.stars < i.price) { notice("Not enough stars. Play more to collect stars!"); return; }
    confirmModal(
      `<img class="big" src="${itemDir()}${i.img}" alt=""><h2>${esc(i.name)}</h2>
       <p style="font-weight:800">Get it for ★ ${i.price}?</p>`,
      "Get it!",
      () => {
        if (state.stars < i.price || ownedIds().includes(i.id)) return;
        state.stars -= i.price;
        ownedIds().push(i.id);
        save();
        notice(`You got ${i.name}!`);
      });
  } else if (action === "bubble") {
    const item = session.queue[session.pos];
    const isModel = item.mode === "main" && item.sentence.index === 0;
    if (!isModel && playUi.phase === "prompt") {
      playUi.bubbleAnswer = !playUi.bubbleAnswer;
      render();
    }
  } else if (action === "listen") {
    const item = session.queue[session.pos];
    const s = item.sentence;
    const isModel = item.mode === "main" && s.index === 0;
    speak(isModel || playUi.phase === "answer" ? s.text : s.prompt)
      .then((ok) => { if (!ok) notice("Sound didn't play. Tap Listen again!"); });
  } else if (action === "hear") {
    const s = session.queue[session.pos].sentence;
    playUi.phase = "answer";
    render();
    speak(s.text).then((ok) => { if (!ok) notice("Sound didn't play. Tap Hear it! again!"); });
  } else if (action === "hint") {
    playUi.hint = 1;
    render();
  } else if (action === "judge") {
    judge(btn.dataset.result);
  } else if (action === "schedule") {
    const block = Number(btn.dataset.block);
    if (state.scheduledBlock === block) {
      state.scheduledBlock = null; state.scheduledIndex = 0;
      notice(`Block ${block} will not play next time.`);
    } else {
      state.scheduledBlock = block; state.scheduledIndex = 0;
      notice(state.currentBlock <= TOTAL_BLOCKS && state.currentIndex > 0
        ? `Block ${block} is set for next time. It will come up after Block ${state.currentBlock} is finished.`
        : `Block ${block} is set for next time. It will come up when Play is tapped.`);
    }
    save(); render();
  } else if (action === "preview-speed") {
    speak("I see a cat.");
  } else if (action === "reset-speed") {
    state.speechRatePercent = 100; save(); render();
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
