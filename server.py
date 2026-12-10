#!/usr/bin/env python3
# ai-visualizer: give your AI agent a face.
# Copyright (C) 2026 Jared Rhodenizer
#
# This program is free software: you can redistribute it and/or modify
# it under the terms of the GNU Affero General Public License as published
# by the Free Software Foundation, either version 3 of the License, or
# (at your option) any later version.
#
# This program is distributed in the hope that it will be useful,
# but WITHOUT ANY WARRANTY; without even the implied warranty of
# MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
# GNU Affero General Public License for more details.
#
# You should have received a copy of the GNU Affero General Public License
# along with this program. If not, see <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
"""ai-visualizer server. Python standard library only, nothing to install.

Serves the face gallery at http://127.0.0.1:8790/ and exposes:

  /state   polled by the faces (~8x/sec):
           {"state":  "idle|listening|thinking|speaking",
            "level":  0.0-1.0,       voice loudness while speaking
            "samples": [64 floats],  raw waveform snapshot (0s when quiet)
            "alert":  bool,          optional attention signal
            "loading": bool}         true while the voice line plays its
                                     own thinking sound (we stay quiet)
  /config  the merged ai-visualizer.json plus the list of installed
           faces, discovered by scanning the faces/ folder. Drop a new
           folder with an index.html into faces/ and it appears in the
           gallery. That is the whole plugin system. Also carries the
           per-launch chat key the chat bar needs for /say.
  /feed    the conversation for the chat bar (core.js):
           {"session", "items": [{id, ts, kind, text}], "ask"}; with
           ?session=S&since=N only items newer than N come back.
  /say     POST {"text", "files"?} from the chat bar -> one line in
           .voice_inbox, which the voice line turns into a typed turn.
           "files" are paths returned by /upload; they are appended to
           the text as "[Attached files, read them: ...]".
  /present the presentation overlay's deck, read-only: the contents of
           .voice_present/deck.json ({} when nothing is being presented).
           Written by present.py, drawn over every face by core.js.
  /present/media/<name>
           an image (png, jpg, gif, webp) or video (mp4, webm) of the deck,
           served from .voice_present/media/ with byte-range support.
           Plain file names only, no paths.
  /upload  POST one raw file (application/octet-stream, name in the
           X-File-Name header, max 25 MB) -> saved in .voice_uploads/
           under the bus folder; answers {"path", "name", "size"}.
           Same lock as /say. Uploads older than 7 days are pruned.

THE /say LOCK. Anything that can POST to 127.0.0.1 can reach this port,
including any web page open in the same browser, and a line in the inbox
is an instruction to the agent. So /say demands all of: a Host header
naming this server (defeats DNS rebinding), an Origin header naming this
server (defeats other pages), a JSON body (forces a CORS preflight we
never answer), and the random chat key minted at every launch, which
only a page served from here can read out of /config.

ALMOST READ-ONLY on the signal bus: the files written are .voice_inbox
and the attachments in .voice_uploads/.
The bus is tiny files written by a voice line (backtalk writes them
natively, github.com/jaredrhod/backtalk):

  .voice_state        idle | listening | thinking | speaking
  .voice_waveform     JSON {ts, samples: [64 floats]} while audio plays
  .voice_loading_pid  exists while the voice line plays a thinking sound
  .voice_alert        optional: non-empty file = attention needed
  .voice_feed         the conversation lines (read by /feed)
  .voice_ask          exists while the agent waits on the person
  .voice_inbox        WRITTEN by /say, consumed by the voice line

Where the bus lives comes from "bus_dir" in ai-visualizer.json (default:
this folder). Point it at your backtalk folder, or point backtalk's
"signals_dir" here. Either direction works.

Run:
  python3 server.py             the real bus
  python3 server.py --mock speaking
                                no voice line needed: /state synthesizes
                                the chosen state (idle|listening|thinking
                                |speaking) so you can see a face perform
  python3 server.py --no-open   do not auto-open the browser
Ctrl-C stops.
"""
import json
import math
import mimetypes
import os
import re
import secrets
import shutil
import subprocess
import sys
import threading
import time
import webbrowser
import urllib.parse
import urllib.request
import errno
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent


def _load_jlog():
    """The Jarvis black box (backtalk/backtalk/jlog.py, stdlib only),
    loaded by path since this server is not part of the backtalk package.
    Missing or broken, logging becomes a no-op and the face still runs."""
    try:
        import importlib.util
        p = HERE.parent / "backtalk" / "backtalk" / "jlog.py"
        spec = importlib.util.spec_from_file_location("jarvis_jlog", p)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        mod.set_src("face")
        return mod
    except Exception as e:
        print(f"[jlog] black box unavailable ({e}), not logging", flush=True)

        class _Nop:
            def __getattr__(self, name):
                return lambda *a, **k: False
        return _Nop()


jlog = _load_jlog()
_jkeys = jlog.KeyIndex(days=3) if hasattr(jlog, "KeyIndex") else None
CHATLOG_MAX_BYTES = 2_000_000
STATES = {"idle", "listening", "thinking", "speaking"}
WAVEFORM_STALE_S = 0.6

DEFAULTS = {
    "name": "JARVIS",       # shown on the chip / headers, yours to change
    "badge": "",            # optional handle shown in some faces' chrome
    "face": "board",        # the default face the root URL opens
    "port": 8790,
    "bus_dir": "",          # where the .voice_* files live ("" = here)
    "thinking_sound": True, # play assets/thinking.wav while thinking
}


def load_config():
    cfg = dict(DEFAULTS)
    try:
        user = json.loads((HERE / "ai-visualizer.json").read_text())
        for k, v in user.items():
            cfg[k] = v
    except FileNotFoundError:
        pass
    except ValueError as e:
        print(f"[config] ai-visualizer.json is not valid JSON ({e}), "
              f"using defaults")
    return cfg


CFG = load_config()
BUS = Path(CFG["bus_dir"]).expanduser() if CFG.get("bus_dir") else HERE

MOCK = None
NO_OPEN = "--no-open" in sys.argv
if "--mock" in sys.argv:
    i = sys.argv.index("--mock")
    MOCK = sys.argv[i + 1] if len(sys.argv) > i + 1 else "speaking"
    if MOCK not in STATES:
        MOCK = "speaking"
PORT = int(CFG.get("port", 8790))
if "--port" in sys.argv:
    i = sys.argv.index("--port")
    PORT = int(sys.argv[i + 1])

CHAT_KEY = secrets.token_urlsafe(32)
OUR_HOSTS = {f"127.0.0.1:{PORT}", f"localhost:{PORT}"}
OUR_ORIGINS = {"http://" + h for h in OUR_HOSTS}
SAY_MAX_BYTES = 16384
SAY_MAX_CHARS = 4000
UPLOAD_MAX_BYTES = 25 * 1024 * 1024
UPLOAD_MAX_FILES = 10
UPLOAD_KEEP_S = 7 * 24 * 3600
UPLOADS = BUS / ".voice_uploads"
PRESENT = BUS / ".voice_present"
MISSION = BUS / ".voice_mission"
PRESENT_IMAGE_TYPES = {".png", ".jpg", ".jpeg", ".gif", ".webp"}  # no svg: it can carry script
PRESENT_VIDEO_TYPES = {".mp4", ".webm"}
PREF_KEYS = ("mute_thinking", "silent", "mute_missions")  # live audio toggles the voice line reads from .voice_prefs
PRESENT_AUDIO_TYPES = {".wav"}  # narration clips rendered by present.py
_inbox_lock = threading.Lock()

# The settings page: only keys listed here can be read for editing or written.
# level: safe = edit freely, caution = may break a feature, danger = may break
# the whole system (the page makes you confirm before saving those).
_S = lambda key, label, hint, level="safe", kind="text", options=None: {
    "key": key, "label": label, "hint": hint, "level": level,
    "kind": kind, "options": options}
SETTINGS_FILES = {
    "ai-visualizer.json": {
        "title": "Visualizer (this page)", "dir": HERE,
        "fields": [
            _S("name", "Name", "Title shown on the page."),
            _S("badge", "Badge", "Optional handle shown in some faces."),
            _S("face", "Default face", "Which face the root URL opens.",
               "safe", "face"),
            _S("thinking_sound", "Thinking sound",
               "Play the thinking sound while Jarvis works.", "safe", "bool"),
            _S("port", "Port", "Changing this moves the page to a new address "
               "and breaks open tabs and shortcuts.", "danger", "int"),
            _S("bus_dir", "Bus directory", "Where the voice line files live. "
               "Wrong value = the page goes deaf.", "danger"),
        ]},
    "backtalk.json": {
        "title": "Voice line (backtalk)", "dir": BUS,
        "fields": [
            _S("name", "Name", "What the voice line calls itself."),
            _S("owner_name", "Owner name", "How you are addressed."),
            _S("greeting", "Greeting", "Spoken when a session starts."),
            _S("voice", "Voice", "TTS voice id, e.g. bm_lewis."),
            _S("model", "Model", "Everyday model."),
            _S("deep_model", "Deep model", "Heavy-thinking model."),
            _S("mic_mode", "Mic mode", "ptt = push to talk, otherwise hands free."),
            _S("ptt_key", "Push-to-talk key", "Key name, e.g. home."),
            _S("brain", "Brain", "Which engine thinks (copilot). A wrong "
               "value leaves the voice line mute.", "caution"),
            _S("stt_model", "Speech-to-text model", "Bigger = more accurate "
               "but slower. Needs a model download.", "caution"),
            _S("stt_device", "Speech-to-text device", "cpu or cuda.", "caution"),
            _S("mic_device", "Microphone", "Part of the device name.", "caution"),
            _S("console_window", "Console window", "hidden, minimized or "
               "normal. Hidden keeps consoles out of sight.", "caution"),
            _S("sms_owner_number", "SMS owner number", "Where texts are "
               "read from and sent to.", "caution"),
            _S("permission_mode", "Permission mode", "bypassPermissions lets "
               "the agent act without asking. Loosening this is a real risk.",
               "danger", "enum", ["default", "acceptEdits", "plan",
                                  "bypassPermissions"]),
            _S("agent_dir", "Agent directory", "The agent's working folder. "
               "It reads its boot rules from here.", "danger"),
            _S("extra_dirs", "Extra directories", "Extra folders the agent may "
               "touch, one per line (the vault lives here).", "danger", "list"),
            _S("barehands_state_dir", "Barehands state dir", "Internal state "
               "folder.", "danger"),
            _S("sms_reader_script", "SMS reader script", "Script run to read "
               "texts.", "danger"),
            _S("sms_twilio_module", "Twilio module", "Module used to send "
               "texts.", "danger"),
        ]},
}


def _settings_path(fname):
    return SETTINGS_FILES[fname]["dir"] / fname


def read_settings():
    out = []
    for fname, spec in SETTINGS_FILES.items():
        try:
            data = json.loads(_settings_path(fname).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            data = {}
        known = {f["key"] for f in spec["fields"]}
        out.append({
            "file": fname, "title": spec["title"],
            "path": str(_settings_path(fname)),
            "fields": [dict(f, value=data.get(f["key"])) for f in spec["fields"]],
            "other": {k: v for k, v in data.items() if k not in known},
        })
    return {"files": out, "faces": [f["id"] for f in list_faces()]}


def _coerce(field, v):
    kind = field["kind"]
    if kind == "bool":
        if not isinstance(v, bool):
            raise ValueError("expected true or false")
        return v
    if kind == "int":
        if isinstance(v, bool) or not isinstance(v, int) or not 1 <= v <= 65535:
            raise ValueError("expected a port number")
        return v
    if kind == "list":
        if not isinstance(v, list) or not all(isinstance(x, str) for x in v):
            raise ValueError("expected a list of text lines")
        return [x.strip() for x in v if x.strip()]
    if not isinstance(v, str) or len(v) > 2000:
        raise ValueError("expected text")
    if kind == "enum" and v not in field["options"]:
        raise ValueError("not an allowed option")
    return v


def read_present():
    try:
        deck = json.loads((PRESENT / "deck.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        deck = {}
    return json.dumps(deck if isinstance(deck, dict) else {}).encode()


MID_RE = r"(?:ag)?\d{6,20}"   # runner missions, and "ag..." agent missions


def _load_mission(d, overlay=True):
    try:
        m = json.loads((d / "mission.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(m, dict):
        return None
    raw = m.get("status")
    if raw == "running" and time.time() - m.get("updated", 0) > 45:
        m["status"] = "lost"   # its runner stopped heartbeating
    if not overlay:
        return m
    # backtalk's mission watchdog keeps its verdict and events here (a live
    # runner rewrites mission.json every few seconds)
    try:
        w = json.loads((d / "watchdog.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        w = None
    if isinstance(w, dict):
        if raw == "running" and w.get("state") == "hung":
            m["status"] = "hung"
            m["watch"] = "hung"
            m["watch_reason"] = w.get("reason", "")
        evs = w.get("events") or []
        if evs:
            m["events"] = sorted((m.get("events") or []) + [
                dict(e, n=100000 + i) for i, e in enumerate(evs, 1)],
                key=lambda e: e.get("t", 0))
    return m


# ETA: backtalk's mission.history() keeps history.json with median run
# times of finished missions; this is the same lookup as mission.estimate
# (this server runs in another venv and can't import backtalk)
ETA_KEYS = (("mk:{model}|{kind}", "same model and kind"),
            ("k:{kind}", "same kind"), ("m:{model}", "same model"),
            ("all", "all missions"))
_EST = {"mtime": None, "est": {}}


def _estimates():
    try:
        mt = (MISSION / "history.json").stat().st_mtime
    except OSError:
        return {}
    if mt != _EST["mtime"]:
        try:
            h = json.loads((MISSION / "history.json").read_text(
                encoding="utf-8"))
            _EST["est"] = h.get("estimates") or {}
        except (OSError, ValueError, AttributeError):
            _EST["est"] = {}
        _EST["mtime"] = mt
    return _EST["est"]


def _add_eta(out, m, d):
    est = _estimates()
    kind = "self" if m.get("self") else "task"
    for pat, label in ETA_KEYS:
        e = est.get(pat.format(model=m.get("model") or "", kind=kind))
        if e and (e.get("n", 0) >= 3 or pat == "all"):
            out.update(eta_s=int(e["median_s"]), eta_basis=label,
                       eta_n=int(e["n"]))
            break
    out["finished"] = m.get("finished")
    max_s = m.get("max_s")
    if max_s is None:
        try:
            max_s = json.loads((d / "task.json").read_text(
                encoding="utf-8")).get("max_s")
        except (OSError, ValueError, AttributeError):
            max_s = None
    out["max_s"] = int(max_s or 0)


def read_missions():
    out = []
    try:
        nums = {e["id"]: e["num"] for e in json.loads(
            (MISSION / "registry.json").read_text(encoding="utf-8"))["missions"]}
    except (OSError, ValueError, KeyError, TypeError):
        nums = {}
    try:
        dirs = [d for d in MISSION.iterdir() if d.is_dir()]
    except OSError:
        dirs = []
    for d in dirs:
        m = _load_mission(d)
        if not m or m["status"] == "cancelled":
            continue
        # Never auto-dropped: running, queued, hung and anything still in
        # the registry (crashed, failed, lost, stopped stay until RERUN or
        # REMOVE). Finished ones show for a day (the face fades them).
        if (m["status"] in ("running", "queued", "hung") or d.name in nums
                or (m["status"] == "done"
                    and time.time() - m.get("updated", 0) < 24 * 3600)):
            if (d / "dismissed").exists() and m["status"] not in (
                    "running", "queued", "hung"):
                continue
            out.append({k: m.get(k) for k in (
                "id", "title", "task", "status", "started", "updated",
                "tools", "explanations", "intent", "self", "model",
                "priority", "queued_at", "from_queue", "watch",
                "watch_reason")})
            out[-1]["num"] = nums.get(d.name)
            _add_eta(out[-1], m, d)
    out.sort(key=lambda m: m.get("started") or 0)
    # the order backtalk's mission.queue_list starts them in
    q = sorted((m for m in out if m["status"] == "queued"),
               key=lambda m: (-int(m.get("priority") or 0),
                              m.get("queued_at") or 0, m["id"]))
    for pos, m in enumerate(q, 1):
        m["pos"] = pos
    return json.dumps({"missions": out, "now": time.time(),
                       "restart_pending": _restart_pending(out)}).encode()


def _restart_pending(missions):
    """Restart-Jarvis.ps1 left a deferred restart: it fires (from the
    mission queue) once no mission is running."""
    try:
        r = json.loads((MISSION / "restart_pending.json").read_text(
            encoding="utf-8-sig"))
    except FileNotFoundError:
        return None
    except (OSError, ValueError):
        r = {}
    r = r if isinstance(r, dict) else {}
    return {"requested": r.get("requested"),
            "waiting": sum(1 for m in missions if m["status"] == "running")}


class _QueueLock:
    """The same O_EXCL file lock backtalk's mission queue uses, so a
    cancel here never races the queue starting that mission."""

    def __enter__(self):
        self.path = MISSION / "queue.lock"
        t0 = time.time()
        while True:
            try:
                os.close(os.open(self.path, os.O_CREAT | os.O_EXCL))
                return self
            except (FileExistsError, PermissionError):
                # PermissionError: Windows refuses the create while the
                # last holder's delete of the lock is still pending
                try:
                    if time.time() - self.path.stat().st_mtime > 30:
                        self.path.unlink()
                        continue
                except OSError:
                    pass
                if time.time() - t0 > 10:
                    raise TimeoutError("queue lock busy")
                time.sleep(0.05)

    def __exit__(self, *a):
        try:
            self.path.unlink()
        except OSError:
            pass


def read_mission(mid):
    if not re.fullmatch(MID_RE, mid or ""):
        return b"{}"
    m = _load_mission(MISSION / mid)
    if m:
        _add_eta(m, dict(m), MISSION / mid)
    return json.dumps(m or {}).encode()


def read_mission_log(mid, n=80):
    """The detail window's post-mortem: the runner.log tail, the raw
    watchdog verdict and the runner's start/exit lines."""
    if not re.fullmatch(MID_RE, mid or ""):
        return b"{}"
    d = MISSION / mid
    out = {"id": mid, "lines": [], "size": 0, "start": None, "exit": None,
           "watchdog": None, "pid": None}
    try:
        raw = (d / "runner.log").read_bytes()
        out["size"] = len(raw)
        txt = raw[-64000:].decode("utf-8", "replace").splitlines()
        out["lines"] = txt[-max(1, min(n, 400)):]
        for ln in txt:
            if ln.startswith("runner start "):
                out["start"], out["exit"] = ln, None
            elif ln.startswith("runner exit "):
                out["exit"] = ln
    except OSError:
        pass
    try:
        w = json.loads((d / "watchdog.json").read_text(encoding="utf-8"))
        out["watchdog"] = w if isinstance(w, dict) else None
    except (OSError, ValueError):
        pass
    try:
        out["pid"] = json.loads((d / "mission.json").read_text(
            encoding="utf-8")).get("pid")
    except (OSError, ValueError, AttributeError):
        pass
    return json.dumps(out).encode()


def read_prefs():
    # a key .voice_prefs lacks falls back to backtalk.json audio_defaults
    try:
        data = json.loads((BUS / ".voice_prefs").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        data = {}
    data = data if isinstance(data, dict) else {}
    try:
        dflt = json.loads((BUS / "backtalk.json").read_text(
            encoding="utf-8")).get("audio_defaults") or {}
    except (OSError, ValueError, AttributeError):
        dflt = {}
    dflt = dflt if isinstance(dflt, dict) else {}
    return {k: bool(data[k] if k in data else dflt.get(k)) for k in PREF_KEYS}


def safe_upload_name(raw):
    # The name is display only; the stored file always gets a fresh,
    # unguessable prefix, so a name can never point outside UPLOADS.
    name = urllib.parse.unquote(raw or "").replace("\\", "/").split("/")[-1]
    name = "".join(c if c.isalnum() or c in "._- " else "_" for c in name)
    name = name.strip(" .")[:80]
    return name or "file"


def prune_uploads():
    cutoff = time.time() - UPLOAD_KEEP_S
    try:
        for p in UPLOADS.iterdir():
            if p.is_file() and p.stat().st_mtime < cutoff:
                p.unlink()
    except OSError:
        pass


def resolve_upload(path):
    # Only files /upload itself wrote may be named in a /say.
    try:
        p = Path(str(path)).resolve()
    except (OSError, ValueError):
        return None
    root = UPLOADS.resolve()
    return p if root in p.parents and p.is_file() else None


def read_feed(session, since):
    try:
        feed = json.loads((BUS / ".voice_feed").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        feed = {}
    items = feed.get("items") or []
    sess = str(feed.get("session") or "")
    if sess and sess == session:
        items = [it for it in items if int(it.get("id", 0)) > since]
    try:
        ask = json.loads((BUS / ".voice_ask").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        ask = None
    return {"session": sess, "items": items, "ask": ask}


def append_inbox(text, mid=None):
    rec = {"ts": time.time(), "text": text}
    if mid:
        rec["mid"] = mid
    line = json.dumps(rec) + "\n"
    with _inbox_lock:
        # the voice line renames the inbox away to consume it, which can
        # collide with an open handle on Windows; retry briefly
        for attempt in range(5):
            try:
                with open(BUS / ".voice_inbox", "a", encoding="utf-8") as f:
                    f.write(line)
                return
            except PermissionError:
                time.sleep(0.05 * (attempt + 1))
        raise OSError("inbox busy")


def list_faces():
    faces = []
    fdir = HERE / "faces"
    if fdir.is_dir():
        for p in sorted(fdir.iterdir()):
            if p.is_dir() and (p / "index.html").exists():
                meta = {"id": p.name, "title": p.name.title(), "tagline": ""}
                try:
                    meta.update(json.loads((p / "face.json").read_text()))
                except (OSError, ValueError):
                    pass
                meta["id"] = p.name
                faces.append(meta)
    return faces


def mock_bus():
    t = time.time()
    level = 0.0
    samples = [0.0] * 64
    if MOCK == "speaking":
        level = abs(math.sin(t * 6.0)) * 0.85
        samples = [
            (math.sin(i * 0.55 + t * 9.0) * 0.6
             + math.sin(i * 1.7 - t * 13.0) * 0.4)
            * 9000.0 * (0.35 + 0.65 * abs(math.sin(t * 2.6)))
            for i in range(64)
        ]
    return {"state": MOCK, "level": level, "samples": samples,
            "alert": False, "loading": MOCK == "thinking",
            # Faked so the usage readout can be looked at without
            # spending a real session to make it appear.
            "rate_limits": {
                "five_hour": {"utilization": 0.34, "resets_at": t + 9200},
                "seven_day": {"utilization": 0.61, "resets_at": t + 288000},
            }}


def read_bus():
    if MOCK:
        return mock_bus()
    try:
        state = (BUS / ".voice_state").read_text().strip().lower()
        if state not in STATES:
            state = "idle"
    except OSError:
        state = "idle"
    level = 0.0
    samples = [0.0] * 64
    try:
        payload = json.loads((BUS / ".voice_waveform").read_text())
        age = time.time() - float(payload.get("ts", 0))
        raw = payload.get("samples") or []
        if raw and age < WAVEFORM_STALE_S:
            # A fresh waveform IS speech, whatever the state file says.
            state = "speaking"
            samples = [float(s) for s in raw[:64]]
            mean = sum(abs(s) for s in samples) / len(samples)
            level = min(1.0, mean / 3000.0)
    except (OSError, ValueError, KeyError, TypeError):
        pass
    try:
        alert = (BUS / ".voice_alert").stat().st_size > 0
    except OSError:
        alert = False
    loading = (BUS / ".voice_loading_pid").exists()
    # Absent unless the voice line was told to publish it, which is the
    # normal case: it is the account holder's own spend and it stays off
    # until asked for. An empty dict simply means no readout.
    rate_limits = {}
    try:
        rate_limits = json.loads((BUS / ".voice_rate_limits").read_text())
    except (OSError, ValueError):
        pass
    return {"state": state, "level": level, "samples": samples,
            "alert": alert, "loading": loading, "rate_limits": rate_limits}


APP_ID = re.compile(r"^[a-z][a-z0-9-]{1,30}$")


def read_apps():
    """The apps menu list: every apps/<id>/manifest.json, folders starting
    with _ or . (the template) left out. `entry` comes back as an absolute
    /apps/<id>/... path so the face, the phone and popout.html agree."""
    apps = []
    root = HERE / "apps"
    dirs = [d for d in (sorted(root.iterdir()) if root.is_dir() else [])
            if d.is_dir() and APP_ID.match(d.name)]
    app_probe_all([d.name for d in dirs])
    for d in dirs:
        try:
            m = json.loads((d / "manifest.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not isinstance(m, dict):
            continue
        entry = str(m.get("entry") or "index.html").lstrip("/")
        if ".." in entry or ":" in entry or not (d / entry.split("?")[0]).is_file():
            continue
        chips = [{"id": str(c.get("id") or c.get("action") or ""),
                  "label": str(c.get("label") or ""),
                  "confirm": bool(c.get("confirm")),
                  "danger": bool(c.get("danger"))}
                 for c in m.get("chips") or [] if isinstance(c, dict)]
        apps.append({"id": d.name, "name": str(m.get("name") or d.name),
                     "icon": str(m.get("icon") or ""),
                     "color": str(m.get("color") or ""),
                     "description": str(m.get("description") or ""),
                     "group": str(m.get("group") or "Apps"),
                     "keywords": [str(k) for k in m.get("keywords") or []],
                     "popout": bool(m.get("popout", True)),
                     "chat": bool(m.get("chat")),
                     "chips": [c for c in chips if c["id"] and c["label"]],
                     "entry": f"/apps/{d.name}/{entry}",
                     **app_status(d.name)})
    return {"apps": apps}


# ---- app backends ----------------------------------------------------------
# An app may ship apps/<id>/api.py (standard library only, it runs inside this
# server). It is loaded by path and reloaded when the file changes, so a new or
# edited backend needs no restart. Contract (apps/README.md):
#   handle(method, action, query, body, ctx) -> dict | (code, dict)
#                                             | (code, bytes, content_type)
#   status(ctx) -> {"state": "ok|warn|off", "badge": int, "note": str}
# Anything that needs the backtalk venv (Copilot, missions, Kokoro) runs as a
# subprocess of ctx["venv_python"].
APPS_DATA = BUS / ".voice_apps"
APP_ACTION = re.compile(r"^[a-z][a-z0-9_-]{0,40}$")
APP_API = re.compile(r"^/apps/([a-z][a-z0-9-]{1,30})/api/([a-z][a-z0-9_-]{0,40})$")
APP_BODY_MAX = 1_000_000
_app_mods = {}
_app_mods_lock = threading.Lock()
_app_status = {}
APP_STATUS_TTL_S = 60


def _app_module(app_id):
    p = HERE / "apps" / app_id / "api.py"
    try:
        mtime = p.stat().st_mtime
    except OSError:
        return None
    with _app_mods_lock:
        got = _app_mods.get(app_id)
        if got and got[0] == mtime:
            return got[1]
        import importlib.util
        spec = importlib.util.spec_from_file_location(f"jarvis_app_{app_id.replace('-', '_')}", p)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        _app_mods[app_id] = (mtime, mod)
        return mod


def app_note(app_id, text):
    """One summary line for the main conversation feed. The voice line moves
    these into .voice_feed (it is the only writer of that file)."""
    try:
        APPS_DATA.mkdir(parents=True, exist_ok=True)
        with open(APPS_DATA / "notes.jsonl", "a", encoding="utf-8") as f:
            f.write(json.dumps({"t": time.time(), "app": app_id,
                                "text": str(text)[:500]}) + "\n")
    except OSError:
        pass


def app_ctx(app_id, phone=False):
    data = APPS_DATA / app_id
    data.mkdir(parents=True, exist_ok=True)
    jarvis = HERE.parent
    return {"app": app_id, "app_dir": HERE / "apps" / app_id, "data_dir": data,
            "jarvis": jarvis, "backtalk": jarvis / "backtalk", "bus": BUS,
            "missions": BUS / ".voice_mission",
            "venv_python": jarvis / "backtalk" / ".venv" / "Scripts" / "python.exe",
            "vault": Path(os.path.expanduser("~")) / "JarvisVault",
            "phone": phone, "port": PORT,
            "note": lambda text: app_note(app_id, text),
            "log": lambda kind, **kw: jlog.event(kind, app=app_id, **kw)}


def app_status(app_id):
    got = _app_status.get(app_id)
    return got[1] if got else {"state": "ok", "badge": 0, "note": ""}


def app_probe_all(ids, budget_s=3.0):
    """Refresh stale status dots and badges in parallel; a slow or broken
    probe never holds /apps for longer than the budget."""
    now = time.time()
    threads = []
    for app_id in ids:
        got = _app_status.get(app_id)
        if got and now - got[0] < APP_STATUS_TTL_S:
            continue
        _app_status[app_id] = (now, app_status(app_id))

        def probe(app_id=app_id):
            try:
                mod = _app_module(app_id)
                if not mod or not hasattr(mod, "status"):
                    return
                r = mod.status(app_ctx(app_id)) or {}
                out = {"state": r.get("state") if r.get("state") in ("ok", "warn", "off") else "ok",
                       "badge": int(r.get("badge") or 0), "note": str(r.get("note") or "")[:200]}
            except Exception as e:
                out = {"state": "warn", "badge": 0, "note": f"status failed: {e}"[:200]}
            _app_status[app_id] = (time.time(), out)
        t = threading.Thread(target=probe, daemon=True)
        t.start()
        threads.append(t)
    end = time.time() + budget_s
    for t in threads:
        t.join(max(0.0, end - time.time()))


def app_manifest(app_id):
    try:
        m = json.loads((HERE / "apps" / app_id / "manifest.json").read_text(encoding="utf-8"))
        return m if isinstance(m, dict) else None
    except (OSError, ValueError):
        return None


APP_HEADERS = {"content-security-policy", "content-disposition", "x-content-type-options"}


def app_call(app_id, method, action, query, body, phone=False):
    """-> (code, bytes, content_type, headers). A backend returns a dict,
    (code, dict), (code, bytes, ctype) or (code, bytes, ctype, headers);
    only the APP_HEADERS names pass through."""
    if not APP_ID.match(app_id) or not APP_ACTION.match(action) or app_manifest(app_id) is None:
        return 404, b'{"error":"no such app or action"}', "application/json", {}
    mod = _app_module(app_id)
    if not mod or not hasattr(mod, "handle"):
        return 404, b'{"error":"this app has no backend"}', "application/json", {}
    r = mod.handle(method, action, query, body, app_ctx(app_id, phone))
    if isinstance(r, tuple) and len(r) in (3, 4):
        hdrs = {str(k): re.sub(r"[\r\n]", " ", str(v))
                for k, v in (r[3] if len(r) == 4 and isinstance(r[3], dict) else {}).items()
                if str(k).lower() in APP_HEADERS}
        return r[0], r[1] if isinstance(r[1], bytes) else str(r[1]).encode(), r[2], hdrs
    code, obj = r if isinstance(r, tuple) else (200, r)
    return code, json.dumps(obj if obj is not None else {}).encode(), "application/json", {}


# ---- per-app chats ---------------------------------------------------------
# Each chat app gets its own Copilot session (backtalk/backtalk/apps_chat.py,
# run in the venv); history lives in .voice_apps/<id>/chat.jsonl. A turn runs
# in the background and the page polls, because the phone gateway gives a
# request 30 s at most.
_chat_jobs = {}


def app_chat_read(app_id, since=0):
    lines = []
    try:
        with open(APPS_DATA / app_id / "chat.jsonl", encoding="utf-8") as f:
            for i, ln in enumerate(f):
                if i < since:
                    continue
                try:
                    lines.append(json.loads(ln))
                except ValueError:
                    pass
    except OSError:
        pass
    job = _chat_jobs.get(app_id)
    busy = bool(job and job.poll() is None)
    return {"items": lines, "next": since + len(lines), "busy": busy}


def app_chat_send(app_id, text, reset=False):
    m = app_manifest(app_id)
    if not APP_ID.match(app_id) or not m or not m.get("chat"):
        return 404, {"error": "this app has no chat"}
    job = _chat_jobs.get(app_id)
    if job and job.poll() is None:
        return 409, {"error": "busy", "busy": True}
    ctx = app_ctx(app_id)
    args = [str(ctx["venv_python"]), "-m", "backtalk.apps_chat", app_id]
    if reset:
        args.append("--reset")
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    p = subprocess.Popen(args, cwd=str(ctx["backtalk"]), stdin=subprocess.PIPE,
                         stdout=subprocess.DEVNULL,
                         stderr=open(ctx["data_dir"] / "chat.log", "ab"),
                         creationflags=flags)
    p.stdin.write(text.encode("utf-8"))
    p.stdin.close()
    _chat_jobs[app_id] = p
    return 200, {"ok": True, "busy": True}


# ---- voice "open X" --------------------------------------------------------
def app_signal():
    """What the voice line last asked the face to open (apps_open.json)."""
    try:
        return json.loads((APPS_DATA / "open.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


class Handler(BaseHTTPRequestHandler):
    def _host_ok(self):
        return (self.headers.get("Host") or "").lower() in OUR_HOSTS

    def do_GET(self):
        path, _, query = self.path.partition("?")
        try:
            if not self._host_ok():
                self._send(b"forbidden", "text/plain", 403)
            elif path == "/state":
                self._send(json.dumps(read_bus()).encode(),
                           "application/json")
            elif path == "/config":
                out = {"name": CFG["name"], "badge": CFG["badge"],
                       "face": CFG["face"],
                       "thinking_sound": bool(CFG["thinking_sound"]),
                       "faces": list_faces(),
                       "chat": MOCK is None, "chat_key": CHAT_KEY}
                self._send(json.dumps(out).encode(), "application/json")
            elif path == "/feed":
                q = urllib.parse.parse_qs(query)
                try:
                    since = int((q.get("since") or ["0"])[0])
                except ValueError:
                    since = 0
                session = (q.get("session") or [""])[0]
                body = (read_feed(session, since) if MOCK is None
                        else {"session": "", "items": [], "ask": None})
                self._send(json.dumps(body).encode(), "application/json")
            elif path == "/present":
                self._send(read_present(), "application/json")
            elif path == "/missions":
                self._send(read_missions(), "application/json")
            elif path == "/mission":
                q = urllib.parse.parse_qs(query)
                self._send(read_mission((q.get("id") or [""])[0]),
                           "application/json")
            elif path == "/mission-log":
                q = urllib.parse.parse_qs(query)
                try:
                    n = int((q.get("n") or ["80"])[0])
                except ValueError:
                    n = 80
                self._send(read_mission_log((q.get("id") or [""])[0], n),
                           "application/json")
            elif path == "/settings":
                self._send(json.dumps(read_settings()).encode(),
                           "application/json")
            elif path == "/prefs":
                self._send(json.dumps(read_prefs()).encode(), "application/json")
            elif path == "/apps":
                self._send(json.dumps(read_apps()).encode(), "application/json")
            elif path == "/apps/chat":
                q = urllib.parse.parse_qs(query)
                app_id = (q.get("app") or [""])[0]
                try:
                    since = int((q.get("since") or ["0"])[0])
                except ValueError:
                    since = 0
                body = (app_chat_read(app_id, since) if APP_ID.match(app_id)
                        else {"items": [], "next": 0, "busy": False})
                self._send(json.dumps(body).encode(), "application/json")
            elif path == "/apps/signal":
                self._send(json.dumps(app_signal()).encode(), "application/json")
            elif APP_API.match(path):
                app_id, action = APP_API.match(path).groups()
                q = {k: v[0] for k, v in urllib.parse.parse_qs(query).items()}
                code, body, ctype, hdrs = app_call(app_id, "GET", action, q, None,
                                                   phone=self._from_gateway())
                self._send(body, ctype, code, hdrs)
            elif path.startswith("/apps/") and path.lower().endswith((".py", ".pyc")):
                self._send(b"not found", "text/plain", 404)
            elif path.startswith("/present/media/"):
                self._present_media(path[len("/present/media/"):])
            else:
                self._static(path)
        except ConnectionError:
            # THE WHOLE FAMILY, not one member of it. A tab closed or
            # reloaded mid-response raises ConnectionResetError, which is a
            # SIBLING of BrokenPipeError rather than a subclass -- so
            # catching only BrokenPipeError sent it to the generic branch
            # below, which then wrote a 500 back down the socket that had
            # just died and raised a SECOND, uncaught error from inside
            # flush_headers(). One disconnect, two tracebacks. ConnectionError
            # is the common parent of Reset, Broken, Aborted and Refused.
            pass
        except Exception as e:
            body = json.dumps({"error": str(e)}).encode()
            try:
                self._send(body, "application/json", 500)
            except ConnectionError:
                # A real error AND the client already gone. There is nobody
                # left to tell; saying so twice helps no one.
                pass

    def do_POST(self):
        try:
            path = self.path.split("?")[0]
            if path == "/upload":
                self._upload()
            elif path == "/prefs":
                self._prefs()
            elif path == "/settings":
                self._settings_save()
            elif path == "/mission-say":
                self._mission_say()
            elif path == "/mission-dismiss":
                self._mission_dismiss()
            elif path == "/mission-cancel":
                self._mission_cancel()
            elif path in ("/mission-rerun", "/mission-remove",
                          "/mission-stop", "/mission-resume"):
                self._mission_action(path.split("-", 1)[1])
            elif path == "/chatlog":
                self._chatlog()
            elif path in ("/apps/chat", "/apps/chip", "/apps/open") or APP_API.match(path):
                self._apps_post(path)
            else:
                self._say()
        except ConnectionError:
            pass
        except Exception as e:
            jlog.event("error", where="face_post", path=self.path[:200],
                       error=repr(e)[:500])
            try:
                self._send(json.dumps({"error": str(e)}).encode(),
                           "application/json", 500)
            except ConnectionError:
                pass

    def _locked_out(self):
        # every lock must hold; see THE /say LOCK in the module docstring
        if (not self._host_ok()
                or self.headers.get("Origin") not in OUR_ORIGINS
                or not secrets.compare_digest(
                    self.headers.get("X-Chat-Key") or "", CHAT_KEY)):
            self._send(b'{"error":"forbidden"}', "application/json", 403)
            return True
        return False

    def _content_length(self):
        try:
            return int(self.headers.get("Content-Length") or 0)
        except ValueError:
            return -1

    def _from_gateway(self):
        return self.headers.get("X-Jarvis-Gateway") == "1"

    def _apps_post(self, path):
        # same locks as /say: an app action is an instruction to Jarvis
        if self._locked_out():
            return
        n = self._content_length()
        if n < 0 or n > APP_BODY_MAX:
            self._send(b'{"error":"bad length"}', "application/json", 413)
            return
        try:
            body = json.loads(self.rfile.read(n) or b"{}") if n else {}
        except ValueError:
            self._send(b'{"error":"bad json"}', "application/json", 400)
            return
        if not isinstance(body, dict):
            body = {}
        phone = self._from_gateway()
        if path == "/apps/open":
            # opens on the PC, so never on behalf of the phone; Geir's rule:
            # Chrome, Default profile, a new window
            url = str(body.get("url") or "")
            if phone or not re.match(r"^(https?|vscode|cursor|file):", url, re.I) or len(url) > 4000:
                self._send(b'{"error":"refused"}', "application/json", 403)
                return
            if re.match(r"^(vscode|cursor):", url, re.I):
                os.startfile(url)
            else:
                subprocess.Popen([r"C:\Program Files\Google\Chrome\Application\chrome.exe",
                                  "--profile-directory=Default", "--new-window", url],
                                 stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                 stderr=subprocess.DEVNULL, close_fds=True,
                                 creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            jlog.event("app_open", url=url[:300])
            self._send(b'{"ok":true}', "application/json")
            return
        if path == "/apps/chat":
            app_id = str(body.get("app") or "")
            text = str(body.get("text") or "").strip()[:SAY_MAX_CHARS]
            if not text and not body.get("reset"):
                self._send(b'{"error":"empty"}', "application/json", 400)
                return
            code, obj = app_chat_send(app_id, text, bool(body.get("reset")))
            jlog.event("app_chat", app=app_id, chars=len(text), phone=phone,
                       ok=code == 200)
            self._send(json.dumps(obj).encode(), "application/json", code)
            return
        if path == "/apps/chip":
            # a chip is an allowlisted action from the app's manifest: the
            # page names the chip, never the action or its arguments
            app_id, chip_id = str(body.get("app") or ""), str(body.get("chip") or "")
            m = app_manifest(app_id) if APP_ID.match(app_id) else None
            chip = next((c for c in (m or {}).get("chips") or []
                         if isinstance(c, dict) and str(c.get("id") or c.get("action")) == chip_id), None)
            if not chip:
                self._send(b'{"error":"no such chip"}', "application/json", 404)
                return
            code, out, ctype, hdrs = app_call(app_id, "POST", str(chip.get("action") or chip_id),
                                              {}, dict(chip.get("args") or {}), phone=phone)
            jlog.event("app_chip", app=app_id, chip=chip_id, code=code, phone=phone)
            if code == 200:
                try:
                    said = json.loads(out).get("summary") if ctype == "application/json" else None
                except (ValueError, AttributeError):
                    said = None
                app_note(app_id, f"{m.get('name') or app_id}: {said or chip.get('label')}")
            self._send(out, ctype, code, hdrs)
            return
        app_id, action = APP_API.match(path).groups()
        code, out, ctype, hdrs = app_call(app_id, "POST", action, {}, body, phone=phone)
        jlog.event("app_action", app=app_id, action=action, code=code, phone=phone)
        self._send(out, ctype, code, hdrs)

    def _settings_save(self):
        # same locks as /say; body {file, changes:{key:value}, confirm:[keys]}.
        # Only schema keys are writable; danger keys must be confirmed.
        if self._locked_out():
            return
        n = self._content_length()
        if n <= 0 or n > 65536:
            self._send(b'{"error":"bad length"}', "application/json", 413)
            return
        try:
            body = json.loads(self.rfile.read(n))
            fname, changes = body["file"], body["changes"]
            confirm = set(body.get("confirm") or [])
            spec = SETTINGS_FILES[fname]
            if not isinstance(changes, dict):
                raise ValueError("changes must be an object")
        except (ValueError, KeyError, TypeError):
            self._send(b'{"error":"bad request"}', "application/json", 400)
            return
        fields = {f["key"]: f for f in spec["fields"]}
        clean = {}
        for k, v in changes.items():
            f = fields.get(k)
            if f is None:
                self._send(json.dumps({"error": f"{k}: not editable"}).encode(),
                           "application/json", 400)
                return
            if f["level"] == "danger" and k not in confirm:
                self._send(json.dumps({"error": f"{k}: needs confirmation"}).encode(),
                           "application/json", 409)
                return
            try:
                clean[k] = _coerce(f, v)
            except ValueError as e:
                self._send(json.dumps({"error": f"{k}: {e}"}).encode(),
                           "application/json", 400)
                return
        path = _settings_path(fname)
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            data = {}
        except (OSError, ValueError):
            self._send(b'{"error":"existing file is not valid JSON"}',
                       "application/json", 409)
            return
        data.update(clean)
        if path.exists():
            shutil.copyfile(path, path.with_suffix(".json.bak"))
        tmp = path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n",
                       encoding="utf-8")
        os.replace(tmp, path)
        self._send(json.dumps({"ok": True, "saved": sorted(clean)}).encode(),
                   "application/json")

    def _mission_say(self):
        # same locks as /say; one line of feedback for a running mission
        if self._locked_out():
            return
        n = self._content_length()
        if n <= 0 or n > 4096:
            self._send(b'{"error":"bad length"}', "application/json", 413)
            return
        try:
            body = json.loads(self.rfile.read(n))
            mid, text = str(body["id"]), str(body["text"]).strip()
        except (ValueError, KeyError, TypeError):
            self._send(b'{"error":"bad json"}', "application/json", 400)
            return
        d = MISSION / mid
        m = _load_mission(d) if re.fullmatch(MID_RE, mid) else None
        if not text or not m or m.get("status") != "running":
            self._send(b'{"error":"not running"}', "application/json", 409)
            return
        with open(d / "feedback.jsonl", "a", encoding="utf-8") as f:
            f.write(json.dumps({"text": text[:2000]}) + "\n")
        jlog.conv("in", "mission_panel", text[:2000], stage="delivered",
                  mission=mid)
        self._send(b'{"ok":true}', "application/json")

    def _chatlog(self):
        """The chat panel's black-box line. Same locks as /say. Body:
        {op:"submit", mid, text, files:[names], channel}   logged the moment
            Geir hits send, before uploads or /say run;
        {op:"display", key, kind, text}   a line only the panel shows;
        {op:"verify", items:[{key, kind, text}]}   the render check: any
            shown item whose key is not in the log gets logged now with
            recovered=true. Answers {"ok", "missing":[keys]}."""
        if self._locked_out():
            return
        n = self._content_length()
        if n <= 0 or n > CHATLOG_MAX_BYTES:
            self._send(b'{"error":"bad length"}', "application/json", 413)
            return
        try:
            body = json.loads(self.rfile.read(n))
            op = str(body.get("op") or "")
        except (ValueError, AttributeError):
            self._send(b'{"error":"bad json"}', "application/json", 400)
            return
        missing = []
        if op == "submit":
            files = [str(x)[:300] for x in (body.get("files") or [])][:20]
            key = str(body.get("key") or "")[:120] or None
            ok = jlog.conv("in", str(body.get("channel") or "chat_panel")[:40],
                           str(body.get("text") or ""), attachments=files,
                           stage="submit", key=key,
                           mid=str(body.get("mid") or "")[:64] or None)
            if ok and key and _jkeys is not None:
                _jkeys.add(key)
        elif op == "display":
            key = str(body.get("key") or "")[:120] or None
            kind = str(body.get("kind") or "sys")[:20]
            ok = jlog.conv("in" if kind == "you" else "out", "chat_panel",
                           str(body.get("text") or ""), kind=kind,
                           stage="display", key=key)
            if ok and key and _jkeys is not None:
                _jkeys.add(key)
        elif op == "verify":
            ok = True
            items = body.get("items") or []
            if _jkeys is not None and isinstance(items, list):
                _jkeys.refresh()
                for it in items[:500]:
                    if not isinstance(it, dict):
                        continue
                    key = str(it.get("key") or "")[:120]
                    if not key or _jkeys.has(key):
                        continue
                    kind = str(it.get("kind") or "sys")[:20]
                    if jlog.conv("in" if kind == "you" else "out",
                                 "chat_panel", str(it.get("text") or ""),
                                 kind=kind, stage="recovered", key=key,
                                 recovered=True):
                        _jkeys.add(key)
                    missing.append(key)
                if missing:
                    jlog.event("chatlog_recovered", count=len(missing),
                               keys=missing[:50])
        else:
            self._send(b'{"error":"unknown op"}', "application/json", 400)
            return
        self._send(json.dumps({"ok": bool(ok), "missing": missing}).encode(),
                   "application/json")

    def _mission_dismiss(self):
        # the close button: marks the mission dismissed; backtalk's registry
        # sync then drops it from registry.json
        if self._locked_out():
            return
        n = self._content_length()
        if n <= 0 or n > 4096:
            self._send(b'{"error":"bad length"}', "application/json", 413)
            return
        try:
            mid = str(json.loads(self.rfile.read(n))["id"])
        except (ValueError, KeyError, TypeError):
            self._send(b'{"error":"bad json"}', "application/json", 400)
            return
        d = MISSION / mid
        m = _load_mission(d) if re.fullmatch(MID_RE, mid) else None
        if not m or m.get("status") in ("running", "queued", "hung"):
            self._send(b'{"error":"not closable"}', "application/json", 409)
            return
        (d / "dismissed").write_text("1")
        self._send(b'{"ok":true}', "application/json")

    def _mission_action(self, action):
        """RERUN (relaunch from the start with the same brief) and REMOVE
        (take it off the list; a hung one is stopped first). Same locks as
        /say. Runs backtalk's mission.py in the voice line's venv, since
        only it holds the queue, the registry and the launch logic."""
        if self._locked_out():
            return
        n = self._content_length()
        if n <= 0 or n > 4096:
            self._send(b'{"error":"bad length"}', "application/json", 413)
            return
        try:
            body = json.loads(self.rfile.read(n))
            mid = str(body["id"])
            note = str(body.get("note") or "")[:2000]
        except (ValueError, KeyError, TypeError, AttributeError):
            self._send(b'{"error":"bad json"}', "application/json", 400)
            return
        if not re.fullmatch(MID_RE, mid) or not (MISSION / mid).is_dir():
            self._send(b'{"error":"bad id"}', "application/json", 400)
            return
        py = BUS / ".venv" / "Scripts" / "python.exe"
        if not py.exists():
            py = BUS / ".venv" / "bin" / "python"
        argv = [str(py), "-m", "backtalk.mission", action, mid]
        if action == "resume" and note:
            argv.append(note)
        try:
            r = subprocess.run(argv,
                               cwd=str(BUS), capture_output=True, text=True,
                               timeout=60, env={**os.environ,
                                                "PYTHONIOENCODING": "utf-8"},
                               creationflags=getattr(subprocess,
                                                     "CREATE_NO_WINDOW", 0))
            out = json.loads((r.stdout or "").strip().splitlines()[-1])
        except (OSError, ValueError, IndexError,
                subprocess.TimeoutExpired) as e:
            jlog.event("error", where="mission_" + action, id=mid,
                       error=repr(e)[:300])
            self._send(json.dumps({"error": f"{action} failed"}).encode(),
                       "application/json", 500)
            return
        jlog.event("mission_" + action + "_clicked", id=mid,
                   ok=bool(out.get("ok")), new_id=out.get("new_id"),
                   note=out.get("note"))
        self._send(json.dumps(out).encode(), "application/json",
                   200 if out.get("ok") else 409)

    def _mission_cancel(self):
        # the cancel button on a queued (dormant) mission: it never starts.
        # The stop file is what backtalk's queue honours; the status flip
        # makes the face show it at once.
        if self._locked_out():
            return
        n = self._content_length()
        if n <= 0 or n > 4096:
            self._send(b'{"error":"bad length"}', "application/json", 413)
            return
        try:
            mid = str(json.loads(self.rfile.read(n))["id"])
        except (ValueError, KeyError, TypeError):
            self._send(b'{"error":"bad json"}', "application/json", 400)
            return
        if not re.fullmatch(MID_RE, mid):
            self._send(b'{"error":"bad id"}', "application/json", 400)
            return
        d = MISSION / mid
        with _QueueLock():
            m = _load_mission(d, overlay=False)
            if not m or m.get("status") != "queued":
                self._send(b'{"error":"not queued"}', "application/json", 409)
                return
            (d / "stop").write_text("stop")
            m["status"] = "cancelled"
            m["updated"] = time.time()
            evs = m.setdefault("events", [])
            evs.append({"n": max([e.get("n", 0) for e in evs] or [0]) + 1,
                        "t": time.time(), "kind": "status",
                        "text": "Cancelled from the face before it started."})
            tmp = d / "mission.json.c.tmp"
            tmp.write_text(json.dumps(m), encoding="utf-8")
            os.replace(tmp, d / "mission.json")
        self._send(b'{"ok":true}', "application/json")

    def _prefs(self):
        # same locks as /say; a small JSON body of known boolean keys only
        if self._locked_out():
            return
        n = self._content_length()
        if n <= 0 or n > 1024:
            self._send(b'{"error":"bad length"}', "application/json", 413)
            return
        try:
            body = json.loads(self.rfile.read(n))
            if not isinstance(body, dict):
                raise ValueError
        except ValueError:
            self._send(b'{"error":"bad json"}', "application/json", 400)
            return
        prefs = read_prefs()
        for k in PREF_KEYS:
            if k in body:
                prefs[k] = bool(body[k])
        tmp = BUS / ".voice_prefs.tmp"
        tmp.write_text(json.dumps(prefs), encoding="utf-8")
        for i in range(20):
            try:
                os.replace(tmp, BUS / ".voice_prefs")
                break
            except PermissionError:      # a reader holds it open (Windows)
                if i == 19:
                    raise
                time.sleep(0.05)
        self._send(json.dumps(prefs).encode(), "application/json")

    def _upload(self):
        # One raw file per request. application/octet-stream is not a
        # CORS-safelisted type, so like /say it forces a preflight we never
        # answer, on top of the key, Host and Origin locks.
        if self._locked_out():
            return
        ctype = (self.headers.get("Content-Type") or "").split(";")[0]
        if ctype.strip().lower() != "application/octet-stream":
            self._send(b'{"error":"octet-stream only"}', "application/json", 415)
            return
        n = self._content_length()
        if n <= 0 or n > UPLOAD_MAX_BYTES:
            self._send(b'{"error":"bad length"}', "application/json", 413)
            return
        if MOCK is not None:
            self._send(b'{"error":"mock mode, no voice line"}',
                       "application/json", 409)
            return
        name = safe_upload_name(self.headers.get("X-File-Name"))
        UPLOADS.mkdir(parents=True, exist_ok=True)
        prune_uploads()
        dest = UPLOADS / f"{time.strftime('%Y%m%d-%H%M%S')}-{secrets.token_hex(4)}-{name}"
        left = n
        with open(dest, "wb") as f:
            while left > 0:
                chunk = self.rfile.read(min(65536, left))
                if not chunk:
                    break
                f.write(chunk)
                left -= len(chunk)
        if left:
            dest.unlink(missing_ok=True)
            jlog.event("upload_failed", name=name, size=n, why="cut short")
            self._send(b'{"error":"upload cut short"}', "application/json", 400)
            return
        jlog.event("upload", name=name, size=n, path=str(dest.resolve()))
        self._send(json.dumps({"path": str(dest.resolve()), "name": name,
                               "size": n}).encode(), "application/json")

    def _say(self):
        if self.path.split("?")[0] != "/say":
            self._send(b"not found", "text/plain", 404)
            return
        if self._locked_out():
            return
        ctype = (self.headers.get("Content-Type") or "").split(";")[0]
        if ctype.strip().lower() != "application/json":
            self._send(b'{"error":"json only"}', "application/json", 415)
            return
        n = self._content_length()
        if n <= 0 or n > SAY_MAX_BYTES:
            self._send(b'{"error":"bad length"}', "application/json", 413)
            return
        try:
            body = json.loads(self.rfile.read(n))
            text = str(body.get("text") or "")
            names = body.get("files") or []
            mid = str(body.get("mid") or "")[:64] or None
        except (ValueError, AttributeError):
            self._send(b'{"error":"bad json"}', "application/json", 400)
            return
        # Black box first, before any check can drop it. Phone lines
        # arrive here through the gateway and are logged by this too.
        jlog.conv("in", "say", text,
                  attachments=names if isinstance(names, list) else None,
                  stage="delivered", mid=mid,
                  via="gateway" if self.headers.get("X-Jarvis-Gateway")
                  else None)

        def refuse(code, msg):
            jlog.event("say_refused", mid=mid, why=msg)
            self._send(json.dumps({"error": msg}).encode(),
                       "application/json", code)
        if not isinstance(names, list) or len(names) > UPLOAD_MAX_FILES:
            refuse(400, "bad files")
            return
        files = [resolve_upload(p) for p in names]
        if any(f is None for f in files):
            refuse(400, "unknown file")
            return
        text = " ".join(text.split())
        if (not text and not files) or len(text) > SAY_MAX_CHARS:
            refuse(400, "empty or too long")
            return
        if MOCK is not None:
            refuse(409, "mock mode, no voice line")
            return
        if files:
            # The inbox is one line of text, so attachments travel as paths
            # the agent can open with its own file tools (images included).
            listed = "; ".join(str(f) for f in files)
            text = (text + " " if text else "") + f"[Attached files, read them: {listed}]"
        try:
            append_inbox(text, mid)
        except OSError as e:
            jlog.event("error", where="append_inbox", mid=mid, error=str(e))
            raise
        self._send(json.dumps({"ok": True, "text": text}).encode(),
                   "application/json")

    def _present_media(self, raw):
        name = urllib.parse.unquote(raw)
        target = PRESENT / "media" / name
        if ("/" in name or "\\" in name
                or target.suffix.lower() not in (PRESENT_IMAGE_TYPES | PRESENT_VIDEO_TYPES | PRESENT_AUDIO_TYPES)
                or not target.is_file()):
            self._send(b"not found", "text/plain", 404)
            return
        ctype = mimetypes.guess_type(name)[0] or "application/octet-stream"
        size = target.stat().st_size
        rng = self.headers.get("Range") or ""
        m = re.fullmatch(r"bytes=(\d*)-(\d*)", rng.strip())
        if m and (m.group(1) or m.group(2)):
            # video elements ask for byte ranges so a clip can seek and start fast
            if m.group(1):
                start = int(m.group(1))
                end = int(m.group(2)) if m.group(2) else size - 1
            else:
                start, end = max(0, size - int(m.group(2))), size - 1
            end = min(end, size - 1)
            if start > end or start >= size:
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{size}")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            with open(target, "rb") as f:
                f.seek(start)
                body = f.read(end - start + 1)
            self.send_response(206)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(size))
        self.end_headers()
        with open(target, "rb") as f:
            while True:
                chunk = f.read(65536)
                if not chunk:
                    break
                self.wfile.write(chunk)

    def _static(self, path):
        if path == "/":
            path = "/index.html"
        target = (HERE / path.lstrip("/")).resolve()
        if target != HERE and HERE not in target.parents:
            self._send(b"not found", "text/plain", 404)
            return
        if target.is_dir():
            target = target / "index.html"
        if not target.is_file():
            self._send(b"not found", "text/plain", 404)
            return
        ctype = mimetypes.guess_type(str(target))[0] or \
            "application/octet-stream"
        self._send(target.read_bytes(), ctype)

    def _send(self, body, ctype, code=200, headers=None):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Cache-Control", "no-store")
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):
        pass


if __name__ == "__main__":
    mode = f"MOCK={MOCK}" if MOCK else f"bus: {BUS}"
    root = f"http://127.0.0.1:{PORT}/"
    # The browser opens on the configured face; the gallery stays at "/" for switching.
    face = CFG.get("face", "")
    url = f"{root}faces/{face}/" if face and (HERE / "faces" / face / "index.html").exists() else root
    # ALREADY RUNNING IS NOT AN ERROR, and treating it as one was the whole
    # bug. Closing the browser tab does not stop this server; it keeps going
    # headless. Relaunching then failed to bind, died before the line that
    # opens the browser, and took the traceback with it when the launcher
    # window closed. The end-user symptom was "I can hear my agent but the
    # face never shows up", with the face running perfectly the entire time.
    try:
        srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    except OSError as e:
        if e.errno not in (errno.EADDRINUSE, errno.EACCES):
            raise
        # Something holds the port. Ask it whether it is us before claiming
        # anything: a stranger on this port is a different problem and
        # deserves a different sentence.
        mine = False
        try:
            with urllib.request.urlopen(root + "state", timeout=2) as r:
                mine = r.status == 200
        except Exception:
            mine = False
        if mine:
            print(f"already running at {root}  opening it instead", flush=True)
            if not NO_OPEN:
                webbrowser.open(url)
            sys.exit(0)
        print(f"port {PORT} is taken by something that is not this server.",
              flush=True)
        print("Close whatever is using it, or set a different \"port\" in "
              "ai-visualizer.json.", flush=True)
        sys.exit(1)
    srv.allow_reuse_address = True
    print(f"ai-visualizer on {root}  opening {url}  ({mode})  Ctrl-C stops", flush=True)
    jlog.event("face_up", pid=os.getpid(), port=PORT, mode=mode)
    if not NO_OPEN:
        threading.Timer(0.6, lambda: webbrowser.open(url)).start()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
