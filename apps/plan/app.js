// Daily Plan app. Runs the same way embedded in the face canvas and popped out.
// Backend: backtalk/backtalk/apps_plan.py, served at /apps/plan/api/<action>.
(() => {
  const $ = id => document.getElementById(id);
  const embedded = window.parent !== window;
  const ACCT = { Dedge: "#0a84ff", Gmail: "#ea4335", "Outlook.com": "#00bcd4" };
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const badge = a => `<span class="ab" style="background:${ACCT[a] || "#9fb8ad"}">${esc(a)}</span>`;
  let day = "today", plan = null, sms = null, busy = false, armed = false;

  addEventListener("message", e => {
    if (e.origin === location.origin && e.data && e.data.type === "jarvis:ctx")
      document.body.dataset.popout = e.data.popout ? "1" : "";
  });

  async function api(action, payload = {}) {
    const r = await fetch(`/apps/plan/api/${action}`, {
      method: "POST", cache: "no-store",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload)
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  }

  function renderSources(p) {
    $("src").innerHTML = p.sources.map(s => {
      const cls = s.ok === true ? "ok" : s.ok === false ? "bad" : "";
      return `<span title="${esc(s.error || "")}"><i class="dot ${cls}"></i>${esc(s.name)}${s.ms ? ` · ${(s.ms / 1000).toFixed(1)}s` : ""}</span>`;
    }).join("");
    $("srcerr").innerHTML = p.sources.filter(s => s.ok === false)
      .map(s => `<div class="srcerr">${esc(s.name)} failed: ${esc(s.error)}</div>`).join("");
  }

  function renderEvents(p) {
    const failed = p.sources.some(s => s.id.startsWith("graph") && s.ok === false);
    if (!p.events.length) {
      $("events").innerHTML = `<div class="box empty">${failed ? "Calendar unavailable (see above)." : "No appointments " + (p.offset ? "tomorrow." : "today.")}</div>`;
      return;
    }
    $("events").innerHTML = p.events.map(e => `<div class="tli${e.past ? " past" : ""}">
      <span class="h">${esc(e.time)}${e.end_time ? "–" + esc(e.end_time) : ""}</span>
      <span>${esc(e.title)}${e.location ? ` <span class="loc">· ${esc(e.location)}</span>` : ""}</span>
      <span>${e.accounts.map(badge).join("")}</span></div>`).join("");
  }

  function renderPrios(p) {
    const box = $("prios");
    if (!p.priorities.length) {
      box.innerHTML = `<span class="empty">${p.sources.find(s => s.id === "priorities")?.ok === false ? "Priorities unavailable." : "Nothing open."}</span>`;
      return;
    }
    box.innerHTML = p.priorities.map(x => `<div class="pri">▸ ${x.tag ? `<span class="tag">${esc(x.tag)}</span>` : ""}<b>${esc(x.title)}</b><div class="det">${esc(x.detail)}</div></div>`).join("")
      + (p.priorities_open > p.priorities.length ? `<div class="note">${p.priorities_open - p.priorities.length} more open in the note.</div>` : "");
    box.querySelectorAll(".pri b").forEach(b => b.onclick = () => b.parentElement.classList.toggle("open"));
  }

  function renderMail(p) {
    const box = $("mail");
    if (!p.mail.length) { box.innerHTML = `<span class="empty">Mail unavailable.</span>`; return; }
    box.innerHTML = `<div><span class="count">${p.mail_total}</span>important unread · ${p.mail.map(m => `${badge(m.account)} ${m.unread}${m.capped ? "+" : ""} <span class="note">${esc(m.what)}</span>`).join(" · ")}</div>`
      + p.mail.flatMap(m => m.items.slice(0, 3).map(i => `<div class="mrow">${badge(m.account)}<span class="f">${esc(i.from)}</span><span class="s">${esc(i.subject)}</span></div>`)).join("");
  }

  function renderSms(s) {
    sms = s;
    $("sms").textContent = s.text;
    $("smsinfo").textContent = `${s.enc} · ${s.len} chars · ${s.seg} segment${s.seg > 1 ? "s" : ""} · cap ${s.max_segments} · to ${s.to || "(no number set)"}`
      + (s.quiet_now ? " · quiet hours now (22:00–07:00)" : "");
    $("send").disabled = !s.can_send || plan?.offset !== 0;
    disarm();
  }

  function disarm() { armed = false; $("send").textContent = "Send SMS…"; }

  async function load(refresh = false) {
    if (busy) return;
    busy = true; $("loading").textContent = refresh ? "Refreshing…" : "Loading…";
    try {
      plan = await api("today", { day, refresh, redact: $("redact").checked });
      const d = new Date(plan.date + "T12:00:00");
      $("date").textContent = d.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
      $("built").textContent = "built " + plan.built.slice(11, 16);
      renderSources(plan); renderEvents(plan); renderPrios(plan); renderMail(plan); renderSms(plan.sms);
      $("loading").textContent = "";
      if (embedded && plan.offset === 0)
        parent.postMessage({ type: "jarvis:badge", app: "plan", count: plan.mail_total || 0 }, location.origin);
    } catch (e) {
      $("loading").textContent = "Plan backend not reachable (" + e.message + ").";
    } finally { busy = false; }
  }

  document.querySelectorAll("[data-day]").forEach(b => b.onclick = () => {
    day = b.dataset.day;
    document.querySelectorAll("[data-day]").forEach(x => x.classList.toggle("on", x === b));
    $("sendres").textContent = "";
    load();
  });
  $("refresh").onclick = () => load(true);
  $("redact").onchange = async () => {
    try { renderSms(await api("sms_preview", { day, redact: $("redact").checked })); }
    catch (e) { $("smsinfo").textContent = "Preview failed: " + e.message; }
  };

  // Two taps: the first arms, the second sends exactly the previewed text with confirm=true.
  $("send").onclick = async () => {
    const res = $("sendres");
    if (!armed) {
      armed = true; $("send").textContent = "Tap again to send to " + (sms.to || "owner");
      res.className = "result"; res.textContent = sms.quiet_now ? "Quiet hours: sending will ask once more." : "";
      setTimeout(() => { if (armed) disarm(); }, 8000);
      return;
    }
    disarm();
    const body = { day, redact: $("redact").checked, confirm: true, text: sms.text };
    if (sms.quiet_now) {
      if (!confirm("It is quiet hours (22:00–07:00). Send the SMS anyway?")) return;
      body.quiet_ok = true;
    }
    res.className = "result"; res.textContent = "Sending…";
    try {
      const r = await api("send_sms", body);
      res.className = "result " + (r.sent ? "ok" : "bad");
      res.textContent = r.sent ? `Sent (${r.status}, ${r.segments} segment${r.segments > 1 ? "s" : ""}) to ${r.to}.` : "Not sent: " + r.error;
      if (r.preview) renderSms(r.preview);
    } catch (e) { res.className = "result bad"; res.textContent = "Not sent: " + e.message; }
  };

  load();
})();
