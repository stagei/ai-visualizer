/*
 * ai-visualizer: give your AI agent a face.
 * Copyright (C) 2026 Jared Rhodenizer
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published
 * by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
/* ============================================================
   ai-visualizer core — the shared plumbing every face rides on.

   A face is one self-contained page in faces/<name>/index.html.
   It includes this script, calls AV.init(opts), then reads these
   fields every animation frame after calling AV.tick(dtMs):

     AV.state      "idle" | "listening" | "thinking" | "speaking"
     AV.level      0..1 raw voice loudness (speaking only)
     AV.env        0..1 smoothed speech envelope (attack/release eased,
                   adaptively normalized — use this for motion)
     AV.samples    Float32Array(64), 0..1 normalized waveform ring
     AV.alert      bool, optional attention signal
     AV.micLevel   0..1 your microphone (only if init({mic:true}))
     AV.name       display name from config ("JARVIS" by default)
     AV.label      the dotted chip label ("J.A.R.V.I.S.")
     AV.badge      optional handle from config ("" by default)

   The chat bar (live mode only): a hidable conversation panel on the
   right, fed by /feed, opening itself when the voice line is waiting on
   the person and typing back through /say. AV.init({chat:false}) opts
   a page out. See "chat bar" below.
   Modes:
     live   served by server.py — rides the real signal bus
     demo   ?demo=1, or the page opened as a plain file — a scripted
            voice-turn loop (idle, listening, thinking, speaking) with
            synthesized audio, so every face performs with no voice
            line installed
     shot   ?shot=<state>&t=ms — pins one state and runs the frame
            loop deterministically, then sets document.title to
            "ready" (screenshot/verification harness)

   The thinking sound: assets/thinking.wav plays while the state is
   "thinking", exactly like a voice line would play it. If the bus
   says the voice line is already playing its own (.voice_loading_pid),
   this player stays quiet — you never hear it twice. The speaker
   button (bottom left) toggles it; browsers may require one click on
   the page before audio is allowed.
   ============================================================ */
"use strict";

const AV = (() => {
  const Q = new URLSearchParams(location.search);
  const SHOT = Q.get("shot");
  const SHOT_T = parseInt(Q.get("t") || "4000", 10);
  const DEMO = Q.get("demo") === "1" || location.protocol === "file:" || !!SHOT;

  // where core.js lives -> where assets/ lives (works over http and file://)
  const ROOT = new URL(".", document.currentScript.src);

  const A = {
    state: "idle", level: 0, env: 0, alert: false, micLevel: 0,
    samples: new Float32Array(64),
    name: "JARVIS", label: "J.A.R.V.I.S.", badge: "",
    demo: DEMO, shot: SHOT, faces: [],
    _sndOn: true, _mic: false, _readyCbs: [], _ready: false,
  };

  function dotted(name) {
    const up = String(name).toUpperCase();
    if (/^[A-Z0-9]{2,10}$/.test(up)) return up.split("").join(".") + ".";
    return up;
  }

  /* -------------------------------- config -------------------------------- */
  function applyConfig(cfg) {
    if (cfg.name) { A.name = String(cfg.name); A.label = dotted(A.name); }
    A.badge = String(cfg.badge || "");
    if (cfg.thinking_sound === false) A._sndWant = false;
    A.faces = cfg.faces || [];
    A._ready = true;
    A._readyCbs.forEach(cb => cb(A));
    A._readyCbs = [];
  }

  A.ready = cb => { A._ready ? cb(A) : A._readyCbs.push(cb); };

  /* ------------------------------ bus polling ------------------------------ */
  let raw = { state: "idle", level: 0, samples: null, alert: false,
              loading: false };
  if (!DEMO) {
    setInterval(async () => {
      try {
        const r = await fetch("/state", { cache: "no-store" });
        raw = await r.json();
      } catch (e) { /* server gone: hold last state */ }
    }, 120);
  }

  /* ------------------------------ demo driver ------------------------------ */
  // A scripted voice turn: the face performs everything with no voice line.
  const SCRIPT = [["idle", 6000], ["listening", 3500], ["thinking", 4200],
                  ["speaking", 8500]];
  let demoT = 0, demoClock = 0;
  const PIN = SHOT || Q.get("state");   // ?state=speaking pins the demo
  function demoUpdate(dt) {
    demoClock += dt;
    let st = PIN || "idle";
    if (!PIN) {
      demoT = (demoT + dt) % SCRIPT.reduce((a, s) => a + s[1], 0);
      let t = demoT;
      for (const [name, len] of SCRIPT) {
        if (t < len) { st = name; break; }
        t -= len;
      }
    }
    const tt = demoClock / 1000;
    const speaking = st === "speaking";
    const cadence = speaking
      ? Math.max(0, Math.sin(tt * 2.1) * 0.6 + Math.sin(tt * 0.9) * 0.5)
      : 0;
    const samples = new Array(64);
    for (let i = 0; i < 64; i++) {
      // drifting per-sample color so the synthetic voice has a moving
      // spectrum, not a steady tone — spectrum-driven faces dance
      const m = 0.3 + 0.7 * Math.abs(Math.sin(i * 0.23 + tt * 1.7))
        * Math.abs(Math.sin(tt * 2.9 + i * 0.05));
      samples[i] = speaking
        ? (Math.sin(i * 0.55 + tt * 9) * 0.6 + Math.sin(i * 1.7 - tt * 13)
           * 0.4) * 9000 * (0.15 + 0.85 * cadence) * m
        : 0;
    }
    raw = { state: st, level: speaking ? Math.min(1, cadence) : 0,
            samples, alert: false, loading: false };
    if (st === "listening")
      A.micLevel = 0.25 + 0.55 * Math.abs(Math.sin(tt * 2.7))
        * Math.abs(Math.sin(tt * 0.61));
  }

  /* ----------------------- envelope + samples easing ----------------------- */
  let peak = 0.05, sPeak = 200;
  function tick(dt) {
    if (DEMO) demoUpdate(dt);
    A.state = raw.state || "idle";
    A.alert = !!raw.alert;
    // Empty unless the voice line was told to publish usage. A face that
    // wants to draw it reads AV.rateLimits; every other face ignores it.
    A.rateLimits = raw.rate_limits || {};
    A.level = raw.level || 0;

    // adaptive envelope: normalize against a decaying peak, then ease
    // (attack 50ms, release 350ms) — motion code rides AV.env
    const dts = dt / 1000;
    peak = Math.max(A.level, 0.05, peak - 0.5 * peak * dts);
    const target = Math.min(1, A.level / peak);
    const tau = target > A.env ? 50 : 350;
    A.env += (target - A.env) * Math.min(1, dt / tau);

    // waveform ring: rectify, normalize against its own decaying peak,
    // blend toward the newest frame so the ring flows instead of flickers
    const s = raw.samples;
    A.rawSamples = s && s.length ? s : null;   // signed, int16-scale floats
    if (s && s.length) {
      let mx = 0;
      for (let i = 0; i < s.length; i++) mx = Math.max(mx, Math.abs(s[i]));
      sPeak = Math.max(mx, 200, sPeak * 0.98);
      const n = s.length;
      for (let i = 0; i < 64; i++) {
        const v = Math.abs(s[Math.min(n - 1, Math.round(i * (n - 1) / 63))])
          / sPeak;
        A.samples[i] = A.samples[i] * 0.45 + Math.min(1, v) * 0.55;
      }
    } else {
      for (let i = 0; i < 64; i++) A.samples[i] *= Math.max(0, 1 - dts * 6);
    }
    if (A.state !== "speaking" && !DEMO)
      for (let i = 0; i < 64; i++) A.samples[i] *= Math.max(0, 1 - dts * 6);

    if (A._mic && A._micAnalyser) micRead();
    soundUpdate();
  }

  /* --------------------------------- mic ---------------------------------- */
  let micPeak = 0.02;
  function micRead() {
    const an = A._micAnalyser;
    const buf = A._micBuf;
    an.getFloatTimeDomainData(buf);
    let sum = 0;
    for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
    const rms = Math.sqrt(sum / buf.length);
    micPeak = Math.max(rms, 0.02, micPeak * 0.999);
    A.micLevel = Math.min(1, rms / micPeak);
  }
  async function micStart() {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const ctx = new AudioContext();
      const src = ctx.createMediaStreamSource(stream);
      const an = ctx.createAnalyser();
      an.fftSize = 512;
      src.connect(an);
      A._micAnalyser = an;
      A._micBuf = new Float32Array(an.fftSize);
      const kick = () => ctx.state === "suspended" && ctx.resume();
      addEventListener("click", kick); addEventListener("keydown", kick);
    } catch (e) { /* no mic permission: level stays 0, faces degrade */ }
  }

  /* ----------------------------- thinking sound ---------------------------- */
  let audio = null, sndBtn = null, playing = false;
  A._sndWant = true;
  function soundInit() {
    if (SHOT) return;
    try { A._sndOn = localStorage.getItem("av_sound") !== "0"; }
    catch (e) { A._sndOn = true; }
    audio = new Audio(new URL("assets/thinking.wav", ROOT).href);
    audio.volume = 0.35;
    sndBtn = document.createElement("div");
    // hidden until the mouse moves, so it never collides with a face's
    // chrome and never shows on camera or in an OBS source
    sndBtn.style.cssText =
      "position:fixed;left:64px;bottom:14px;z-index:50;cursor:pointer;" +
      "font:12px 'SF Mono',Menlo,Consolas,monospace;letter-spacing:.2em;" +
      "color:#5a6a72;opacity:0;transition:opacity .4s;user-select:none;" +
      "pointer-events:none";
    sndBtn.title = "thinking sound on/off";
    let hideT = null;
    addEventListener("mousemove", () => {
      sndBtn.style.opacity = ".65";
      sndBtn.style.pointerEvents = "auto";
      clearTimeout(hideT);
      hideT = setTimeout(() => {
        sndBtn.style.opacity = "0";
        sndBtn.style.pointerEvents = "none";
      }, 3000);
    });
    sndBtn.onclick = () => {
      A._sndOn = !A._sndOn;
      try { localStorage.setItem("av_sound", A._sndOn ? "1" : "0"); }
      catch (e) {}
      if (!A._sndOn) stopSound();
      paintBtn();
    };
    paintBtn();
    document.body.appendChild(sndBtn);
  }
  function paintBtn() {
    if (sndBtn) sndBtn.textContent = A._sndOn ? "SND ON" : "SND OFF";
  }
  function stopSound() {
    if (audio && playing) { audio.pause(); audio.currentTime = 0; }
    playing = false;
  }
  A._stopSound = stopSound;
  function soundUpdate() {
    if (!audio || !A._sndWant) return;
    const want = A._sndOn && !A._muteThinking && !A._silent && A.state === "thinking" && !raw.loading;
    if (want && !playing) {
      playing = true;
      audio.currentTime = 0;
      audio.play().catch(() => { playing = false; });
    } else if (!want && playing) {
      stopSound();
    }
  }

  /* ---------------------- live audio toggles (/prefs) ---------------------- */
  // One store for the chat header, the top-bar quick icons and the settings
  // panel; the truth is backtalk's .voice_prefs, polled every 3 s so a flip
  // from the phone, a spoken phrase or tools/audio_modes.py shows here too.
  const AUDIO_PREFS = { mute_thinking: false, silent: false, mute_missions: false };
  const prefsPainters = [];
  let prefsTimer = null;
  function applyPrefs() {
    A._muteThinking = AUDIO_PREFS.mute_thinking;
    A._silent = AUDIO_PREFS.silent;
    if (A._muteThinking || A._silent) A._stopSound && A._stopSound();
    if (A._silent) for (const v of document.querySelectorAll("video")) v.muted = true;
    for (const f of prefsPainters) { try { f(AUDIO_PREFS); } catch (e) {} }
  }
  async function pollPrefs() {
    try {
      const p = await (await fetch("/prefs", { cache: "no-store" })).json();
      for (const k of Object.keys(AUDIO_PREFS)) AUDIO_PREFS[k] = !!p[k];
      applyPrefs();
    } catch (e) {}
  }
  A.prefs = AUDIO_PREFS;
  A.onPrefs = (f) => {
    prefsPainters.push(f);
    f(AUDIO_PREFS);
    if (!prefsTimer) { pollPrefs(); prefsTimer = setInterval(pollPrefs, 3000); }
  };
  A.setPref = async (key, val) => {
    const old = AUDIO_PREFS[key];
    AUDIO_PREFS[key] = val === undefined ? !old : !!val;
    applyPrefs();
    try {
      const r = await fetch("/prefs", { method: "POST", cache: "no-store",
        headers: { "Content-Type": "application/json", "X-Chat-Key": A._chatKey || "" },
        body: JSON.stringify({ [key]: AUDIO_PREFS[key] }) });
      if (!r.ok) throw new Error("HTTP " + r.status);
    } catch (e) { AUDIO_PREFS[key] = old; applyPrefs(); }
  };

  /* ------------------------------ shot harness ----------------------------- */
  // Runs the face's frame() deterministically (a synchronous burst of t ms).
  // A headless browser resizes the window and finishes loading images AFTER
  // the first burst, so the burst re-runs on resize and on two late timers
  // (the last one flags "ready"), then keeps painting at frame pace so the
  // late capture always sees a fresh composite.
  A.shotRun = (frame) => {
    const burst = () => { for (let t = 0; t < SHOT_T; t += 16.6) frame(16.6); };
    burst();
    addEventListener("resize", burst);
    setTimeout(burst, 450);
    setTimeout(burst, 900);
    setTimeout(() => { burst(); document.title = "ready"; }, 3000);
    // fat 100ms steps: assets that finish loading after the last burst
    // still reach their steady state within a few paints
    const loop = () => { frame(100); requestAnimationFrame(loop); };
    requestAnimationFrame(loop);
  };

  /* -------------------------------- chat bar ------------------------------- */
  // The conversation, docked on the right. Live mode only (never in demo or
  // shot, so screenshots and OBS captures stay clean). It opens by itself
  // when the voice line says the agent is waiting on you (/feed "ask"),
  // and hides itself CHAT_IDLE_MS after nothing is pending, unless pinned,
  // hovered, or you are typing. The COMMS tab, the T key, and the X toggle
  // it by hand. Every line is rendered with textContent: model output is
  // never parsed as HTML.
  const CHAT_IDLE_MS = 8000;
  const CHAT_POLL_MS = 500;
  const CHAT_LATE_MS = 8000;      // flag a typed line nobody picked up
  const CHAT_FORGET_MS = 300000;  // ...but still match it if it lands late
  const CHAT_FONT = "'SF Mono',Menlo,Consolas,monospace";
  const CHAT_CSS = `
#avchat{position:fixed;top:0;right:0;bottom:0;width:clamp(300px,30vw,460px);
  z-index:60;display:flex;flex-direction:column;background:rgba(2,10,6,.92);
  border-left:1px solid #1c2f26;backdrop-filter:blur(6px);
  font:13px/1.5 ${CHAT_FONT};color:#d8e6e0;transform:translateX(100%);
  transition:transform .35s ease;box-shadow:-12px 0 40px rgba(0,0,0,.5)}
#avchat.open{transform:none}
#avchat .hd{display:flex;align-items:center;gap:10px;padding:14px 16px;
  border-bottom:1px solid #12271c;letter-spacing:.3em;font-size:11px;color:#3ddc84}
#avchat .hd .sp{flex:1}
#avchat .hd button{background:none;border:1px solid #1d4a31;color:#3ddc84;
  font:10px ${CHAT_FONT};letter-spacing:.2em;padding:3px 8px;border-radius:3px;cursor:pointer;
  display:inline-flex;align-items:center;gap:6px}
#avchat .hd button svg{width:13px;height:13px;flex:none}
#avchat .hd button:hover{color:#e8f0f2;border-color:#3ddc84}
#avchat .hd button.on{color:#e7c368;border-color:#4a3d1e}
#avchat .log{flex:1;overflow-y:auto;padding:12px 16px;display:flex;flex-direction:column;gap:8px}
#avchat .m{max-width:92%;padding:7px 10px;border-radius:5px;white-space:pre-wrap;word-wrap:break-word}
#avchat .m.you{align-self:flex-end;background:#10261a;border:1px solid #1d4a31;color:#e8f0f2}
#avchat .m.agent{align-self:flex-start;background:#06150d;border:1px solid #12271c}
#avchat .m.ask{align-self:flex-start;background:#1f1a0a;border:1px solid #6b5823;color:#f3dc9a}
#avchat .m.perm,#avchat .m.sys{align-self:center;background:none;color:#5a6a72;
  font-size:11px;letter-spacing:.12em;padding:0}
#avchat .m.pending{opacity:.45}
#avchat .m.lost{opacity:.6;border-color:#6b2323}
#avchat .m.hist{opacity:.7}
#avchat .askbar{display:none;padding:10px 16px;border-top:1px solid #4a3d1e;
  background:#1a1508;color:#f3dc9a;font-size:12px}
#avchat .askbar.show{display:block}
#avchat .askbar .q{margin-bottom:8px}
#avchat .askbar button{margin-right:8px;background:#2a2210;border:1px solid #6b5823;
  color:#f3dc9a;font:11px ${CHAT_FONT};letter-spacing:.2em;padding:4px 12px;
  border-radius:3px;cursor:pointer}
#avchat .askbar button:hover{background:#3d3115}
#avchat .in{display:flex;gap:8px;padding:12px 16px;border-top:1px solid #12271c}
#avchat textarea{flex:1;resize:none;height:42px;background:#04100a;color:#e8f0f2;
  border:1px solid #1c2f26;border-radius:4px;padding:8px 10px;font:13px ${CHAT_FONT};outline:none}
#avchat textarea:focus{border-color:#3ddc84}
#avchat .in button{background:#0c2416;border:1px solid #1d4a31;color:#3ddc84;
  font:11px ${CHAT_FONT};letter-spacing:.2em;padding:0 14px;border-radius:4px;cursor:pointer}
#avchat .in button.att{width:42px;padding:0;display:flex;align-items:center;
  justify-content:center;background:none;border-color:#1c2f26;color:#5a6a72}
#avchat .in button.att:hover{color:#3ddc84;border-color:#3ddc84}
#avchat .in button.att svg{width:18px;height:18px}
#avchat .tray{display:none;flex-wrap:wrap;gap:6px;padding:10px 16px 0;
  border-top:1px solid #12271c}
#avchat .tray.show{display:flex}
#avchat .tray + .in{border-top:none}
#avchat .chip{display:flex;align-items:center;gap:6px;max-width:100%;background:#06150d;
  border:1px solid #1d4a31;border-radius:4px;padding:3px 4px 3px 6px;font-size:11px}
#avchat .chip img{width:28px;height:28px;object-fit:cover;border-radius:3px;flex:none}
#avchat .chip svg{width:16px;height:16px;color:#3ddc84;flex:none}
#avchat .chip .nm{max-width:150px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#avchat .chip .sz{color:#5a6a72}
#avchat .chip button{background:none;border:none;color:#5a6a72;cursor:pointer;
  font:14px ${CHAT_FONT};padding:0 3px;line-height:1}
#avchat .chip button:hover{color:#e86a6a}
#avchat .m .files{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}
#avchat .m .files img{max-width:150px;max-height:110px;border-radius:3px;border:1px solid #1d4a31}
#avchat .m .files .chip{background:none}
#avchat.drop{box-shadow:inset 0 0 0 2px #3ddc84,-12px 0 40px rgba(0,0,0,.5)}
#avchattab{position:fixed;right:0;top:50%;z-index:59;transform:translateY(-50%);
  writing-mode:vertical-rl;padding:14px 6px;background:rgba(4,16,10,.9);
  border:1px solid #1c2f26;border-right:none;border-radius:5px 0 0 5px;
  font:10px ${CHAT_FONT};letter-spacing:.35em;color:#5a6a72;cursor:pointer;
  opacity:0;pointer-events:none;transition:opacity .4s;user-select:none}
#avchattab.show{opacity:.8;pointer-events:auto}
#avchattab.unread{color:#e7c368;border-color:#4a3d1e}
#avchattab:hover{color:#e8f0f2}`;
  // Static markup only; no user data ever goes through innerHTML.
  const CHAT_ICON = {
    clip: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>`,
    file: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>`,
    image: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>`,
    sound: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9v6h4l5 4V5L8 9z"/><path d="M16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12"/></svg>`,
    soundOff: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9v6h4l5 4V5L8 9z"/><path d="M17 9l5 6M22 9l-5 6"/></svg>`,
    bell: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4z"/><path d="M10 21h4"/></svg>`,
    bellOff: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 16V11a6 6 0 0 1 9-5.2M18 11v5l2 2H4"/><path d="M10 21h4M3 3l18 18"/></svg>`,
    pin: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 3h6l-1 6 3 3v2H7v-2l3-3z"/></svg>`,
    hide: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/><path d="M20 4v16"/></svg>`,
  };
  const btnLabel = (icon, text) => icon + "<span>" + text + "</span>";
  const ATTACH_MAX_BYTES = 25 * 1024 * 1024;  // server.py UPLOAD_MAX_BYTES
  const ATTACH_MAX_FILES = 10;                // server.py UPLOAD_MAX_FILES

  function chatInit() {
    const st = document.createElement("style");
    st.textContent = CHAT_CSS;
    document.head.appendChild(st);
    const box = document.createElement("div");
    box.id = "avchat";
    box.innerHTML =
      `<div class="hd"><span>COMMS</span><span class="sp"></span>` +
      `<button class="quiet" title="mute the thinking sound">${btnLabel(CHAT_ICON.sound, "THINK SND")}</button>` +
      `<button class="silent" title="replies in the chat only, not spoken">${btnLabel(CHAT_ICON.bell, "SILENT")}</button>` +
      `<button class="pin" title="keep the chat bar open">${btnLabel(CHAT_ICON.pin, "PIN")}</button>` +
      `<button class="x" title="hide (T)">${btnLabel(CHAT_ICON.hide, "HIDE")}</button></div>` +
      `<div class="log"></div>` +
      `<div class="askbar"><div class="q"></div>` +
      `<span class="perm"><button data-say="yes">YES</button>` +
      `<button data-say="no">NO</button>` +
      `<button data-say="details">DETAILS</button></span></div>` +
      `<div class="tray"></div>` +
      `<div class="in"><button class="att" title="attach files (or paste / drop them here)">${CHAT_ICON.clip}</button>` +
      `<input type="file" multiple hidden>` +
      `<textarea></textarea>` +
      `<button class="send">SEND</button></div>`;
    document.body.appendChild(box);
    const tab = document.createElement("div");
    tab.id = "avchattab";
    tab.title = "open the chat bar (T)";
    document.body.appendChild(tab);

    const logEl = box.querySelector(".log");
    const askEl = box.querySelector(".askbar");
    const askQ = box.querySelector(".askbar .q");
    const askPerm = box.querySelector(".askbar .perm");
    const input = box.querySelector("textarea");
    const pinBtn = box.querySelector(".pin");
    const trayEl = box.querySelector(".tray");
    const picker = box.querySelector("input[type=file]");
    input.placeholder = `Type to ${A.name}... (Enter sends, paste or drop files)`;
    const staged = [];   // {file, name, url} waiting for the next send

    let session = "", since = 0, unread = 0, open = false, hover = false;
    let pinned = false, lastAskTs = null, ask = null, idleSince = null;
    let answeredTs = null;
    let firstLoad = true;   // lines that were already in the feed when the page opened
    let tabHideT = null;
    const pendings = [];
    try { pinned = localStorage.getItem("av_chat_pin") === "1"; } catch (e) {}

    function paintTab() {
      tab.textContent = unread ? `COMMS  ${unread}` : "COMMS";
      tab.classList.toggle("unread", unread > 0);
      tab.classList.toggle("show", !open && (unread > 0 || tabHideT !== null));
    }
    function paintPin() {
      pinBtn.innerHTML = btnLabel(CHAT_ICON.pin, pinned ? "PINNED" : "PIN");
      pinBtn.classList.toggle("on", pinned);
    }
    // UI toggles shared with the voice line through /prefs (A.onPrefs)
    const quietBtn = box.querySelector(".quiet"), silentBtn = box.querySelector(".silent");
    function paintPrefs(prefs) {
      quietBtn.innerHTML = btnLabel(prefs.mute_thinking ? CHAT_ICON.soundOff : CHAT_ICON.sound,
        prefs.mute_thinking ? "THINK SND: OFF" : "THINK SND: ON");
      quietBtn.classList.toggle("on", prefs.mute_thinking);
      silentBtn.innerHTML = btnLabel(prefs.silent ? CHAT_ICON.bellOff : CHAT_ICON.bell,
        prefs.silent ? "SILENT: ON" : "SILENT");
      silentBtn.classList.toggle("on", prefs.silent);
    }
    quietBtn.onclick = () => A.setPref("mute_thinking");
    silentBtn.onclick = () => A.setPref("silent");
    function setOpen(v) {
      open = v;
      box.classList.toggle("open", v);
      if (v) { unread = 0; idleSince = null; scrollEnd(); }
      else if (box.contains(document.activeElement)) document.activeElement.blur();
      paintTab();
    }
    function scrollEnd() { logEl.scrollTop = logEl.scrollHeight; }

    /* ---- black box: nothing shows in this panel without a log entry ----
       Feed lines are logged by the voice line as it shows them (their
       `key`); lines only this panel makes are logged here as "display";
       typed lines are logged as "submit" before anything else runs. After
       every render, verify() hands the server every shown-but-unverified
       line, and the server logs any it can't find, flagged recovered. */
    const pageId = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    let localN = 0;
    const rendered = new Set();
    function chatlog(body, ms = 4000) {
      return fetch("/chatlog", {
        method: "POST", cache: "no-store", signal: AbortSignal.timeout(ms),
        headers: { "Content-Type": "application/json", "X-Chat-Key": A._chatKey || "" },
        body: JSON.stringify(body) }).then(r => r.ok ? r.json() : null).catch(() => null);
    }
    async function verify() {
      const els = [...logEl.querySelectorAll(":scope > .m[data-key]:not([data-ok])")];
      if (!els.length) return;
      const items = els.map(d => ({ key: d.dataset.key, kind: d.dataset.kind,
                                    text: d.dataset.text }));
      const j = await chatlog({ op: "verify", items });
      if (j && j.ok) for (const d of els) d.dataset.ok = "1";
    }
    function addLine(kind, text, extra, key) {
      const nearEnd = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 60;
      const d = document.createElement("div");
      d.className = "m " + kind + (extra ? " " + extra : "");
      d.textContent = text;
      if (!key) {
        key = `panel:${pageId}:${++localN}`;
        chatlog({ op: "display", key, kind, text: String(text) })
          .then(j => { if (j && j.ok) d.dataset.ok = "1"; });
      }
      rendered.add(key);
      d.dataset.key = key; d.dataset.kind = kind; d.dataset.text = String(text);
      logEl.appendChild(d);
      while (logEl.children.length > 300) logEl.removeChild(logEl.firstChild);
      if (nearEnd || kind === "you") scrollEnd();
      return d;
    }

    /* ---- attachments: paperclip, paste and drop all land in `staged` ---- */
    function fmtSize(n) {
      return n < 1024 ? n + " B" : n < 1048576 ? (n / 1024).toFixed(0) + " KB"
        : (n / 1048576).toFixed(1) + " MB";
    }
    function fileChip(item, onRemove) {
      const c = document.createElement("div");
      c.className = "chip";
      c.title = item.name;
      if (item.url) {
        const img = document.createElement("img");
        img.src = item.url; img.alt = "";
        c.appendChild(img);
      } else {
        const ic = document.createElement("span");
        ic.innerHTML = CHAT_ICON.file;
        c.appendChild(ic.firstChild);
      }
      const nm = document.createElement("span");
      nm.className = "nm"; nm.textContent = item.name;
      const sz = document.createElement("span");
      sz.className = "sz"; sz.textContent = fmtSize(item.file.size);
      c.append(nm, sz);
      if (onRemove) {
        const x = document.createElement("button");
        x.textContent = "\u00d7"; x.title = "remove";
        x.onclick = onRemove;
        c.appendChild(x);
      }
      return c;
    }
    function paintTray() {
      trayEl.textContent = "";
      for (const item of staged) {
        trayEl.appendChild(fileChip(item, () => {
          staged.splice(staged.indexOf(item), 1);
          if (item.url) URL.revokeObjectURL(item.url);
          paintTray();
        }));
      }
      trayEl.classList.toggle("show", staged.length > 0);
    }
    function stage(files) {
      for (const f of files) {
        if (staged.length >= ATTACH_MAX_FILES) {
          addLine("sys", `At most ${ATTACH_MAX_FILES} files per message.`); break;
        }
        if (f.size > ATTACH_MAX_BYTES) {
          addLine("sys", `${f.name || "file"} is ${fmtSize(f.size)}; the limit is ${fmtSize(ATTACH_MAX_BYTES)}.`);
          continue;
        }
        // a pasted screenshot arrives nameless (or as "image.png")
        let name = f.name && f.name !== "image.png" ? f.name : "";
        if (!name) {
          const ext = (f.type.split("/")[1] || "bin").replace("jpeg", "jpg");
          name = `pasted-${new Date().toISOString().replace(/[:.]/g, "-")}.${ext}`;
        }
        const url = f.type.startsWith("image/") ? URL.createObjectURL(f) : null;
        staged.push({ file: f, name, url });
      }
      paintTray();
      input.focus();
    }
    async function upload(item) {
      const r = await fetch("/upload", {
        method: "POST", cache: "no-store",
        headers: { "Content-Type": "application/octet-stream",
                   "X-Chat-Key": A._chatKey || "",
                   "X-File-Name": encodeURIComponent(item.name) },
        body: item.file });
      if (!r.ok) throw new Error(`upload of ${item.name}: HTTP ${r.status}`);
      return (await r.json()).path;
    }

    async function send(text, withFiles = true) {
      // Black box first: the raw line and its file names are logged the
      // moment send is hit, before trimming, uploads or /say.
      const mid = `${pageId}-${Date.now().toString(36)}-${++localN}`;
      const names0 = withFiles ? staged.map(s => s.name) : [];
      const logged = (String(text).trim() || names0.length)
        ? await chatlog({ op: "submit", mid, key: `submit:${mid}`, text: String(text),
                          files: names0, channel: withFiles ? "chat_panel" : "chat_panel_button" }, 3000)
        : null;
      text = text.replace(/\s+/g, " ").trim();
      const files = withFiles ? staged.splice(0) : [];
      if (!text && !files.length) return;
      paintTray();
      const el = addLine("you", text, "pending", `submit:${mid}`);
      if (logged && logged.ok) el.dataset.ok = "1";
      if (files.length) {
        const row = document.createElement("div");
        row.className = "files";
        for (const item of files) row.appendChild(fileChip(item));
        el.appendChild(row);
        scrollEnd();
      }
      // the "not picked up" clock starts once uploads are done
      const p = { text, el, t: files.length ? Infinity : Date.now() };
      pendings.push(p);
      try {
        const paths = [];
        for (const item of files) paths.push(await upload(item));
        const r = await fetch("/say", {
          method: "POST", cache: "no-store",
          headers: { "Content-Type": "application/json",
                     "X-Chat-Key": A._chatKey || "" },
          body: JSON.stringify({ text, files: paths, mid }) });
        if (!r.ok) throw new Error("HTTP " + r.status);
        // the feed echoes the line as the server wrote it, file paths included
        const j = await r.json().catch(() => ({}));
        if (j.text) p.text = j.text;
        p.t = Date.now();
      } catch (e) {
        pendings.splice(pendings.indexOf(p), 1);
        el.classList.remove("pending"); el.classList.add("lost");
        addLine("sys", "Not sent (" + e.message + "). Is the face server running?");
      }
    }

    // typing must never reach a face's own keys (F, Space, C...)
    for (const ev of ["keydown", "keyup", "keypress"])
      box.addEventListener(ev, e => e.stopPropagation());
    input.addEventListener("keydown", e => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        const t = input.value; input.value = ""; send(t);
      } else if (e.key === "Escape") {
        input.blur();
      }
    });
    box.querySelector(".send").onclick = () => {
      const t = input.value; input.value = ""; send(t); input.focus();
    };
    box.querySelector(".att").onclick = () => picker.click();
    picker.onchange = () => { stage([...picker.files]); picker.value = ""; };
    box.addEventListener("paste", e => {
      const files = [...((e.clipboardData && e.clipboardData.files) || [])];
      if (!files.length) return;
      // a file copied in Explorer or a screenshot: attach it. When the
      // clipboard also carries text (e.g. cells from Excel), let the text
      // paste as well.
      if (!e.clipboardData.getData("text/plain")) e.preventDefault();
      stage(files);
    });
    let dragDepth = 0;
    box.addEventListener("dragenter", e => {
      if (![...e.dataTransfer.types].includes("Files")) return;
      e.preventDefault(); dragDepth++; box.classList.add("drop");
    });
    box.addEventListener("dragover", e => {
      if ([...e.dataTransfer.types].includes("Files")) e.preventDefault();
    });
    box.addEventListener("dragleave", () => {
      if (--dragDepth <= 0) { dragDepth = 0; box.classList.remove("drop"); }
    });
    box.addEventListener("drop", e => {
      dragDepth = 0; box.classList.remove("drop");
      if (!e.dataTransfer.files.length) return;
      e.preventDefault();
      stage([...e.dataTransfer.files]);
    });
    askEl.addEventListener("click", e => {
      const s = e.target && e.target.dataset && e.target.dataset.say;
      // one answer per ask: a double tap must never send "yes" twice
      if (!s || !ask || answeredTs === ask.ts) return;
      answeredTs = ask.ts;
      askPerm.style.display = "none";
      send(s, false);
    });
    box.querySelector(".x").onclick = () => setOpen(false);
    pinBtn.onclick = () => {
      pinned = !pinned;
      try { localStorage.setItem("av_chat_pin", pinned ? "1" : "0"); } catch (e) {}
      paintPin();
    };
    box.addEventListener("mouseenter", () => { hover = true; });
    box.addEventListener("mouseleave", () => { hover = false; });
    tab.onclick = () => setOpen(true);
    addEventListener("keydown", e => {
      if ((e.key === "t" || e.key === "T") && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();   // or the same keystroke types a "t" into the box
        setOpen(!open);
        if (open) input.focus();
      } else if (e.key === "Escape" && !e.ctrlKey && !e.metaKey && !e.altKey) {
        setOpen(!open);   // typing in the box stops propagation, so there Escape only blurs first
      }
    });
    // the tab hides with the rest of the chrome until the mouse moves
    addEventListener("mousemove", () => {
      clearTimeout(tabHideT);
      tabHideT = setTimeout(() => { tabHideT = null; paintTab(); }, 3000);
      paintTab();
    });

    // One tick that throws anywhere (not just in the fetch) must never stop
    // the loop: that froze COMMS until the page was reloaded.
    async function poll() {
      try { await pollOnce(); } catch (e) { /* next tick */ }
      setTimeout(poll, CHAT_POLL_MS);
    }
    async function pollOnce() {
      try {
        // a hung request must not stall the loop: abort it and try again next tick
        const r = await fetch(`/feed?session=${encodeURIComponent(session)}&since=${since}`,
                              { cache: "no-store", signal: AbortSignal.timeout(8000) });
        const f = await r.json();
        if (f.session && f.session !== session) {
          // A new voice line. The log is NOT wiped any more (that wipe was
          // the lost-history bug): the new line's feed is seeded from the
          // conversation log, and lines already on screen are skipped by key.
          session = f.session; since = 0;
          firstLoad = true;
        }
        let fresh = 0;
        for (const it of f.items || []) {
          if (!(it.id > since)) continue;
          since = it.id;
          const key = it.key || `feed:${session}:${it.id}`;
          if (rendered.has(key)) continue;
          const i = it.kind === "you"
            ? pendings.findIndex(p => p.text === it.text) : -1;
          if (i >= 0) {
            // late is fine: a line flagged as not picked up gets un-flagged
            const p = pendings[i];
            p.el.classList.remove("pending", "lost");
            if (p.warn) p.warn.remove();
            pendings.splice(i, 1);
            rendered.add(key);
          } else {
            addLine(it.kind || "sys", it.text, it.hist ? "hist" : "", key);
            // silent mode: a reply opens the panel instead of being spoken
            if (A._silent && it.kind === "agent" && !firstLoad) setOpen(true);
          }
          fresh++;
        }
        firstLoad = false;
        if (fresh) verify();
        if (fresh) {
          idleSince = null;
          if (!open) { unread += fresh; paintTab(); }
        }
        ask = f.ask || null;
        if (ask && ask.ts !== lastAskTs) {
          lastAskTs = ask.ts;
          setOpen(true);
        }
        askEl.classList.toggle("show", !!ask);
        if (ask) {
          askQ.textContent = (ask.kind === "permission" ? "PERMISSION: " : "") + ask.text;
          askPerm.style.display =
            ask.kind === "permission" && answeredTs !== ask.ts ? "" : "none";
        }
      } catch (e) { /* server gone: try again next tick */ }
      const now = Date.now();
      for (let i = pendings.length - 1; i >= 0; i--) {
        const p = pendings[i];
        if (!p.warn && now - p.t > CHAT_LATE_MS) {
          p.el.classList.remove("pending");
          p.el.classList.add("lost");
          p.warn = addLine("sys", "Not picked up yet. Is backtalk running?");
        } else if (now - p.t > CHAT_FORGET_MS) {
          pendings.splice(i, 1);
        }
      }
      const busy = pinned || A._silent || ask || hover || input.value || staged.length ||
        document.activeElement === input;
      if (open && !busy) {
        if (idleSince === null) idleSince = now;
        else if (now - idleSince > CHAT_IDLE_MS) setOpen(false);
      } else {
        idleSince = null;
      }
    }

    paintPin();
    paintTab();
    if (pinned) setOpen(true);
    A.onPrefs(paintPrefs);
    poll();
  }

  /* ------------------------------ presentation ----------------------------- */
  // A deck published by present.py (served read-only at /present) is drawn
  // over whichever face is running, so the agent can show things while it
  // talks. Everything is rendered with textContent / img.src: deck text is
  // never parsed as HTML. Esc or the close button hides the deck until a new
  // one is published.
  const PRESENT_POLL_MS = 700;
  const PRESENT_CSS = `
@property --avf{syntax:'<percentage>';inherits:false;initial-value:100%}
/* the face's canvas, so it can step aside while a deck is showing */
canvas#stage{transition:transform .8s ease,--avf .8s ease;transform-origin:0 100%;
  -webkit-mask-image:radial-gradient(ellipse farthest-corner at 50% 50%,#000 var(--avf),transparent calc(var(--avf) + 25%));
  mask-image:radial-gradient(ellipse farthest-corner at 50% 50%,#000 var(--avf),transparent calc(var(--avf) + 25%))}
body.avpresenting canvas#stage{transform:scale(.3);--avf:45%}
#avpresent{position:fixed;inset:0;z-index:55;pointer-events:none;opacity:0;
  overflow:hidden;transition:opacity .6s ease;
  font:15px/1.55 ${CHAT_FONT};color:#d8e6e0}
#avpresent.on{opacity:1}
/* each slide is a sheet on the table: the newest sits in the middle, the
   older ones rest around the edges, tilted and skewed like loose papers.
   Position, tilt and scale come from CSS variables set per sheet. */
#avpresent .paper{position:absolute;left:50%;top:50%;width:clamp(380px,46vw,780px);
  max-height:86vh;overflow:hidden;display:flex;flex-direction:column;gap:12px;
  box-sizing:border-box;padding:40px 56px;
  background:radial-gradient(ellipse at center,rgba(2,10,6,.9) 55%,rgba(2,10,6,.55) 100%);
  transform:translate(-50%,-50%) translate(var(--x,0),var(--y,0))
    rotate(var(--r,0deg)) skewX(var(--k,0deg)) scale(var(--s,1));
  transition:transform 1s cubic-bezier(.2,.8,.2,1),opacity .8s ease,filter .8s ease;
  /* feathered edges: the sheet melts into the face behind it */
  -webkit-mask-image:linear-gradient(to right,transparent,#000 9%,#000 91%,transparent),
    linear-gradient(to bottom,transparent,#000 9%,#000 91%,transparent);
  -webkit-mask-composite:source-in;
  mask-image:linear-gradient(to right,transparent,#000 9%,#000 91%,transparent),
    linear-gradient(to bottom,transparent,#000 9%,#000 91%,transparent);
  mask-composite:intersect}
#avpresent .paper.media{width:clamp(380px,80vw,1700px);max-height:96vh;padding:2.5vh 3vw}
#avpresent .paper.rest{opacity:.8;filter:brightness(.75)}
#avpresent .paper.gone{opacity:0}
#avpresent h2{margin:0;font:600 22px ${CHAT_FONT};letter-spacing:.14em;color:#3ddc84}
#avpresent p{margin:0;white-space:pre-wrap}
#avpresent ul{margin:0;padding-left:20px}
#avpresent li{margin:4px 0}
#avpresent img,#avpresent video{max-width:100%;max-height:80vh;object-fit:contain;align-self:center;
  -webkit-mask-image:linear-gradient(to right,transparent,#000 6%,#000 94%,transparent),
    linear-gradient(to bottom,transparent,#000 6%,#000 94%,transparent);
  -webkit-mask-composite:source-in;
  mask-image:linear-gradient(to right,transparent,#000 6%,#000 94%,transparent),
    linear-gradient(to bottom,transparent,#000 6%,#000 94%,transparent);
  mask-composite:intersect}
#avpresent .src{font-size:10px;letter-spacing:.25em;color:#5a6a72}
#avpresent .ft{position:absolute;left:50%;bottom:2.5vh;transform:translateX(-50%);
  width:min(420px,38vw);pointer-events:auto;display:flex;align-items:center;gap:12px;
  font-size:11px;letter-spacing:.2em;color:#5a6a72}
#avpresent .dots{display:flex;gap:6px;flex:1}
#avpresent .dots i{width:7px;height:7px;border-radius:50%;background:#12271c}
#avpresent .dots i.cur{background:#3ddc84}
#avpresent button{background:none;border:1px solid #1c2f26;color:#5a6a72;
  font:10px ${CHAT_FONT};letter-spacing:.2em;padding:3px 8px;border-radius:3px;cursor:pointer}
#avpresent button:hover{color:#e8f0f2;border-color:#3ddc84}
/* portrait phones: sheets fit the width, the footer gets room, taps are big enough */
@media (max-aspect-ratio:1/1){
  #avpresent .paper,#avpresent .paper.media{width:88vw;max-height:72vh;padding:26px 30px;gap:10px;
    background:radial-gradient(ellipse at center,rgba(2,10,6,.95) 60%,rgba(2,10,6,.7) 100%)}
  #avpresent h2{font-size:18px}
  #avpresent p,#avpresent li{font-size:16px}
  #avpresent .ft{width:88vw;bottom:calc(11vh + env(safe-area-inset-bottom));padding:8px 10px;background:rgba(2,10,6,.85);border-radius:6px}
  #avpresent button{font-size:12px;padding:9px 14px}
}`;

  function presentInit() {
    A.onPrefs(() => {});    // keeps A._silent live: silent mode mutes deck videos too
    const st = document.createElement("style");
    st.textContent = PRESENT_CSS;
    document.head.appendChild(st);
    const root = document.createElement("div");
    root.id = "avpresent";
    root.innerHTML = `<div class="ft"><span class="num"></span>` +
      `<span class="dots"></span><button class="x" title="Esc">CLOSE</button></div>`;
    document.body.appendChild(root);
    // PC: the phone page has its own resume pill; here it sits on the face itself
    const resumeBtn = document.createElement("button");
    resumeBtn.textContent = "\u25B6 RESUME SLIDESHOW";
    resumeBtn.style.cssText = "display:none;position:fixed;left:50%;bottom:3vh;transform:translateX(-50%);" +
      `z-index:50;background:rgba(2,10,6,.85);border:1px solid #3ddc84;color:#3ddc84;font:11px ${CHAT_FONT};` +
      "letter-spacing:.2em;padding:8px 16px;border-radius:4px;cursor:pointer";
    resumeBtn.addEventListener("click", () => { dismissed = ""; shownKey = ""; resumeBtn.style.display = "none"; });
    if (Q.get("embed") !== "1") document.body.appendChild(resumeBtn);
    const numEl = root.querySelector(".num");
    const dotsEl = root.querySelector(".dots");
    const papers = new Map();           // slide index -> sheet element
    let deckId = "", builtId = "", shownKey = "", dismissed = "";

    function el(tag, text) {
      const e = document.createElement(tag);
      if (text !== undefined) e.textContent = text;
      return e;
    }

    // Stable pseudo-random numbers per sheet, so a sheet always rests in
    // the same spot and never jumps when a newer one arrives.
    function rnd(seed, salt) {
      let h = 2166136261;
      for (const c of seed + ":" + salt) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
      return ((h >>> 0) % 10000) / 10000;
    }
    // Rest spots (vw, vh from the middle). The bottom-left corner is left
    // clear: that is where the listener sits during a presentation.
    const SPOTS = [[-31, -20], [31, -16], [-34, 6], [34, 14], [-20, -33],
                   [22, -34], [37, -2], [-37, -6]];

    function buildPaper(s) {
      const p = el("div");
      p.className = "paper" + (s.image || s.video ? " media" : "");
      if (s.title) p.appendChild(el("h2", String(s.title)));
      if (s.image) {
        const img = el("img");
        img.alt = String(s.title || "");
        img.src = "/present/media/" + encodeURIComponent(String(s.image));
        p.appendChild(img);
      }
      if (s.video) {
        const v = el("video");
        v.src = "/present/media/" + encodeURIComponent(String(s.video));
        v.loop = true;
        v.playsInline = true;
        v.muted = !s.sound;
        v.dataset.sound = s.sound ? "1" : "";
        p.appendChild(v);
      }
      if (s.text) p.appendChild(el("p", String(s.text)));
      if (Array.isArray(s.bullets) && s.bullets.length) {
        const ul = el("ul");
        for (const b of s.bullets) ul.appendChild(el("li", String(b)));
        p.appendChild(ul);
      }
      if (s.source) p.appendChild(el("div", "SOURCE: " + String(s.source))).className = "src";
      return p;
    }

    function setVideo(p, current) {
      const v = p.querySelector("video");
      if (!v) return;
      if (!current) { v.pause(); v.muted = true; return; }
      v.muted = !v.dataset.sound || !!A._silent;
      v.play().catch(() => {          // the browser refuses sound until the page was clicked
        v.muted = true;
        v.play().catch(() => {});
      });
    }

    function layout(deck) {
      const slides = deck.slides, cur = deck.index;
      for (const [i, p] of papers) {
        if (i > cur) {
          p.classList.add("gone");
          setVideo(p, false);
          setTimeout(() => p.remove(), 900);
          papers.delete(i);
        }
      }
      for (let i = 0; i <= cur; i++) {
        let p = papers.get(i);
        let fresh = false;
        if (!p) {
          p = buildPaper(slides[i] || {});
          p.style.opacity = "0";
          p.style.setProperty("--s", ".82");
          root.appendChild(p);
          papers.set(i, p);
          fresh = true;
        }
        const isCur = i === cur;
        const seed = builtId + ":" + i;
        const spot = SPOTS[i % SPOTS.length];
        const tilt = (rnd(seed, "r") * 16 - 8) || 4;
        const set = (x, y, r, k, s) => {
          p.style.setProperty("--x", x);
          p.style.setProperty("--y", y);
          p.style.setProperty("--r", r + "deg");
          p.style.setProperty("--k", k + "deg");
          p.style.setProperty("--s", s);
        };
        const apply = () => {
          p.style.opacity = "";
          p.style.zIndex = isCur ? 1000 : i;
          p.classList.toggle("rest", !isCur);
          if (isCur) {
            set("0", "0", (tilt / 8).toFixed(2), 0, 1);
          } else {
            set((spot[0] + rnd(seed, "x") * 4 - 2) + "vw",
                (spot[1] + rnd(seed, "y") * 4 - 2) + "vh",
                (Math.abs(tilt) < 2 ? 3 * Math.sign(tilt || 1) : tilt).toFixed(1),
                (rnd(seed, "k") * 6 - 3).toFixed(1),
                (0.5 + rnd(seed, "s") * 0.08).toFixed(2));
          }
          setVideo(p, isCur);
        };
        if (fresh) requestAnimationFrame(() => requestAnimationFrame(apply));
        else apply();
      }
      numEl.textContent = `${cur + 1} / ${slides.length}`;
      dotsEl.replaceChildren();
      for (let k = 0; k < slides.length; k++)
        dotsEl.appendChild(el("i")).className = k === cur ? "cur" : "";
    }

    function clearPapers() {
      for (const p of papers.values()) { setVideo(p, false); p.remove(); }
      papers.clear();
    }

    function setOn(on) {
      root.classList.toggle("on", on);
      document.body.classList.toggle("avpresenting", on);
      if (!on) for (const p of papers.values()) setVideo(p, false);
      // the phone page frames this face: tell it, so it can lift the frame above its own controls
      if (Q.get("embed") === "1" && parent !== window) parent.postMessage({ avpresent: on }, location.origin);
    }
    function close() { dismissed = deckId; setOn(false); }
    root.querySelector(".x").addEventListener("click", close);
    addEventListener("keydown", e => { if (e.key === "Escape") close(); });
    // phone page controls: close hides the deck; resume brings it back
    addEventListener("message", e => {
      if (e.origin !== location.origin || !e.data) return;
      if (e.data.avclose) close();
      if (e.data.avresume) { dismissed = ""; shownKey = ""; }
    });

    async function poll() {
      try {
        const r = await fetch("/present", { cache: "no-store" });
        const deck = await r.json();
        const slides = Array.isArray(deck.slides) ? deck.slides : [];
        const show = deck.open && slides.length && deck.id !== dismissed;
        resumeBtn.style.display = deck.open && slides.length && deck.id === dismissed ? "block" : "none";
        if (show) {
          deckId = String(deck.id);
          if (deckId !== builtId) { clearPapers(); builtId = deckId; shownKey = ""; }
          deck.index = Math.max(0, Math.min(slides.length - 1, deck.index | 0));
          const key = deckId + ":" + deck.index;
          if (key !== shownKey) {
            shownKey = key;
            layout(deck);
          }
          setOn(true);
        } else if (root.classList.contains("on")) {
          setOn(false);
          shownKey = "";
        }
      } catch (e) { /* server restarting: try again */ }
      setTimeout(poll, PRESENT_POLL_MS);
    }
    poll();
  }

  /* ------------------------------ mission canvas ---------------------------- */
  // A live window onto a long Copilot run started by "start mission ..."
  // (backtalk/mission.py writes .voice_mission/mission.json, served read-only
  // at /mission). Thinking, tool calls, replies and the five-minute plain
  // English explanations stream in. All text goes through textContent.
  const MISSION_CSS = `
#avmission{position:fixed;right:2vw;top:3vh;bottom:3vh;width:clamp(340px,36vw,600px);z-index:54;
  display:flex;flex-direction:column;box-sizing:border-box;overflow:hidden;
  font:13px/1.5 ${CHAT_FONT};color:#d8e6e0;border:1px solid rgba(61,220,132,.28);border-radius:10px;
  background:linear-gradient(180deg,rgba(4,16,11,.88),rgba(2,8,6,.92));
  box-shadow:0 0 40px rgba(61,220,132,.12),inset 0 0 60px rgba(61,220,132,.04);
  backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);
  transform:translateX(112%);opacity:0;transition:transform .7s cubic-bezier(.2,.8,.2,1),opacity .5s ease}
#avmission.on{transform:none;opacity:1}
#avmission .hd{padding:14px 16px 10px;border-bottom:1px solid rgba(61,220,132,.16)}
#avmission .row{display:flex;align-items:center;gap:10px}
#avmission .lbl{font-size:10px;letter-spacing:.3em;color:#3ddc84}
#avmission .pill{margin-left:auto;display:flex;align-items:center;gap:6px;font-size:10px;letter-spacing:.2em;color:#5a6a72}
#avmission .mx{font-size:16px;line-height:1;padding:2px 8px}
#avmission .dot{width:8px;height:8px;border-radius:50%;background:#5a6a72}
#avmission.running .dot{background:#3ddc84;box-shadow:0 0 10px #3ddc84;animation:avmp 1.2s ease-in-out infinite}
#avmission.running .pill{color:#3ddc84}
#avmission.done .dot{background:#4fc3f7}#avmission.done .pill{color:#4fc3f7}
#avmission.failed .dot,#avmission.stopped .dot,#avmission.crashed .dot,#avmission.lost .dot{background:#ff5d6c}
#avmission.failed .pill,#avmission.stopped .pill,#avmission.crashed .pill,#avmission.lost .pill{color:#ff5d6c}
#avmission.hung .dot{background:#e7c368;box-shadow:0 0 10px #e7c368;animation:avmp 2.4s ease-in-out infinite}
#avmission.hung .pill{color:#e7c368}
#avmission .ft .rr,#avmission .ft .rm{display:none}
#avmission.hung .ft .rr,#avmission.crashed .ft .rr,#avmission.failed .ft .rr,#avmission.lost .ft .rr,#avmission.stopped .ft .rr,
#avmission.hung .ft .rm,#avmission.crashed .ft .rm,#avmission.failed .ft .rm,#avmission.lost .ft .rm,#avmission.stopped .ft .rm,
#avmission.done .ft .rm{display:inline-block}
#avmission .ft .rr{color:#e7c368;border-color:rgba(231,195,104,.45)}
#avmission .ft .rm{color:#ff8a95;border-color:rgba(255,93,108,.4)}
#avmission .watch{display:none;margin:10px 14px 0;padding:7px 11px;border-radius:6px;font-size:12px;white-space:pre-wrap}
#avmission.hung .watch{display:block;border:1px solid rgba(231,195,104,.5);background:rgba(231,195,104,.08);color:#f0d68e}
#avmission.crashed .watch,#avmission.lost .watch{display:block;border:1px solid rgba(255,93,108,.5);background:rgba(255,93,108,.08);color:#ffb3ba}
#avmission.queued .dot{background:none;border:1px dashed #9fb8ad;box-sizing:border-box}#avmission.queued .pill{color:#9fb8ad}
#avmission .brief{display:none;margin:10px 14px 0;padding:8px 11px;border:1px dashed #2a3d35;border-radius:6px;white-space:pre-wrap;
  word-break:break-word;max-height:40vh;overflow:auto;font-size:12px;color:#c8d6d0;background:rgba(255,255,255,.02)}
#avmission .brief .k{display:block;font-size:9px;letter-spacing:.28em;color:#9fb8ad;margin-bottom:4px}
#avmission.queued .brief{display:block}
#avmission .ft .cx{display:none;color:#ff8a95;border-color:rgba(255,93,108,.4)}
#avmission.queued .ft .cx{display:inline-block}
@keyframes avmp{50%{opacity:.3;transform:scale(.7)}}
#avmission .task{margin:8px 0 6px;font-size:14px;color:#eaf4f0;max-height:4.6em;overflow:hidden}
#avmission .stats{display:flex;gap:14px;font-size:10px;letter-spacing:.14em;color:#5a6a72}
#avmission .stats b{color:#9fb8ad;font-weight:600}
#avmission .intent{margin-top:6px;font-size:11px;color:#7fd6a8;min-height:1.4em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#avmission .feed{flex:1;overflow-y:auto;padding:12px 14px;display:flex;flex-direction:column;gap:9px;scrollbar-width:thin;scrollbar-color:#1c2f26 transparent}
#avmission .card{padding:8px 11px;border-radius:6px;border-left:2px solid #2a3d35;background:rgba(255,255,255,.03);
  white-space:pre-wrap;word-break:break-word;animation:avmin .45s ease both}
@keyframes avmin{from{opacity:0;transform:translateY(8px)}}
#avmission .card .k{display:block;font-size:9px;letter-spacing:.28em;color:#5a6a72;margin-bottom:3px}
#avmission .thought{border-color:#8e7cc3;color:#b7acd9;font-style:italic;font-size:12px}
#avmission .thought .k{color:#8e7cc3}
#avmission .say{border-color:#e8f0f2}
#avmission .tool{border-color:#4fc3f7;font-size:12px}
#avmission .tool .k{color:#4fc3f7}
#avmission .tool .d{display:block;color:#7d939c;font-size:11px;margin-top:2px;max-height:3.2em;overflow:hidden}
#avmission .tool .r{display:block;color:#5a6a72;font-size:11px;margin-top:2px;max-height:2.8em;overflow:hidden}
#avmission .tool.running .k::after{content:" \\25CF";color:#4fc3f7;animation:avmp 1s infinite}
#avmission .tool.ok .k::after{content:" \\2713";color:#3ddc84}
#avmission .tool.failed{border-color:#ff5d6c}#avmission .tool.failed .k::after{content:" \\2717";color:#ff5d6c}
#avmission .explain{border:1px solid rgba(61,220,132,.45);border-left:3px solid #3ddc84;
  background:linear-gradient(90deg,rgba(61,220,132,.12),rgba(61,220,132,.03));font-size:13px;color:#e8f6ee}
#avmission .explain .k{color:#3ddc84}
#avmission .error{border-color:#ff5d6c;color:#ffb3ba}#avmission .error .k{color:#ff5d6c}
#avmission .status{border-color:#2a3d35;color:#7d939c;font-size:11px}
#avmission .live{margin:0 14px 10px;padding:8px 11px;border-radius:6px;font-size:12px;max-height:7.5em;overflow:hidden;
  background:rgba(142,124,195,.1);border:1px dashed rgba(142,124,195,.5);color:#b7acd9;white-space:pre-wrap;display:none}
#avmission .live.say{background:rgba(232,240,242,.06);border-color:rgba(232,240,242,.4);color:#e8f0f2}
#avmission .live.on{display:block}
#avmission .live::after{content:"\\258B";animation:avmp 1s infinite;margin-left:2px}
#avmission .fb{display:none;gap:8px;padding:8px 14px;border-top:1px solid rgba(61,220,132,.16)}
#avmission .fb input{flex:1;min-width:0;background:#04100a;color:#e8f0f2;border:1px solid #1c2f26;border-radius:4px;
  padding:6px 9px;font:12px ${CHAT_FONT};outline:none}
#avmission .fb input:focus{border-color:#3ddc84}
#avmission .card.you{border-left-color:#e7c368;background:rgba(231,195,104,.07)}
#avmission .ft{padding:8px 14px;border-top:1px solid rgba(61,220,132,.16);display:flex;gap:10px;align-items:center;font-size:10px;letter-spacing:.2em;color:#5a6a72}
#avmission button{background:none;border:1px solid #1c2f26;color:#5a6a72;font:10px ${CHAT_FONT};
  letter-spacing:.2em;padding:3px 8px;border-radius:3px;cursor:pointer}
#avmission button:hover{color:#e8f0f2;border-color:#3ddc84}
/* one badge per background mission, right of the logo: spinner while running */
#avmissionbar{position:fixed;left:56px;top:225px;bottom:48px;z-index:56;display:flex;flex-direction:column;flex-wrap:wrap;align-content:flex-start;align-items:flex-start;gap:10px 14px}
#avmissionbar .mb{position:relative;height:44px;max-width:210px;border-radius:24px;box-sizing:border-box;cursor:pointer;
  background:rgba(2,10,6,.8);border:1px solid #1c2f26;color:#9fb8ad;font:600 13px ${CHAT_FONT};padding:0 14px 0 4px;
  display:flex;align-items:center;gap:9px;text-align:left;transition:box-shadow .3s,border-color .3s,transform .2s}
#avmissionbar .mb:hover{transform:scale(1.05)}
#avmissionbar .mb .ic{position:relative;flex:none;width:34px;height:34px;border-radius:50%;box-sizing:border-box;
  border:2px solid #1c2f26;display:flex;align-items:center;justify-content:center}
#avmissionbar .mb .tx{min-width:0;display:flex;flex-direction:column;gap:1px}
#avmissionbar .mb .t1{font-size:11px;letter-spacing:.04em;color:#eaf4f0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#avmissionbar .mb .t2{font-size:9px;letter-spacing:.06em;color:#5a6a72;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#avmissionbar .mb .t3{font-size:9px;letter-spacing:.06em;color:#7d939c;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-variant-numeric:tabular-nums}
#avmissionbar .mb .t3:empty{display:none}
/* time: amber past the ETA (median of similar missions), red and pulsing past 2x it or past max_s */
#avmissionbar .mb.ovr{border-color:rgba(231,195,104,.75)}
#avmissionbar .mb.ovr .t3{color:#e7c368}
#avmissionbar .mb.late{border-color:#ff5d6c;box-shadow:0 0 12px rgba(255,93,108,.5)}
#avmissionbar .mb.late .t3{color:#ff5d6c;font-weight:700;animation:avmblink 1.4s ease-in-out infinite}
@keyframes avmblink{50%{opacity:.4}}
#avmissionbar .mb .dx{position:absolute;left:-5px;top:-5px;width:16px;height:16px;border-radius:50%;
  background:#06150d;border:1px solid #1c2f26;color:#5a6a72;font:12px/14px ${CHAT_FONT};text-align:center;display:none}
#avmissionbar .mb:not(.running) .dx{display:block}
#avmissionbar .mb .dx:hover{color:#ff5d6c;border-color:#ff5d6c}
#avmissionbar .clr{height:26px;padding:0 10px;border-radius:13px;background:none;border:1px solid #1c2f26;color:#5a6a72;
  font:9px ${CHAT_FONT};letter-spacing:.2em;cursor:pointer}
#avmissionbar .clr:hover{color:#e8f0f2;border-color:#3ddc84}
#avmissionbar .mb.sel{box-shadow:0 0 14px rgba(61,220,132,.7);border-color:#3ddc84}
#avmissionbar .mb.running .ic{border-color:rgba(61,220,132,.25);color:#3ddc84}
#avmissionbar .mb.running .ic::before{content:"";position:absolute;inset:-2px;border-radius:50%;
  border:2px solid transparent;border-top-color:#3ddc84;border-right-color:#3ddc84;animation:avmspin 1s linear infinite}
#avmissionbar .mb.running .t2{color:#7fd6a8}
#avmissionbar .mb.done .ic{border-color:#4fc3f7;color:#4fc3f7}
#avmissionbar .mb.failed .ic,#avmissionbar .mb.stopped .ic,#avmissionbar .mb.lost .ic,#avmissionbar .mb.crashed .ic{border-color:#ff5d6c;color:#ff5d6c}
#avmissionbar .mb.crashed,#avmissionbar .mb.lost{border-color:rgba(255,93,108,.55)}
#avmissionbar .mb.crashed .t2,#avmissionbar .mb.lost .t2{color:#ff8a95}
#avmissionbar .mb.hung{border-color:rgba(231,195,104,.6)}
#avmissionbar .mb.hung .ic{border-color:#e7c368;color:#e7c368;animation:avmp 2.4s ease-in-out infinite}
#avmissionbar .mb.hung .t2{color:#e7c368}
#avmissionbar .mb .rr{position:absolute;left:-5px;bottom:-5px;width:16px;height:16px;border-radius:50%;
  background:#06150d;border:1px solid #e7c368;color:#e7c368;font:11px/14px ${CHAT_FONT};text-align:center;display:none}
#avmissionbar .mb.hung .rr,#avmissionbar .mb.crashed .rr,#avmissionbar .mb.failed .rr,#avmissionbar .mb.lost .rr,#avmissionbar .mb.stopped .rr{display:block}
#avmissionbar .mb .rr:hover{color:#fff;box-shadow:0 0 6px #e7c368}
/* queued missions: dormant pills under the active ones, started by the queue */
#avmissionbar .qd{font:9px ${CHAT_FONT};letter-spacing:.3em;color:#5a6a72;padding:2px 0 0 8px}
#avmissionbar .mb.queued{opacity:.55;border-style:dashed;background:rgba(2,10,6,.4);color:#7d939c}
#avmissionbar .mb.queued:hover{opacity:.95}
#avmissionbar .mb.queued .ic{border-style:dashed;border-color:#3a4d45;color:#9fb8ad;font-size:12px}
#avmissionbar .mb.queued .t1{color:#9fb8ad}
#avmissionbar .mb.queued .dx{display:block;color:#ff8a95}
#avmissionbar .rp{height:28px;padding:0 12px;border-radius:14px;border:1px dashed #e7c368;color:#e7c368;
  background:rgba(231,195,104,.08);font:9px ${CHAT_FONT};letter-spacing:.18em;display:flex;align-items:center;gap:7px;cursor:default}
#avmissionbar .rp::before{content:"\\21BB";font-size:13px;animation:avmp 2s ease-in-out infinite}
#avmissionbar .mb.self::after{content:"";position:absolute;right:-2px;top:-2px;width:9px;height:9px;border-radius:50%;
  background:#8e7cc3;box-shadow:0 0 6px #8e7cc3}
@keyframes avmspin{to{transform:rotate(360deg)}}
@media (min-aspect-ratio:1001/1000){body:has(#avchat.open) #avmission{right:calc(clamp(300px,30vw,460px) + 1vw);transition:right .3s}}
@media (max-aspect-ratio:1/1){#avmission{left:3vw;right:3vw;width:auto;top:2vh;bottom:12vh}
  #avmissionbar{left:auto;right:12px;top:10px;bottom:auto;max-width:60vw;flex-flow:row wrap;justify-content:flex-end}
  #avmissionbar .qd{flex-basis:100%;text-align:right}}`;

/* the mission detail window: grows out of a pill to the centre of the screen */
const MDETAIL_CSS = `
#avmdback{position:fixed;inset:0;z-index:66;display:none;background:rgba(0,6,3,0);transition:background .4s,backdrop-filter .4s}
#avmdback.on{display:block}
#avmdback.vis{background:rgba(0,6,3,.62);backdrop-filter:blur(3px)}
#avmdetail{position:fixed;inset:0;margin:auto;width:min(1180px,94vw);height:min(88vh,940px);z-index:67;display:none;
  transform-origin:0 0;background:rgba(3,12,8,.97);border:1px solid #3ddc84;border-radius:10px;overflow:hidden;
  box-shadow:0 0 60px rgba(61,220,132,.25);font:12px/1.45 ${CHAT_FONT};color:#c5dccf}
#avmdetail.on{display:block}
#avmdetail .in{display:flex;flex-direction:column;height:100%;min-height:0}
#avmdetail.hung{border-color:#e7c368;box-shadow:0 0 60px rgba(231,195,104,.25)}
#avmdetail.crashed,#avmdetail.failed,#avmdetail.lost,#avmdetail.stopped{border-color:#ff5d6c;box-shadow:0 0 60px rgba(255,93,108,.22)}
#avmdetail.done{border-color:#4fc3f7;box-shadow:0 0 60px rgba(79,195,247,.2)}
#avmdetail.queued{border-style:dashed;border-color:#5a6a72}
#avmdetail .hd{display:flex;align-items:center;gap:12px;padding:14px 18px 8px;letter-spacing:.12em}
#avmdetail .dot{width:12px;height:12px;border-radius:50%;background:#5a6a72;flex:none}
#avmdetail.running .dot{background:#3ddc84;box-shadow:0 0 10px #3ddc84;animation:avmp 1.6s ease-in-out infinite}
#avmdetail.hung .dot{background:#e7c368;box-shadow:0 0 10px #e7c368}
#avmdetail.crashed .dot,#avmdetail.failed .dot,#avmdetail.lost .dot,#avmdetail.stopped .dot{background:#ff5d6c;box-shadow:0 0 10px #ff5d6c}
#avmdetail.done .dot{background:#4fc3f7}
#avmdetail .st{font-size:11px;letter-spacing:.3em;color:#3ddc84}
#avmdetail.hung .st{color:#e7c368}
#avmdetail.crashed .st,#avmdetail.failed .st,#avmdetail.lost .st,#avmdetail.stopped .st{color:#ff8a95}
#avmdetail.done .st{color:#4fc3f7}
#avmdetail .num{color:#7d939c}
#avmdetail .ti{flex:1;color:#eaf4f0;font-size:15px;letter-spacing:.06em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#avmdetail .cl{background:none;border:1px solid #1c2f26;border-radius:50%;width:30px;height:30px;color:#8fe8b8;font-size:18px;cursor:pointer;flex:none}
#avmdetail .cl:hover{border-color:#3ddc84;color:#fff;box-shadow:0 0 12px rgba(61,220,132,.6)}
#avmdetail .k{font-size:9px;letter-spacing:.25em;color:#5a6a72;margin-right:10px}
#avmdetail .agents{display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding:2px 18px 6px}
#avmdetail .chip{font-size:10px;letter-spacing:.12em;padding:3px 9px;border-radius:11px;border:1px solid #1c2f26;color:#9fb8ad}
#avmdetail .chip.live{border-color:#3ddc84;color:#3ddc84;box-shadow:0 0 8px rgba(61,220,132,.35)}
#avmdetail .chip.self{border-color:#8e7cc3;color:#b9a9ea}
#avmdetail .now{padding:2px 18px 6px;color:#7fd6a8;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#avmdetail .stats{display:flex;flex-wrap:wrap;gap:6px 22px;padding:6px 18px 10px;border-bottom:1px solid rgba(61,220,132,.18);font-size:10px;letter-spacing:.2em;color:#5a6a72}
#avmdetail .stats b{color:#eaf4f0;font-weight:normal;letter-spacing:.08em;font-size:12px}
#avmdetail .stats .t-ovr,#avmdetail .stats .t-ovr b{color:#e7c368}
#avmdetail .stats .t-late,#avmdetail .stats .t-late b{color:#ff5d6c;font-weight:700}
#avmdetail .stats .t-late b{animation:avmblink 1.4s ease-in-out infinite}
#avmdetail .why{margin:10px 18px 0;padding:10px 14px;border:1px solid rgba(255,93,108,.5);border-radius:6px;background:rgba(255,93,108,.06);max-height:34%;overflow:auto;flex:none}
#avmdetail.hung .why{border-color:rgba(231,195,104,.6);background:rgba(231,195,104,.06)}
#avmdetail .why .h{color:#ff8a95;letter-spacing:.12em;margin-bottom:6px;font-size:13px}
#avmdetail.hung .why .h{color:#e7c368}
#avmdetail .why .f{padding:1px 0;word-break:break-word}
#avmdetail .why .f .k{display:inline-block;min-width:118px}
#avmdetail .why .sh{margin-top:8px;font-size:9px;letter-spacing:.25em;color:#5a6a72}
#avmdetail .why .le{font-size:11px;color:#9fb8ad;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#avmdetail .why .ll{margin:2px 0 0;font:11px/1.35 ${CHAT_FONT};color:#c9a5aa;white-space:pre-wrap;word-break:break-all}
#avmdetail .body{flex:1;min-height:0;display:grid;grid-template-columns:minmax(0,1.25fr) minmax(0,1fr);gap:12px;padding:10px 18px}
#avmdetail .col{display:flex;flex-direction:column;min-height:0;min-width:0}
#avmdetail .ch{font-size:9px;letter-spacing:.3em;color:#3ddc84;padding-bottom:4px}
#avmdetail .tl,#avmdetail .log{flex:1;min-height:0;overflow:auto;border:1px solid rgba(61,220,132,.14);border-radius:5px;background:rgba(0,6,3,.5);padding:6px 8px;margin:0}
#avmdetail .log{font:11px/1.4 Consolas,monospace;color:#a9c2b6;white-space:pre-wrap;word-break:break-all}
#avmdetail .ev{display:grid;grid-template-columns:82px 70px minmax(0,1fr);gap:8px;padding:2px 0;border-bottom:1px solid rgba(61,220,132,.05);font-size:11px}
#avmdetail .ev .t{color:#5a6a72;white-space:nowrap}
#avmdetail .ev .k{margin:0;color:#7d939c;padding-top:2px}
#avmdetail .ev .x{color:#c5dccf;word-break:break-word;white-space:pre-wrap}
#avmdetail .ev .d{display:block;color:#5a6a72;font-size:10px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#avmdetail .ev .r{display:block;color:#7d939c;font-size:10px;max-height:4.2em;overflow:hidden}
#avmdetail .ev.tool .k{color:#4fc3f7}
#avmdetail .ev.say .k{color:#3ddc84}
#avmdetail .ev.thought .x{color:#7d939c;font-style:italic}
#avmdetail .ev.error .k,#avmdetail .ev.error .x{color:#ff8a95}
#avmdetail .ev.you .k{color:#b9a9ea}
#avmdetail .ev.wd .k{color:#e7c368}
#avmdetail .ft{display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding:10px 18px 14px;border-top:1px solid rgba(61,220,132,.18)}
#avmdetail .ft input{flex:1;min-width:220px;background:rgba(0,6,3,.6);border:1px solid #1c2f26;border-radius:4px;color:#eaf4f0;padding:7px 10px;font:12px ${CHAT_FONT}}
#avmdetail .ft input:focus{outline:none;border-color:#3ddc84}
#avmdetail .ft button{background:rgba(2,10,6,.7);border:1px solid #1f6b42;border-radius:4px;color:#8fe8b8;padding:7px 12px;font:10px ${CHAT_FONT};letter-spacing:.2em;cursor:pointer}
#avmdetail .ft button:hover:not(:disabled){border-color:#3ddc84;color:#fff;box-shadow:0 0 10px rgba(61,220,132,.45)}
#avmdetail .ft button:disabled{opacity:.4;cursor:default}
#avmdetail .ft .stop,#avmdetail .ft .remove,#avmdetail .ft .cancel{border-color:#7a2b33;color:#ff8a95}
#avmdetail .ft .rerun,#avmdetail .ft .resume{border-color:#8a7536;color:#e7c368}
#avmdetail .ft .msg{flex-basis:100%;font-size:10px;letter-spacing:.12em;color:#7fd6a8;min-height:1em}
@media (max-aspect-ratio:1/1){#avmdetail .body{grid-template-columns:minmax(0,1fr);grid-template-rows:minmax(0,1fr) minmax(0,1fr)}}`;

/* the settings gear, right of the logo: view and edit config with warnings */
const SETTINGS_CSS = `
#avsetgear{display:inline-flex;vertical-align:middle;margin-left:1.1em;width:26px;height:26px;align-items:center;justify-content:center;
background:rgba(2,10,6,.6);border:1px solid #1c2f26;border-radius:50%;color:#8fe8b8;cursor:pointer;padding:0;
letter-spacing:normal;transition:box-shadow .3s,transform .5s,border-color .3s;pointer-events:auto}
#avsetgear:hover{transform:rotate(60deg);border-color:#3ddc84;box-shadow:0 0 14px rgba(61,220,132,.7)}
#avsetgear svg{width:16px;height:16px;fill:currentColor}
#avsetgear.fixed{position:fixed;left:12px;top:12px;z-index:57;margin:0}
.avquick{display:inline-flex;vertical-align:middle;margin-left:.6em;width:26px;height:26px;align-items:center;justify-content:center;
background:rgba(2,10,6,.6);border:1px solid #1c2f26;border-radius:50%;color:#8fe8b8;cursor:pointer;padding:0;
letter-spacing:normal;transition:box-shadow .3s,border-color .3s;pointer-events:auto}
.avquick:hover{border-color:#3ddc84;box-shadow:0 0 14px rgba(61,220,132,.7)}
.avquick.on{color:#e7c368;border-color:#8a7536}
.avquick svg{width:15px;height:15px}
.avquick.fixed{position:fixed;top:12px;z-index:57;margin:0}
#avsettings .live{padding:0 16px 8px;border-bottom:1px solid rgba(61,220,132,.2)}
#avsettings .fld button.tog{justify-self:start;min-width:70px}
#avsettings .fld button.tog.on{color:#3ddc84;border-color:#1f6b42}
#avsettings{position:fixed;inset:0;z-index:70;display:none;align-items:center;justify-content:center;background:rgba(0,6,3,.78);
font:12px/1.5 ${CHAT_FONT};color:#c5dccf}
#avsettings.on{display:flex}
#avsettings .box{width:min(860px,94vw);max-height:90vh;display:flex;flex-direction:column;background:rgba(3,12,8,.97);
border:1px solid #3ddc84;border-radius:6px;box-shadow:0 0 40px rgba(61,220,132,.25)}
#avsettings .hd{display:flex;align-items:center;gap:12px;padding:12px 16px;border-bottom:1px solid rgba(61,220,132,.2);
letter-spacing:.3em;color:#eaf4f0}
#avsettings .hd .sp{flex:1}
#avsettings .body{overflow:auto;padding:6px 16px 14px}
#avsettings h3{margin:16px 0 2px;font-size:11px;letter-spacing:.3em;color:#3ddc84;font-weight:normal}
#avsettings .path{font-size:10px;color:#5a6a72;margin-bottom:6px;word-break:break-all}
#avsettings .fld{display:grid;grid-template-columns:200px 1fr;gap:4px 14px;padding:8px 0;border-top:1px solid rgba(61,220,132,.1)}
#avsettings .lb{color:#eaf4f0}
#avsettings .lb small{display:block;font-size:9px;letter-spacing:.15em;color:#5a6a72}
#avsettings .tag{display:inline-block;margin-left:6px;padding:0 6px;border-radius:8px;font-size:9px;letter-spacing:.15em;border:1px solid}
#avsettings .tag.safe{color:#3ddc84;border-color:#1f6b42}
#avsettings .tag.caution{color:#e7c368;border-color:#8a7536}
#avsettings .tag.danger{color:#ff5d6c;border-color:#8a2f38}
#avsettings .hint{grid-column:2;font-size:10px;color:#7d8f87}
#avsettings .fld.danger .hint{color:#ff8f99}
#avsettings .fld.caution .hint{color:#e7c368}
#avsettings input[type=text],#avsettings input[type=number],#avsettings select,#avsettings textarea{width:100%;box-sizing:border-box;background:#04100a;
color:#e8f0f2;border:1px solid #1c2f26;border-radius:4px;padding:6px 9px;font:12px ${CHAT_FONT};outline:none}
#avsettings textarea{min-height:54px;resize:vertical}
#avsettings .fld.danger input,#avsettings .fld.danger select,#avsettings .fld.danger textarea{border-color:#5a2a30}
#avsettings input:focus,#avsettings select:focus,#avsettings textarea:focus{border-color:#3ddc84}
#avsettings .fld.dirty .lb::after{content:" \u25CF";color:#e7c368}
#avsettings .oth{font-size:10px;color:#5a6a72;word-break:break-all;margin-top:6px}
#avsettings .ft{display:flex;align-items:center;gap:12px;padding:10px 16px;border-top:1px solid rgba(61,220,132,.2);font-size:10px;letter-spacing:.15em;color:#5a6a72}
#avsettings .ft .msg{flex:1}
#avsettings .ft .msg.err{color:#ff5d6c}
#avsettings .ft .msg.ok{color:#3ddc84}
#avsettings button.b{background:none;border:1px solid #1c2f26;color:#9fb8ad;font:10px ${CHAT_FONT};letter-spacing:.2em;padding:6px 14px;border-radius:3px;cursor:pointer}
#avsettings button.b:hover{color:#e8f0f2;border-color:#3ddc84}
#avsettings button.b:disabled{opacity:.4;cursor:default}
@media (max-width:640px){#avsettings .fld{grid-template-columns:1fr}#avsettings .hint{grid-column:1}}`;

function appsMenuInit(mk, logo) {
  const btn = mk("button", "avquick");
  btn.id = "avappsbtn";
  btn.title = "Apps";
  btn.setAttribute("aria-label", "Apps");
  btn.innerHTML = '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>';
  if (logo) logo.appendChild(btn); else { btn.classList.add("fixed"); btn.style.left = "114px"; document.body.appendChild(btn); }
  // the Command Deck lives in apps-ui.js, shared with the phone page and the
  // pop-out; it loads after the face so a slow file never holds up boot
  const sc = document.createElement("script");
  sc.src = "/apps-ui.js";
  sc.onload = () => window.JarvisApps && window.JarvisApps.init({ mode: "face", button: btn });
  sc.onerror = () => { btn.title = "Apps (could not load apps-ui.js)"; };
  document.head.appendChild(sc);
}

function settingsInit() {
  if (Q.get("embed") === "1" || document.getElementById("avsetgear")) return;
  const st = document.createElement("style");
  st.textContent = SETTINGS_CSS;
  document.head.appendChild(st);
  const mk = (tag, cls, txt) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (txt !== undefined) e.textContent = txt;
    return e;
  };
  const gear = mk("button");
  gear.id = "avsetgear";
  gear.title = "Settings";
  gear.setAttribute("aria-label", "Settings");
  gear.innerHTML = '<svg viewBox="0 0 24 24"><path d="M19.4 13a7.7 7.7 0 0 0 0-2l2.1-1.6a.5.5 0 0 0 .1-.6l-2-3.5a.5.5 0 0 0-.6-.2l-2.5 1a7.4 7.4 0 0 0-1.7-1l-.4-2.6a.5.5 0 0 0-.5-.4h-4a.5.5 0 0 0-.5.4l-.4 2.6a7.4 7.4 0 0 0-1.7 1l-2.5-1a.5.5 0 0 0-.6.2l-2 3.5a.5.5 0 0 0 .1.6L4.6 11a7.700 7.700 0 0 0 0 2l-2.100 1.600a.5.5 0 0 0-.1.6l2 3.500a.5.5 0 0 0 .6.2l2.500-1a7.400 7.400 0 0 0 1.700 1l.4 2.600a.5.5 0 0 0 .5.4h4a.5.5 0 0 0 .5-.4l.4-2.600a7.400 7.400 0 0 0 1.700-1l2.500 1a.5.5 0 0 0 .6-.2l2-3.500a.5.5 0 0 0-.1-.6zM12 15.500a3.500 3.500 0 1 1 0-7 3.500 3.500 0 0 1 0 7z"/></svg>';
  const logo = document.querySelector("#brand .t");
  if (logo) logo.appendChild(gear); else { gear.classList.add("fixed"); document.body.appendChild(gear); }
  // top-bar quick icons right of the gear: think sound and silent mode, live
  const quick = [["mute_thinking", "Thinking sound"], ["silent", "Silent mode"]].map(([key, name]) => {
    const b = mk("button", "avquick");
    b.dataset.key = key;
    b.addEventListener("click", e => { e.stopPropagation(); A.setPref(key); });
    if (logo) logo.appendChild(b); else { b.classList.add("fixed"); document.body.appendChild(b); }
    return b;
  });
  quick.forEach((b, i) => { if (!logo) b.style.left = (46 + 34 * i) + "px"; });
  appsMenuInit(mk, logo);
  function paintQuick(p) {
    const [think, silent] = quick;
    think.innerHTML = p.mute_thinking ? CHAT_ICON.soundOff : CHAT_ICON.sound;
    think.classList.toggle("on", p.mute_thinking);
    think.title = "Thinking sound: " + (p.mute_thinking ? "OFF" : "ON") + " (click to toggle)";
    silent.innerHTML = p.silent ? CHAT_ICON.bellOff : CHAT_ICON.bell;
    silent.classList.toggle("on", p.silent);
    silent.title = "Silent mode: " + (p.silent ? "ON, text only" : "OFF, Jarvis speaks") + " (click to toggle)";
  }

  const root = mk("div");
  root.id = "avsettings";
  const box = mk("div", "box");
  const hd = mk("div", "hd");
  const close = mk("button", "b", "CLOSE");
  hd.append(mk("span", "", "SETTINGS"), mk("span", "sp"), close);
  // live audio toggles: take effect at once, no save, no restart
  const live = mk("div", "live");
  live.appendChild(mk("h3", "", "AUDIO (LIVE, NO RESTART)"));
  const liveRows = [
    ["silent", "Silent mode", "Jarvis speaks nothing, on the PC or the phone. Replies still show as text; missions and SMS keep working."],
    ["mute_thinking", "Thinking sound", "The cue played while Jarvis thinks or works.", true],
    ["mute_missions", "Mission announcements", "Spoken mission started/finished lines. They always show in the feed.", true],
  ].map(([key, label, hint, inverted]) => {
    const row = mk("div", "fld safe");
    const lb = mk("div", "lb", label);
    lb.appendChild(mk("small", "", key));
    const b = mk("button", "b tog");
    b.addEventListener("click", () => A.setPref(key));
    row.append(lb, b, mk("div", "hint", hint));
    live.appendChild(row);
    return { key, b, inverted };
  });
  function paintLive(p) {
    for (const r of liveRows) {
      const on = r.inverted ? !p[r.key] : !!p[r.key];
      r.b.textContent = on ? "ON" : "OFF";
      r.b.classList.toggle("on", on);
    }
  }
  const body = mk("div", "body");
  const ft = mk("div", "ft");
  const msg = mk("span", "msg", "Changes take effect after Jarvis restarts. A .bak copy is kept.");
  const save = mk("button", "b", "SAVE CHANGES");
  ft.append(msg, save);
  box.append(hd, live, body, ft);
  root.appendChild(box);
  document.body.appendChild(root);
  A.onPrefs(p => { paintQuick(p); paintLive(p); });

  let model = null;
  const inputs = [];   // {file, f, el, get, orig}
  const say = (t, cls) => { msg.textContent = t; msg.className = "msg " + (cls || ""); };
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  function build() {
    body.textContent = "";
    inputs.length = 0;
    for (const file of model.files) {
      body.appendChild(mk("h3", "", file.title.toUpperCase()));
      body.appendChild(mk("div", "path", file.path));
      for (const f of file.fields) {
        const row = mk("div", "fld " + f.level);
        const lb = mk("div", "lb", f.label);
        lb.appendChild(mk("span", "tag " + f.level, f.level.toUpperCase()));
        lb.appendChild(mk("small", "", f.key));
        let el, get, orig = f.value;
        if (f.kind === "bool") {
          el = mk("select");
          for (const o of ["true", "false"]) el.appendChild(new Option(o, o));
          el.value = String(!!f.value);
          get = () => el.value === "true";
          orig = !!f.value;
        } else if (f.kind === "enum" || f.kind === "face") {
          el = mk("select");
          const opts = f.kind === "face" ? model.faces : f.options;
          const cur = f.value == null ? "" : String(f.value);
          for (const o of opts.includes(cur) || !cur ? opts : [cur, ...opts]) el.appendChild(new Option(o, o));
          el.value = cur;
          get = () => el.value;
          orig = cur;
        } else if (f.kind === "list") {
          el = mk("textarea");
          orig = Array.isArray(f.value) ? f.value : [];
          el.value = orig.join("\n");
          get = () => el.value.split("\n").map(s => s.trim()).filter(Boolean);
        } else if (f.kind === "int") {
          el = mk("input"); el.type = "number"; el.min = 1; el.max = 65535;
          el.value = f.value == null ? "" : f.value;
          get = () => (el.value === "" ? null : parseInt(el.value, 10));
        } else {
          el = mk("input"); el.type = "text";
          orig = f.value == null ? "" : String(f.value);
          el.value = orig;
          get = () => el.value;
        }
        const rec = { file: file.file, f, el, get, orig };
        const mark = () => row.classList.toggle("dirty", !same(rec.get(), rec.orig));
        el.addEventListener("input", mark);
        el.addEventListener("change", mark);
        inputs.push(rec);
        row.append(lb, el, mk("div", "hint", f.hint));
        body.appendChild(row);
      }
      const keys = Object.keys(file.other);
      if (keys.length) body.appendChild(mk("div", "oth", "Other keys (read only here): " + keys.join(", ")));
    }
  }

  async function load() {
    say("Loading...");
    try {
      model = await (await fetch("/settings", { cache: "no-store" })).json();
      if (model.error) throw new Error(model.error);
      build();
      say("Changes take effect after Jarvis restarts. A .bak copy is kept.");
    } catch (e) { say("Could not load settings: " + e.message, "err"); }
  }

  save.addEventListener("click", async () => {
    const byFile = {};
    for (const r of inputs) {
      const v = r.get();
      if (same(v, r.orig)) continue;
      (byFile[r.file] = byFile[r.file] || { changes: {}, confirm: [], labels: [] });
      byFile[r.file].changes[r.f.key] = v;
      if (r.f.level === "danger") { byFile[r.file].confirm.push(r.f.key); byFile[r.file].labels.push(r.f.label); }
    }
    const files = Object.keys(byFile);
    if (!files.length) { say("Nothing changed."); return; }
    const risky = files.flatMap(f => byFile[f].labels);
    if (risky.length && !window.confirm("You are changing DANGER settings:\n\n" + risky.join("\n") +
        "\n\nA wrong value can break Jarvis. Save anyway?")) return;
    save.disabled = true;
    try {
      for (const file of files) {
        const r = await fetch("/settings", { method: "POST", cache: "no-store",
          headers: { "Content-Type": "application/json", "X-Chat-Key": A._chatKey || "" },
          body: JSON.stringify({ file, changes: byFile[file].changes, confirm: byFile[file].confirm }) });
        const j = await r.json();
        if (!r.ok) throw new Error(j.error || r.status);
      }
      await load();
      say("Saved. Restart Jarvis to apply.", "ok");
    } catch (e) { say("Save failed: " + e.message, "err"); }
    save.disabled = false;
  });

  const openIt = () => { root.classList.add("on"); load(); };
  const closeIt = () => root.classList.remove("on");
  gear.addEventListener("click", e => { e.stopPropagation(); openIt(); });
  close.addEventListener("click", closeIt);
  root.addEventListener("mousedown", e => { if (e.target === root) closeIt(); });
  window.addEventListener("keydown", e => {
    if (e.key === "Escape" && root.classList.contains("on")) { e.stopPropagation(); closeIt(); }
  }, true);
  // typing in the form must not trigger the face's hotkeys (space, F, C)
  root.addEventListener("keydown", e => { if (e.key !== "Escape") e.stopPropagation(); });
}

  function missionInit() {
    if (Q.get("embed") === "1") return;
    const st = document.createElement("style");
    st.textContent = MISSION_CSS;
    document.head.appendChild(st);
    const root = document.createElement("div");
    root.id = "avmission";
    const mk = (tag, cls, txt) => {
      const e = document.createElement(tag);
      if (cls) e.className = cls;
      if (txt !== undefined) e.textContent = txt;
      return e;
    };
    const hd = mk("div", "hd");
    const row = mk("div", "row");
    const pill = mk("div", "pill");
    const dot = mk("span", "dot"), stat = mk("span", "", "");
    pill.append(dot, stat);
    const xBtn = mk("button", "mx", "\u00D7");
    xBtn.title = "close (Esc)";
    row.append(mk("span", "lbl", "MISSION"), pill, xBtn);
    const taskEl = mk("div", "task");
    const stats = mk("div", "stats");
    const elapsedEl = mk("span"), toolsEl = mk("span"), explEl = mk("span"), modelEl = mk("span");
    stats.append(elapsedEl, toolsEl, explEl, modelEl);
    const intentEl = mk("div", "intent");
    hd.append(row, taskEl, stats, intentEl);
    const feed = mk("div", "feed");
    const live = mk("div", "live");
    const ft = mk("div", "ft");
    const fb = mk("div", "fb");
    const fbIn = mk("input");
    fbIn.type = "text"; fbIn.placeholder = "Tell this mission something...";
    fbIn.maxLength = 2000;
    const fbBtn = mk("button", "", "SEND");
    fb.append(fbIn, fbBtn);
    const hide = mk("button", "", "HIDE");
    const cancelBtn = mk("button", "cx", "CANCEL");
    cancelBtn.title = "cancel this queued mission; it never starts";
    const rerunBtn = mk("button", "rr", "\u21BB RERUN");
    rerunBtn.title = "relaunch from the start with the same brief (a new mission; spends credits)";
    const removeBtn = mk("button", "rm", "REMOVE");
    removeBtn.title = "take it off the list (a hung one is stopped first)";
    ft.append(hide, cancelBtn, rerunBtn, removeBtn, mk("span", "", "SAY \u201CSTOP ALL MISSIONS\u201D TO ABORT"));
    const briefEl = mk("div", "brief");
    const watchEl = mk("div", "watch");
    root.append(hd, watchEl, briefEl, feed, live, fb, ft);
    document.body.appendChild(root);

    let selId = "", open = false, pinned = true, started = 0, status = "", lastUpd = 0;
    const known = new Set(), badges = new Map();
    let firstList = true, order = [];
    const modelTag = mk("div");
    modelTag.style.cssText = "position:fixed;right:56px;bottom:62px;z-index:56;font:10px/1 " + CHAT_FONT +
      ";letter-spacing:.2em;color:#7fd6a8;text-transform:uppercase;pointer-events:none";
    document.body.appendChild(modelTag);
    const bar = mk("div");
    bar.id = "avmissionbar";
    document.body.appendChild(bar);
    const cards = new Map();           // event n -> {el, sig}
    feed.addEventListener("scroll", () => {
      pinned = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 40;
    });
    const closePanel = () => { open = false; setOn(false); paintBadges(); };
    async function sendFeedback() {
      const text = fbIn.value.trim();
      if (!text || !selId) return;
      fbBtn.disabled = true;
      try {
        const r = await fetch("/mission-say", { method: "POST", cache: "no-store",
          headers: { "Content-Type": "application/json", "X-Chat-Key": A._chatKey || "" },
          body: JSON.stringify({ id: selId, text }) });
        if (!r.ok) throw new Error("HTTP " + r.status);
        fbIn.value = "";
      } catch (e) { fbIn.placeholder = "Not delivered (" + e.message + ")"; }
      fbBtn.disabled = false;
    }
    fbBtn.addEventListener("click", sendFeedback);
    fbIn.addEventListener("keydown", e => { if (e.key === "Enter") sendFeedback(); });
    // typing must never reach a face's own keys (Space, F...)
    for (const ev of ["keydown", "keyup", "keypress"])
      fbIn.addEventListener(ev, e => e.stopPropagation());
    hide.addEventListener("click", closePanel);
    cancelBtn.addEventListener("click", () => { if (selId) cancelQueued(selId); });
    rerunBtn.addEventListener("click", () => { if (selId) missionAct("rerun", selId, status); });
    removeBtn.addEventListener("click", () => { if (selId) missionAct("remove", selId, status); });
    xBtn.addEventListener("click", closePanel);
    pill.style.cursor = "pointer";
    pill.addEventListener("click", closePanel);
    addEventListener("keydown", e => { if (e.key === "Escape" && open) closePanel(); });

    function select(id) {
      if (id !== selId) { selId = id; cards.clear(); feed.textContent = ""; pinned = true; }
      open = true; setOn(true); paintBadges(); detail();
    }
    function paintBadges() {
      for (const [id, b] of badges) b.classList.toggle("sel", open && id === selId);
    }
    const GLYPH = { done: "\u2713", failed: "\u2717", stopped: "\u25A0", lost: "!", crashed: "\u2717", hung: "\u23F8" };
    // dead or hung: never leave the list by themselves, only by RERUN or REMOVE
    const STUCK = new Set(["failed", "stopped", "lost", "crashed", "hung"]);
    const qDiv = mk("div", "qd", "QUEUED");
    const rpPill = mk("div", "rp");
    let restartPend = null;
    // ---- time: elapsed, and the ETA the server reads from history.json (median of
    // similar finished missions); "ok" under it, "ovr" past it, "late" past 2x or max_s
    let skew = 0;   // server clock minus this browser's
    const srvNow = () => Date.now() / 1000 + skew;
    function dur(s) {
      s = Math.max(0, Math.round(s));
      const h = (s / 3600) | 0, m = ((s % 3600) / 60) | 0, x = s % 60;
      return h ? h + "h " + m + "m" : m ? m + "m " + x + "s" : x + "s";
    }
    const mins = s => s < 60 ? Math.max(1, Math.round(s)) + "s" : Math.round(s / 60) + "m";
    function mTime(m, now) {
      const st = m.status, live = st === "running" || st === "hung" || st === "lost";
      if (st === "queued") return { t: "waiting " + dur(now - (m.queued_at || m.started || now)), c: "" };
      const el = (live ? now : (m.finished || m.updated || now)) - (m.started || now);
      const eta = m.eta_s || 0, mx = m.max_s || 0;
      const pastMax = mx && el > mx;
      const c = pastMax || (eta && el > 2 * eta) ? "late" : eta && el > eta ? "ovr" : eta ? "ok" : "";
      if (!live) return { t: "took " + dur(el) + (st === "done" && (c === "ovr" || c === "late") ? " \u00B7 " + mins(el - (eta || mx)) + " over est." : ""), c: "", el, eta };
      let t = dur(el);
      if (eta) t += el <= eta ? " \u00B7 ETA ~" + mins(eta - el) : " \u00B7 overdue +" + mins(el - eta);
      if (pastMax) t += " \u00B7 past max " + mins(mx);
      return { t, c, el, eta };
    }
    function timePaint(b, m, now) {
      const r = mTime(m, now);
      b.querySelector(".t3").textContent = r.t;
      b.classList.toggle("ovr", r.c === "ovr");
      b.classList.toggle("late", r.c === "late");
      return r;
    }
    setInterval(() => {
      const now = srvNow();
      for (const [, b] of badges) if (b._m) timePaint(b, b._m, now);
    }, 1000);
    function listUpdate(list) {
      // active ones in start order, then the dormant queue in the order it starts
      const queued = list.filter(m => m.status === "queued")
        .sort((a, b) => (a.pos || 99) - (b.pos || 99));
      list = list.filter(m => m.status !== "queued").concat(queued);
      order = list.map(m => m.id);
      const live = new Set(order);
      for (const [id, b] of badges) if (!live.has(id)) { b.remove(); badges.delete(id); }
      list.forEach((m, i) => {
        let b = badges.get(m.id);
        if (!b) {
          b = mk("button", "mb");
          b.innerHTML = '<span class="ic"></span><span class="tx"><span class="t1"></span><span class="t2"></span><span class="t3"></span></span><span class="dx" title="dismiss">\u00D7</span><span class="rr" title="rerun from the start">\u21BB</span>';
          b.addEventListener("click", () => openDetail(m.id, b));
          // the badge outlives a status change: read the status it has now
          b.querySelector(".dx").addEventListener("click", ev => {
            ev.stopPropagation();
            const s = b.dataset.status;
            if (s === "queued") cancelQueued(m.id);
            else if (STUCK.has(s)) missionAct("remove", m.id, s);
            else dismiss([m.id]);
          });
          b.querySelector(".rr").addEventListener("click", ev => {
            ev.stopPropagation();
            missionAct("rerun", m.id, b.dataset.status);
          });
          badges.set(m.id, b);
        }
        if (m.status === "queued" && m === queued[0]) bar.appendChild(qDiv);
        bar.appendChild(b);                       // keeps start order
        b.dataset.status = m.status;
        b.className = "mb " + m.status + (m.self ? " self" : "") + (open && m.id === selId ? " sel" : "");
        const q = m.status === "queued";
        b.querySelector(".ic").textContent = q ? "#" + (m.pos || "?") : GLYPH[m.status] || String(m.num || i + 1);
        b.querySelector(".dx").title = q ? "cancel (never starts)" : STUCK.has(m.status) ? "remove from the list" : "dismiss";
        b.querySelector(".t1").textContent = m.title || m.task || "mission";
        const mdl = (m.model || "").replace(/^claude-/, "");
        b.querySelector(".t2").textContent = q
          ? (m.pos === 1 ? "queued \u00B7 next up" : "queued \u00B7 " + m.pos + " in line") +
            (m.priority ? " \u00B7 prio " + m.priority : "")
          : (m.status === "running" ? (m.intent || "working...")
            : m.status === "hung" ? "hung \u00B7 no activity"
            : m.status === "crashed" ? "crashed \u00B7 rerun or remove" : m.status) + (mdl ? " \u00B7 " + mdl : "");
        b.title = (m.title || m.task || "mission") + " \u2014 " + m.status +
          (m.watch_reason ? " (" + m.watch_reason + ")" : "") +
          (q ? " #" + (m.pos || "?") + "; starts by itself when the running self-edit mission ends" : "") +
          (m.intent ? "\n" + m.intent : "") + "\nmodel " + (m.model || "?") + " \u00B7 tools " + (m.tools || 0) +
          (m.eta_s ? "\nETA " + dur(m.eta_s) + " (median of " + (m.eta_n || "?") + " done, " + (m.eta_basis || "?") + ")" : "") +
          (m.max_s ? "\nmax " + dur(m.max_s) : "");
        b._m = m;
        timePaint(b, m, srvNow());
        if (!known.has(m.id)) {
          known.add(m.id);
          // a brand-new run opens itself; the history on first load stays quiet
          if (!firstList && m.status === "running") select(m.id);
        }
      });
      firstList = false;
      const run = list.filter(m => m.status === "running" && m.model);
      modelTag.textContent = run.map(m => "#" + (m.num || "?") + " " + m.model.replace(/^claude-/, "")).join("   ");
      if (!queued.length) qDiv.remove();
      if (list.some(m => m.status === "done")) bar.appendChild(clr); else clr.remove();
      if (restartPend) {
        const n = restartPend.waiting || 0;
        rpPill.textContent = "RESTART PENDING \u2014 waits for " + n + " mission" + (n === 1 ? "" : "s");
        rpPill.title = "Restart-Jarvis was asked for while missions ran; it fires by itself when they finish.";
        bar.appendChild(rpPill);
      } else rpPill.remove();
      if (open && selId && !live.has(selId)) { open = false; setOn(false); }
    }
    // Finished (done) missions leave the bar after ten minutes, or when dismissed (kept in this
    // browser). Hung, crashed, failed, lost and stopped ones stay until RERUN or REMOVE.
    const DISMISS_KEY = "avmDismissed", GONE_AFTER_S = 600;
    let dismissed = new Set();
    try { dismissed = new Set(JSON.parse(localStorage.getItem(DISMISS_KEY) || "[]")); } catch (e) { /* none */ }
    let lastList = [], lastNow = 0;
    function dismiss(ids) {
      ids.forEach(i => {
        dismissed.add(i);
        fetch("/mission-dismiss", { method: "POST", cache: "no-store",
          headers: { "Content-Type": "application/json", "X-Chat-Key": A._chatKey || "" },
          body: JSON.stringify({ id: i }) }).catch(() => {});
      });
      try { localStorage.setItem(DISMISS_KEY, JSON.stringify([...dismissed].slice(-200))); } catch (e) { /* private mode */ }
      listUpdate(visible(lastList, lastNow));
    }
    async function cancelQueued(id) {
      try {
        const r = await fetch("/mission-cancel", { method: "POST", cache: "no-store",
          headers: { "Content-Type": "application/json", "X-Chat-Key": A._chatKey || "" },
          body: JSON.stringify({ id }) });
        if (r.ok) {
          lastList = lastList.filter(m => m.id !== id);
          listUpdate(visible(lastList, lastNow));
        }
      } catch (e) { /* server restarting */ }
    }
    async function missionAct(action, id, st) {
      const m = lastList.find(x => x.id === id) || {};
      const name = "#" + (m.num || "?") + " " + (m.title || "mission");
      if (action === "rerun" && !confirm("Rerun " + name + " from the start with the same brief?\nIt is a new mission and spends credits." +
          (st === "hung" ? "\nThe hung run is stopped first." : ""))) return;
      if (action === "remove" && st === "hung" && !confirm("Remove " + name + "?\nIt is hung but its process is alive: it will be stopped.")) return;
      try {
        const r = await fetch("/mission-" + action, { method: "POST", cache: "no-store",
          headers: { "Content-Type": "application/json", "X-Chat-Key": A._chatKey || "" },
          body: JSON.stringify({ id }) });
        const j = await r.json().catch(() => ({}));
        if (!r.ok || !j.ok) { alert(action.toUpperCase() + " refused: " + (j.note || j.error || ("HTTP " + r.status))); return; }
        lastList = lastList.filter(x => x.id !== id);
        if (selId === id) { open = false; setOn(false); }
        listUpdate(visible(lastList, lastNow));
      } catch (e) { alert(action.toUpperCase() + " failed: " + e.message); }
    }
    function visible(list, now) {
      return list.filter(m => m.status === "running" || m.status === "queued" || STUCK.has(m.status) ||
        (!dismissed.has(m.id) && now - (m.updated || 0) < GONE_AFTER_S));
    }
    const clr = mk("button", "clr", "CLEAR FINISHED");
    clr.addEventListener("click", () => dismiss(lastList.filter(m => m.status === "done").map(m => m.id)));
    async function listPoll() {
      try {
        const r = await (await fetch("/missions", { cache: "no-store" })).json();
        lastList = r.missions || [];
        lastNow = r.now || Date.now() / 1000;
        skew = lastNow - Date.now() / 1000;
        restartPend = r.restart_pending || null;
        listUpdate(visible(lastList, lastNow));
      } catch (e) { /* server restarting */ }
      setTimeout(listPoll, 2000);
    }

    function setOn(on) { root.classList.toggle("on", on); }
    function fmt(s) {
      s = Math.max(0, s | 0);
      const h = (s / 3600) | 0, m = ((s % 3600) / 60) | 0, x = s % 60;
      return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(x).padStart(2, "0");
    }
    const LABEL = { thought: "THINKING", say: "AGENT", tool: "TOOL", explain: "EXPLAINED", error: "ERROR", status: "", you: "YOU" };

    function render(ev) {
      const sig = ev.kind + "|" + (ev.status || "") + "|" + (ev.result || "") + "|" + ev.text.length;
      let c = cards.get(ev.n);
      if (c && c.sig === sig) return;
      if (!c) {
        c = { el: mk("div", "card " + ev.kind), sig: "" };
        cards.set(ev.n, c);
        feed.appendChild(c.el);
      }
      c.sig = sig;
      const e = c.el;
      e.className = "card " + ev.kind + (ev.status ? " " + ev.status : "");
      e.textContent = "";
      const lab = LABEL[ev.kind] || "";
      if (lab) {
        const t = new Date((ev.t || 0) * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
        e.appendChild(mk("span", "k", lab + (ev.agent ? " \u00B7 SUB" : "") + "  " + t));
      }
      e.appendChild(document.createTextNode(ev.text));
      if (ev.detail) e.appendChild(mk("span", "d", ev.detail));
      if (ev.result) e.appendChild(mk("span", "r", "\u21B3 " + ev.result));
    }

    async function detail() {
      if (!selId) return;
      try {
        const m = await (await fetch("/mission?id=" + encodeURIComponent(selId), { cache: "no-store" })).json();
        if (m && m.id === selId) {
          started = m.started || 0;
          lastUpd = m.updated || 0;
          status = m.status || "";
          root.classList.remove("running", "done", "failed", "stopped", "lost", "queued", "cancelled", "crashed", "hung");
          root.classList.add(status);
          watchEl.textContent = status === "hung"
            ? "HUNG \u2014 " + (m.watch_reason || "process alive, no activity") + ". RERUN or REMOVE."
            : status === "crashed" ? "CRASHED \u2014 the process is gone without a clean finish. RERUN or REMOVE."
            : status === "lost" ? "LOST \u2014 no heartbeat from its runner. The watchdog checks it every 3 minutes." : "";
          stat.textContent = status === "queued" ? "QUEUED" + (m.priority ? " \u00B7 PRIO " + m.priority : "") : status.toUpperCase();
          if (status === "queued" && briefEl.dataset.id !== m.id) {
            briefEl.dataset.id = m.id;
            briefEl.textContent = "";
            briefEl.append(mk("span", "k", "BRIEF \u2014 WAITING IN THE QUEUE"), document.createTextNode(m.brief || m.task || ""));
          }
          fb.style.display = status === "running" ? "flex" : "none";
          taskEl.textContent = m.title && m.title !== m.task ? m.title + " \u2014 " + (m.task || "") : (m.task || "");
          toolsEl.textContent = "";
          toolsEl.append("TOOLS ", mk("b", "", String(m.tools || 0)));
          explEl.textContent = "";
          explEl.append("EXPLAINS ", mk("b", "", String(m.explanations || 0)));
          modelEl.textContent = (m.model || "").toUpperCase();
          intentEl.textContent = m.intent ? "\u25B8 " + m.intent : "";
          for (const ev of m.events || []) render(ev);
          const lv = m.live;
          live.classList.toggle("on", !!(lv && lv.text));
          live.classList.toggle("say", !!(lv && lv.kind === "say"));
          live.textContent = lv && lv.text ? lv.text : "";
          if (pinned) feed.scrollTop = feed.scrollHeight;
        }
      } catch (e) { /* server restarting */ }
    }
    (async function detailLoop() { if (open) await detail(); setTimeout(detailLoop, 1000); })();
    setInterval(() => {
      if (selId && started) {
        elapsedEl.textContent = "";
        const end = status === "running" ? Date.now() / 1000 : 0;
        elapsedEl.append("ELAPSED ", mk("b", "", fmt((end || lastUpd || started) - started)));
      }
    }, 1000);
    listPoll();

    /* ------------------ mission detail window (pill -> centre) ------------------ */
    // A click on a pill grows a window out of it to the middle of the screen:
    // agents, live status, elapsed/ETA, the event timeline, the runner.log tail,
    // the watchdog's verdict and the buttons. Click outside, Esc or the x shrink
    // it back into its pill.
    let dEl = null, dBack = null, dId = "", dPill = null, dOpen = false, dBusy = false;
    let dM = null, dLog = null, dSig = "", dLogSig = "", dTlPin = true, dLogPin = true;
    const D = {};
    function mdetailInit() {
      const s2 = document.createElement("style");
      s2.textContent = MDETAIL_CSS;
      document.head.appendChild(s2);
      dBack = mk("div"); dBack.id = "avmdback";
      dEl = mk("div"); dEl.id = "avmdetail";
      const hd = mk("div", "hd");
      D.dot = mk("span", "dot");
      D.stat = mk("span", "st");
      D.num = mk("span", "num");
      D.title = mk("span", "ti");
      D.x = mk("button", "cl", "\u00D7"); D.x.title = "close (Esc)";
      hd.append(D.dot, D.stat, D.num, D.title, D.x);
      D.agents = mk("div", "agents");
      D.now = mk("div", "now");
      D.stats = mk("div", "stats");
      D.why = mk("div", "why");
      const body = mk("div", "body");
      const c1 = mk("div", "col"), c2 = mk("div", "col");
      D.tlHd = mk("div", "ch", "EVENT TIMELINE");
      D.tl = mk("div", "tl");
      D.logHd = mk("div", "ch", "RUNNER LOG");
      D.log = mk("pre", "log");
      c1.append(D.tlHd, D.tl); c2.append(D.logHd, D.log);
      body.append(c1, c2);
      const ft = mk("div", "ft");
      D.note = mk("input");
      D.note.type = "text"; D.note.maxLength = 2000;
      D.send = mk("button", "send", "SEND");
      D.btn = {};
      for (const [k, lab, tip] of [
        ["stop", "\u25A0 STOP", "stop this mission now"],
        ["cancel", "CANCEL", "cancel this queued mission; it never starts"],
        ["resume", "\u25B6 RESUME", "a new mission that continues where this one stopped (note box = extra instructions; spends credits)"],
        ["rerun", "\u21BB RERUN", "relaunch from the start with the same brief (a new mission; spends credits)"],
        ["remove", "REMOVE", "take it off the list (a hung one is stopped first)"]]) {
        const b = mk("button", "ab " + k, lab); b.title = tip; D.btn[k] = b;
        b.addEventListener("click", () => dAct(k));
      }
      D.msg = mk("span", "msg");
      ft.append(D.note, D.send, D.btn.stop, D.btn.cancel, D.btn.resume, D.btn.rerun, D.btn.remove, D.msg);
      D.wrap = mk("div", "in");
      D.wrap.append(hd, D.agents, D.now, D.stats, D.why, body, ft);
      dEl.append(D.wrap);
      document.body.append(dBack, dEl);
      dBack.addEventListener("mousedown", () => closeDetail());
      D.x.addEventListener("click", () => closeDetail());
      D.send.addEventListener("click", dSend);
      D.note.addEventListener("keydown", e => { if (e.key === "Enter") dSend(); });
      // typing must never reach the face's hotkeys (T, Space, F)
      dEl.addEventListener("keydown", e => { if (e.key !== "Escape") e.stopPropagation(); });
      addEventListener("keydown", e => {
        if (e.key === "Escape" && dOpen) { e.stopPropagation(); e.preventDefault(); closeDetail(); }
      }, true);
      D.tl.addEventListener("scroll", () => { dTlPin = D.tl.scrollHeight - D.tl.scrollTop - D.tl.clientHeight < 30; });
      D.log.addEventListener("scroll", () => { dLogPin = D.log.scrollHeight - D.log.scrollTop - D.log.clientHeight < 30; });
      (async function dLoop() { if (dOpen) await dPoll(); setTimeout(dLoop, 1000); })();
      setInterval(dTick, 1000);
      A._missionDetail = id => { const b = badges.get(id); if (b) openDetail(id, b); };
    }
    // the transform that puts the centred window exactly over the pill
    function pillXf(pill) {
      const p = pill && pill.isConnected ? pill.getBoundingClientRect() : null;
      const f = dEl.getBoundingClientRect();
      if (!p || !p.width || !f.width) return "translate(0,0) scale(.05)";
      return `translate(${p.left - f.left}px,${p.top - f.top}px) scale(${p.width / f.width},${p.height / f.height})`;
    }
    function openDetail(id, pill) {
      if (dBusy) return;
      if (dOpen && id === dId) return;
      if (id !== dId) {
        dId = id; dM = null; dLog = null; dSig = ""; dLogSig = "";
        D.tl.textContent = ""; D.log.textContent = ""; D.why.textContent = ""; D.msg.textContent = "";
        D.note.value = ""; dTlPin = dLogPin = true;
        const m = lastList.find(x => x.id === id);
        if (m) dPaint(m);
      }
      dPill = pill; dOpen = true;
      dBack.classList.add("on");
      dEl.classList.add("on");
      requestAnimationFrame(() => dBack.classList.add("vis"));
      dEl.animate([
        { transform: pillXf(pill), opacity: 0, borderRadius: "30px" },
        { opacity: .85, offset: .45 },
        { transform: "none", opacity: 1, borderRadius: "10px" }],
        { duration: 480, easing: "cubic-bezier(.2,.85,.25,1)" });
      D.wrap.animate([{ opacity: 0 }, { opacity: 0, offset: .4 }, { opacity: 1 }], { duration: 520 });
      for (const [bid, b] of badges) b.classList.toggle("sel", bid === id);
      dPoll();
    }
    function closeDetail() {
      if (!dOpen || dBusy) return;
      dOpen = false; dBusy = true;
      dBack.classList.remove("vis");
      const pill = badges.get(dId) || dPill;   // the pill may have moved or gone
      D.wrap.animate([{ opacity: 1 }, { opacity: 0, offset: .35 }, { opacity: 0 }], { duration: 380, fill: "forwards" });
      const an = dEl.animate([
        { transform: "none", opacity: 1, borderRadius: "10px" },
        { transform: pillXf(pill), opacity: 0, borderRadius: "30px" }],
        { duration: 400, easing: "cubic-bezier(.5,0,.75,.2)", fill: "forwards" });
      an.onfinish = () => {
        dEl.classList.remove("on"); dBack.classList.remove("on");
        dEl.getAnimations().forEach(a => a.cancel());
        D.wrap.getAnimations().forEach(a => a.cancel());
        dBusy = false;
        for (const [bid, b] of badges) b.classList.toggle("sel", open && bid === selId);
        if (pill && pill.isConnected) pill.animate([{ boxShadow: "0 0 22px rgba(61,220,132,.9)" }, { boxShadow: "none" }], { duration: 600 });
      };
    }
    async function dPoll() {
      const id = dId;
      try {
        const [m, lg] = await Promise.all([
          fetch("/mission?id=" + encodeURIComponent(id), { cache: "no-store" }).then(r => r.json()),
          fetch("/mission-log?id=" + encodeURIComponent(id) + "&n=150", { cache: "no-store" }).then(r => r.json()).catch(() => null)]);
        if (id !== dId || !dOpen) return;
        if (m && m.id === id) {
          const li = lastList.find(x => x.id === id);
          if (li && li.num) m.num = li.num;
          dLog = lg;
          dPaint(m);
        } else if (!dM) {
          D.title.textContent = "Mission " + id + " is gone (removed or cleaned up).";
        }
      } catch (e) { /* server restarting */ }
    }
    const DEAD = new Set(["failed", "stopped", "lost", "crashed", "hung", "cancelled"]);
    const KLAB = { thought: "THINK", say: "AGENT", tool: "TOOL", explain: "EXPLAIN", error: "ERROR", status: "STATUS", you: "YOU", start: "START", end: "END" };
    const hhmmss = t => t ? new Date(t * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "?";
    const ago = t => t ? fmt(Date.now() / 1000 - t) + " ago" : "?";
    function dPaint(m) {
      dM = m;
      const st = m.status || "?", ag = String(m.id || "").startsWith("ag");
      dEl.className = (dEl.classList.contains("on") ? "on " : "") + st;
      D.stat.textContent = st.toUpperCase();
      D.num.textContent = m.num ? "#" + m.num : "";
      D.title.textContent = m.title || m.task || "mission";
      D.title.title = m.task || "";
      // who is working: the main agent and every sub-agent seen in the events
      D.agents.textContent = "";
      D.agents.append(mk("span", "k", "AGENTS"));
      const evs = m.events || [];
      const subs = new Map();
      for (const ev of evs) if (ev.agent) subs.set(ev.agent, ev.t || 0);
      const main = mk("span", "chip main" + (st === "running" ? " live" : ""),
        (ag ? "COPILOT AGENT (CLI)" : "MAIN \u00B7 " + (m.model || "default model")) + " \u00B7 " + st);
      D.agents.append(main);
      const recent = Date.now() / 1000 - 90;
      for (const [a, t] of subs) {
        const c = mk("span", "chip sub" + (st === "running" && t > recent ? " live" : ""), "SUB \u00B7 " + String(a).slice(0, 18));
        c.title = "sub-agent " + a + ", last active " + hhmmss(t);
        D.agents.append(c);
      }
      if (m.self) D.agents.append(mk("span", "chip self", "SELF-EDIT"));
      const lv = m.live && m.live.text ? m.live.text : "";
      D.now.textContent = "";
      if (st === "running" && (lv || m.intent))
        D.now.append(mk("span", "k", "NOW"), document.createTextNode(lv || m.intent));
      else if (m.intent) D.now.append(mk("span", "k", "LAST INTENT"), document.createTextNode(m.intent));
      dTick();
      dWhy(m, st, ag);
      dTimeline(evs);
      dLogPaint(ag);
      // buttons by state
      const running = st === "running", queued = st === "queued", hung = st === "hung";
      D.btn.stop.style.display = running || hung ? "" : "none";
      D.btn.cancel.style.display = queued ? "" : "none";
      D.btn.resume.style.display = DEAD.has(st) && st !== "cancelled" ? "" : "none";
      D.btn.rerun.style.display = queued || running ? "none" : "";
      D.btn.remove.style.display = running ? "none" : "";
      const canTell = running && !ag;
      D.send.style.display = canTell ? "" : "none";
      D.note.style.display = canTell || D.btn.resume.style.display === "" ? "" : "none";
      D.note.placeholder = canTell ? "Tell this mission something (it steers the live agent)..."
        : "Optional note for RESUME (extra instructions)...";
    }
    function dTick() {
      const m = dM;
      if (!m || !dOpen) return;
      const now = srvNow(), st = m.status;
      D.stats.textContent = "";
      const add = (k, v, tip, cls) => { const s = mk("span", cls || "", k + " "); s.append(mk("b", "", v)); if (tip) s.title = tip; D.stats.append(s); return s; };
      const tm = mTime(m, now);
      const basis = m.eta_s ? "median of " + (m.eta_n || "?") + " finished missions (" + (m.eta_basis || "?") + ")" : "";
      if (st === "queued") add("QUEUED", ago(m.queued_at || m.started));
      else add(st === "running" || st === "hung" ? "ELAPSED" : "TOOK", dur(tm.el || 0));
      if (st === "queued") { if (m.eta_s) add("EST.", "~" + dur(m.eta_s), basis); }
      else if (st === "running" || st === "hung" || st === "lost") {
        if (!m.eta_s) add("ETA", "no history yet", "needs finished missions to estimate from");
        else if (tm.el <= m.eta_s) add("ETA", "~" + mins(m.eta_s - tm.el), basis + "; estimate " + dur(m.eta_s));
        else add("OVERDUE", "+" + mins(tm.el - m.eta_s), basis + "; estimate " + dur(m.eta_s), "t-" + tm.c);
      } else if (m.eta_s) add("EST.", dur(m.eta_s), basis);
      if (m.max_s) add("MAX", dur(m.max_s), "the mission's max_s budget", tm.el > m.max_s && st !== "done" ? "t-late" : "");
      add("TOOLS", String(m.tools || 0));
      add("EXPLAINS", String(m.explanations || 0));
      add("STARTED", hhmmss(m.started));
      if (m.finished) add("FINISHED", hhmmss(m.finished));
      add("LAST ACTIVITY", ago(m.updated));
      if (m.pid) add("PID", String(m.pid));
    }
    function dWhy(m, st, ag) {
      D.why.textContent = "";
      if (!DEAD.has(st)) { D.why.style.display = "none"; return; }
      D.why.style.display = "";
      const w = dLog && dLog.watchdog, lines = (dLog && dLog.lines) || [];
      const head = {
        hung: "HUNG \u2014 the process is alive but has done nothing for too long.",
        crashed: "CRASHED \u2014 the runner process is gone without a clean finish.",
        lost: "LOST \u2014 no heartbeat from its runner for over 45 seconds.",
        failed: "FAILED \u2014 the mission ended with an error.",
        stopped: "STOPPED \u2014 it was stopped before it finished.",
        cancelled: "CANCELLED \u2014 it never started."
      }[st];
      D.why.append(mk("div", "h", head));
      const facts = [];
      if (m.watch_reason) facts.push(["WATCHDOG", m.watch_reason]);
      if (w) {
        facts.push(["VERDICT", (w.state || "?").toUpperCase() + (w.reason && w.reason !== m.watch_reason ? " \u2014 " + w.reason : "")]);
        facts.push(["CHECKED", hhmmss(w.checked) + (w.since ? " \u00B7 since " + hhmmss(w.since) : "") +
          (w.pid_alive != null ? " \u00B7 process " + (w.pid_alive ? "ALIVE" : "DEAD") : "") +
          (w.last_activity ? " \u00B7 last activity " + ago(w.last_activity) : "")]);
      } else facts.push(["VERDICT", ag ? "no watchdog verdict (bridged Copilot agent; the watchdog watches runner missions)" : "no watchdog verdict yet (it checks every 3 minutes)"]);
      if (dLog) {
        if (dLog.exit) facts.push(["EXIT", dLog.exit + " \u2014 the runner ended its own way"]);
        else if (dLog.start) facts.push(["EXIT", "no \u201Crunner exit\u201D line after \u201C" + dLog.start + "\u201D: the process was killed or died hard"]);
        else if (!ag) facts.push(["EXIT", "no runner.log: the runner never started"]);
      }
      if (m.result) facts.push(["RESULT", String(m.result)]);
      const err = (m.events || []).filter(e => e.kind === "error").slice(-2);
      for (const e of err) facts.push(["ERROR " + hhmmss(e.t), e.text]);
      if (m.rerun_as) facts.push(["RERUN AS", m.rerun_as]);
      for (const [k, v] of facts) { const r = mk("div", "f"); r.append(mk("span", "k", k), document.createTextNode(v)); D.why.append(r); }
      const last = (m.events || []).slice(-5);
      if (last.length) {
        D.why.append(mk("div", "sh", "LAST EVENTS"));
        for (const e of last) D.why.append(mk("div", "le", hhmmss(e.t) + "  " + (KLAB[e.kind] || e.kind || "") + "  " + String(e.text || "").slice(0, 220)));
      }
      const tail = lines.filter(l => l.trim()).slice(-6);
      if (tail.length) {
        D.why.append(mk("div", "sh", "LAST LOG LINES"));
        D.why.append(mk("pre", "ll", tail.join("\n")));
      }
    }
    function dTimeline(evs) {
      const last = evs[evs.length - 1];
      const sig = evs.length + "|" + (last ? last.n + "|" + (last.status || "") + "|" + String(last.text || "").length + "|" + (last.result || "").length : "");
      if (sig === dSig) return;
      dSig = sig;
      D.tl.textContent = "";
      const shown = evs.slice(-300);
      D.tlHd.textContent = "EVENT TIMELINE \u00B7 " + evs.length + (evs.length > shown.length ? " (last 300)" : "");
      for (const ev of shown) {
        const r = mk("div", "ev " + (ev.kind || "") + (ev.status ? " " + ev.status : "") + (ev.n >= 100000 ? " wd" : ""));
        r.append(mk("span", "t", hhmmss(ev.t)), mk("span", "k", (ev.n >= 100000 ? "WATCHDOG" : KLAB[ev.kind] || ev.kind || "") + (ev.agent ? " \u00B7 SUB" : "")));
        const tx = mk("span", "x", String(ev.text || ""));
        if (ev.detail) tx.append(mk("span", "d", String(ev.detail)));
        if (ev.result) tx.append(mk("span", "r", "\u21B3 " + String(ev.result)));
        r.append(tx);
        D.tl.append(r);
      }
      if (dTlPin) D.tl.scrollTop = D.tl.scrollHeight;
    }
    function dLogPaint(ag) {
      const lines = (dLog && dLog.lines) || [];
      const sig = (dLog ? dLog.size : -1) + "|" + lines.length;
      if (sig === dLogSig) return;
      dLogSig = sig;
      D.logHd.textContent = "RUNNER LOG" + (dLog && dLog.size ? " \u00B7 " + (dLog.size / 1024).toFixed(1) + " KB \u00B7 last " + lines.length + " lines" : "");
      D.log.textContent = lines.length ? lines.join("\n")
        : ag ? "No runner log: this is a Copilot agent bridged from the CLI (tools/agent_bridge.py).\nIts progress is the event timeline."
        : "No runner.log yet.";
      if (dLogPin) D.log.scrollTop = D.log.scrollHeight;
    }
    async function dPost(path, body) {
      const r = await fetch(path, { method: "POST", cache: "no-store",
        headers: { "Content-Type": "application/json", "X-Chat-Key": A._chatKey || "" },
        body: JSON.stringify(body) });
      const j = await r.json().catch(() => ({}));
      return { ok: r.ok && j.ok !== false, j, status: r.status };
    }
    async function dSend() {
      const text = D.note.value.trim();
      if (!text || !dId || !dM || dM.status !== "running") return;
      D.send.disabled = true;
      try {
        const r = await dPost("/mission-say", { id: dId, text });
        D.msg.textContent = r.ok ? "Sent. The agent gets it within a second." : "Not delivered (HTTP " + r.status + ")";
        if (r.ok) D.note.value = "";
      } catch (e) { D.msg.textContent = "Not delivered (" + e.message + ")"; }
      D.send.disabled = false;
    }
    async function dAct(k) {
      const m = dM || {};
      const name = (m.num ? "#" + m.num + " " : "") + (m.title || "mission");
      const st = m.status;
      if (k === "stop" && !confirm("Stop " + name + " now?")) return;
      if (k === "rerun" && !confirm("Rerun " + name + " from the start with the same brief?\nIt is a new mission and spends credits." + (st === "hung" ? "\nThe hung run is stopped first." : ""))) return;
      if (k === "resume" && !confirm("Resume " + name + " where it stopped?\nA new mission continues from its activity and log. It spends credits.")) return;
      if (k === "remove" && !confirm("Remove " + name + " from the list?" + (st === "hung" ? "\nIt is hung but alive: it will be stopped." : ""))) return;
      Object.values(D.btn).forEach(b => { b.disabled = true; });
      D.msg.textContent = k.toUpperCase() + "...";
      try {
        const body = { id: dId };
        if (k === "resume" && D.note.value.trim()) body.note = D.note.value.trim();
        const r = await dPost("/mission-" + k, body);
        if (!r.ok) D.msg.textContent = k.toUpperCase() + " refused: " + (r.j.note || r.j.error || "HTTP " + r.status);
        else {
          D.msg.textContent = k === "rerun" || k === "resume"
            ? k.toUpperCase() + " started " + (r.j.new_id || "") + (r.j.note === "queued" ? " (queued)" : "")
            : k.toUpperCase() + " done.";
          if (k === "resume") D.note.value = "";
          if (k === "remove" || k === "cancel") {
            lastList = lastList.filter(x => x.id !== dId);
            setTimeout(closeDetail, 700);
            setTimeout(() => listUpdate(visible(lastList, lastNow)), 1200);
          }
          dPoll();
        }
      } catch (e) { D.msg.textContent = k.toUpperCase() + " failed: " + e.message; }
      Object.values(D.btn).forEach(b => { b.disabled = false; });
    }
    mdetailInit();
  }

  /* ------------------------------- tap to talk ------------------------------ */
  // Touch devices have no push-to-talk key, so the middle of the canvas is the
  // button: one tap opens the mic (green glow while live), another closes it.
  // It also closes itself after 5 s of silence, or after two utterances in a
  // row that the voice line could not turn into words (/feed shows no "you").
  function tapTalkInit() {
    const SILENCE_MS = 5000, END_MS = 1200, ECHO_WAIT_MS = 10000, MAX_MISSES = 2;
    let live = false, ctx = null, stream = null, src = null, proc = null;
    let chunks = [], speaking = false, lastVoice = 0, quietT = 0;
    let awaiting = false, misses = 0, floor = 0.01;
    const el = document.createElement("div");
    const size = "min(30vmin,220px)";
    el.style.cssText =
      `position:fixed;left:50%;top:50%;width:${size};height:${size};` +
      "transform:translate(-50%,-50%);border-radius:50%;z-index:40;cursor:pointer;" +
      "touch-action:manipulation;-webkit-tap-highlight-color:transparent;" +
      "transition:box-shadow .15s,border-color .3s;border:2px solid transparent";
    el.title = "tap to talk";
    document.body.appendChild(el);

    const paint = lvl => {
      el.style.borderColor = live ? "rgba(61,220,132,.9)" : "transparent";
      el.style.boxShadow = live
        ? `0 0 ${20 + 60 * (lvl || 0)}px rgba(61,220,132,${0.45 + 0.4 * (lvl || 0)})`
        : "none";
    };

    function wav16k(f32, from) {
      const r = from / 16000, n = Math.floor(f32.length / r), pcm = new Int16Array(n);
      for (let i = 0; i < n; i++) {
        const a = Math.floor(i * r), b = Math.max(a + 1, Math.min(f32.length, Math.floor((i + 1) * r)));
        let s = 0; for (let j = a; j < b; j++) s += f32[j];
        s = Math.max(-1, Math.min(1, s / (b - a)));
        pcm[i] = s < 0 ? s * 32768 : s * 32767;
      }
      const buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
      const w = (o, t) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
      w(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); w(8, "WAVEfmt ");
      v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
      v.setUint32(24, 16000, true); v.setUint32(28, 32000, true);
      v.setUint16(32, 2, true); v.setUint16(34, 16, true);
      w(36, "data"); v.setUint32(40, n * 2, true);
      new Int16Array(buf, 44).set(pcm);
      return buf;
    }

    // mute fully: the tracks stop, so iOS drops its recording indicator too
    function mute() {
      live = false; speaking = false; awaiting = false; chunks = [];
      clearInterval(quietT);
      try { proc.disconnect(); src.disconnect(); } catch (e) {}
      if (stream) stream.getTracks().forEach(t => t.stop());
      if (ctx) ctx.close().catch(() => {});
      ctx = stream = src = proc = null;
      paint(0);
    }

    async function feedHead() {
      try {
        const f = await (await fetch("/feed?session=&since=0", { cache: "no-store" })).json();
        return { session: f.session || "", id: Math.max(0, ...(f.items || []).map(i => i.id || 0)) };
      } catch (e) { return { session: "", id: 0 }; }
    }

    async function sendUtterance(samples, rate) {
      awaiting = true;
      const head = await feedHead();
      let r;
      try {
        r = await fetch("/remote/audio", { method: "POST",
          headers: { "Content-Type": "application/octet-stream" },
          body: wav16k(samples, rate) });
      } catch (e) { r = null; }
      if (!r || !r.ok) { awaiting = false; if (r && r.status === 401) location.href = "/login"; return; }
      const until = Date.now() + ECHO_WAIT_MS;
      let heard = false;
      while (live && Date.now() < until && !heard) {
        await new Promise(res => setTimeout(res, 700));
        try {
          const f = await (await fetch(
            `/feed?session=${encodeURIComponent(head.session)}&since=${head.id}`,
            { cache: "no-store" })).json();
          heard = (f.items || []).some(i => i.kind === "you" && i.id > head.id);
        } catch (e) {}
      }
      if (!live) return;
      awaiting = false;
      if (heard) { misses = 0; lastVoice = Date.now(); }
      else if (++misses >= MAX_MISSES) mute();
      else lastVoice = Date.now();   // one retry before giving up
    }

    async function start() {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return;
      ctx = new (window.AudioContext || window.webkitAudioContext)();
      await ctx.resume();
      stream = await navigator.mediaDevices.getUserMedia(
        { audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } });
      src = ctx.createMediaStreamSource(stream);
      proc = ctx.createScriptProcessor(4096, 1, 1);
      const rate = ctx.sampleRate;
      live = true; misses = 0; chunks = []; speaking = false; awaiting = false;
      lastVoice = Date.now(); floor = 0.01;
      proc.onaudioprocess = e => {
        if (!live) return;
        const d = new Float32Array(e.inputBuffer.getChannelData(0));
        let s = 0; for (let i = 0; i < d.length; i++) s += d[i] * d[i];
        const rms = Math.sqrt(s / d.length);
        const voiced = rms > Math.max(0.02, floor * 3);
        if (!voiced) floor = floor * 0.95 + rms * 0.05;
        paint(Math.min(1, rms * 8));
        if (awaiting) return;
        if (voiced) { speaking = true; lastVoice = Date.now(); }
        if (speaking) {
          chunks.push(d);
          if (!voiced && Date.now() - lastVoice > END_MS) {
            const n = chunks.reduce((a, c) => a + c.length, 0);
            const all = new Float32Array(n); let o = 0;
            for (const c of chunks) { all.set(c, o); o += c.length; }
            chunks = []; speaking = false;
            if (n > rate * 0.3) sendUtterance(all, rate);
          }
        }
      };
      src.connect(proc); proc.connect(ctx.destination);
      paint(0);
      quietT = setInterval(() => {
        if (live && !speaking && !awaiting && Date.now() - lastVoice > SILENCE_MS) mute();
      }, 250);
    }

    el.addEventListener("click", async () => {
      try { live ? mute() : await start(); }
      catch (e) { mute(); }
    });
  }

  /* ---------------------------------- init --------------------------------- */
  A.init = (opts = {}) => {
    // ?embed=1: the face is only a backdrop (phone page), so no mic, chat or sound
    const EMBED = Q.get("embed") === "1";
    if (!DEMO && !EMBED && (Q.get("tap") === "1" ||
        (matchMedia("(pointer:coarse)").matches && !matchMedia("(hover:hover)").matches)))
      tapTalkInit();
    A._mic = !!opts.mic && !EMBED;
    if (A._mic && !DEMO) micStart();
    if (opts.sound !== false && !EMBED) soundInit(); else A._sndWant = false;
    if (DEMO) {
      applyConfig({ name: Q.get("name") || "JARVIS" });
    } else {
      fetch("/config", { cache: "no-store" })
        .then(r => r.json()).then(cfg => {
          applyConfig(cfg);
          A._chatKey = cfg.chat_key || "";
          if (opts.chat !== false && (cfg.chat || EMBED)) {
            if (!EMBED) chatInit();
            presentInit();      // the phone page embeds the face and must show decks too
            missionInit();
            if (!EMBED) settingsInit();
          }
        })
        .catch(() => applyConfig({}));
    }
    return A;
  };

  A.tick = tick;

  /* ----------------------------- render helpers ---------------------------- */
  const U = {};
  U.dim = (c, f) => {
    f = Math.max(0, Math.min(1, f));
    return `rgb(${c[0] * f | 0},${c[1] * f | 0},${c[2] * f | 0})`;
  };
  U.rgba = (c, a) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;

  // How long until a usage window resets, in the shortest honest unit.
  U.relTime = (ep) => {
    const d = ep - Date.now() / 1000;
    if (!(d > 0)) return "";
    if (d < 3600) return Math.round(d / 60) + "m";
    if (d < 86400) return Math.round(d / 3600) + "h";
    return Math.round(d / 86400) + "d";
  };

  // The plan-usage windows, formatted ONCE for every face that draws them.
  // Lives here rather than in each face because four copies of one format
  // drift apart silently, and the first symptom is two faces disagreeing
  // about the same number.
  //
  // Returns [] when the voice line publishes no usage, so a face can call
  // it unconditionally and simply draw nothing when there is nothing to say.
  // A window that is KNOWN but has no percentage yet still returns a row:
  // hiding it entirely was the original bug, and a row that says "no number
  // yet" is information where a missing row is just confusing.
  U.usageRows = () => {
    const rl = A.rateLimits || {};
    const out = [];
    for (const [label, w] of [["5H", rl.five_hour], ["7D", rl.seven_day]]) {
      if (!w) continue;
      const known = w.utilization != null;
      const pct = known ? Math.round(w.utilization * 100) : null;
      const rel = w.resets_at ? U.relTime(w.resets_at) : "";
      out.push({
        label, pct, known,
        hot: known && pct >= 80,
        text: (known ? pct + "%" : "\u2014") + (rel ? "  " + rel : "")
      });
    }
    return out;
  };
  U.mix = (c1, c2, t) => [c1[0] + (c2[0] - c1[0]) * t | 0,
                          c1[1] + (c2[1] - c1[1]) * t | 0,
                          c1[2] + (c2[2] - c1[2]) * t | 0];
  // soft additive glow sprite (canvas), cached by the caller
  U.makeGlow = (rgb, size) => {
    const c = document.createElement("canvas");
    c.width = c.height = size;
    const g = c.getContext("2d");
    const grd = g.createRadialGradient(size / 2, size / 2, 0,
                                       size / 2, size / 2, size / 2);
    grd.addColorStop(0, `rgba(${rgb[0]},${rgb[1]},${rgb[2]},1)`);
    grd.addColorStop(.25, `rgba(${rgb[0]},${rgb[1]},${rgb[2]},.55)`);
    grd.addColorStop(1, "rgba(0,0,0,0)");
    g.fillStyle = grd;
    g.fillRect(0, 0, size, size);
    return c;
  };
  // the one-field bloom rule: draw everything luminous into one field
  // canvas, bloom the WHOLE field (two downscale taps), composite
  // additively — bloom applied per-element reads as pencil lines
  U.bloomBlit = (dst, field, w, h) => {
    if (!field._b4 || field._b4.width !== w >> 2) {
      field._b4 = document.createElement("canvas");
      field._b4.width = Math.max(1, w >> 2);
      field._b4.height = Math.max(1, h >> 2);
      field._b8 = document.createElement("canvas");
      field._b8.width = Math.max(1, w >> 3);
      field._b8.height = Math.max(1, h >> 3);
    }
    const g4 = field._b4.getContext("2d"), g8 = field._b8.getContext("2d");
    g4.clearRect(0, 0, field._b4.width, field._b4.height);
    g4.drawImage(field, 0, 0, field._b4.width, field._b4.height);
    g8.clearRect(0, 0, field._b8.width, field._b8.height);
    g8.drawImage(field, 0, 0, field._b8.width, field._b8.height);
    const prev = dst.globalCompositeOperation;
    dst.globalCompositeOperation = "lighter";
    dst.drawImage(field, 0, 0);
    dst.drawImage(field._b4, 0, 0, w, h);
    dst.drawImage(field._b8, 0, 0, w, h);
    dst.globalCompositeOperation = prev;
  };
  // text that resolves out of glyph noise, left to right
  U.Descrambler = class {
    constructor(text, perChar = 50, hold = null) {
      this.text = text; this.per = perChar; this.hold = hold;
      this.t = 0; this.done = false;
      this.chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789#$%&";
    }
    render(dt) {
      this.t += dt;
      const n = this.t / this.per | 0;
      let out = "";
      for (let i = 0; i < this.text.length; i++) {
        const ch = this.text[i];
        out += (i < n || ch === " ") ? ch
          : this.chars[Math.random() * this.chars.length | 0];
      }
      if (this.hold != null && this.t > this.per * this.text.length + this.hold)
        this.done = true;
      return out;
    }
  };
  A.util = U;

  return A;
})();
