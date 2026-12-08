// __NAME__ app. Runs the same way embedded in the face canvas and popped out.
(() => {
  const out = document.getElementById("out");
  const embedded = window.parent !== window;

  // The host may send context ({type: "jarvis:ctx", popout: bool}); the app
  // works without it.
  addEventListener("message", e => {
    if (e.origin === location.origin && e.data && e.data.type === "jarvis:ctx")
      document.body.dataset.popout = e.data.popout ? "1" : "";
  });

  // Same-origin endpoints of server.py are available, e.g. /state.
  fetch("/state", { cache: "no-store" })
    .then(r => r.json())
    .then(s => { out.textContent = "Connected. Voice state: " + (s.state || "ok"); })
    .catch(() => { out.textContent = "Server not reachable."; });

  // Optional: show a badge on the app's tile.
  if (embedded) parent.postMessage({ type: "jarvis:badge", app: "__ID__", count: 0 }, location.origin);
})();
