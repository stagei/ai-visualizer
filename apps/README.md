# Jarvis apps

Apps open from the **Command Deck**: the grid icon after the gear on the face, and in the right slot of the phone bar. Each app is a folder here, served by the face server (`server.py`, port 8790) at `/apps/<id>/`. Drop a folder in and it shows up in the deck, no restart. Design: `overviews/jarvis-apps-menu-design-2026-12-08.html`.

The same page runs in three places: embedded in the deck on the face, embedded in the deck on the phone (through the gateway `lan.py`, port 8793, behind the login), and popped out on its own page (`/popout.html?app=<id>`, live background, app name lower right).

## Folder

| File | What |
|---|---|
| `manifest.json` | Required. See below. |
| `index.html`, `app.js` | The page. Plain HTML and JS, no build step, no CDN, no external requests. Transparent background. |
| `api.py` | Optional backend, loaded by the face server by path and reloaded when the file changes. Standard library only. |
| `README.md` | What the app does, where its data lives, how to test it. |

Scaffold with `backtalk/.venv/Scripts/python tools/new_app.py <id> "<Name>" --icon <emoji>`. Folders starting with `_` are not apps (`_template`, `_lib`).

## manifest.json

```json
{
  "id": "archive", "name": "Missions Archive", "icon": "🗄", "entry": "index.html",
  "popout": true, "color": "#4cc9f0", "group": "Jarvis",
  "description": "One line on what this app does.",
  "keywords": ["missions", "history"],
  "chips": [{"id": "stale", "label": "What's stale?", "action": "stale", "args": {}, "confirm": false, "danger": false}],
  "chat": {"brief": "What this app's own Copilot chat is for, and its rules.", "note": "path to the app's vault note", "tools": "read"}
}
```

- `group` sorts the tile into a section of the deck. `keywords` are extra words the deck search and voice "open X" match on.
- `chips` are one-tap actions shown on the tile's app view. A chip runs `action` on the app's `api.py` with the fixed `args` from the manifest (POST `/apps/chip {app, chip}`). The page only names the chip, so nothing from a page, a mail or a model can widen what a chip does. `confirm` asks first; `danger` shows red and always asks.
- `chat` turns on the app's mini-chat: its own Copilot session, history in `backtalk/.voice_apps/<id>/chat.jsonl`. `tools`: `"read"` (read-only tools, the default) or `"none"`.

## Page side: `/apps/_lib/`

```html
<link rel="stylesheet" href="/apps/_lib/jarvis-app.css">
<script src="/apps/_lib/jarvis-app.js"></script>
```

- `JarvisApp.get(action, params)` and `JarvisApp.post(action, body)` call your backend (`/apps/<id>/api/<action>`); POST carries the chat key. They throw an Error with `.status` and `.body`.
- `JarvisApp.badge(n)` sets the tile's badge. `JarvisApp.toast(msg, {undo, bad})` shows a toast (8 s with UNDO).
- `JarvisApp.open(url)` opens a link: on the PC in a new Chrome window with the Default profile (server `/apps/open`), on the phone in the phone's browser.
- `JarvisApp.phone`, `JarvisApp.popout`, `JarvisApp.embedded`; `JarvisApp.esc(s)` escapes HTML; `JarvisApp.when(t)` formats a time in Europe/Oslo.
- `body[data-popout="1"]` is set when popped out (more padding, room for the name in the lower right).
- CSS classes: `ja-card`, `ja-btn` (`primary`, `danger`, `sm`), `ja-in`, `ja-range`, `ja-tag` (`ok`, `warn`, `bad`), `ja-list` (`li.click`), `ja-row`, `ja-grow`, `ja-dim`, `ja-empty`, `ja-mono`.
- Phone rules: touch targets at least 44 px, no hover-only controls, no fixed widths. The gateway blocks any URL ending in `.json`, `.py` or `.md`, so data always comes through the backend.

## Backend side: `api.py`

```python
def handle(method, action, query, body, ctx):
    """method "GET" or "POST"; query: dict of str; body: dict (POST) or None.
    Return a dict (200 JSON), (code, dict), or (code, bytes, content_type)."""

def status(ctx):   # optional, cached 60 s, 3 s budget
    return {"state": "ok" | "warn" | "off", "badge": 0, "note": "why, when not ok"}
```

- Routes: `GET|POST /apps/<id>/api/<action>`; `action` matches `[a-z][a-z0-9_-]{0,40}`. POSTs need the same locks as `/say` (Host, Origin, chat key), which `JarvisApp.post` and the gateway handle.
- `ctx`: `app`, `app_dir`, `data_dir` (`backtalk/.voice_apps/<id>/`, created for you), `jarvis` (repo root), `backtalk`, `bus`, `venv_python`, `vault` (`C:\Users\geir\JarvisVault`), `phone` (request came through the gateway), `port`, `note(text)` (one summary line into the main conversation feed), `log(kind, **fields)` (black box event).
- Shared helpers: `apps/_lib/jarvis_backend.py` (`open_in_chrome`, `secret(name)`, `read_json`, `write_json` (atomic), `run`, `pwsh`, `append_jsonl`). Add `apps/_lib` to `sys.path` to import it.
- Anything that needs the backtalk venv (Copilot, Kokoro, `backtalk.mission`) runs as a subprocess of `ctx["venv_python"]` with `cwd=ctx["backtalk"]`.
- A request blocks one server thread: keep handlers under a few seconds, and run longer work in a background thread or a mission (`backtalk.mission`), then let the page poll.
- Secrets: read with `jarvis_backend.secret(name)` at call time. Never return one to the page, never log one.
- Writes that change the outside world (mail, SMS, files outside `data_dir`) must be explicit POST actions with confirmation in the UI.

## Host messages

- The deck sends `{type: "jarvis:ctx", popout, phone}` to the page; accept only `e.origin === location.origin`. The page must also work without it.
- The page sends `{type: "jarvis:badge", app, count}` (or call `JarvisApp.badge`).

## Verify

1. `node --check apps/<id>/app.js`; `backtalk/.venv/Scripts/python -m py_compile apps/<id>/api.py`.
2. Test server: `python ai-visualizer/server.py --port <spare port> --no-open` (pick 8801-8809, never 8790), then open `http://127.0.0.1:<port>/apps/<id>/` and `/popout.html?app=<id>`. Clean console, transparent background.
3. On the live face: static files need only a reload; `api.py` reloads on save. `server.py`, `lan.py` or `core.js` changes need `Restart-Jarvis.ps1`.
