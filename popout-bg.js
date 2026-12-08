/* Moving theme background for pop-out windows: window.PopoutBg.start(canvas) / stop().
   Colors come from CSS vars (--g / --accent, --bg) when present, else Jarvis green. */
(function () {
  "use strict";
  var canvas, ctx, raf = 0, running = false, w = 0, h = 0, dpr = 1, last = 0, t = 0;
  var parts = [], col = [61, 220, 132], bg = "#020705", ro = null;
  var FRAME_MS = 1000 / 30;

  function hexToRgb(s) {
    s = (s || "").trim();
    var m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s);
    if (!m) return null;
    var x = m[1];
    if (x.length === 3) x = x[0] + x[0] + x[1] + x[1] + x[2] + x[2];
    return [parseInt(x.slice(0, 2), 16), parseInt(x.slice(2, 4), 16), parseInt(x.slice(4, 6), 16)];
  }

  function readTheme() {
    try {
      var cs = getComputedStyle(document.documentElement);
      var c = hexToRgb(cs.getPropertyValue("--g")) || hexToRgb(cs.getPropertyValue("--accent")) ||
              hexToRgb(cs.getPropertyValue("--green"));
      if (c) col = c;
      var b = cs.getPropertyValue("--bg").trim();
      if (hexToRgb(b)) bg = b;
    } catch (e) {}
  }

  function rgba(a) { return "rgba(" + col[0] + "," + col[1] + "," + col[2] + "," + a + ")"; }

  function resize() {
    if (!canvas) return;
    dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    var r = canvas.getBoundingClientRect();
    w = Math.max(1, Math.round(r.width || canvas.clientWidth || window.innerWidth));
    h = Math.max(1, Math.round(r.height || canvas.clientHeight || window.innerHeight));
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    var n = Math.max(14, Math.min(60, Math.round(w * h / 22000)));
    parts = [];
    for (var i = 0; i < n; i++) {
      parts.push({ x: Math.random() * w, y: Math.random() * h,
        vx: (Math.random() - .5) * 14, vy: (Math.random() - .5) * 14, r: .8 + Math.random() * 1.4 });
    }
    draw(0);
  }

  function draw(dt) {
    t += dt;
    var g = ctx.createRadialGradient(w * .55, h * .55, 0, w * .55, h * .55, Math.max(w, h) * .75);
    g.addColorStop(0, "rgba(" + (col[0] * .05 | 0) + "," + (col[1] * .27 | 0) + "," + (col[2] * .18 | 0) + ",1)");
    g.addColorStop(.4, "rgba(" + (col[0] * .02 | 0) + "," + (col[1] * .11 | 0) + "," + (col[2] * .07 | 0) + ",1)");
    g.addColorStop(1, bg);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, w, h);

    // drifting grid
    var step = 40, off = (t * 6) % step;
    ctx.lineWidth = 1;
    ctx.strokeStyle = rgba(.07);
    ctx.beginPath();
    for (var x = -off; x < w; x += step) { ctx.moveTo(x + .5, 0); ctx.lineTo(x + .5, h); }
    for (var y = -off; y < h; y += step) { ctx.moveTo(0, y + .5); ctx.lineTo(w, y + .5); }
    ctx.stroke();

    // slow scan sweep
    var sy = ((t * 40) % (h + 160)) - 80;
    var sg = ctx.createLinearGradient(0, sy - 80, 0, sy + 80);
    sg.addColorStop(0, rgba(0)); sg.addColorStop(.5, rgba(.06)); sg.addColorStop(1, rgba(0));
    ctx.fillStyle = sg;
    ctx.fillRect(0, sy - 80, w, 160);

    // particles + links
    var i, j, p, q, dx, dy, d, L = 110;
    for (i = 0; i < parts.length; i++) {
      p = parts[i];
      p.x += p.vx * dt; p.y += p.vy * dt;
      if (p.x < -10) p.x = w + 10; else if (p.x > w + 10) p.x = -10;
      if (p.y < -10) p.y = h + 10; else if (p.y > h + 10) p.y = -10;
    }
    ctx.lineWidth = 1;
    for (i = 0; i < parts.length; i++) {
      p = parts[i];
      for (j = i + 1; j < parts.length; j++) {
        q = parts[j]; dx = p.x - q.x; dy = p.y - q.y;
        if (dx > L || dx < -L || dy > L || dy < -L) continue;
        d = Math.sqrt(dx * dx + dy * dy);
        if (d < L) {
          ctx.strokeStyle = rgba(.22 * (1 - d / L));
          ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(q.x, q.y); ctx.stroke();
        }
      }
    }
    ctx.fillStyle = rgba(.6);
    for (i = 0; i < parts.length; i++) {
      p = parts[i];
      ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, 6.2832); ctx.fill();
    }
  }

  function frame(ts) {
    if (!running) return;
    raf = requestAnimationFrame(frame);
    if (ts - last < FRAME_MS) return;
    var dt = last ? Math.min((ts - last) / 1000, .1) : 0;
    last = ts;
    draw(dt);
  }

  function schedule() {
    if (running && !raf && !document.hidden) { last = 0; raf = requestAnimationFrame(frame); }
  }
  function halt() { if (raf) { cancelAnimationFrame(raf); raf = 0; } }
  function onVis() { if (document.hidden) halt(); else schedule(); }

  window.PopoutBg = {
    start: function (c) {
      this.stop();
      canvas = c; ctx = canvas.getContext("2d");
      readTheme();
      running = true;
      resize();
      if (window.ResizeObserver) { ro = new ResizeObserver(resize); ro.observe(canvas); }
      window.addEventListener("resize", resize);
      document.addEventListener("visibilitychange", onVis);
      schedule();
    },
    stop: function () {
      running = false; halt();
      if (ro) { ro.disconnect(); ro = null; }
      window.removeEventListener("resize", resize);
      document.removeEventListener("visibilitychange", onVis);
    }
  };
})();
