// Unified Inbox: one header list across every Gmail and Outlook account.
// Mail text is data: everything from a header is escaped, nothing is executed.
(() => {
  "use strict";
  const J = JarvisApp, $ = id => document.getElementById(id), esc = J.esc;
  const PAGE = 100;
  const st = { account: "", unread: false, q: "", sender: "", sort: "-date", rows: [], total: 0,
    accts: [], sel: new Set(), open: new Set(), confirmed: sessionStorage.getItem("inbox-confirmed") === "1" };
  const key = r => r.account + "|" + r.id;
  const acct = id => st.accts.find(a => a.id === id) || { label: id, color: "#7d8f87" };
  const rowOf = k => st.rows.find(r => key(r) === k);
  const LOGO = {
    gmail: '<svg class="logo" viewBox="52 42 88 66" aria-hidden="true"><path fill="#4285f4" d="M58 108h14V74L52 59v43c0 3.32 2.69 6 6 6"/>' +
      '<path fill="#34a853" d="M120 108h14c3.32 0 6-2.69 6-6V59l-20 15"/><path fill="#fbbc04" d="M120 48v26l20-15v-8c0-7.42-8.47-11.65-14.4-7.2"/>' +
      '<path fill="#ea4335" d="M72 74V48l24 18 24-18v26L96 92"/><path fill="#c5221f" d="M52 51v8l20 15V48l-5.6-4.2c-5.94-4.45-14.4-.22-14.4 7.2"/></svg>',
    outlook: '<svg class="logo" viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="5" width="13" height="14" rx="1.5" fill="#28a8ea"/>' +
      '<path d="M9 9l6.5 4L22 9" fill="none" stroke="#fff" stroke-width="1.2" opacity=".85"/><rect x="2" y="3.5" width="11" height="17" rx="1.5" fill="#0078d4"/>' +
      '<ellipse cx="7.5" cy="12" rx="3" ry="3.6" fill="none" stroke="#fff" stroke-width="1.8"/></svg>',
  };
  const GENERIC = /^(gmail|google|outlook|microsoft|microsoft 365|office 365|m365|hotmail|live)$/i;
  const logo = a => LOGO[/^gmail/.test(a.provider || "") ? "gmail" : a.provider === "graph" ? "outlook" : ""] || "";
  const tag = a => logo(a) + (logo(a) && GENERIC.test((a.label || "").trim()) ? "" : `<span>${esc(a.label)}</span>`);
  const ACTS = [["open", "↗", "Open"], ["reply", "↩", "Reply"], ["forward", "↪", "Forward"],
    ["trash", "🗑", "Trash"], ["archive", "⇩", "Archive"]];
  let pollT = 0, qT = 0;

  // ---- data ----
  async function loadAccounts() {
    const r = await J.get("accounts");
    st.accts = r.accounts || [];
    renderChips();
    J.badge(st.accts.reduce((n, a) => n + (a.important_unread || 0), 0));
    const busy = st.accts.some(a => a.refreshing);
    clearTimeout(pollT);
    if (busy) pollT = setTimeout(async () => { await loadAccounts(); if (!st.accts.some(a => a.refreshing)) load(); }, 2000);
    return busy;
  }

  async function load(more) {
    const p = { sort: st.sort, limit: PAGE, offset: more ? st.rows.length : 0 };
    if (st.account) p.account = st.account;
    if (st.unread) p.unread = 1;
    if (st.q) p.q = st.q;
    if (st.sender) p.sender = st.sender;
    try {
      const r = await J.get("list", p);
      st.rows = more ? st.rows.concat(r.rows) : r.rows;
      st.total = r.total;
      if (!more) st.sel.clear();
      render();
      if ((r.refreshing || []).length) loadAccounts();
    } catch (e) {
      $("list").innerHTML = `<li class="ja-empty err">Could not load: ${esc(e.message)}</li>`;
    }
  }

  // ---- render ----
  function renderChips() {
    const all = st.accts.reduce((n, a) => n + a.count, 0);
    const chip = (id, label, color, n, u, extra = "", icon = '<span class="dot"></span>') =>
      `<button class="ja-btn chip" data-acct="${esc(id)}" aria-pressed="${st.account === id}" style="--c:${esc(color)}">` +
      `${icon}${esc(label)} <span class="n">${n}${u ? ` · ${u}<span class="w"> unread</span>` : ""}</span>${extra}</button>`;
    $("chips").innerHTML = chip("", "All", "#3ddc84", all, st.accts.reduce((n, a) => n + a.unread, 0)) +
      st.accts.map(a => chip(a.id, a.label, a.color, a.count, a.unread,
        (a.error ? ` <span class="ja-tag bad" title="${esc(a.error)}">error</span>` : "") +
        (a.refreshing ? ' <span class="ja-tag warn">…</span>' : ""), logo(a) || undefined)).join("");
    const last = Math.max(0, ...st.accts.map(a => a.last_refresh || 0));
    $("fresh").textContent = last ? "updated " + J.when(last) : "";
    const ro = st.accts.filter(a => a.read_only);
    const bad = st.accts.filter(a => a.error);
    $("ro").hidden = !ro.length && !bad.length;
    $("ro").innerHTML = (ro.length ? `Trash and Archive are off for ${esc(ro.map(a => a.label).join(", "))}: ${esc(ro[0].read_only_why)}.` : "") +
      bad.map(a => `<div class="err">${esc(a.label)}: ${esc(a.error)}</div>`).join("");
  }

  function rowHtml(r) {
    const a = acct(r.account), k = key(r), ro = !r.can_write;
    const tags = (r.rule ? `<span class="ja-tag warn" title="Gmail-Cleanup rule">Rule: ${esc(r.rule.name)} → ${esc(r.rule.action)}</span>` : "") +
      (r.important && r.unread ? '<span class="ja-tag ok">important</span>' : "");
    const btn = ([kind, g, t]) => {
      const write = kind === "trash" || kind === "archive";
      const off = write && ro;
      return `<button class="ja-btn sm${kind === "trash" ? " danger" : ""}" data-act="${kind}" aria-label="${t}"` +
        ` title="${off ? esc(a.read_only_why) : t}"${off ? " disabled" : ""}><span class="g">${g}</span><span class="t">${t}</span></button>`;
    };
    return `<li class="row${r.unread ? " unread" : ""}${st.sel.has(k) ? " sel" : ""}${st.open.has(k) ? " open" : ""}" data-k="${esc(k)}">` +
      `<label class="ck"><input type="checkbox" aria-label="Select"${st.sel.has(k) ? " checked" : ""}></label>` +
      `<span class="acct" title="${esc(a.label)}">${tag(a)}</span>` +
      `<button class="who" data-sender="${esc(r.from_addr)}" title="${esc(r.from_addr)} (show only this sender)">${esc(r.from_name || r.from_addr)}</button>` +
      `<span class="subj"><span class="s">${esc(r.subject || "(no subject)")}</span>${tags}</span>` +
      `<time>${esc(J.when(r.date))}</time>` +
      `<span class="acts">${ACTS.map(btn).join("")}</span>` +
      (ro ? `<div class="why">Trash / Archive: ${esc(a.read_only_why)}</div>` : "") + "</li>";
  }

  function render() {
    $("list").innerHTML = st.rows.length ? st.rows.map(rowHtml).join("")
      : `<li class="ja-empty">${st.accts.some(a => a.refreshing) ? "Fetching headers…" : "No mail matches."}</li>`;
    $("foot").innerHTML = (st.rows.length < st.total ? `<button class="ja-btn" id="more">Load more (${st.total - st.rows.length})</button>` : "") +
      `<span class="ja-dim">${st.rows.length} of ${st.total}</span>`;
    document.querySelectorAll("#head [data-sort]").forEach(b => {
      const on = st.sort.replace("-", "") === b.dataset.sort;
      b.classList.toggle("on", on);
      b.textContent = b.textContent.replace(/ [▲▼]$/, "") + (on ? (st.sort.startsWith("-") ? " ▼" : " ▲") : "");
    });
    $("sort").value = [...$("sort").options].some(o => o.value === st.sort) ? st.sort : "-date";
    $("senderbar").hidden = !st.sender;
    $("senderbar").innerHTML = st.sender ? `<span class="ja-tag ok">Sender: ${esc(st.sender)}</span><button class="ja-btn sm" id="nosender">Clear sender</button>` : "";
    renderBulk();
  }

  function renderBulk() {
    const n = st.sel.size;
    $("bulk").hidden = !n;
    $("bulkn").textContent = n + " selected";
    const ro = [...st.sel].some(k => { const r = rowOf(k); return !r || !r.can_write; });
    $("bulk").querySelectorAll("[data-bulk=trash],[data-bulk=archive]").forEach(b => {
      b.disabled = ro;
      b.title = ro ? "Includes a read-only account: " + ((st.accts.find(a => a.read_only) || {}).read_only_why || "") : "";
    });
    $("all").checked = n > 0 && n === st.rows.length;
  }

  // ---- actions ----
  function ask(text, okLabel = "Confirm") {
    return new Promise(res => {
      const c = $("confirm");
      c.innerHTML = `<p>${esc(text)}</p><div class="ja-row"><button class="ja-btn danger" data-c="1">${esc(okLabel)}</button>` +
        `<button class="ja-btn" data-c="0">Cancel</button></div>`;
      c.hidden = false;
      c.scrollIntoView({ block: "nearest" });
      c.onclick = e => {
        const b = e.target.closest("[data-c]");
        if (!b) return;
        c.hidden = true;
        res(b.dataset.c === "1");
      };
    });
  }

  async function act(kind, keys) {
    const by = {};
    keys.map(rowOf).filter(Boolean).forEach(r => (by[r.account] = by[r.account] || []).push(r.id));
    const accts = Object.keys(by);
    const ro = accts.filter(id => acct(id).read_only);
    if (ro.length) return J.toast(`${acct(ro[0]).label} is ${acct(ro[0]).read_only_why}`, { bad: true });
    if (!st.confirmed) {
      const n = keys.length;
      const ok = await ask(`${kind === "trash" ? "Move" : "Archive"} ${n} mail${n > 1 ? "s" : ""}${kind === "trash" ? " to Trash (recoverable for 30 days)" : " out of the inbox"}? ` +
        "This is the first change this session; later ones go straight through with an 8 second undo.", kind === "trash" ? "Trash" : "Archive");
      if (!ok) return;
      st.confirmed = true;
      sessionStorage.setItem("inbox-confirmed", "1");
    }
    const done = [];
    for (const id of accts) {
      try {
        const r = await J.post(kind, { account: id, ids: by[id] });
        done.push(r);
        by[id].forEach(mid => { st.sel.delete(id + "|" + mid); });
        if (r.missing && r.missing.length) J.toast(`${r.missing.length} not found in ${acct(id).label}`, { bad: true });
      } catch (e) {
        J.toast(`${kind} failed in ${acct(id).label}: ${e.message}`, { bad: true });
      }
    }
    if (!done.length) return;
    const gone = new Set(done.flatMap(r => by[r.account].filter(m => !(r.missing || []).includes(m)).map(m => r.account + "|" + m)));
    st.rows = st.rows.filter(r => !gone.has(key(r)));
    st.total -= gone.size;
    render();
    loadAccounts();
    J.toast(`${kind === "trash" ? "Trashed" : "Archived"} ${gone.size}`, { undo: () => undo(done.map(r => r.action_id)) });
  }

  async function undo(ids) {
    try {
      for (const id of ids) await J.post("undo", { action_id: id });
      J.toast("Undone");
    } catch (e) {
      J.toast("Undo failed: " + e.message, { bad: true });
    }
    setTimeout(() => loadAccounts(), 800);
  }

  async function openLink(r, kind) {
    const url = r.links[kind];
    try {
      if (url === "post") {          // writable Outlook: a real threaded draft
        const w = J.local ? null : window.open("", "_blank");
        const l = await J.post("link", { account: r.account, id: r.id, kind });
        if (w) w.location = l.url; else await J.open(l.url);
      } else if (url) {
        await J.open(url);
        if (kind !== "open" && r.account && acct(r.account).provider === "gmail-imap")
          J.toast(`Thread opened; ${kind} is one click in Gmail`);
      } else J.toast("No link for this mail", { bad: true });
    } catch (e) {
      J.toast("Could not open: " + e.message, { bad: true });
    }
  }

  // ---- cleanup preview ----
  async function cleanup() {
    const box = $("clean");
    box.hidden = false;
    box.innerHTML = '<div class="ja-dim">Matching Gmail-Cleanup rules against the cached headers…</div>';
    try {
      const r = await J.get("cleanup_preview", st.account ? { account: st.account } : {});
      box.innerHTML = `<div class="ja-row"><h2 class="ja-grow">Cleanup dry run</h2><button class="ja-btn sm" data-cl="close">Close</button></div>` +
        `<div class="ja-dim">${esc(r.text)}. Nothing has changed. Protected senders, protected subject words and anyone Geir has written to are never suggested.</div>` +
        r.groups.map(g => `<div class="grp"><label><input type="checkbox" data-rule="${esc(g.account)}|${esc(g.rule_id)}" checked>` +
          `<span class="ja-grow">${esc(g.label)} · <b>${esc(g.rule)}</b> → ${esc(g.action)}</span><span class="ja-tag warn">${g.ids.length}</span></label>` +
          `<details><summary>Show ${g.sample.length}${g.ids.length > g.sample.length ? " of " + g.ids.length : ""}</summary><ol>` +
          g.sample.map(s => `<li>${esc(s.from_name)} · ${esc(s.subject)}</li>`).join("") + "</ol></details></div>").join("") +
        (r.groups.length ? `<div class="ja-row"><button class="ja-btn" data-cl="dry">Dry run apply</button>` +
          `<button class="ja-btn danger" data-cl="apply"${r.read_only_why ? ` disabled title="${esc(r.read_only_why)}"` : ""}>Apply selected</button>` +
          (r.read_only_why ? `<span class="ja-dim">Apply is off: ${esc(r.read_only_why)}</span>` : "") + "</div><div id=\"cleanout\"></div>" : "");
    } catch (e) {
      box.innerHTML = `<div class="err">Cleanup preview failed: ${esc(e.message)}</div>`;
    }
  }

  async function cleanupRun(apply) {
    const by = {};
    $("clean").querySelectorAll("[data-rule]:checked").forEach(i => {
      const [a, rid] = i.dataset.rule.split("|");
      (by[a] = by[a] || []).push(rid);
    });
    if (!Object.keys(by).length) return J.toast("Pick at least one rule", { bad: true });
    const out = $("cleanout");
    if (apply && !(await ask("Apply the selected cleanup rules now? Trash is recoverable for 30 days; Archive only removes the Inbox label.", "Apply"))) return;
    const ids = [], lines = [];
    for (const [a, rule_ids] of Object.entries(by)) {
      try {
        const r = await J.post("cleanup_apply", apply ? { account: a, rule_ids, confirm: true } : { account: a, rule_ids, dry_run: true });
        r.results.forEach(x => {
          if (x.action_id && !x.dry_run) ids.push(x.action_id);
          lines.push(`${acct(a).label}: ${x.dry_run ? "would " : ""}${x.kind} ${x.count}` +
            (x.plan ? "\n  " + x.plan.map(p => (p.folder ? p.folder + ": " : "") + (p.command || p.method + " " + p.path.replace(/\/messages\/[^/]+/, "/messages/<id>"))).join("\n  ") : ""));
        });
      } catch (e) {
        lines.push(`${acct(a).label}: ${e.message}`);
      }
    }
    out.innerHTML = `<pre class="ja-mono">${esc(lines.join("\n"))}</pre>`;
    if (apply && ids.length) {
      J.toast("Cleanup applied", { undo: () => undo(ids) });
      load();
      loadAccounts();
    }
  }

  // ---- wiring ----
  $("refresh").onclick = async () => {
    try { await J.post("refresh", {}); } catch (e) { J.toast("Refresh failed: " + e.message, { bad: true }); }
    loadAccounts();
  };
  $("chips").onclick = e => {
    const b = e.target.closest("[data-acct]");
    if (!b) return;
    st.account = b.dataset.acct;
    renderChips();
    load();
  };
  $("unread").onclick = () => {
    st.unread = !st.unread;
    $("unread").setAttribute("aria-pressed", st.unread);
    load();
  };
  $("q").oninput = () => { clearTimeout(qT); qT = setTimeout(() => { st.q = $("q").value.trim(); load(); }, 250); };
  $("sort").onchange = () => { st.sort = $("sort").value; load(); };
  $("head").onclick = e => {
    const b = e.target.closest("[data-sort]");
    if (!b) return;
    const s = b.dataset.sort;
    st.sort = st.sort === s ? "-" + s : st.sort === "-" + s ? s : (s === "date" ? "-date" : s);
    load();
  };
  $("all").onchange = () => {
    st.sel = $("all").checked ? new Set(st.rows.map(key)) : new Set();
    render();
  };
  $("cleanup").onclick = cleanup;
  $("clean").onclick = e => {
    const b = e.target.closest("[data-cl]");
    if (!b) return;
    if (b.dataset.cl === "close") $("clean").hidden = true;
    else cleanupRun(b.dataset.cl === "apply");
  };
  $("bulk").onclick = e => {
    const b = e.target.closest("[data-bulk]");
    if (!b) return;
    if (b.dataset.bulk === "clear") { st.sel.clear(); render(); } else act(b.dataset.bulk, [...st.sel]);
  };
  $("senderbar").onclick = e => { if (e.target.id === "nosender") { st.sender = ""; load(); } };
  $("foot").onclick = e => { if (e.target.id === "more") load(true); };
  $("list").onclick = e => {
    const li = e.target.closest("li[data-k]");
    if (!li) return;
    const k = li.dataset.k, r = rowOf(k);
    if (e.target.matches(".ck input")) {
      e.target.checked ? st.sel.add(k) : st.sel.delete(k);
      li.classList.toggle("sel", e.target.checked);
      return renderBulk();
    }
    if (e.target.closest(".ck")) return;
    const ab = e.target.closest("[data-act]");
    if (ab) {
      const kind = ab.dataset.act;
      return kind === "trash" || kind === "archive" ? act(kind, [k]) : openLink(r, kind);
    }
    const who = e.target.closest(".who");
    if (who && who.dataset.sender) { st.sender = who.dataset.sender; return load(); }
    st.open.has(k) ? st.open.delete(k) : st.open.add(k);
    li.classList.toggle("open");
  };

  loadAccounts().then(load).catch(e => {
    $("list").innerHTML = `<li class="ja-empty err">Backend not reachable: ${esc(e.message)}</li>`;
  });
  setInterval(() => { if (!document.hidden && !st.sel.size && $("confirm").hidden) loadAccounts().then(busy => { if (!busy) load(); }); }, 120000);
})();
