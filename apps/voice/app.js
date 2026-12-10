// Voice Studio: tune the live Kokoro voice by ear. Previews render on the
// server (Kokoro, local) and play here, on whatever device opened the page.
(() => {
  "use strict";
  const $ = id => document.getElementById(id);
  const J = JarvisApp;
  const S = { t: null, voices: [], presets: [], rating: 0, busy: false };

  const fmt = {
    speed: v => (+v).toFixed(2) + "×",
    pause: v => (+v).toFixed(2) + " s",
    pitch: v => ((+v) > 0 ? "+" : "") + (+v).toFixed(1) + " st",
    expr: v => (+v).toFixed(2) + "×",
    blend: v => Math.round(+v * 100) + "%",
  };
  for (const k of Object.keys(fmt)) $(k).addEventListener("input", () => { show(k); checkVoice(); });
  $("voice").addEventListener("change", checkVoice);

  function show(k) { $(k + "V").textContent = fmt[k]($(k).value); }
  function sliders() {
    return { voice: $("voice").value, speed: +$("speed").value, pause: +$("pause").value };
  }
  function applied() {
    const c = S.t.current;
    return { voice: c.voice, speed: +c.speed, pause: (+c.pause_ms || 0) / 1000 };
  }
  const same = (a, b) => a.voice === b.voice && Math.abs(a.speed - b.speed) < 0.005 && Math.abs(a.pause - b.pause) < 0.005;
  const status = (msg, bad) => { $("stat").textContent = msg; $("stat").style.color = bad ? "var(--ja-red)" : ""; };

  function setSliders(v) {
    if (v.voice && ![...$("voice").options].some(o => o.value === v.voice)) addOption(v.voice);
    if (v.voice) $("voice").value = v.voice;
    $("speed").value = v.speed;
    $("pause").value = v.pause;
    for (const k of ["speed", "pause"]) show(k);
    checkVoice();
  }
  function addOption(id) {
    const o = document.createElement("option");
    o.value = id; o.textContent = id;
    $("voice").appendChild(o);
  }

  function fillVoices() {
    const sel = $("voice");
    sel.replaceChildren();
    const groups = {};
    for (const v of S.voices) (groups[v.language] ||= []).push(v);
    for (const [lang, list] of Object.entries(groups)) {
      const g = document.createElement("optgroup");
      g.label = lang;
      for (const v of list) {
        const o = document.createElement("option");
        o.value = v.id;
        o.textContent = `${v.id} · ${v.gender}` + (v.live ? "" : v.installed ? " · preview only" : " · not downloaded");
        g.appendChild(o);
      }
      sel.appendChild(g);
    }
  }

  function checkVoice() {
    const v = S.voices.find(x => x.id === $("voice").value);
    const live = !v || v.live || (S.t && v.id === S.t.config.voice);
    const why = $("voiceWhy");
    why.hidden = live;
    if (!live) {
      why.textContent = !v.installed
        ? "Not downloaded yet: TEST fetches it once. It can only go live if it matches the loaded accent."
        : `Preview only: the live voice line runs the ${S.accentName} pipeline; switching accent needs a config change and restart.`;
    }
    $("apply").disabled = !live || S.busy || (S.t && same(sliders(), applied()));
  }

  function header() {
    const c = applied();
    $("live").className = "ja-tag " + (S.t.exists ? "ok" : "");
    $("live").textContent = S.t.exists ? "TUNED" : "CONFIG";
    $("cur").textContent = `live: ${c.voice} · ${fmt.speed(c.speed)} · pause ${fmt.pause(c.pause)}`;
    const w = [];
    if (S.t.elevenlabs) w.push("ElevenLabs is the live voice: this tuning only shapes the Kokoro fallback.");
    if (S.t.language !== "en") w.push(`voice_language is "${S.t.language}": the live code only tunes English.`);
    $("warn").hidden = !w.length;
    $("warn").textContent = w.join(" ");
    $("lastTest").hidden = !S.t.last_test;
  }

  async function load(keepSliders) {
    const [t, v, p] = await Promise.all([J.get("tuning"), J.get("voices"), J.get("presets")]);
    S.t = t; S.voices = v.voices; S.accentName = v.accent_name; S.presets = p.presets;
    const keep = keepSliders && $("voice").value ? sliders() : null;
    fillVoices();
    setSliders(keep || applied());
    const c = t.current;
    $("pitch").value = c.pitch_st; $("expr").value = c.expr; $("blend").value = c.blend;
    for (const k of ["pitch", "expr", "blend"]) show(k);
    $("branchWhy").textContent = "Pitch, expressiveness, blend and language: " + t.branch_note +
      ". Their values stay in the tuning file untouched.";
    if (!$("text").value) $("text").value = t.samples[0];
    if (!$("samples").childElementCount) {
      t.samples.forEach((s, i) => {
        const b = document.createElement("button");
        b.className = "ja-btn sm"; b.textContent = `Sample ${i + 1}`; b.title = s;
        b.addEventListener("click", () => { $("text").value = s; });
        $("samples").appendChild(b);
      });
    }
    header();
    renderPresets();
  }

  // ---- render and play ----
  // A short silent WAV played inside the tap keeps phones from blocking the
  // real play() that comes after the render finishes.
  const SILENT = (() => {
    const n = 2400, b = new ArrayBuffer(44 + n * 2), d = new DataView(b);
    const w = (o, s) => [...s].forEach((c, i) => d.setUint8(o + i, c.charCodeAt(0)));
    w(0, "RIFF"); d.setUint32(4, 36 + n * 2, true); w(8, "WAVEfmt "); d.setUint32(16, 16, true);
    d.setUint16(20, 1, true); d.setUint16(22, 1, true); d.setUint32(24, 24000, true);
    d.setUint32(28, 48000, true); d.setUint16(32, 2, true); d.setUint16(34, 16, true);
    w(36, "data"); d.setUint32(40, n * 2, true);
    return URL.createObjectURL(new Blob([b], { type: "audio/wav" }));
  })();
  function unlock() {
    const p = $("player");
    p.src = SILENT;
    p.play().catch(() => {});
  }

  async function render(v, label) {
    const r = await J.post("render", { text: $("text").value, voice: v.voice, speed: v.speed, pause: v.pause });
    const t0 = Date.now();
    for (;;) {
      await new Promise(ok => setTimeout(ok, 900));
      const s = await J.get("preview_status", { id: r.id });
      if (s.state === "done") return `/apps/voice/api/preview?id=${encodeURIComponent(r.id)}`;
      if (s.state === "error") throw new Error(s.error || "render failed");
      status(`${label}: ${s.state === "queued" ? "waiting for Kokoro" : "rendering"}… ${Math.round((Date.now() - t0) / 1000)} s`);
      if (Date.now() - t0 > 240000) throw new Error("render timed out");
    }
  }
  function play(url, label) {
    const p = $("player");
    return new Promise(done => {
      p.onended = p.onerror = () => done();
      p.src = url;
      status(`▶ ${label}`);
      p.play().catch(() => { status(`${label} ready: tap ▶ to play`); done(); });
    });
  }
  async function run(fn) {
    if (S.busy) return;
    S.busy = true;
    for (const b of ["test", "ab", "apply"]) $(b).disabled = true;
    try { await fn(); }
    catch (e) { status(e.message, true); J.toast(e.message, { bad: true }); }
    finally { S.busy = false; $("test").disabled = $("ab").disabled = false; checkVoice(); }
  }

  $("test").addEventListener("click", () => { unlock(); run(async () => {
    const url = await render(sliders(), "Test");
    await play(url, "Test");
  }); });

  $("ab").addEventListener("click", () => { unlock(); run(async () => {
    const a = applied(), b = sliders();
    if (same(a, b)) { status("Sliders match the applied tuning: nothing to compare. Move a slider first."); return; }
    const [ua, ub] = await Promise.all([render(a, "A (applied)"), render(b, "B (sliders)")]);
    await play(ua, `A: applied · ${a.voice} ${fmt.speed(a.speed)} pause ${fmt.pause(a.pause)}`);
    await new Promise(ok => setTimeout(ok, 500));
    await play(ub, `B: sliders · ${b.voice} ${fmt.speed(b.speed)} pause ${fmt.pause(b.pause)}`);
  }); });

  $("apply").addEventListener("click", () => run(async () => {
    const v = sliders();
    if (!confirm(`Apply ${v.voice}, speed ${fmt.speed(v.speed)}, pause ${fmt.pause(v.pause)} to Jarvis's live voice?\n` +
      "It takes effect from the next sentence he speaks.")) return;
    await J.post("apply", v);
    await load(true);
    status("Applied to the live voice.");
    J.toast("Voice tuning applied", { undo: () => J.post("undo").then(() => load(false)).then(() => J.toast("Undone"))
      .catch(e => J.toast(e.message, { bad: true })) });
  }));

  $("playLast").addEventListener("click", async () => {
    const id = S.t.last_test;
    try {
      const s = await J.get("preview_status", { id });
      if (s.state !== "done") { status(`Latest test is ${s.state}${s.error ? ": " + s.error : ""}`); return; }
      play(`/apps/voice/api/preview?id=${encodeURIComponent(id)}`, "Latest test");
    } catch (e) { status(e.message, true); }
  });

  // ---- presets ----
  function stars(n, onPick, label) {
    const wrap = document.createElement("span");
    wrap.className = "vs-stars";
    for (let i = 1; i <= 5; i++) {
      const b = document.createElement("button");
      b.textContent = "★"; b.className = i <= n ? "on" : "";
      b.setAttribute("aria-label", `${label}: ${i} of 5`);
      b.addEventListener("click", e => { e.stopPropagation(); onPick(i === n ? 0 : i); });
      wrap.appendChild(b);
    }
    return wrap;
  }
  function drawNewStars() {
    $("pstars").replaceWith(Object.assign(stars(S.rating, r => { S.rating = r; drawNewStars(); }, "Rating"), { id: "pstars" }));
  }
  function renderPresets() {
    const ul = $("plist");
    const items = [...S.presets].sort((a, b) => (b.rating || 0) - (a.rating || 0) || (b.saved || 0) - (a.saved || 0));
    if (!items.length) {
      ul.innerHTML = '<li class="ja-empty">No presets yet. Find a sound you like, name it, save it.</li>';
      return;
    }
    ul.replaceChildren(...items.map(p => {
      const s = p.settings || {};
      const li = document.createElement("li");
      li.className = "vs-pre";
      li.innerHTML = `<div class="ja-grow"><div class="vs-name">${J.esc(p.name)}</div>
        <div class="vs-meta ja-dim">${J.esc(s.voice)} · ${fmt.speed(s.speed ?? 1)} · pause ${fmt.pause((s.pause_ms || 0) / 1000)}${p.saved ? " · " + J.esc(J.when(p.saved)) : ""}</div></div>`;
      li.appendChild(stars(p.rating || 0, r => J.post("rate", { name: p.name, rating: r })
        .then(x => { S.presets = x.presets; renderPresets(); }).catch(e => J.toast(e.message, { bad: true })), p.name));
      const load_ = document.createElement("button");
      load_.className = "ja-btn sm primary"; load_.textContent = "Load";
      load_.addEventListener("click", () => {
        setSliders({ voice: s.voice, speed: s.speed ?? 1, pause: (s.pause_ms || 0) / 1000 });
        $("pname").value = p.name; S.rating = p.rating || 0; drawNewStars();
        status(`Loaded "${p.name}". TEST to hear it, APPLY to make it live.`);
      });
      const del = document.createElement("button");
      del.className = "ja-btn sm danger"; del.textContent = "Delete";
      del.addEventListener("click", () => {
        if (!confirm(`Delete preset "${p.name}"?`)) return;
        J.post("delete_preset", { name: p.name }).then(x => { S.presets = x.presets; renderPresets(); })
          .catch(e => J.toast(e.message, { bad: true }));
      });
      li.append(load_, del);
      return li;
    }));
  }
  $("psave").addEventListener("click", async () => {
    const name = $("pname").value.trim();
    if (!name) { $("pname").focus(); J.toast("Name the preset first", { bad: true }); return; }
    const v = sliders();
    const c = S.t.current;
    try {
      const r = await J.post("save_preset", { name, rating: S.rating, settings: {
        voice: v.voice, speed: v.speed, pause_ms: Math.round(v.pause * 1000),
        pitch_st: c.pitch_st, expr: c.expr, blend: c.blend, blend_voice: c.blend_voice } });
      S.presets = r.presets; renderPresets();
      J.toast(`Saved "${name}"`);
    } catch (e) { J.toast(e.message, { bad: true }); }
  });

  document.addEventListener("visibilitychange", () => { if (!document.hidden && !S.busy) load(true).catch(() => {}); });
  drawNewStars();
  load(false).catch(e => { status("Could not load: " + e.message, true); $("live").textContent = "OFFLINE"; $("live").className = "ja-tag bad"; });
})();
