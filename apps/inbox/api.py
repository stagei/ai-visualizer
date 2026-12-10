"""Unified Inbox backend: a thin HTTP layer over backtalk/backtalk/mailcal.py
(the mail connector shared with the Daily Plan app). Headers only; writes are
refused while an account is read_only (see README.md)."""
import importlib.util
import sys
import threading
from pathlib import Path

MAILCAL = Path(__file__).resolve().parents[3] / "backtalk" / "backtalk" / "mailcal.py"
_lock = threading.Lock()


def _mc():
    """mailcal loaded by path once per file version, so its refresh threads
    and caches survive reloads of this file."""
    mt = MAILCAL.stat().st_mtime
    with _lock:
        mod = sys.modules.get("jarvis_mailcal")
        if mod is None or getattr(mod, "_mtime", None) != mt:
            spec = importlib.util.spec_from_file_location("jarvis_mailcal", MAILCAL)
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            mod._mtime = mt
            sys.modules["jarvis_mailcal"] = mod
        return mod


def _yes(v):
    return v is True or str(v).lower() in ("1", "true", "yes", "on")


def _int(v, default, lo, hi):
    try:
        return max(lo, min(hi, int(v)))
    except (TypeError, ValueError):
        return default


def _get(mc, action, q):
    if action == "list":
        return mc.list_rows(q.get("account", ""), _yes(q.get("unread")), q.get("q", "").strip()[:100],
                            q.get("sender", "").strip()[:200], q.get("sort", "-date"),
                            _int(q.get("limit"), 100, 1, 500), _int(q.get("offset"), 0, 0, 100000))
    if action == "accounts":
        return {"accounts": mc.accounts_info()}
    if action == "link":
        return mc.deep_link(q.get("account", ""), q.get("id", ""), q.get("kind", "open"),
                            q.get("to", "")[:300], q.get("subject", "")[:300])
    if action == "cleanup_preview":
        return mc.cleanup_preview(q.get("account", ""))
    return None


def _post(mc, action, b, ctx):
    dry = _yes(b.get("dry_run"))
    acc = str(b.get("account") or "")
    if action == "refresh":
        return mc.refresh(acc or None)
    if action in ("trash", "archive"):
        r = getattr(mc, action)(acc, b.get("ids") or [], dry)
        ctx["log"]("inbox_action", op=action, account=acc, count=r["count"], dry_run=dry)
        return r
    if action == "undo":
        r = mc.undo(str(b.get("action_id") or ""), dry)
        ctx["log"]("inbox_action", op="undo", account=r["account"], count=r["count"], dry_run=dry)
        return r
    if action == "cleanup_apply":
        r = mc.cleanup_apply(acc, b.get("rule_ids") or [], b.get("confirm") is True, dry)
        ctx["log"]("inbox_action", op="cleanup_apply", account=acc, count=r["count"], dry_run=dry)
        return r
    if action == "cleanup_preview_post":
        return mc.cleanup_preview(acc)
    if action == "link":
        return mc.deep_link(acc, str(b.get("id") or ""), str(b.get("kind") or "open"), create=True)
    return None


def handle(method, action, query, body, ctx):
    mc = _mc()
    try:
        r = _get(mc, action, query or {}) if method == "GET" else _post(mc, action, body or {}, ctx)
        return r if r is not None else (404, {"error": "no such action"})
    except mc.ReadOnly as e:
        return 403, {"error": str(e), "read_only": True}
    except (ValueError, LookupError) as e:
        return 400, {"error": str(e)}
    except Exception as e:  # noqa: BLE001
        ctx["log"]("error", where="inbox_api", action=action, error=f"{type(e).__name__}: {e}"[:300])
        return 500, {"error": f"{type(e).__name__}: {e}"[:300]}


def status(ctx):
    return _mc().status()
