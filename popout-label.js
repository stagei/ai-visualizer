/* PopoutLabel: app name, bottom-right of a container, in the face's lettering
   (mono, wide tracking, green-white glow), font size fitted to the name length. */
(function () {
  "use strict";
  var MAX_PX = 30, MIN_PX = 9, MAX_W_FRAC = 0.8, REF_PX = 100;
  var CSS = ".pol{position:absolute;right:20px;bottom:16px;max-width:" + (MAX_W_FRAC * 100) + "%;" +
    "pointer-events:none;user-select:none;z-index:5;text-align:right;" +
    "font-family:'SF Mono',Menlo,Consolas,monospace;font-weight:normal;text-transform:uppercase;" +
    "letter-spacing:.3em;margin-right:-.3em;color:#d8ffe8;line-height:1.2;" +
    "text-shadow:0 0 10px rgba(120,255,190,.4),0 0 24px rgba(61,220,132,.18),0 1px 2px #000;opacity:.9}" +
    ".pol>span{display:inline-block;white-space:nowrap}.pol.wrap>span{white-space:normal;overflow-wrap:anywhere}";

  var el, span, host, ro, name = "";

  function injectCss() {
    if (document.getElementById("pol-css")) return;
    var s = document.createElement("style");
    s.id = "pol-css";
    s.textContent = CSS;
    (document.head || document.documentElement).appendChild(s);
  }

  function fit() {
    if (!el || !host) return;
    var avail = host.clientWidth * MAX_W_FRAC - 20;
    if (avail <= 0) return;
    // width scales linearly with font size (tracking is in em), so measure once at a reference size
    el.style.fontSize = REF_PX + "px";
    el.style.maxWidth = "none";
    el.classList.remove("wrap");
    var w = span.getBoundingClientRect().width;
    el.style.maxWidth = "";
    var px = w > 0 ? REF_PX * avail / w : MAX_PX;
    el.classList.toggle("wrap", px < MIN_PX);
    el.style.fontSize = Math.max(MIN_PX, Math.min(MAX_PX, Math.floor(px * 10) / 10)) + "px";
  }

  function update(appName) {
    name = appName == null ? "" : String(appName);
    if (!span) return;
    span.textContent = name;
    el.title = name;
    fit();
  }

  function mount(container, appName) {
    injectCss();
    if (ro) ro.disconnect();
    if (el && el.parentNode) el.parentNode.removeChild(el);
    host = container;
    if (getComputedStyle(host).position === "static") host.style.position = "relative";
    el = document.createElement("div");
    el.className = "pol";
    span = document.createElement("span");
    el.appendChild(span);
    host.appendChild(el);
    update(appName);
    if (window.ResizeObserver) {
      ro = new ResizeObserver(fit);
      ro.observe(host);
    } else {
      window.addEventListener("resize", fit);
    }
  }

  window.PopoutLabel = { mount: mount, update: update };
})();
