"""Daily Plan backend. The work lives in backtalk/backtalk/apps_plan.py
(standard library only), loaded here by path; a build runs as a venv
subprocess because it takes several seconds."""
import importlib.util
import subprocess
from pathlib import Path

_mod = {}
_jobs = {}


def _plan(ctx):
    p = Path(ctx["backtalk"]) / "backtalk" / "apps_plan.py"
    mtime = p.stat().st_mtime
    if _mod.get("mtime") != mtime:
        spec = importlib.util.spec_from_file_location("jarvis_apps_plan_lib", p)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        _mod.update(mtime=mtime, mod=mod)
    return _mod["mod"]


def _day(ap, s):
    try:
        return ap.resolve_date(s)
    except ValueError:
        return None


def _spawn_build(ap, ctx, day):
    job = _jobs.get(day)
    if (job and job.poll() is None) or ap.building(day):
        return False
    _jobs[day] = subprocess.Popen(
        [str(ctx["venv_python"]), "-m", "backtalk.apps_plan", "build", "--date", day.isoformat()],
        cwd=str(ctx["backtalk"]), stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    return True


def handle(method, action, query, body, ctx):
    ap = _plan(ctx)
    body = body or {}
    day = _day(ap, (query or {}).get("date") or body.get("date"))
    if day is None:
        return 400, {"error": "bad date"}
    today = ap.now().date()
    job = _jobs.get(day)
    busy = bool(job and job.poll() is None) or ap.building(day)

    if method == "GET" and action == "today":
        p = ap.plan(day)
        ack = ap.seen_on_phone(day) if ctx["phone"] and p and day == today else ap.ack_state(day)
        return {"date": day.isoformat(), "today": today.isoformat(), "now": ap.iso(ap.now()),
                "plan": p, "ack": ack, "building": busy, "settings": ap.settings(),
                "sms": ap.preview(day)}
    if method == "GET" and action == "sources":
        return {"date": day.isoformat(), "building": busy, "sources": ap.sources(day)}
    if action == "sms_preview" and method == "GET" or action == "sms_preview_post" and method == "POST":
        return ap.preview(day)
    if method != "POST":
        return 405, {"error": "use POST"}

    if action == "build":
        started = _spawn_build(ap, ctx, day)
        return {"ok": True, "building": True, "started": started, "date": day.isoformat()}
    if action == "ack":
        if day != today:
            return 400, {"error": "only today's plan can be acknowledged"}
        via = "phone" if ctx["phone"] else str(body.get("via") or "face")
        a = ap.ack(via if via in ap.VIA else "face", day)
        ctx["note"](f"Daily Plan acknowledged ({a['via']}).")
        return {"ok": True, "ack": a}
    if action == "remind":
        r = ap.send_now(confirm=body.get("confirm") is True, text=body.get("text"),
                        quiet_ok=body.get("quiet_ok") is True)
        ctx["log"]("plan_sms_manual", sent=bool(r.get("sent")), segments=r.get("segments"),
                   error=(r.get("error") or "")[:120])
        if r.get("sent"):
            ctx["note"](f"Daily Plan sent by SMS ({r['segments']} segment(s)).")
        return r
    if action == "settings":
        try:
            s = ap.save_settings(redact=body.get("redact") if isinstance(body.get("redact"), bool) else None,
                                 days_off=body.get("days_off") if isinstance(body.get("days_off"), list) else None)
        except ValueError:
            return 400, {"error": "days_off takes mon..sun or YYYY-MM-DD"}
        return {"ok": True, "settings": s, "sms": ap.preview(day)}
    return 404, {"error": "no such action"}


def status(ctx):
    ap = _plan(ctx)
    n = ap.now()
    p = ap.plan(n.date())
    acked = ap.ack_state(n.date())["acked"]
    bad = [s["name"] for s in (p or {}).get("sources", []) if s.get("status") == "error"]
    badge = 1 if p and not acked and n.hour >= 7 else 0
    note = ("source failed: " + ", ".join(bad)) if bad else ("today's plan not acknowledged" if badge else "")
    return {"state": "warn" if bad else "ok", "badge": badge, "note": note}
