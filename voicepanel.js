/* The voice panel: language switch and live voice tuning. Shared by the
   desktop face (the settings gear, via core.js) and the phone page.
   Talks to server.py: GET/POST /voice-settings, POST /voice-language,
   /voice-test and /restart. Values are checked server-side against the
   schema backtalk publishes, and backtalk re-reads them before every
   reply, so Save needs no restart; only the language does. */
"use strict";
(function () {
  const CSS = `
.jvp{font:13px/1.5 ui-monospace,Consolas,monospace;color:#c5dccf}
.jvp h4{margin:14px 0 6px;font-size:11px;letter-spacing:.3em;color:#3ddc84;font-weight:normal}
.jvp .seg{display:flex;gap:6px;flex-wrap:wrap}
.jvp button{background:none;border:1px solid #1c2f26;color:#9fb8ad;font:11px ui-monospace,Consolas,monospace;letter-spacing:.15em;
  padding:7px 12px;border-radius:4px;cursor:pointer;min-height:34px}
.jvp button:hover{color:#e8f0f2;border-color:#3ddc84}
.jvp button.on{color:#04100a;background:#3ddc84;border-color:#3ddc84}
.jvp button:disabled{opacity:.4;cursor:default}
.jvp .row{display:grid;grid-template-columns:130px 1fr 64px;gap:10px;align-items:center;padding:5px 0}
.jvp .row span.v{text-align:right;color:#eaf4f0}
.jvp input[type=range]{width:100%;accent-color:#3ddc84}
.jvp select{width:100%;background:#04100a;color:#e8f0f2;border:1px solid #1c2f26;border-radius:4px;padding:6px;font:12px ui-monospace,Consolas,monospace}
.jvp .note{font-size:11px;color:#7d8f87;margin:4px 0}
.jvp .msg{min-height:1.4em;font-size:11px;color:#7d8f87;margin-top:8px}
.jvp .msg.err{color:#ff5d6c}.jvp .msg.ok{color:#3ddc84}
@media (max-width:520px){.jvp .row{grid-template-columns:96px 1fr 54px}}`;

  const LANG_NAMES = { en: "ENGLISH", no: "NORSK", auto: "AUTO (BOTH)" };
  const SLIDERS = [
    ["speed", "Speed", v => v.toFixed(2) + "x"],
    ["pause_ms", "Sentence pause", v => Math.round(v) + " ms"],
    ["pitch_st", "Pitch", v => (v > 0 ? "+" : "") + v.toFixed(1) + " st"],
    ["expr", "Expressiveness", v => v.toFixed(2) + "x"],
  ];

  function mk(tag, cls, txt) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (txt !== undefined) e.textContent = txt;
    return e;
  }

  function mount(host, opts) {
    opts = opts || {};
    if (!document.getElementById("jvpcss")) {
      const st = mk("style"); st.id = "jvpcss"; st.textContent = CSS;
      document.head.appendChild(st);
    }
    const headers = () => Object.assign({ "Content-Type": "application/json" },
      opts.headers ? opts.headers() : {});
    const post = async (path, body) => {
      const r = await fetch(path, { method: "POST", cache: "no-store",
        headers: headers(), body: JSON.stringify(body) });
      let j = {};
      try { j = await r.json(); } catch (e) {}
      if (!r.ok) throw new Error(j.error || ("HTTP " + r.status));
      return j;
    };
    const root = mk("div", "jvp");
    host.textContent = "";
    host.appendChild(root);
    const msg = mk("div", "msg");
    const say = (t, cls) => { msg.textContent = t; msg.className = "msg " + (cls || ""); };

    let data = null, lang = "en", pick = "en", vals = {};

    function build() {
      root.textContent = "";
      const s = data.schema || {};
      const ok = s.languages || {};
      if (!s.ranges) {
        root.append(mk("div", "note", "The voice line has not published its voice settings yet. " +
          "Start Jarvis (with a voice line that has the voice panel) and reopen this."), msg);
        return;
      }
      // language switch
      root.appendChild(mk("h4", "", "VOICE LANGUAGE"));
      const seg = mk("div", "seg");
      for (const l of ["en", "no", "auto"]) {
        const b = mk("button", l === pick ? "on" : "", LANG_NAMES[l]);
        b.disabled = l !== "en" && !ok.no;
        b.onclick = () => { pick = l; build(); };
        seg.appendChild(b);
      }
      root.appendChild(seg);
      root.appendChild(mk("div", "note", "Now: " + LANG_NAMES[data.language || "en"] +
        (ok.no ? "" : " (Norwegian voice not installed)") +
        ". AUTO answers in the language you speak. Changing it restarts Jarvis."));
      const apply = mk("button", "", data.restart ? "APPLY & RESTART" : "SAVE (APPLIES AT NEXT RESTART)");
      apply.disabled = pick === (data.language || "en");
      apply.onclick = async () => {
        if (data.restart && !window.confirm("Switch the voice to " + LANG_NAMES[pick] + " and restart Jarvis now?")) return;
        apply.disabled = true;
        try {
          const j = await post("/voice-language", { language: pick, restart: !!data.restart });
          data.language = pick;
          say(j.restarting ? "Restarting Jarvis... back in about half a minute." : "Saved. Restart Jarvis to apply.", "ok");
          build();
        } catch (e) { say("Not switched: " + e.message, "err"); apply.disabled = false; }
      };
      root.appendChild(mk("div", "seg")).appendChild(apply);

      // tuning
      root.appendChild(mk("h4", "", "TUNE THE VOICE"));
      const tabs = mk("div", "seg");
      for (const l of ["en", "no"]) {
        if (!ok[l]) continue;
        const b = mk("button", l === lang ? "on" : "", LANG_NAMES[l]);
        b.onclick = () => { lang = l; loadVals(); build(); };
        tabs.appendChild(b);
      }
      root.appendChild(tabs);
      const voices = (s.voices || {})[lang] || [];
      const sel = (key, label, allowNone) => {
        const row = mk("div", "row");
        const el = mk("select");
        if (allowNone) el.appendChild(new Option("(none)", ""));
        for (const v of voices) el.appendChild(new Option(v, v));
        el.value = vals[key] || "";
        el.onchange = () => { vals[key] = el.value; build(); };
        row.append(mk("span", "", label), el, mk("span", "v", ""));
        root.appendChild(row);
      };
      sel("voice", "Voice", false);
      sel("blend_voice", "Blend with", true);
      const slider = (key, label, fmt, disabled) => {
        const [lo, hi, step] = s.ranges[key];
        const row = mk("div", "row");
        const el = mk("input"); el.type = "range"; el.min = lo; el.max = hi; el.step = step;
        el.value = vals[key]; el.disabled = !!disabled;
        const out = mk("span", "v", fmt(+vals[key]));
        el.oninput = () => { vals[key] = +el.value; out.textContent = fmt(+el.value); };
        row.append(mk("span", "", label), el, out);
        root.appendChild(row);
      };
      slider("blend", "Blend amount", v => Math.round(v * 100) + "%", !vals.blend_voice);
      for (const [k, label, fmt] of SLIDERS) slider(k, label, fmt);
      root.appendChild(mk("div", "note", "Expressiveness widens the pitch melody (above 1 = livelier, less robotic). " +
        "Save takes effect on the next reply, no restart."));
      const btns = mk("div", "seg");
      const test = mk("button", "", "TEST VOICE"), save = mk("button", "", "SAVE"), reset = mk("button", "", "RESET TO DEFAULT");
      test.onclick = async () => {
        try { await post("/voice-test", { lang, values: vals }); say("Speaking a sample...", "ok"); }
        catch (e) { say("Test failed: " + e.message, "err"); }
      };
      save.onclick = async () => {
        try { const j = await post("/voice-settings", { lang, values: vals }); data.saved = j.saved; say("Saved. The next reply uses it.", "ok"); }
        catch (e) { say("Not saved: " + e.message, "err"); }
      };
      reset.onclick = async () => {
        if (!window.confirm("Reset the " + LANG_NAMES[lang] + " voice to its defaults?")) return;
        try { const j = await post("/voice-settings", { reset: lang }); data.saved = j.saved; loadVals(); build(); say("Back to defaults.", "ok"); }
        catch (e) { say("Not reset: " + e.message, "err"); }
      };
      btns.append(test, save, reset);
      root.append(btns, msg);
    }

    function loadVals() {
      const s = data.schema || {};
      vals = Object.assign({}, (s.defaults || {})[lang] || {}, (data.saved || {})[lang] || {});
    }

    async function load() {
      say("Loading...");
      try {
        const r = await fetch("/voice-settings", { cache: "no-store" });
        data = await r.json();
        if (!r.ok || data.error) throw new Error(data.error || r.status);
        pick = data.language || "en";
        const ok = (data.schema && data.schema.languages) || {};
        lang = pick !== "en" && ok.no ? "no" : "en";
        loadVals();
        say("");
        build();
      } catch (e) { say("Could not load voice settings: " + e.message, "err"); root.appendChild(msg); }
    }
    load();
    return { reload: load };
  }

  window.JarvisVoicePanel = { mount };
})();
