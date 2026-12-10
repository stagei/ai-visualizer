// Presentations Library: every deck and overview page, to open, replay on the face, rename and tag.
(() => {
  "use strict";
  const J = window.JarvisApp, esc = J.esc;
  const $ = id => document.getElementById(id);
  const grid = $("grid");
  let items = [], total = 0, editing = null, pollT = 0, qT = 0;

  async function load() {
    clearTimeout(pollT);
    try {
      const r = await J.get("list", { q: $("q").value.trim(), tag: $("tag").value });
      items = r.items || [];
      total = r.total || 0;
      fillTags(r.tags || []);
      const c = r.counts || {};
      $("count").textContent = `${c.deck || 0} decks · ${c.page || 0} pages` + (c.missing ? ` · ${c.missing} missing` : "");
      if (!editing) render();
      if (r.thumbs_pending || items.some(e => e.busy)) pollT = setTimeout(load, 3000);
    } catch (e) {
      grid.innerHTML = `<div class="ja-empty">${esc(e.message)}</div>`;
    }
  }

  function fillTags(tags) {
    const sel = $("tag"), cur = sel.value;
    sel.replaceChildren(new Option("All tags", ""), ...tags.map(t => new Option(t, t)));
    sel.value = tags.includes(cur) ? cur : "";
  }

  function card(e) {
    const kind = $("kind").value;
    if (kind && e.kind !== kind) return "";
    const thumb = e.thumb
      ? `<img alt="" loading="lazy" src="/apps/decks/api/thumb?id=${esc(e.id)}&v=${esc(e.thumb_v || 0)}">` : "🎞";
    const sub = e.heading && e.heading !== e.title ? `<div class="sub ja-dim">${esc(e.heading)}</div>` : "";
    const meta = [e.date, e.slides ? `${e.slides} slides` : "",
      e.last_played ? "played " + J.when(e.last_played) : ""].filter(Boolean).join(" · ");
    const on = $("tag").value;
    const tags = (e.tags || []).map(t =>
      `<span class="ja-tag${t === on ? " on" : ""}" data-tag="${esc(t)}" role="button" tabindex="0">${esc(t)}</span>`).join("")
      + (e.missing ? `<span class="ja-tag bad">missing</span>` : "")
      + (e.busy ? `<span class="ja-tag warn">rebuilding</span>` : "")
      + (e.job_error ? `<span class="ja-tag bad" title="${esc(e.job_error)}">rebuild failed</span>` : "");
    const page = !!e.html && !e.missing, deck = !!e.deck && !e.missing;
    const dis = ok => ok ? "" : " disabled";
    let tail;
    if (editing && editing.id === e.id) {
      const val = editing.mode === "rename" ? e.title : (e.tags || []).join(", ");
      tail = `<div class="edit">
        <input class="ja-in" data-edit value="${esc(val)}" aria-label="${editing.mode === "rename" ? "New title" : "Tags, comma separated"}"
          placeholder="${editing.mode === "rename" ? "New title" : "tags, comma separated"}">
        <button class="ja-btn primary" data-act="save">Save</button><button class="ja-btn" data-act="cancel">Cancel</button></div>`;
    } else {
      tail = `<div class="acts">
        ${J.phone ? `<button class="ja-btn big" data-act="view"${dis(page)}>View</button>`
                  : `<button class="ja-btn big" data-act="open"${dis(page)}>Open</button>`}
        <button class="ja-btn big primary" data-act="play"${dis(deck)}>Play on face</button>
        <button class="ja-btn" data-act="rename"${dis(!e.missing)}>Rename</button>
        <button class="ja-btn" data-act="tags">Tags</button>
        <button class="ja-btn" data-act="rebuild"${dis(deck && !e.busy)}>Rebuild</button></div>`;
    }
    return `<article class="ja-card card${e.missing ? " gone" : ""}" data-id="${esc(e.id)}">
      <div class="thumb">${thumb}<span class="ja-tag">${esc(e.kind)}</span>
        <span class="ja-tag plays">${e.play_count || 0}× played</span></div>
      <h3 class="t">${esc(e.title)}</h3>${sub}<div class="meta ja-dim">${esc(meta)}</div>
      <div class="tags">${tags}</div>${tail}</article>`;
  }

  function render() {
    const html = items.map(card).join("");
    grid.innerHTML = html || `<div class="ja-empty">${total ? "Nothing matches." : "No presentations yet."}</div>`;
    const inp = grid.querySelector("[data-edit]");
    if (inp) { inp.focus(); inp.select(); }
  }

  async function act(name, body, okMsg) {
    try {
      const r = await J.post(name, body);
      if (okMsg) J.toast(typeof okMsg === "function" ? okMsg(r) : okMsg);
      return r;
    } catch (e) {
      J.toast(e.message, { bad: true });
      return null;
    }
  }

  async function save(e) {
    const v = grid.querySelector("[data-edit]").value;
    const mode = editing.mode;
    editing = null;
    if (mode === "rename") {
      const old = e.title;
      if (v.trim() && v.trim() !== old && await act("rename", { id: e.id, title: v })) {
        J.toast("Renamed", { undo: () => act("rename", { id: e.id, title: old }, "Name restored").then(load) });
      }
    } else {
      const old = e.tags || [];
      const tags = v.split(",").map(t => t.trim()).filter(Boolean);
      if (await act("tags", { id: e.id, tags })) {
        J.toast("Tags saved", { undo: () => act("tags", { id: e.id, tags: old }, "Tags restored").then(load) });
      }
    }
    load();
  }

  function arm(b, label) {
    b.classList.add("armed");
    b.textContent = "Tap to confirm";
    setTimeout(() => { if (b.isConnected) { b.classList.remove("armed"); b.textContent = label; } }, 4000);
  }

  grid.addEventListener("click", async ev => {
    const tag = ev.target.closest("[data-tag]");
    if (tag) { $("tag").value = $("tag").value === tag.dataset.tag ? "" : tag.dataset.tag; load(); return; }
    const b = ev.target.closest("button[data-act]");
    if (!b || b.disabled) return;
    const e = items.find(x => x.id === b.closest("[data-id]").dataset.id);
    if (!e) return;
    switch (b.dataset.act) {
      case "view":
        window.open(`/apps/decks/api/html?id=${encodeURIComponent(e.id)}`, "_blank", "noopener");
        break;
      case "open":
        try {
          await J.post("open", { id: e.id });
          J.toast("Opened in Chrome");
        } catch (err) {
          if (err.body && err.body.html) window.open(err.body.html, "_blank", "noopener");
          else J.toast(err.message, { bad: true });
        }
        break;
      case "play":
        if (!b.classList.contains("armed")) return arm(b, "Play on face");
        if (await act("play", { id: e.id }, `Playing ${e.title} on the face`)) load();
        break;
      case "rebuild":
        if (!b.classList.contains("armed")) return arm(b, "Rebuild");
        if (await act("rebuild", { id: e.id }, "Rebuilding the page…")) load();
        break;
      case "rename":
      case "tags":
        editing = { id: e.id, mode: b.dataset.act };
        render();
        break;
      case "save":
        save(e);
        break;
      case "cancel":
        editing = null;
        render();
        break;
    }
  });

  grid.addEventListener("keydown", ev => {
    if (ev.target.matches("[data-tag]") && (ev.key === "Enter" || ev.key === " ")) { ev.preventDefault(); ev.target.click(); }
    if (!ev.target.matches("[data-edit]")) return;
    if (ev.key === "Enter") grid.querySelector('[data-act="save"]').click();
    if (ev.key === "Escape") { editing = null; render(); }
  });

  $("q").addEventListener("input", () => { clearTimeout(qT); qT = setTimeout(load, 250); });
  $("tag").addEventListener("change", load);
  $("kind").addEventListener("change", render);
  addEventListener("message", ev => {
    if (ev.origin === location.origin && ev.data && ev.data.type === "jarvis:ctx" && !editing) render();
  });
  load();
})();
