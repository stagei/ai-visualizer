"""Voice Studio backend: tune the live Kokoro voice through .voice_tuning.

.voice_tuning is the feature/norwegian-voice branch's file: {"en": {...},
"no": {...}} with keys voice, blend_voice, blend, speed, pause_ms, pitch_st,
expr. The live mouth.py (Voice Studio hook) applies en voice, speed and
pause_ms to the next sentence; the rest need that branch.

Previews render in a venv subprocess (backtalk.voice_preview) on a background
thread; the page polls preview_status and plays the WAV itself, so the live
voice line is never used.
"""
import json
import os
import re
import sys
import threading
import time
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "_lib"))
import jarvis_backend as jb  # noqa: E402

# Test hook: point the tuning file elsewhere (the live file is never touched).
TUNING_ENV = "JARVIS_VOICE_TUNING"
KEYS = ("voice", "blend_voice", "blend", "speed", "pause_ms", "pitch_st", "expr")
RANGES = {"speed": (0.6, 1.5), "pause_ms": (0, 1000), "pitch_st": (-6.0, 6.0),
          "expr": (0.5, 2.5), "blend": (0.0, 1.0)}
LIVE_KEYS = ("voice", "speed", "pause_ms")
BRANCH_NOTE = "needs the Norwegian voice branch (feature/norwegian-voice)"
ACCENTS = {"a": "American English", "b": "British English"}
CATALOG = {
    "a": ["af_alloy", "af_aoede", "af_bella", "af_heart", "af_jessica", "af_kore",
          "af_nicole", "af_nova", "af_river", "af_sarah", "af_sky", "am_adam",
          "am_echo", "am_eric", "am_fenrir", "am_liam", "am_michael", "am_onyx",
          "am_puck", "am_santa"],
    "b": ["bf_alice", "bf_emma", "bf_isabella", "bf_lily", "bm_daniel", "bm_fable",
          "bm_george", "bm_lewis"],
}
VOICE_RE = re.compile(r"^[ab][fm]_[a-z]{2,20}$")
SAMPLES = [
    "Good evening, sir. All systems are running as they should, and the build finished without a single error.",
    "Right, sir. The mission is launched. I'll tell you the moment it lands.",
    "Bad news, sir. The deploy failed on the second server. I'm already on it.",
    "Three new mails, sir. One from the bank, two you can safely ignore.",
]
MAX_PREVIEWS = 20
MAX_TEXT = 600

_jobs = {}
_jobs_lock = threading.Lock()
_render_lock = threading.Lock()
_last_test = {"id": ""}


def _tuning_path(ctx):
    return Path(os.environ.get(TUNING_ENV) or Path(ctx["bus"]) / ".voice_tuning")


def _cfg(ctx):
    c = jb.read_json(Path(ctx["backtalk"]) / "backtalk.json", {}) or {}
    try:
        speed = float(c.get("speed") or 1.0)
    except (TypeError, ValueError):
        speed = 1.0
    el = c.get("elevenlabs") if isinstance(c.get("elevenlabs"), dict) else {}
    return {"voice": str(c.get("voice") or "bm_lewis"), "speed": speed,
            "language": str(c.get("voice_language") or "en"),
            "elevenlabs": bool(el.get("enabled") and el.get("voice_id"))}


def _defaults(cfg):
    return {"voice": cfg["voice"], "blend_voice": "", "blend": 0.0, "speed": cfg["speed"],
            "pause_ms": 0, "pitch_st": 0.0, "expr": 1.0}


def _installed():
    roots = [os.environ.get("HF_HUB_CACHE"), os.environ.get("HUGGINGFACE_HUB_CACHE"),
             os.environ.get("HF_HOME") and os.path.join(os.environ["HF_HOME"], "hub"),
             os.path.join(os.path.expanduser("~"), ".cache", "huggingface", "hub")]
    got = set()
    for r in filter(None, roots):
        for p in Path(r).glob("models--hexgrad--Kokoro-82M/snapshots/*/voices/*.pt"):
            got.add(p.stem)
    return got


def _voices(cfg):
    inst = _installed()
    accent = cfg["voice"][:1]
    names = sorted(set(CATALOG["a"] + CATALOG["b"]) | {v for v in inst if VOICE_RE.match(v)})
    return [{"id": v, "accent": v[0], "language": ACCENTS.get(v[0], v[0]),
             "gender": "female" if v[1] == "f" else "male", "installed": v in inst,
             "live": v[0] == accent and v in inst} for v in names]


def _clean(values, cfg):
    """Known keys only, numbers clamped to the branch's ranges."""
    out = {}
    for k in KEYS:
        if k not in (values or {}):
            continue
        v = values[k]
        if k in RANGES:
            try:
                lo, hi = RANGES[k]
                out[k] = round(min(hi, max(lo, float(v))), 3)
            except (TypeError, ValueError):
                pass
        elif isinstance(v, str) and (v == "" or VOICE_RE.match(v)):
            out[k] = v
    return out


def _saved(ctx):
    d = jb.read_json(_tuning_path(ctx), None)
    return d if isinstance(d, dict) else None


def _current(ctx, cfg):
    t = _defaults(cfg)
    en = (_saved(ctx) or {}).get("en")
    t.update(_clean(en if isinstance(en, dict) else {}, cfg))
    return t


def _write_tuning(ctx, data):
    p = _tuning_path(ctx)
    prev = _saved(ctx)
    jb.write_json(Path(ctx["data_dir"]) / "undo.json", {"existed": p.exists(), "data": prev})
    if data:
        jb.write_json(p, data)
    elif p.exists():
        p.unlink()


def _note(ctx, text):
    if not os.environ.get(TUNING_ENV):   # a test run must not talk into the live feed
        ctx["note"](text)


# ---- presets ---------------------------------------------------------------

def _presets_path(ctx):
    return Path(ctx["data_dir"]) / "presets.json"


def _presets(ctx):
    d = jb.read_json(_presets_path(ctx), {}) or {}
    return d.get("presets") if isinstance(d.get("presets"), list) else []


def _put_presets(ctx, items):
    jb.write_json(_presets_path(ctx), {"presets": items})


def _rating(v):
    try:
        return min(5, max(0, int(v)))
    except (TypeError, ValueError):
        return 0


# ---- previews --------------------------------------------------------------

def _previews_dir(ctx):
    d = Path(ctx["data_dir"]) / "previews"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _prune(ctx):
    wavs = sorted(_previews_dir(ctx).glob("*.wav"), key=lambda p: p.stat().st_mtime, reverse=True)
    for p in wavs[MAX_PREVIEWS:]:
        try:
            p.unlink()
        except OSError:
            pass


def _render_job(ctx, job_id, text, voice, speed, pause):
    out = _previews_dir(ctx) / f"{job_id}.wav"
    with _render_lock:   # one Kokoro process at a time
        _jobs[job_id]["state"] = "running"
        t0 = time.time()
        try:
            code, so, se = jb.run([ctx["venv_python"], "-m", "backtalk.voice_preview", "--text", text,
                                   "--voice", voice, "--speed", f"{speed:.3f}", "--pause", f"{pause:.3f}",
                                   "--out", out], timeout=240, cwd=ctx["backtalk"])
            res = next((_json_line(line) for line in reversed(so.splitlines()) if line.startswith("{")), None) or {}
            if code == 0 and res.get("ok") and out.exists():
                _jobs[job_id].update(state="done", seconds=res.get("seconds"),
                                     took=round(time.time() - t0, 1))
            else:
                err = res.get("error") or (se.strip().splitlines() or ["render failed"])[-1]
                _jobs[job_id].update(state="error", error=str(err)[:300])
        except Exception as e:
            _jobs[job_id].update(state="error", error=f"{type(e).__name__}: {e}"[:300])
    _prune(ctx)
    ctx["log"]("voice_preview", id=job_id, state=_jobs[job_id]["state"], voice=voice)


def _json_line(line):
    try:
        return json.loads(line)
    except ValueError:
        return None


def _start_render(ctx, text, voice, speed, pause):
    text = re.sub(r"\s+", " ", str(text or "")).strip()[:MAX_TEXT] or SAMPLES[0]
    if not isinstance(voice, str) or not VOICE_RE.match(voice):
        return None, "unknown voice"
    try:
        speed = min(1.5, max(0.6, float(speed)))
        pause = min(1.0, max(0.0, float(pause or 0)))
    except (TypeError, ValueError):
        return None, "speed and pause must be numbers"
    job_id = time.strftime("%Y%m%d%H%M%S") + "-" + uuid.uuid4().hex[:6]
    with _jobs_lock:
        _jobs[job_id] = {"state": "queued", "voice": voice, "speed": speed, "pause": pause,
                         "t": time.time()}
        for k in sorted(_jobs, key=lambda k: _jobs[k]["t"])[:-50]:
            _jobs.pop(k, None)
    threading.Thread(target=_render_job, args=(ctx, job_id, text, voice, speed, pause),
                     daemon=True).start()
    return job_id, None


def _job_status(ctx, job_id):
    if not re.match(r"^[0-9]{14}-[0-9a-f]{6}$", job_id or ""):
        return None
    j = _jobs.get(job_id)
    if j:
        return {"id": job_id, **{k: v for k, v in j.items() if k != "t"}}
    if (_previews_dir(ctx) / f"{job_id}.wav").exists():
        return {"id": job_id, "state": "done"}
    return None


# ---- contract --------------------------------------------------------------

def status(ctx):
    vp = Path(ctx["venv_python"])
    if not (vp.parent.parent / "Lib" / "site-packages" / "kokoro").is_dir():
        return {"state": "off", "badge": 0, "note": "Kokoro is not installed in the backtalk venv"}
    cfg = _cfg(ctx)
    if cfg["elevenlabs"]:
        return {"state": "warn", "badge": 0,
                "note": "ElevenLabs is the live voice; tuning only shapes the Kokoro fallback"}
    return {"state": "ok", "badge": 0, "note": ""}


def handle(method, action, query, body, ctx):
    cfg = _cfg(ctx)
    body = body if isinstance(body, dict) else {}
    if method == "GET":
        if action == "tuning":
            saved = _saved(ctx)
            return {"current": _current(ctx, cfg), "saved": saved, "exists": saved is not None,
                    "config": {"voice": cfg["voice"], "speed": cfg["speed"]},
                    "defaults": _defaults(cfg), "ranges": RANGES,
                    "live_keys": list(LIVE_KEYS), "branch_note": BRANCH_NOTE,
                    "language": cfg["language"], "elevenlabs": cfg["elevenlabs"],
                    "samples": SAMPLES, "last_test": _last_test["id"],
                    "undo": (Path(ctx["data_dir"]) / "undo.json").exists()}
        if action == "voices":
            return {"voices": _voices(cfg), "accent": cfg["voice"][:1],
                    "accent_name": ACCENTS.get(cfg["voice"][:1], "")}
        if action == "presets":
            return {"presets": _presets(ctx)}
        if action == "preview_status":
            s = _job_status(ctx, query.get("id"))
            return s if s else (404, {"error": "no such preview"})
        if action == "preview":
            s = _job_status(ctx, query.get("id"))
            p = _previews_dir(ctx) / f"{query.get('id')}.wav"
            if not s or s["state"] != "done" or not p.exists():
                return 404, {"error": "no such preview"}
            return 200, p.read_bytes(), "audio/wav"
        return 404, {"error": "unknown action"}

    if action == "render":
        job_id, err = _start_render(ctx, body.get("text"), body.get("voice"),
                                    body.get("speed", 1.0), body.get("pause", 0))
        return {"id": job_id, "state": "queued"} if job_id else (400, {"error": err})
    if action == "render_current":
        t = _current(ctx, cfg)
        job_id, err = _start_render(ctx, SAMPLES[0], t["voice"], t["speed"], t["pause_ms"] / 1000)
        if not job_id:
            return 400, {"error": err}
        _last_test["id"] = job_id
        return {"id": job_id, "message": f"Rendering a test of {t['voice']} at speed {t['speed']}; "
                                         f"play it in Voice Studio"}
    if action == "apply":
        values = dict(body)
        if "pause" in values and "pause_ms" not in values:
            try:
                values["pause_ms"] = float(values["pause"]) * 1000
            except (TypeError, ValueError):
                return 400, {"error": "pause must be a number"}
        new = _clean(values, cfg)
        v = new.get("voice")
        live = {x["id"] for x in _voices(cfg) if x["live"]}
        if v and v != cfg["voice"] and v not in live:
            return 400, {"error": f"{v} cannot go live: it must be installed (preview it once) "
                                  f"and match the loaded accent ({ACCENTS.get(cfg['voice'][:1], '?')})"}
        saved = _saved(ctx) or {}
        en = _current(ctx, cfg)
        en.update(new)
        saved["en"] = en
        _write_tuning(ctx, saved)
        _note(ctx, f"Voice tuning changed: {en['voice']}, speed {en['speed']}, "
                   f"pause {en['pause_ms'] / 1000:.2f} s")
        return {"ok": True, "current": en}
    if action == "reset":
        saved = _saved(ctx) or {}
        saved.pop("en", None)
        _write_tuning(ctx, saved)
        _note(ctx, "Voice tuning reset to config")
        return {"ok": True, "message": "Voice tuning reset to the config voice and speed"}
    if action == "undo":
        u = jb.read_json(Path(ctx["data_dir"]) / "undo.json", None)
        if not isinstance(u, dict):
            return 409, {"error": "nothing to undo"}
        p = _tuning_path(ctx)
        if u.get("existed") and isinstance(u.get("data"), dict):
            jb.write_json(p, u["data"])
        elif p.exists():
            p.unlink()
        (Path(ctx["data_dir"]) / "undo.json").unlink()
        _note(ctx, "Voice tuning change undone")
        return {"ok": True}
    if action == "save_preset":
        name = re.sub(r"\s+", " ", str(body.get("name") or "")).strip()[:60]
        if not name:
            return 400, {"error": "name the preset"}
        s = body.get("settings") if isinstance(body.get("settings"), dict) else {}
        if "pause" in s and "pause_ms" not in s:
            try:
                s = {**s, "pause_ms": float(s["pause"]) * 1000}
            except (TypeError, ValueError):
                pass
        settings = _clean(s, cfg)
        if not settings.get("voice"):
            return 400, {"error": "a preset needs a voice"}
        items = [p for p in _presets(ctx) if p.get("name") != name]
        items.append({"name": name, "lang": "en", "voice": settings["voice"],
                      "rating": _rating(body.get("rating")), "settings": settings, "saved": time.time()})
        _put_presets(ctx, items)
        return {"ok": True, "presets": items}
    if action == "delete_preset":
        name = str(body.get("name") or "")
        items = _presets(ctx)
        keep = [p for p in items if p.get("name") != name]
        if len(keep) == len(items):
            return 404, {"error": "no such preset"}
        _put_presets(ctx, keep)
        return {"ok": True, "presets": keep}
    if action == "rate":
        items = _presets(ctx)
        hit = next((p for p in items if p.get("name") == body.get("name")), None)
        if not hit:
            return 404, {"error": "no such preset"}
        hit["rating"] = _rating(body.get("rating"))
        _put_presets(ctx, items)
        return {"ok": True, "presets": items}
    return 404, {"error": "unknown action"}
