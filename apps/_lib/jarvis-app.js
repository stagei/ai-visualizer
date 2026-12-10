// Shared helper for Jarvis apps (served at /apps/_lib/jarvis-app.js).
// The same page runs embedded in the Command Deck (face or phone) and popped
// out; JarvisApp hides the differences:
//   JarvisApp.get(action, params)   GET  /apps/<id>/api/<action>?params
//   JarvisApp.post(action, body)    POST /apps/<id>/api/<action> (chat key added)
//   JarvisApp.badge(n)              count on the app's tile
//   JarvisApp.toast(msg, {undo, bad, ms})
//   JarvisApp.open(url)             PC: new Chrome window (Default profile);
//                                   phone: the phone's browser
// Errors from get/post throw an Error with .status and .body.
(() => {
  "use strict";
  const m = location.pathname.match(/^\/apps\/([a-z][a-z0-9-]{1,30})\//);
  const id = m ? m[1] : "";
  const embedded = window.parent !== window;
  const local = /^(127\.0\.0\.1|localhost)$/.test(location.hostname);
  let keyP = null;
  const chatKey = () => keyP || (keyP = fetch("/config", { cache: "no-store" })
    .then(r => r.json()).then(c => c.chat_key || "").catch(() => ""));

  async function req(method, url, data) {
    let r;
    if (method === "GET") {
      const qs = data && Object.keys(data).length ? "?" + new URLSearchParams(data) : "";
      r = await fetch(url + qs, { cache: "no-store" });
    } else {
      r = await fetch(url, { method: "POST", cache: "no-store",
        headers: { "Content-Type": "application/json", "X-Chat-Key": await chatKey() },
        body: JSON.stringify(data || {}) });
      if (r.status === 403) {   // the face restarted and minted a new key
        keyP = null;
        r = await fetch(url, { method: "POST", cache: "no-store",
          headers: { "Content-Type": "application/json", "X-Chat-Key": await chatKey() },
          body: JSON.stringify(data || {}) });
      }
    }
    const ct = r.headers.get("Content-Type") || "";
    const body = ct.includes("json") ? await r.json().catch(() => ({})) : await r.text();
    if (r.status === 401 && body && body.error === "login") location.href = "/login";
    if (!r.ok) {
      const e = new Error((body && body.error) || ("HTTP " + r.status));
      e.status = r.status; e.body = body;
      throw e;
    }
    return body;
  }

  let toastEl = null, toastTimer = 0;
  function toast(msg, opt = {}) {
    if (!toastEl) {
      toastEl = document.createElement("div");
      toastEl.id = "ja-toast";
      toastEl.setAttribute("role", "status");
      document.body.appendChild(toastEl);
    }
    clearTimeout(toastTimer);
    const span = document.createElement("span");
    span.textContent = msg;
    const parts = [span];
    if (opt.undo) {
      const b = document.createElement("button");
      b.className = "ja-btn sm primary";
      b.textContent = "UNDO";
      b.addEventListener("click", () => { toastEl.classList.remove("on"); opt.undo(); });
      parts.push(b);
    }
    toastEl.replaceChildren(...parts);
    toastEl.classList.toggle("bad", !!opt.bad);
    toastEl.classList.add("on");
    toastTimer = setTimeout(() => toastEl.classList.remove("on"), opt.ms || (opt.undo ? 8000 : 3500));
  }

  function badge(count) {
    if (embedded) parent.postMessage({ type: "jarvis:badge", app: id, count: count | 0 }, location.origin);
  }

  async function open(url) {
    if (!/^(https?:|vscode:|cursor:|file:)/i.test(url)) throw new Error("unsupported link");
    if (local) return post("/apps/open", { url });
    window.open(url, "_blank", "noopener");
  }
  const post = (url, body) => req("POST", url, body);

  addEventListener("message", e => {
    if (e.origin !== location.origin || !e.data || e.data.type !== "jarvis:ctx") return;
    document.body.dataset.popout = e.data.popout ? "1" : "";
    JarvisApp.popout = !!e.data.popout;
    JarvisApp.phone = !!e.data.phone;
  });
  const qs = new URLSearchParams(location.search);
  document.addEventListener("DOMContentLoaded", () => {
    if (qs.get("popout") === "1" || !embedded) document.body.dataset.popout = "1";
  });

  window.JarvisApp = {
    id, embedded, local,
    popout: qs.get("popout") === "1" || !embedded,
    phone: !local,
    get: (action, params) => req("GET", `/apps/${id}/api/${action}`, params),
    post: (action, body) => req("POST", `/apps/${id}/api/${action}`, body),
    badge, toast, open,
    esc: s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])),
    when: t => {
      if (!t) return "";
      const d = new Date(typeof t === "number" && t < 1e12 ? t * 1000 : t);
      return d.toLocaleString("en-GB", { timeZone: "Europe/Oslo", day: "2-digit", month: "short",
        hour: "2-digit", minute: "2-digit" });
    },
  };
})();
