// Daily Plan. Backend: apps/plan/api.py -> backtalk/backtalk/apps_plan.py.
(() => {
  "use strict";
  const J = JarvisApp, esc = J.esc, $ = id => document.getElementById(id);
  const TZ = "Europe/Oslo";
  const ACCT = { Dedge: "#0a84ff", Gmail: "#ea4335", Priorities: "#e7c368" };
  const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
  let day = "today", data = null, polls = 0, pollT = 0, showAll = false;
  const autoBuilt = new Set();

  const badge = a => `<span class="ab" style="background:${ACCT[a] || "#9fb8ad"}">${esc(a)}</span>`;
  const hm = t => new Date(t).toLocaleTimeString("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit" });
  const osloHour = () => +new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "numeric", hourCycle: "h23" }).format(new Date());
  const longDate = d => new Date(d + "T12:00:00Z").toLocaleDateString("en-GB",
    { timeZone: TZ, weekday: "long", day: "numeric", month: "long", year: "numeric" });
  const shortDate = d => new Date(d + "T12:00:00Z").toLocaleDateString("en-GB", { timeZone: TZ, day: "numeric", month: "short" });
  const items = k => (data && data.plan ? data.plan.items : []).filter(i => i.kind === k);

  function renderSources() {
    const p = data.plan;
    const src = p ? p.sources : [];
    $("src").innerHTML = src.map(s => {
      const cls = s.status === "ok" ? "ok" : s.status === "error" ? "bad" : "warn";
      const n = s.status === "ok" ? ` ${s.count}${s.unread != null ? "/" + s.unread : ""}` : "";
      return `<span class="ja-tag ${cls}" title="${esc(s.error || s.status)}">${esc(s.name)}${n}</span>`;
    }).join("") || `<span class="ja-tag warn">no plan built</span>`;
    $("srcnote").innerHTML = src.filter(s => s.status !== "ok")
      .map(s => `<div class="${s.status === "error" ? "bad" : ""}">${esc(s.name)}: ${esc(s.error || s.status)}</div>`).join("");
  }

  function renderAck() {
    const b = $("ack"), a = data.ack || {};
    const isToday = data.date === data.today;
    b.hidden = !isToday;
    b.disabled = !data.plan || !!a.acked;
    b.classList.toggle("done", !!a.acked);
    b.textContent = a.acked ? `✓ GOT IT ${hm(a.at)} · ${a.via}` : "GOT IT";
    if (isToday) J.badge(data.plan && !a.acked && osloHour() >= 7 ? 1 : 0);
  }

  function renderTimeline() {
    const evs = items("event");
    const all = evs.filter(e => e.all_day), timed = evs.filter(e => !e.all_day);
    $("allday").innerHTML = all.map(e => `<span>All day · ${esc(e.title)}${e.accounts.map(badge).join("")}</span>`).join("");
    const isToday = data.date === data.today, now = Date.now();
    const rows = [];
    let nowDone = !isToday;
    for (const e of timed) {
      const s = Date.parse(e.start), end = Date.parse(e.end || e.start);
      if (!nowDone && s > now) { rows.push(`<li class="now">NOW ${hm(now)}</li>`); nowDone = true; }
      rows.push(`<li class="${isToday && end < now ? "past" : ""}"><span class="t">${hm(e.start)}${e.end && e.end !== e.start ? "–" + hm(e.end) : ""}</span>
        <span class="ti">${esc(e.title)}${e.accounts.map(badge).join("")}${e.location ? `<small>${esc(e.location)}</small>` : ""}</span></li>`);
    }
    if (!nowDone && timed.length) rows.push(`<li class="now">NOW ${hm(now)}</li>`);
    const calFailed = data.plan && data.plan.sources.some(s => (s.id.startsWith("graph") || s.id === "gcal") && s.status === "error");
    $("tl").innerHTML = rows.join("") || (all.length ? "" :
      `<li class="ja-empty">${!data.plan ? "No plan yet." : calFailed ? "A calendar failed, see above." : "No appointments."}</li>`);
  }

  function renderPriorities() {
    const row = x => `<li class="click pri" tabindex="0"><div class="row1">
        ${x.due ? `<span class="due${x.overdue ? " over" : ""}">${x.overdue ? "overdue " : ""}${esc(shortDate(x.due))}</span>` : ""}
        <span class="ti">${x.tag ? `<span class="ja-tag warn">${esc(x.tag)}</span> ` : ""}${esc(x.title)}</span></div>
        ${x.detail ? `<div class="det">${esc(x.detail)}</div>` : ""}</li>`;
    const dl = items("deadline"), pr = items("priority");
    $("dl").innerHTML = dl.map(row).join("");
    const shown = showAll ? pr : pr.slice(0, 6);
    $("pr").innerHTML = shown.map(row).join("") || (dl.length ? "" : `<li class="ja-empty">Nothing open.</li>`);
    $("more").hidden = pr.length <= 6;
    $("more").textContent = showAll ? "Show fewer" : `Show all (${pr.length})`;
    document.querySelectorAll(".pri").forEach(li => {
      const t = () => li.classList.toggle("open");
      li.onclick = t;
      li.onkeydown = e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); t(); } };
    });
  }

  function renderMail() {
    const counts = data.plan ? data.plan.mail_counts : [];
    const total = counts.reduce((n, c) => n + c.unread, 0);
    $("mailsum").innerHTML = counts.length ? `<span class="count">${total}</span>` +
      counts.map(c => `${badge(c.account)} ${c.unread}${c.capped ? "+" : ""} ${esc(c.what)}`).join(" · ") : "";
    const ms = items("mail");
    $("mail").innerHTML = ms.map((m, i) => `<li><div class="m">
        <div class="f">${badge(m.accounts[0])} ${esc(m.sender)}${m.start ? " · " + esc(J.when(m.start)) : ""}</div>
        <div class="s${m.important ? " hi" : ""}">${esc(m.title)}</div></div>
        ${m.link ? `<button class="ja-btn" data-mail="${i}">Open</button>` : ""}</li>`).join("")
      || `<li class="ja-empty">${data.plan ? "No important unread mail." : "No plan yet."}</li>`;
    $("mail").querySelectorAll("[data-mail]").forEach(b => b.onclick = () =>
      J.open(ms[+b.dataset.mail].link).catch(e => J.toast("Could not open: " + e.message, { bad: true })));
  }

  function renderSms() {
    const s = data.sms || {};
    $("sms").textContent = s.text || "No plan for this day yet.";
    $("smsinfo").textContent = s.text ? `${s.enc} · ${s.len} chars · ${s.segments} segment${s.segments === 1 ? "" : "s"} (max ${s.max_segments})`
      + ` · to ${s.to || "no number set"}${s.redacted ? " · work titles redacted" : ""}` : "";
    const sent = s.sent;
    $("smsauto").textContent = data.date !== data.today ? "Reminders only go out for today."
      : sent ? `Texted today at ${hm(sent.at)} (${sent.via}, ${sent.status || "sent"}).`
      : s.would_skip ? `Automatic reminder (08:05) would skip: ${s.would_skip}.`
      : "Automatic reminder (08:05) would go out now: not acknowledged yet.";
    $("send").disabled = !s.text || !s.can_send || data.date !== data.today;
  }

  function renderSettings() {
    const st = data.settings || { redact: true, days_off: [] };
    $("redact").checked = !!st.redact;
    $("wd").innerHTML = DAYS.map(d => `<button class="ja-btn${st.days_off.includes(d) ? " on" : ""}" data-wd="${d}" aria-pressed="${st.days_off.includes(d)}">${d}</button>`).join("");
    $("wd").querySelectorAll("[data-wd]").forEach(b => b.onclick = () => {
      b.classList.toggle("on");
      b.setAttribute("aria-pressed", b.classList.contains("on"));
    });
    if (document.activeElement !== $("dates")) $("dates").value = st.days_off.filter(d => /^\d/.test(d)).join(", ");
  }

  function render() {
    $("date").textContent = longDate(data.date);
    const p = data.plan;
    $("built").textContent = p ? "built " + hm(p.built) + (p.dedupe && p.dedupe.in > p.dedupe.out ? ` · ${p.dedupe.in - p.dedupe.out} duplicate(s) merged` : "") : "";
    $("status").textContent = data.building ? "Building the plan from every source…" : "";
    $("rebuild").disabled = !!data.building;
    renderSources(); renderAck(); renderTimeline(); renderPriorities(); renderMail(); renderSms(); renderSettings();
  }

  async function load() {
    clearTimeout(pollT);
    try {
      data = await J.get("today", { date: day });
    } catch (e) {
      $("status").textContent = "Plan backend not reachable (" + e.message + ").";
      return;
    }
    render();
    if (!data.plan && !data.building && !autoBuilt.has(data.date)) {
      autoBuilt.add(data.date);
      return build(true);
    }
    if (data.building && polls++ < 60) pollT = setTimeout(load, 2500);
    else polls = 0;
  }

  async function build(quiet) {
    try {
      await J.post("build", { date: day });
      if (!quiet) J.toast("Rebuilding the plan…");
      polls = 0;
      setTimeout(load, 1200);
    } catch (e) { J.toast("Rebuild failed: " + e.message, { bad: true }); }
  }

  document.querySelectorAll("[data-day]").forEach(b => b.onclick = () => {
    day = b.dataset.day;
    document.querySelectorAll("[data-day]").forEach(x => x.classList.toggle("on", x === b));
    $("sendres").textContent = "";
    load();
  });
  $("rebuild").onclick = () => build(false);
  $("more").onclick = () => { showAll = !showAll; renderPriorities(); };

  $("ack").onclick = async () => {
    try {
      const r = await J.post("ack", { via: J.phone ? "phone" : "face" });
      data.ack = r.ack;
      renderAck();
      J.toast("Got it. The SMS reminder is off for today.");
      load();
    } catch (e) { J.toast("Ack failed: " + e.message, { bad: true }); }
  };

  $("send").onclick = async () => {
    const s = data.sms, res = $("sendres");
    if (!confirm(`Send this SMS to ${s.to}?\n\n${s.text}`)) return;
    const body = { confirm: true, text: s.text };
    res.className = "res"; res.textContent = "Sending…";
    try {
      let r = await J.post("remind", body);
      if (r.quiet && confirm("It is quiet hours (22:00–07:00). Send anyway?")) r = await J.post("remind", { ...body, quiet_ok: true });
      res.className = "res " + (r.sent ? "ok" : "bad");
      res.textContent = r.sent ? `Sent (${r.status || "queued"}, ${r.segments} segment${r.segments === 1 ? "" : "s"}) to ${r.to}.` : "Not sent: " + r.error;
      load();
    } catch (e) { res.className = "res bad"; res.textContent = "Not sent: " + e.message; }
  };

  $("save").onclick = async () => {
    const days_off = [...$("wd").querySelectorAll(".on")].map(b => b.dataset.wd)
      .concat($("dates").value.split(/[\s,;]+/).filter(Boolean));
    try {
      const r = await J.post("settings", { redact: $("redact").checked, days_off, date: day });
      data.settings = r.settings; data.sms = r.sms;
      $("dates").blur();
      renderSettings(); renderSms();
      J.toast("Settings saved.");
    } catch (e) { J.toast("Not saved: " + e.message, { bad: true }); }
  };

  setInterval(() => { if (data && data.date === data.today) { renderTimeline(); renderAck(); } }, 60000);
  load();
})();
