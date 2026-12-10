// Jarvis Command Deck: the apps menu shared by the face (core.js), the phone
// page (remote/index.html) and the pop-out page (popout.html).
//
//   JarvisApps.init({mode: "face" | "phone", button})  wire the grid icon
//   JarvisApps.open(appId?) / close() / toggle()
//   JarvisApps.mount(appId, el, {popout})              an app's page in el
//
// Everything is namespaced #jdeck. On the face it sits at z-index 60: over
// the mission pills (56), under the settings modal (70). The app list comes
// from GET /apps (apps/<id>/manifest.json); see apps/README.md.
(() => {
  "use strict";
  if (window.JarvisApps) return;

  const CSS = `
#jdeck{position:fixed;z-index:60;display:flex;flex-direction:column;width:min(780px,calc(100vw - 24px));
max-height:calc(100vh - 40px);background:rgba(3,12,8,.97);border:1px solid #3ddc84;border-radius:10px;
box-shadow:0 0 40px rgba(61,220,132,.25),0 20px 60px #000a;color:#c5dccf;font:12px/1.45 'SF Mono',Menlo,Consolas,monospace;
transform-origin:top left;transform:scale(.06);opacity:0;pointer-events:none;
transition:transform .28s cubic-bezier(.2,.9,.25,1.1),opacity .2s}
#jdeck.on{transform:none;opacity:1;pointer-events:auto}
#jdeck.sheet{left:8px!important;right:8px;width:auto;border-radius:16px;transform-origin:top right}
#jdeck.phone{z-index:6}
#jdeck.pinned{width:min(440px,calc(100vw - 24px))}
#jdeck *{box-sizing:border-box}
#jdeck button{font-family:inherit}
#jdeck .ah{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid rgba(61,220,132,.2)}
#jdeck .crumb{letter-spacing:.25em;color:#eaf4f0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:40%}
#jdeck .ah input{flex:1;min-width:0;min-height:34px;background:#04100a;border:1px solid #1c2f26;color:#eaf4f0;border-radius:17px;
padding:6px 12px;font-size:12px;font-family:inherit;outline:none}
#jdeck .ah input:focus{border-color:#3ddc84}
#jdeck .ah .sp{flex:1}
#jdeck .hb{background:none;border:1px solid #1c2f26;color:#9fb8ad;font-size:10px;letter-spacing:.12em;padding:0 10px;min-height:34px;
min-width:34px;border-radius:4px;cursor:pointer;white-space:nowrap}
#jdeck .hb:hover,#jdeck .hb:focus-visible{color:#eaf4f0;border-color:#3ddc84;outline:none}
#jdeck .hb.on{color:#e7c368;border-color:#8a7536}
#jdeck .ab{overflow:auto;padding:10px 12px 14px;flex:1;min-height:0}
#jdeck .grp{font-size:9px;letter-spacing:.3em;color:#7d8f87;margin:12px 2px 6px;text-transform:uppercase}
#jdeck .grp:first-child{margin-top:2px}
#jdeck .tiles{display:grid;grid-template-columns:repeat(auto-fill,minmax(122px,1fr));gap:8px}
#jdeck.sheet .tiles{grid-template-columns:repeat(3,1fr)}
#jdeck .tile{position:relative;border:1px solid #1c2f26;background:#06150d;border-radius:8px;padding:10px 8px 8px;cursor:pointer;
text-align:left;color:#eaf4f0;min-height:84px;opacity:0;transform:translate(-10px,-10px);
transition:opacity .25s,transform .25s,border-color .2s,box-shadow .2s}
#jdeck.on .tile{opacity:1;transform:none}
#jdeck .tile:hover,#jdeck .tile:focus-visible{border-color:#3ddc84;box-shadow:0 0 14px rgba(61,220,132,.2);outline:none}
#jdeck .mg{width:32px;height:32px;border-radius:7px;display:flex;align-items:center;justify-content:center;font-size:18px;
background:#3ddc84;color:#02100a}
#jdeck .nm{font-weight:600;font-size:11.5px;margin-top:6px;line-height:1.2;font-family:"Segoe UI",system-ui,sans-serif}
#jdeck .ds{font-size:9.5px;color:#7d8f87;line-height:1.25;margin-top:2px;display:-webkit-box;-webkit-line-clamp:2;
-webkit-box-orient:vertical;overflow:hidden}
#jdeck .dot{position:absolute;left:36px;top:8px;width:9px;height:9px;border-radius:50%;border:1px solid #02100a;background:#3ddc84}
#jdeck .dot.warn{background:#e7c368}#jdeck .dot.off{background:#6b7c84}
#jdeck .bdg,.jdeck-bdg{position:absolute;right:5px;top:5px;min-width:17px;height:17px;padding:0 4px;border-radius:9px;background:#ff5d6c;
color:#fff;font:700 10px/17px system-ui,sans-serif;text-align:center;display:none}
#jdeck .bdg.on,.jdeck-bdg.on{display:block}
.jdeck-bdg{top:-5px;right:-5px;pointer-events:none}
#jdeck .star{position:absolute;right:2px;bottom:2px;min-width:30px;min-height:30px;display:flex;align-items:center;
justify-content:center;font-size:14px;color:#4f6b62;cursor:pointer;opacity:0;transition:opacity .15s}
#jdeck .tile:hover .star,#jdeck .tile:focus-visible .star,#jdeck .star.on{opacity:1}
#jdeck .star.on{color:#e7c368}
#jdeck .tile .ds{padding-right:20px}
@media (hover:none){#jdeck .star{opacity:1}}
#jdeck .quick{display:flex;gap:6px;flex-wrap:wrap}
#jdeck .chipb{border:1px solid #1d5c3b;background:#06150d;color:#3ddc84;border-radius:16px;padding:0 12px;min-height:34px;
font:11px "Segoe UI",system-ui,sans-serif;cursor:pointer}
#jdeck .chipb:hover,#jdeck .chipb:focus-visible{border-color:#3ddc84;background:#0a2416;outline:none}
#jdeck .chipb.on{color:#e7c368;border-color:#8a7536}
#jdeck .chipb.danger{color:#ff9aa4;border-color:#5c2a2a}
#jdeck .chipb:disabled{opacity:.5;cursor:default}
#jdeck .av{display:flex;flex-direction:column;gap:10px;height:100%}
#jdeck .desc{color:#b9cfc4}
#jdeck .frame{flex:1;min-height:340px;border:1px solid #13241b;border-radius:6px;background:rgba(0,0,0,.25);overflow:hidden}
#jdeck .frame iframe{width:100%;height:100%;min-height:340px;border:0;display:block;background:transparent}
#jdeck .mchat{border:1px solid #1c2f26;border-radius:8px;background:#020a06}
#jdeck .mchat .lbl{font-size:9px;letter-spacing:.2em;color:#7d8f87;padding:6px 8px 0;display:flex;gap:8px;align-items:center}
#jdeck .mchat .hist{max-height:160px;overflow:auto;padding:6px 8px;font:12px/1.4 "Segoe UI",system-ui,sans-serif}
#jdeck .mchat .m{margin:3px 0;padding:4px 8px;border-radius:6px;background:#06150d;border-left:3px solid #3ddc84;white-space:pre-wrap}
#jdeck .mchat .m.you{border-color:#e7c368;background:#14130a}
#jdeck .mchat .m.err{border-color:#ff5d6c}
#jdeck .mchat .row{display:flex;gap:6px;padding:6px;border-top:1px solid #13241b}
#jdeck .mchat input{flex:1;min-width:0;min-height:34px;background:transparent;border:0;outline:0;color:#eaf4f0;
font:13px "Segoe UI",system-ui,sans-serif}
#jdeck .empty{padding:20px 6px;color:#7d8f87;letter-spacing:.1em}
#jdeck .toast{position:absolute;left:50%;bottom:10px;transform:translateX(-50%);display:none;gap:8px;align-items:center;max-width:94%;
padding:7px 12px;background:#03140b;border:1px solid #3ddc84;border-radius:4px;color:#eaf4f0;box-shadow:0 0 18px rgba(61,220,132,.25)}
#jdeck .toast.on{display:flex}#jdeck .toast.bad{border-color:#ff5d6c}
@media (max-width:640px){#jdeck .tiles{grid-template-columns:repeat(3,1fr)}#jdeck .hb.pin{display:none}}
`;
  const LS = { fav: "jdeck.fav", recent: "jdeck.recent", collapse: "jdeck.collapse", pin: "jdeck.pin", sig: "jdeck.sig" };
  const ls = {
    get: (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v ?? d; } catch (e) { return d; } },
    set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { } },
  };
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };
  let keyP = null;
  const chatKey = () => keyP || (keyP = fetch("/config", { cache: "no-store" })
    .then(r => r.json()).then(c => c.chat_key || "").catch(() => ""));
  async function post(url, body) {
    const go = async () => fetch(url, { method: "POST", cache: "no-store",
      headers: { "Content-Type": "application/json", "X-Chat-Key": await chatKey() }, body: JSON.stringify(body || {}) });
    let r = await go();
    if (r.status === 403) { keyP = null; r = await go(); }
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(data.error || "HTTP " + r.status), { status: r.status, body: data });
    return data;
  }

  const S = { mode: "face", button: null, root: null, apps: [], loaded: 0, view: null, query: "",
              badges: {}, prefs: {}, chatNext: 0, chatTimer: 0, pinned: false };

  function css() {
    if (document.getElementById("jdeck-css")) return;
    const st = el("style");
    st.id = "jdeck-css";
    st.textContent = CSS;
    document.head.appendChild(st);
  }

  async function loadApps(force) {
    if (!force && S.apps.length && Date.now() - S.loaded < 60000) return S.apps;
    try {
      const d = await (await fetch("/apps", { cache: "no-store" })).json();
      S.apps = d.apps || [];
      S.loaded = Date.now();
      for (const a of S.apps) if (!(a.id in S.badges)) S.badges[a.id] = a.badge | 0;
    } catch (e) { if (!S.apps.length) throw e; }
    paintButtonBadge();
    return S.apps;
  }

  function paintButtonBadge() {
    if (!S.button) return;
    let b = S.button.querySelector(".jdeck-bdg");
    if (!b) {
      b = el("span", "jdeck-bdg");
      if (getComputedStyle(S.button).position === "static") S.button.style.position = "relative";
      S.button.appendChild(b);
    }
    const n = Object.values(S.badges).reduce((s, v) => s + (v | 0), 0);
    b.textContent = n > 99 ? "99+" : String(n);
    b.classList.toggle("on", n > 0);
  }

  function build() {
    css();
    const root = el("div");
    root.id = "jdeck";
    root.setAttribute("role", "dialog");
    root.setAttribute("aria-label", "Apps");
    if (S.mode === "phone") root.classList.add("phone", "sheet");
    const ah = el("div", "ah");
    const back = el("button", "hb", "\u25C2");
    back.title = "Back"; back.setAttribute("aria-label", "Back");
    const crumb = el("span", "crumb", "APPS");
    const search = el("input");
    search.placeholder = "Search, or \u201Copen inbox\u201D";
    search.setAttribute("aria-label", "Search apps");
    const sp = el("span", "sp");
    const pop = el("button", "hb", "\u29C9 POP OUT");
    const pin = el("button", "hb pin", "PIN");
    const x = el("button", "hb", "\u2715");
    x.title = "Close"; x.setAttribute("aria-label", "Close");
    ah.append(back, crumb, search, sp, pop, pin, x);
    const ab = el("div", "ab");
    const toast = el("div", "toast");
    root.append(ah, ab, toast);
    document.body.appendChild(root);
    Object.assign(S, { root, ab, crumb, search, back, pop, pin, sp, toastEl: toast });
    back.onclick = () => backOut();
    x.onclick = () => close();
    pop.onclick = () => S.view && popOut(S.view);
    pin.onclick = () => setPinned(!S.pinned);
    search.oninput = () => { S.query = search.value; paintGrid(); };
    search.onkeydown = e => {
      if (e.key === "Enter") {
        const hit = match(search.value)[0];
        if (hit) openApp(hit.id);
      }
    };
    document.addEventListener("pointerdown", e => {
      if (!root.classList.contains("on") || S.pinned) return;
      if (root.contains(e.target) || (S.button && S.button.contains(e.target))) return;
      close();
    }, true);
    addEventListener("resize", () => root.classList.contains("on") && place());
    addEventListener("message", onMessage);
  }

  function place() {
    const r = S.root;
    const portrait = innerWidth / innerHeight <= 1;
    if (S.mode === "phone" || portrait) {
      r.classList.add("sheet");
      const bar = S.button && S.button.getBoundingClientRect();
      const top = bar ? Math.round(bar.bottom + 8) : 60;
      r.style.top = top + "px";
      r.style.left = "8px";
      r.style.maxHeight = `calc(100vh - ${top + 16}px)`;
      return;
    }
    r.classList.remove("sheet");
    const b = S.button ? S.button.getBoundingClientRect() : { left: 12, bottom: 44 };
    const left = Math.max(8, Math.min(Math.round(b.left), innerWidth - 300));
    const top = Math.round(b.bottom + 8);
    r.style.left = left + "px";
    r.style.top = top + "px";
    r.style.right = "";
    r.style.width = `min(${S.pinned ? 440 : 780}px, ${innerWidth - left - 12}px)`;
    r.style.maxHeight = `calc(100vh - ${top + 16}px)`;
  }

  function toast(msg, bad) {
    const t = S.toastEl;
    t.textContent = msg;
    t.classList.toggle("bad", !!bad);
    t.classList.add("on");
    clearTimeout(S.toastTimer);
    S.toastTimer = setTimeout(() => t.classList.remove("on"), 3500);
  }

  // ---- search ------------------------------------------------------------
  function match(q) {
    q = (q || "").toLowerCase().trim().replace(/^(open|show|start|launch|go to)\s+(the\s+|my\s+)?/, "");
    if (!q) return S.apps.slice();
    const words = q.split(/\s+/);
    return S.apps.map(a => {
      const hay = [a.name, a.id, a.description, a.group, ...(a.keywords || [])].join(" ").toLowerCase();
      let score = 0;
      for (const w of words) {
        if (!hay.includes(w)) return null;
        score += a.name.toLowerCase().startsWith(w) || a.id === w ? 3 : 1;
      }
      return { a, score };
    }).filter(Boolean).sort((x, y) => y.score - x.score).map(x => x.a);
  }

  // ---- grid --------------------------------------------------------------
  function tile(a, i) {
    const t = el("button", "tile");
    t.style.transitionDelay = Math.min(i, 12) * 18 + "ms";
    t.title = a.state && a.state !== "ok" && a.note ? `${a.description}\n${a.note}` : a.description || a.name;
    const mg = el("span", "mg", a.icon || "\u25A6");
    if (a.color) mg.style.background = a.color;
    const dot = el("span", "dot " + (a.state || "ok"));
    const bdg = el("span", "bdg");
    const n = S.badges[a.id] | 0;
    bdg.textContent = n > 99 ? "99+" : String(n);
    bdg.classList.toggle("on", n > 0);
    const fav = ls.get(LS.fav, []);
    const star = el("span", "star" + (fav.includes(a.id) ? " on" : ""), "\u2605");
    star.setAttribute("role", "button");
    star.setAttribute("aria-label", "Favorite");
    star.onclick = e => {
      e.stopPropagation();
      const f = ls.get(LS.fav, []);
      ls.set(LS.fav, f.includes(a.id) ? f.filter(x => x !== a.id) : [...f, a.id]);
      paintGrid();
    };
    t.append(mg, dot, bdg, el("div", "nm", a.name), el("div", "ds", a.description || ""), star);
    t.onclick = () => openApp(a.id);
    return t;
  }

  function quickRow() {
    const row = el("div", "quick");
    const items = [["mute_thinking", "Thinking sound", v => !v], ["silent", "Silent", v => v],
                   ["mute_missions", "Mission voice", v => !v]];
    for (const [key, label, isOn] of items) {
      const b = el("button", "chipb", label);
      const paint = () => {
        const on = isOn(!!S.prefs[key]);
        b.classList.toggle("on", on);
        b.textContent = `${label}: ${on ? "ON" : "OFF"}`;
      };
      paint();
      b.onclick = async () => {
        const old = !!S.prefs[key];
        S.prefs[key] = !old; paint();
        try { await post("/prefs", { [key]: S.prefs[key] }); }
        catch (e) { S.prefs[key] = old; paint(); toast("Setting not saved", true); }
      };
      row.appendChild(b);
    }
    return row;
  }

  async function loadPrefs() {
    try { S.prefs = await (await fetch("/prefs", { cache: "no-store" })).json(); } catch (e) { }
  }

  function paintGrid() {
    if (S.view) return;
    const ab = S.ab;
    const q = S.query.trim();
    const frag = [];
    if (!S.apps.length) {
      frag.push(el("div", "empty", S.loadErr ? "Could not load the app list." : "No apps installed yet."));
    } else if (q) {
      const hits = match(q);
      frag.push(el("div", "grp", hits.length ? `${hits.length} match${hits.length > 1 ? "es" : ""}` : "No app matches"));
      const g = el("div", "tiles");
      hits.forEach((a, i) => g.appendChild(tile(a, i)));
      frag.push(g);
    } else {
      const byId = Object.fromEntries(S.apps.map(a => [a.id, a]));
      const fav = ls.get(LS.fav, []).map(id => byId[id]).filter(Boolean);
      const rec = ls.get(LS.recent, []).map(id => byId[id]).filter(a => a && !fav.includes(a)).slice(0, 4);
      frag.push(el("div", "grp", "Jarvis quick"), quickRow());
      let i = 0;
      const section = (name, list) => {
        if (!list.length) return;
        frag.push(el("div", "grp", name));
        const g = el("div", "tiles");
        list.forEach(a => g.appendChild(tile(a, i++)));
        frag.push(g);
      };
      section("Favorites", fav);
      section("Recent", rec);
      const groups = {};
      for (const a of S.apps) (groups[a.group || "Apps"] = groups[a.group || "Apps"] || []).push(a);
      for (const g of Object.keys(groups).sort()) section(g, groups[g]);
    }
    ab.replaceChildren(...frag);
    header();
  }

  function header() {
    const inApp = !!S.view;
    S.back.style.display = inApp ? "" : "none";
    S.search.style.display = inApp ? "none" : "";
    S.sp.style.display = inApp ? "" : "none";
    S.pop.style.display = inApp && S.view.popout !== false ? "" : "none";
    S.pin.style.display = inApp && S.mode === "face" ? "" : "none";
    S.pin.classList.toggle("on", S.pinned);
    S.crumb.textContent = inApp ? `APPS \u203A ${S.view.name.toUpperCase()}` : "APPS";
  }

  // ---- app view ----------------------------------------------------------
  function openApp(id, opt = {}) {
    const a = S.apps.find(x => x.id === id);
    if (!a) return false;
    S.view = a;
    ls.set(LS.recent, [id, ...ls.get(LS.recent, []).filter(x => x !== id)].slice(0, 8));
    const av = el("div", "av");
    if (a.description) av.appendChild(el("div", "desc", a.description));
    if (a.chips && a.chips.length) {
      const row = el("div", "quick");
      for (const c of a.chips) {
        const b = el("button", "chipb" + (c.danger ? " danger" : ""), c.label);
        b.onclick = () => runChip(a, c, b);
        row.appendChild(b);
      }
      av.appendChild(row);
    }
    const fr = el("div", "frame");
    mountFrame(a, fr, { popout: false });
    av.appendChild(fr);
    if (a.chat) av.appendChild(miniChat(a));
    S.ab.replaceChildren(av);
    header();
    if (!S.root.classList.contains("on")) show();
    if (opt.pin) setPinned(true);
    return true;
  }

  async function runChip(a, c, b) {
    if ((c.confirm || c.danger) && !confirm(`${a.name}: ${c.label}?`)) return;
    b.disabled = true;
    try {
      const r = await post("/apps/chip", { app: a.id, chip: c.id });
      toast(r.message || r.summary || `${c.label}: done`);
      if (ls.get(LS.collapse, false) && !S.pinned) setTimeout(close, 1200);
    } catch (e) {
      toast(`${c.label}: ${e.message}`, true);
    } finally { b.disabled = false; }
  }

  function mountFrame(a, host, opt) {
    const f = el("iframe");
    f.title = a.name;
    f.src = a.entry + (a.entry.includes("?") ? "&" : "?") + (opt.popout ? "popout=1" : "embed=1");
    f.setAttribute("allow", "clipboard-write; autoplay");
    f.addEventListener("load", () => {
      try { f.contentWindow.postMessage({ type: "jarvis:ctx", popout: !!opt.popout, phone: S.mode === "phone" }, location.origin); }
      catch (e) { }
    });
    host.replaceChildren(f);
    return f;
  }

  function onMessage(e) {
    if (e.origin !== location.origin || !e.data || e.data.type !== "jarvis:badge") return;
    const id = String(e.data.app || "");
    if (!S.apps.some(a => a.id === id)) return;
    S.badges[id] = Math.max(0, e.data.count | 0);
    paintButtonBadge();
  }

  function miniChat(a) {
    const box = el("div", "mchat");
    const lbl = el("div", "lbl", `${a.name.toUpperCase()} CHAT \u00B7 its own session`);
    const reset = el("button", "hb", "RESET");
    reset.style.marginLeft = "auto";
    lbl.appendChild(reset);
    const hist = el("div", "hist");
    const row = el("div", "row");
    const inp = el("input");
    inp.placeholder = `Ask ${a.name}\u2026`;
    inp.setAttribute("aria-label", `Ask ${a.name}`);
    const send = el("button", "hb", "SEND");
    row.append(inp, send);
    box.append(lbl, hist, row);
    S.chatNext = 0;
    const add = it => {
      const m = el("div", "m" + (it.role === "you" ? " you" : it.role === "error" ? " err" : ""), it.text || "");
      hist.appendChild(m);
      hist.scrollTop = hist.scrollHeight;
    };
    const poll = async () => {
      clearTimeout(S.chatTimer);
      if (S.view !== a) return;
      try {
        const d = await (await fetch(`/apps/chat?app=${encodeURIComponent(a.id)}&since=${S.chatNext}`, { cache: "no-store" })).json();
        (d.items || []).forEach(add);
        S.chatNext = d.next || S.chatNext;
        send.disabled = !!d.busy;
        lbl.firstChild.textContent = `${a.name.toUpperCase()} CHAT \u00B7 ${d.busy ? "thinking\u2026" : "its own session"}`;
        if (d.busy) S.chatTimer = setTimeout(poll, 1500);
      } catch (e) { S.chatTimer = setTimeout(poll, 4000); }
    };
    const go = async (text, isReset) => {
      try {
        await post("/apps/chat", isReset ? { app: a.id, reset: true, text: "" } : { app: a.id, text });
        if (isReset) { hist.replaceChildren(); S.chatNext = 0; }
        poll();
      } catch (e) { toast(e.status === 409 ? "Still answering the last one" : `Chat: ${e.message}`, true); }
    };
    send.onclick = () => { const t = inp.value.trim(); if (t) { inp.value = ""; go(t); } };
    inp.onkeydown = e => { if (e.key === "Enter") send.click(); };
    reset.onclick = () => confirm(`Start a fresh ${a.name} chat?`) && go("", true);
    poll();
    return box;
  }

  function popOut(a) {
    const url = "/popout.html?app=" + encodeURIComponent(a.id);
    if (S.mode === "phone") window.open(url, "_blank");
    else window.open(url, "jarvis-app-" + a.id, "popup,width=1100,height=760");
  }

  // ---- open / close ------------------------------------------------------
  function setPinned(on) {
    S.pinned = !!on && S.mode === "face";
    S.root.classList.toggle("pinned", S.pinned);
    ls.set(LS.pin, S.pinned && S.view ? S.view.id : null);
    header();
    place();
  }

  function backOut() {
    if (S.view) {
      clearTimeout(S.chatTimer);
      S.view = null;
      if (S.pinned) setPinned(false);
      paintGrid();
      S.search.focus();
    } else close();
  }

  function show() {
    place();
    S.root.classList.add("on");
  }

  async function open(id) {
    if (!S.root) build();
    show();
    if (!S.view) S.ab.replaceChildren(el("div", "empty", "Loading apps\u2026"));
    await Promise.all([loadPrefs(), loadApps(true).then(() => { S.loadErr = false; }, () => { S.loadErr = true; })]);
    if (id && openApp(id)) return;
    if (!S.view) paintGrid();
    if (!id && S.mode === "face" && !S.view) S.search.focus({ preventScroll: true });
  }

  function close() {
    if (!S.root) return;
    clearTimeout(S.chatTimer);
    S.root.classList.remove("on");
    if (S.pinned) setPinned(false);
    S.view = null;
    S.query = "";
    S.search.value = "";
  }

  const isOpen = () => !!(S.root && S.root.classList.contains("on"));
  const toggle = () => (isOpen() ? close() : open());

  // ---- keyboard and voice (face only) -----------------------------------
  function typing(t) {
    return t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
  }
  function keys() {
    document.addEventListener("keydown", e => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === "Escape" && isOpen()) { e.preventDefault(); backOut(); return; }
      if (typing(e.target) || document.querySelector("#avsettings.on")) return;
      if (e.key === "a" || e.key === "A") { e.preventDefault(); toggle(); }
      else if (e.key === "/") { e.preventDefault(); open().then(() => S.search.focus()); }
    });
  }

  async function watchVoice() {
    // the voice line writes .voice_apps/open.json ("open the inbox", the
    // morning plan); each signal is acted on once per device
    try {
      const s = await (await fetch("/apps/signal", { cache: "no-store" })).json();
      const last = ls.get(LS.sig, 0);
      if (s && s.t > last) {
        ls.set(LS.sig, s.t);
        if (Date.now() / 1000 - s.t < 120) {
          if (s.close) close();
          else if (!s.app) { if (S.view) backOut(); open(); }
          else open(s.app).then(() => s.pin && setPinned(true));
        }
      }
    } catch (e) { }
    setTimeout(watchVoice, 2000);
  }

  function init(opt = {}) {
    S.mode = opt.mode === "phone" ? "phone" : "face";
    S.button = opt.button || null;
    if (S.button) {
      S.button.addEventListener("click", e => { e.preventDefault(); e.stopPropagation(); toggle(); });
      S.button.setAttribute("aria-haspopup", "dialog");
    }
    build();
    loadApps(true).catch(() => { });
    setInterval(() => loadApps(true).catch(() => { }), 60000);
    if (S.mode === "face") {
      keys();
      // only one face tab reacts to a voice signal: a fresh tab skips old ones
      ls.set(LS.sig, Math.max(ls.get(LS.sig, 0), Date.now() / 1000 - 5));
      watchVoice();
      const pinned = ls.get(LS.pin, null);
      if (pinned) open(pinned).then(() => setPinned(true));
    }
  }

  // popout.html: the same entry the deck uses, with the host context
  function mount(id, host, opt = {}) {
    return loadApps(true).then(apps => {
      const a = apps.find(x => x.id === id);
      if (!a) throw new Error("unknown app");
      host.classList.add("jdeck-host");
      mountFrame(a, host, { popout: opt.popout !== false });
    });
  }

  window.JarvisApps = { init, open, close, toggle, mount, isOpen,
    setCollapse: on => ls.set(LS.collapse, !!on) };
})();
