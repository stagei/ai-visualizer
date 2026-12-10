// Missions Archive: search every mission Jarvis ever ran, open one for its
// result, plan, files, commits and full transcript, star it or relaunch it.
(() => {
  "use strict";
  const J = window.JarvisApp, esc = J.esc;
  const $ = id => document.getElementById(id);
  const FILTERS = [["", "All"], ["done", "Done"], ["failed", "Failed"], ["stopped", "Stopped"],
    ["running", "Running"], ["starred", "★ Starred"]];
  const TAG = { done: "ok", running: "ok", queued: "warn", stopped: "warn",
    failed: "bad", crashed: "bad", lost: "bad" };
  const S = { q: "", status: "", rows: [], total: 0, seq: 0, mission: null, detail: null, scroll: 0 };

  const dur = s => s == null ? "" : s < 60 ? Math.round(s) + " s"
    : s < 3600 ? Math.round(s / 60) + " min" : (s / 3600).toFixed(1) + " h";
  const clock = t => t ? new Date(t * 1000).toLocaleTimeString("en-GB", { timeZone: "Europe/Oslo" }) : "";
  // search snippets mark hits with \x01 ... \x02; escape first, then mark
  const hl = s => esc(s).replace(/\x01/g, "<mark>").replace(/\x02/g, "</mark>");
  const tag = m => `<span class="ja-tag ${m.stale ? "warn" : TAG[m.status] || ""}">${
    esc(m.stale ? m.status + " · stale" : m.status)}</span>`;
  const starBtn = m => `<button class="star${m.star ? " on" : ""}" data-star="${esc(m.id)}"
    aria-pressed="${!!m.star}" aria-label="${m.star ? "Unstar" : "Star"} mission">${m.star ? "★" : "☆"}</button>`;

  // ---- list ----------------------------------------------------------------
  function renderFilters() {
    $("filters").innerHTML = FILTERS.map(([v, l]) =>
      `<button class="ja-btn${S.status === v ? " on" : ""}" data-f="${v}" aria-pressed="${S.status === v}">${l}</button>`).join("");
  }

  function row(m) {
    const sub = [J.when(m.started), dur(m.duration), m.tools ? m.tools + " tools" : "",
      m.num ? "#" + m.num : "", m.self ? "self-edit" : "", m.app ? "app " + m.app : ""].filter(Boolean);
    return `<li class="click" tabindex="0" data-id="${esc(m.id)}">${starBtn(m)}
      <div class="item"><div class="ja-row"><span class="t ja-grow">${esc(m.title)}</span>${tag(m)}</div>
      <div class="s ja-dim">${sub.map(esc).join(" · ")}</div>
      ${m.snip ? `<div class="snip">${hl(m.snip)}</div>` : ""}</div></li>`;
  }

  function renderList() {
    $("list").innerHTML = S.rows.length ? S.rows.map(row).join("")
      : `<li class="ja-empty">${S.q || S.status ? "No missions match." : "No missions indexed yet."}</li>`;
    $("more").hidden = S.rows.length >= S.total;
  }

  async function load(append) {
    const seq = ++S.seq;
    let r;
    try {
      r = await J.get("search", { q: S.q, status: S.status, limit: 40, offset: append ? S.rows.length : 0 });
    } catch (e) {
      if (seq === S.seq) $("list").innerHTML = `<li class="ja-empty">Search failed: ${esc(e.message)}</li>`;
      return;
    }
    if (seq !== S.seq) return;
    S.rows = append ? S.rows.concat(r.rows) : r.rows;
    S.total = r.total;
    renderList();
    $("sum").textContent = (S.q || S.status ? `${r.total} of ${r.indexed}` : `${r.indexed} missions`)
      + (r.indexing ? " · indexing…" : "") + (r.fts ? "" : " · basic search");
    if (r.indexing && !append) setTimeout(() => { if (seq === S.seq) load(false); }, 2000);
  }

  let typing = 0;
  $("q").addEventListener("input", () => {
    clearTimeout(typing);
    typing = setTimeout(() => { S.q = $("q").value.trim(); load(false); }, 250);
  });
  $("filters").addEventListener("click", e => {
    const b = e.target.closest("[data-f]");
    if (!b) return;
    S.status = b.dataset.f;
    renderFilters();
    load(false);
  });
  $("more").addEventListener("click", () => load(true));
  $("list").addEventListener("click", e => {
    const s = e.target.closest("[data-star]");
    if (s) { e.stopPropagation(); toggleStar(s.dataset.star); return; }
    const li = e.target.closest("li[data-id]");
    if (li) location.hash = "m=" + li.dataset.id;
  });
  $("list").addEventListener("keydown", e => {
    const li = e.target.closest("li[data-id]");
    if (li && e.target === li && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); location.hash = "m=" + li.dataset.id; }
  });

  async function toggleStar(id) {
    const m = S.rows.find(r => r.id === id) || (S.detail && S.detail.meta.id === id ? S.detail.meta : null);
    const on = !(m && m.star);
    try {
      await J.post("star", { id, on });
    } catch (e) { J.toast("Star failed: " + e.message, { bad: true }); return; }
    for (const r of S.rows) if (r.id === id) r.star = on;
    if (S.detail && S.detail.meta.id === id) { S.detail.meta.star = on; renderDetailHead(); }
    if (!S.mission) renderList();
  }

  // ---- detail --------------------------------------------------------------
  function vscodeUrl(p) {
    return "vscode://file/" + encodeURI(p.replace(/\\/g, "/")).replace(/#/g, "%23").replace(/\?/g, "%3F");
  }

  function fileItem(t) {
    const op = t.op === "write" ? '<span class="ja-tag ok">edit</span>'
      : t.op === "touched" ? '<span class="ja-tag">touched</span>' : '<span class="ja-tag">read</span>';
    return `<li><a href="#" data-path="${esc(t.path)}">${op}<span>${esc(t.path)}</span></a></li>`;
  }

  function ev(e) {
    const head = [clock(e.t), e.kind, e.agent, e.final ? "final" : "", e.watch ? "watchdog" : ""].filter(Boolean);
    let body;
    if (e.kind === "tool") {
      const st = e.status === "ok" ? "ok" : e.status === "failed" ? "bad" : "";
      const first = String(e.detail || e.text || "").split("\n")[0];
      const short = first.length > 220 ? first.slice(0, 219) + "…" : first;
      const full = [e.detail && e.detail !== short ? e.detail : "", e.args ? "args " + e.args : "",
        e.result ? "→ " + e.result : ""].filter(Boolean);
      body = `<div class="x"><span class="ja-tag ${st}">${esc(e.status || "…")}</span> <b>${esc(e.tool || "tool")}</b> ${esc(short)}</div>`
        + (full.length ? `<details><summary>details</summary><pre>${esc(full.join("\n\n"))}</pre></details>` : "");
    } else {
      body = `<div class="x">${esc(e.text)}</div>`;
    }
    return `<div class="ev ${esc(e.kind)}"><div class="h">${head.map(esc).join(" · ")}</div>${body}</div>`;
  }

  function renderDetailHead() {
    const m = S.detail.meta;
    const b = $("dstar");
    if (b) { b.textContent = m.star ? "★ Starred" : "☆ Star"; b.setAttribute("aria-pressed", String(!!m.star)); }
  }

  function renderDetail() {
    const r = S.detail, m = r.meta;
    const meta = [m.id, m.model, J.when(m.started), dur(m.duration), m.tools ? m.tools + " tools" : "",
      m.num ? "#" + m.num : "", m.self ? "self-edit" : "", m.app ? "app " + m.app : "",
      m.rerun_as ? "rerun as " + m.rerun_as : "", ...(m.flags || [])].filter(Boolean);
    const writes = r.touched.filter(t => t.op !== "read"), reads = r.touched.filter(t => t.op === "read");
    const files = !r.touched.length ? '<div class="ja-dim">None recorded.</div>'
      : `<ul class="ja-list files">${writes.map(fileItem).join("")}</ul>`
        + (reads.length ? `<details${writes.length ? "" : " open"}><summary>${reads.length} file${reads.length > 1 ? "s" : ""} read</summary>
           <ul class="ja-list files">${reads.map(fileItem).join("")}</ul></details>` : "");
    const commits = r.commits.length ? `<h2>Commits</h2><ul class="ja-list">${r.commits.map(c =>
      `<li><span class="ja-mono">${esc(c.repo)} ${esc(String(c.hash).slice(0, 10))}</span> ${esc(c.subject)}</li>`).join("")}</ul>` : "";
    const why = m.watch_reason || (m.status === "running" ? m.intent : "");
    $("detail").innerHTML = `
      <div class="ja-row actions">
        <button class="ja-btn" id="back">‹ Back</button><span class="ja-grow"></span>
        <button class="ja-btn" id="dstar" aria-pressed="false"></button>
        <button class="ja-btn primary" id="relaunch">Relaunch</button>
      </div>
      <h1>${esc(m.title)}</h1>
      <div class="ja-row meta">${tag(m)}${meta.map(x => `<span class="ja-tag">${esc(x)}</span>`).join("")}</div>
      ${why ? `<div class="ja-card ja-mono">${esc(why)}</div>` : ""}
      <h2>Result</h2>
      <div class="ja-card ja-mono box">${r.result ? esc(r.result) : '<span class="ja-dim">No result recorded.</span>'}</div>
      <h2>Plan</h2>
      ${r.plan ? `<details><summary>Brief and plan (${r.plan.length} chars)</summary><div class="ja-card ja-mono box">${esc(r.plan)}</div></details>`
        : '<div class="ja-dim">No brief recorded.</div>'}
      <h2>Files touched (${r.touched.length})</h2>${files}
      ${commits}
      <h2>Transcript <span class="ja-dim">${r.events.total} events · ${esc(r.events.source)}</span></h2>
      <div id="tx">${r.events.items.map(ev).join("") || '<div class="ja-dim">No events.</div>'}</div>
      <button class="ja-btn more" id="txmore"${r.events.more ? "" : " hidden"}>Load more</button>`;
    renderDetailHead();
  }

  async function openMission(id) {
    if (!S.mission) S.scroll = scrollY;
    S.mission = id;
    S.detail = null;
    $("home").hidden = true;
    const D = $("detail");
    D.hidden = false;
    D.innerHTML = '<button class="ja-btn" id="back">‹ Back</button><div class="ja-empty">Loading…</div>';
    scrollTo(0, 0);
    let r;
    try {
      r = await J.get("mission", { id });
    } catch (e) {
      if (S.mission === id) D.innerHTML = `<button class="ja-btn" id="back">‹ Back</button><div class="ja-empty">${esc(e.message)}</div>`;
      return;
    }
    if (S.mission !== id) return;
    S.detail = r;
    renderDetail();
  }

  async function moreEvents() {
    const r = S.detail, id = r.meta.id, b = $("txmore");
    b.disabled = true;
    try {
      const p = await J.get("mission", { id, after: r.events.next });
      if (S.mission !== id) return;
      r.events = Object.assign(r.events, p.events, { items: r.events.items.concat(p.events.items) });
      $("tx").insertAdjacentHTML("beforeend", p.events.items.map(ev).join(""));
      b.hidden = !p.events.more;
    } catch (e) { J.toast("Could not load more: " + e.message, { bad: true }); }
    b.disabled = false;
  }

  let armed = 0;
  async function relaunch(b) {
    const m = S.detail.meta;
    if (!armed) {
      b.textContent = m.running ? "Still running. Relaunch anyway?" : "Tap again to relaunch";
      b.classList.replace("primary", "danger");
      armed = setTimeout(() => { armed = 0; b.textContent = "Relaunch"; b.classList.replace("danger", "primary"); }, 5000);
      return;
    }
    clearTimeout(armed);
    armed = 0;
    b.disabled = true;
    b.textContent = "Launching…";
    try {
      const r = await J.post("relaunch", { id: m.id });
      J.toast(`Relaunched as mission ${r.id}${r.queued ? ", queued" : ""}.`);
      b.textContent = r.queued ? "Queued" : "Launched";
    } catch (e) {
      J.toast("Relaunch failed: " + e.message, { bad: true });
      b.disabled = false;
      b.textContent = "Relaunch";
      b.classList.replace("danger", "primary");
    }
  }

  $("detail").addEventListener("click", e => {
    const t = e.target.closest("button, a[data-path]");
    if (!t) return;
    if (t.id === "back") { location.hash = ""; return; }
    if (t.id === "dstar") { toggleStar(S.detail.meta.id); return; }
    if (t.id === "relaunch") { relaunch(t); return; }
    if (t.id === "txmore") { moreEvents(); return; }
    if (t.dataset.path) {
      e.preventDefault();
      const p = t.dataset.path;
      if (J.phone) {
        (navigator.clipboard ? navigator.clipboard.writeText(p) : Promise.reject())
          .then(() => J.toast("Path copied."), () => J.toast(p));
      } else {
        J.open(vscodeUrl(p)).catch(err => J.toast("Could not open: " + err.message, { bad: true }));
      }
    }
  });

  function showHome() {
    S.mission = null;
    S.detail = null;
    clearTimeout(armed);
    armed = 0;
    $("detail").hidden = true;
    $("detail").innerHTML = "";
    $("home").hidden = false;
    renderList();
    scrollTo(0, S.scroll);
  }

  function route() {
    const m = location.hash.match(/^#m=([A-Za-z0-9_-]{1,40})$/);
    if (m) openMission(m[1]); else showHome();
  }
  addEventListener("hashchange", route);
  addEventListener("keydown", e => { if (e.key === "Escape" && S.mission) location.hash = ""; });

  async function badge() {
    try { J.badge((await J.get("stats")).stale); } catch (e) { /* the list shows errors */ }
  }

  renderFilters();
  load(false);
  badge();
  setInterval(badge, 60000);
  if (location.hash) route();
})();
