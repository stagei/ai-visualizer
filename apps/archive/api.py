"""Missions Archive backend. Every folder in <bus>/.voice_mission is indexed
into SQLite at <bus>/.voice_archive/missions.db (FTS5 when this sqlite3 build
has it, LIKE search otherwise). The mission folders are only read; the writes
are the index, stars (data_dir), relaunch (through backtalk.mission in the
venv) and the OneDrive backup zip."""
import json
import os
import re
import sqlite3
import sys
import threading
import time
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "_lib"))
import jarvis_backend as jb  # noqa: E402

SCHEMA = 1
BACKUP_DIR = Path(r"D:\OneDrive - Personal\OneDrive\Jarvis Backups")
BACKUP_KEEP = 14
STALE_S = 3600
SCAN_EVERY_S = 30
PAGE = 150
MID = re.compile(r"^[A-Za-z0-9_-]{1,40}$")
TERMINAL = ("done", "stopped", "failed", "crashed", "cancelled")
GROUPS = {"done": ("done",), "failed": ("failed", "crashed", "lost"),
          "stopped": ("stopped", "cancelled"), "running": ("running", "queued")}
WRITE_TOOL = re.compile(r"edit|create|write|replace|patch|delete|move|rename", re.I)
# a whole tool detail that is one path: C:\ or C:/, \\server\, or /a/b
PATHLIKE = re.compile(r"^(?:[A-Za-z]:[\\/]|\\\\\w|~?/[\w.-]+/)[^\r\n\t\"*?<>|]*$")
PATH_ARGS = ("path", "file_path", "filePath", "file", "target_file", "paths")
SIG_FILES = ("mission.json", "events.jsonl", "result.md", "plan.md", "touched.json", "watchdog.json")
# same redaction as backtalk/mission.py, for anything shown on the page
SECRET = re.compile(r"(gh[pousr]_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{20,}|"
                    r"(?i:(?:token|password|secret|api[_-]?key)\s*[=:]\s*)\S+)")
LAUNCH = ("import json, sys\n"
          "from backtalk import mission\n"
          "a = json.loads(sys.stdin.buffer.read().decode('utf-8'))\n"
          "mid, why = mission.launch(a['task'], title=a['title'], model=a['model'],\n"
          "    max_s=a['max_s'], then=a['then'], priority=a['priority'])\n"
          "print(json.dumps({'id': mid, 'why': why}))\n")

_lock = threading.Lock()
_init_lock = threading.Lock()
# indexing: a pass is running; working: it is actually re-indexing missions
_st = {"indexing": False, "working": False, "last_scan": 0.0, "force_again": False, "error": "",
       "fts": None, "inited": set(), "stale": (0.0, [])}
_backup = {"running": False}


def _red(s, n):
    s = SECRET.sub("[redacted]", str(s or ""))
    return s if len(s) <= n else s[:n - 1] + "\u2026"


def _mroot(ctx):
    return Path(ctx["bus"]) / ".voice_mission"


def _db_path(ctx):
    return Path(ctx["bus"]) / ".voice_archive" / "missions.db"


def _has_fts():
    if _st["fts"] is None:
        try:
            sqlite3.connect(":memory:").execute("CREATE VIRTUAL TABLE t USING fts5(a)")
            _st["fts"] = True
        except sqlite3.Error:
            _st["fts"] = False
    return _st["fts"]


def _connect(ctx):
    p = _db_path(ctx)
    p.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(str(p), timeout=15, isolation_level=None)
    con.row_factory = sqlite3.Row
    key = str(p)
    if key not in _st["inited"]:
        with _init_lock:
            if key not in _st["inited"]:
                _init(con)
                _st["inited"].add(key)
    return con


def _init(con):
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("BEGIN IMMEDIATE")
    try:
        if con.execute("PRAGMA user_version").fetchone()[0] != SCHEMA:
            for t in ("missions", "touched", "fts"):
                con.execute(f"DROP TABLE IF EXISTS {t}")
        con.execute("""CREATE TABLE IF NOT EXISTS missions(id TEXT PRIMARY KEY, num INTEGER,
            title TEXT, status TEXT, model TEXT, started REAL, updated REAL, finished REAL,
            duration REAL, tools INTEGER, events INTEGER, self INTEGER, app TEXT, pid INTEGER,
            snippet TEXT, source TEXT, sig TEXT)""")
        con.execute("CREATE INDEX IF NOT EXISTS missions_started ON missions(started)")
        con.execute("""CREATE TABLE IF NOT EXISTS touched(mission_id TEXT, path TEXT, op TEXT,
            PRIMARY KEY(mission_id, path))""")
        if _has_fts():
            con.execute("""CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(id UNINDEXED,
                title, brief, result, transcript, tokenize='unicode61 remove_diacritics 2')""")
        else:
            con.execute("""CREATE TABLE IF NOT EXISTS fts(id TEXT PRIMARY KEY, title TEXT,
                brief TEXT, result TEXT, transcript TEXT)""")
        con.execute(f"PRAGMA user_version={SCHEMA}")
        con.execute("COMMIT")
    except Exception:
        con.execute("ROLLBACK")
        raise


# ---- reading one mission folder --------------------------------------------
def _read_text(p):
    try:
        return Path(p).read_text(encoding="utf-8", errors="replace").strip()
    except OSError:
        return ""


def _load_events(d, m):
    """-> (events, source). events.jsonl (never trimmed) when present, with its
    tool_done lines folded into their tool event; else mission.json's last 400.
    Watchdog verdicts (watchdog.json) are merged in by time."""
    evs, src = [], "mission.json"
    try:
        with open(d / "events.jsonl", encoding="utf-8", errors="replace") as f:
            tools = {}
            for ln in f:
                try:
                    e = json.loads(ln)
                except ValueError:
                    continue
                if not isinstance(e, dict):
                    continue
                if e.get("kind") == "tool_done":
                    t = tools.get(e.get("id"))
                    if t is not None:
                        t["status"] = e.get("status") or t.get("status")
                        if e.get("result") is not None:
                            t["result"] = e["result"]
                    continue
                evs.append(e)
                if e.get("kind") == "tool" and e.get("id"):
                    tools[e["id"]] = e
        src = "events.jsonl"
    except OSError:
        pass
    if not evs:
        evs, src = [e for e in m.get("events") or [] if isinstance(e, dict)], "mission.json"
    w = jb.read_json(d / "watchdog.json", {})
    for i, e in enumerate((w.get("events") if isinstance(w, dict) else None) or [], 1):
        if isinstance(e, dict):
            evs.append(dict(e, n=100000 + i, watch=True))
    evs.sort(key=lambda e: (e.get("t") or 0, e.get("n") or 0))
    return evs, src


def _result(d, m, evs):
    r = _read_text(d / "result.md")
    if r:
        return r
    if m.get("result"):
        return str(m["result"])
    for test in (lambda e: e.get("final"), lambda e: e.get("kind") == "explain",
                 lambda e: e.get("kind") == "say"):
        hit = [e for e in evs if test(e) and e.get("text")]
        if hit:
            return str(hit[-1]["text"])
    return ""


def _plan(d, m, task):
    return (_read_text(d / "plan.md") or str(m.get("brief") or "")
            or str(task.get("task") or "") or str(m.get("task") or ""))


def _touched(d, evs):
    """-> ([{path, op}], commits). touched.json when present, plus every tool
    event whose args or whole detail is a file path (old missions)."""
    rank = {"read": 0, "touched": 1, "write": 2}
    paths = {}

    def add(p, op):
        p = p.strip().rstrip("\\/")
        if not p or len(p) > 400 or not PATHLIKE.match(p):
            return
        k = p.replace("/", "\\").lower()
        if k not in paths or rank[op] > rank[paths[k][1]]:
            paths[k] = [paths.get(k, [p])[0], op]

    t = jb.read_json(d / "touched.json", None)
    commits = []
    if isinstance(t, dict):
        for p in t.get("paths") or []:
            if isinstance(p, str):
                add(p, "touched")
        commits = [{"repo": str(c.get("repo") or ""), "hash": str(c.get("hash") or ""),
                    "subject": str(c.get("subject") or "")}
                   for c in t.get("commits") or [] if isinstance(c, dict)]
    for e in evs:
        if e.get("kind") != "tool":
            continue
        op = "write" if WRITE_TOOL.search(str(e.get("tool") or "")) else "read"
        cands = [e.get("detail")]
        a = e.get("args")
        if isinstance(a, dict):
            for k in PATH_ARGS:
                v = a.get(k)
                cands += v if isinstance(v, list) else [v]
        for c in cands:
            if isinstance(c, str):
                add(c, op)
    out = sorted(({"path": p, "op": op} for p, op in paths.values()),
                 key=lambda x: (-rank[x["op"]], x["path"].lower()))
    return out, commits


def _finished(m):
    if m.get("finished"):
        return float(m["finished"])
    if m.get("status") in TERMINAL and m.get("updated"):
        return float(m["updated"])
    return None


# ---- indexer ---------------------------------------------------------------
def _sig(d):
    out = []
    for name in SIG_FILES:
        try:
            out.append(str(os.stat(d / name).st_mtime_ns))
        except OSError:
            out.append("-")
    return ":".join(out)


def _registry_nums(root):
    reg = jb.read_json(root / "registry.json", {})
    return {e.get("id"): e.get("num") for e in (reg.get("missions") if isinstance(reg, dict) else None) or []
            if isinstance(e, dict) and isinstance(e.get("num"), int)}


def _index_one(con, mid, d, sig, num):
    m = jb.read_json(d / "mission.json", None)
    if not isinstance(m, dict):
        return False
    task = jb.read_json(d / "task.json", {}) or {}
    evs, src = _load_events(d, m)
    result = _result(d, m, evs)
    brief = _plan(d, m, task)
    touched, _ = _touched(d, evs)
    parts = []
    for e in evs:
        if e.get("kind") == "tool":
            parts.append(f"{e.get('tool') or ''} {str(e.get('detail') or '')[:300]}")
        elif e.get("text"):
            parts.append(str(e["text"])[:4000])
    transcript = "\n".join(parts)[:1_000_000]
    started = m.get("started") or task.get("queued_at")
    fin = _finished(m)
    old = con.execute("SELECT num FROM missions WHERE id=?", (mid,)).fetchone()
    con.execute("BEGIN IMMEDIATE")
    try:
        con.execute("INSERT OR REPLACE INTO missions VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", (
            mid, num if num is not None else (old["num"] if old else None),
            str(m.get("title") or task.get("title") or "Mission"), str(m.get("status") or "unknown"),
            str(m.get("model") or ""), started, m.get("updated"), fin,
            round(fin - started, 1) if fin and started else None,
            int(m.get("tools") or sum(1 for e in evs if e.get("kind") == "tool")), len(evs),
            1 if m.get("self") else 0, str(m.get("app") or "") or None,
            m.get("pid") if isinstance(m.get("pid"), int) else None,
            _red(result, 240), src, sig))
        con.execute("DELETE FROM fts WHERE id=?", (mid,))
        con.execute("INSERT INTO fts(id, title, brief, result, transcript) VALUES(?,?,?,?,?)",
                    (mid, str(m.get("title") or ""), brief, result, transcript))
        con.execute("DELETE FROM touched WHERE mission_id=?", (mid,))
        con.executemany("INSERT OR IGNORE INTO touched VALUES(?,?,?)",
                        [(mid, t["path"], t["op"]) for t in touched])
        con.execute("COMMIT")
    except Exception:
        con.execute("ROLLBACK")
        raise
    return True


def _scan(ctx, force):
    root = _mroot(ctx)
    con = _connect(ctx)
    try:
        known = {r[0]: r[1] for r in con.execute("SELECT id, sig FROM missions")}
        nums = _registry_nums(root)
        errors = []
        for n in sorted(os.listdir(root)):
            d = root / n
            if not MID.match(n) or not d.is_dir():
                continue
            sig = _sig(d)
            if sig.startswith("-") or (not force and known.get(n) == sig):
                continue
            _st["working"] = True
            try:
                _index_one(con, n, d, sig, nums.get(n))
            except Exception as e:
                errors.append(f"{n}: {e}")
        _st["error"] = "; ".join(errors)[:300]
    finally:
        con.close()


def _kick(ctx, force=False):
    """Start an incremental (or forced full) index pass in the background,
    at most every SCAN_EVERY_S unless forced. Never blocks the request."""
    if not force and (_st["indexing"] or time.time() - _st["last_scan"] < SCAN_EVERY_S):
        return
    if not _lock.acquire(blocking=False):
        if force:
            _st["force_again"] = True
        return
    _st["indexing"] = True
    _st["last_scan"] = time.time()

    def work(force=force):
        try:
            while True:
                _scan(ctx, force)
                if not _st["force_again"]:
                    break
                _st["force_again"], force = False, True
        except Exception as e:
            _st["error"] = f"index failed: {e}"[:300]
        finally:
            _st["indexing"] = _st["working"] = False
            _st["last_scan"] = time.time()
            _lock.release()
    threading.Thread(target=work, daemon=True, name="archive-index").start()


# ---- stale missions (read straight from disk, not the index) ---------------
def _alive(pid):
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        return None
    if pid <= 0:
        return False
    if os.name != "nt":
        try:
            os.kill(pid, 0)
            return True
        except OSError:
            return False
    # never os.kill on Windows: signal 0 there terminates the process
    import ctypes
    k32 = ctypes.windll.kernel32
    h = k32.OpenProcess(0x1000, False, pid)   # PROCESS_QUERY_LIMITED_INFORMATION
    if not h:
        return False
    try:
        code = ctypes.c_ulong()
        return bool(k32.GetExitCodeProcess(h, ctypes.byref(code))) and code.value == 259
    finally:
        k32.CloseHandle(h)


def _stale_list(ctx, max_age=20):
    t, got = _st["stale"]
    if time.time() - t < max_age:
        return got
    now, out = time.time(), []
    root = _mroot(ctx)
    try:
        names = os.listdir(root)
    except OSError:
        names = []
    for n in names:
        if not MID.match(n):
            continue
        m = jb.read_json(root / n / "mission.json", None)
        if not isinstance(m, dict) or m.get("status") not in ("running", "queued"):
            continue
        pid = m.get("pid")
        age = now - float(m.get("updated") or m.get("started") or 0)
        if pid and _alive(pid) is False:
            why = f"runner pid {pid} is gone"
        elif age > STALE_S:
            why = f"no update for {int(age // 3600)} h" if age < 172800 else f"no update for {int(age // 86400)} days"
        else:
            continue
        out.append({"id": n, "title": str(m.get("title") or ""), "status": m.get("status"),
                    "updated": m.get("updated"), "why": why})
    out.sort(key=lambda x: x.get("updated") or 0)
    _st["stale"] = (time.time(), out)
    return out


# ---- actions ---------------------------------------------------------------
def _stars(ctx):
    s = jb.read_json(Path(ctx["data_dir"]) / "stars.json", {})
    return s if isinstance(s, dict) else {}


def _int(v, default, lo, hi):
    try:
        return max(lo, min(hi, int(v)))
    except (TypeError, ValueError):
        return default


def _fts_query(text):
    return " ".join(f'"{w}"*' for w in re.findall(r"\w+", text)[:12])


def _like_snip(row, words):
    for col in ("result", "brief", "transcript", "title"):
        s = str(row[col] or "")
        i = s.lower().find(words[0].lower())
        if i >= 0:
            a = max(0, i - 60)
            w = s[i:i + len(words[0])]
            return ("\u2026" if a else "") + s[a:i] + "\x01" + w + "\x02" + s[i + len(w):i + 120]
    return ""


def _row(r, stars, now):
    d = dict(r)
    d["self"] = bool(d.get("self"))
    d["star"] = d["id"] in stars
    d["stale"] = d.get("status") in ("running", "queued") and (
        (d.get("pid") and _alive(d["pid"]) is False)
        or now - float(d.get("updated") or d.get("started") or now) > STALE_S)
    d["snip"] = _red(d.pop("snip", "") or "", 400)
    d.pop("pid", None)
    return d


def search(ctx, q):
    _kick(ctx)
    text = str(q.get("q") or "").strip()[:200]
    status = str(q.get("status") or "")
    limit = _int(q.get("limit"), 40, 1, 200)
    offset = _int(q.get("offset"), 0, 0, 10 ** 6)
    stars = _stars(ctx)
    where, args = [], []
    if status in GROUPS:
        where.append(f"m.status IN ({','.join('?' * len(GROUPS[status]))})")
        args += GROUPS[status]
    elif status == "starred":
        where.append(f"m.id IN ({','.join('?' * len(stars)) or 'NULL'})")
        args += list(stars)
    cols = ("m.id, m.num, m.title, m.status, m.model, m.started, m.updated, m.finished, "
            "m.duration, m.tools, m.events, m.self, m.app, m.pid")
    fts = _has_fts()
    match = _fts_query(text) if text else ""
    words = re.findall(r"\w+", text)[:12]
    con = _connect(ctx)
    try:
        if text and fts and match:
            cond = " AND ".join(["fts MATCH ?"] + where)
            base = f"FROM fts JOIN missions m ON m.id = fts.id WHERE {cond}"
            total = con.execute(f"SELECT count(*) {base}", [match] + args).fetchone()[0]
            rows = con.execute(
                f"SELECT {cols}, snippet(fts, -1, char(1), char(2), '\u2026', 16) AS snip {base} "
                f"ORDER BY bm25(fts, 0.0, 10.0, 3.0, 4.0, 1.0) LIMIT ? OFFSET ?",
                [match] + args + [limit, offset]).fetchall()
        elif text and words:
            like = []
            for w in words:
                like.append("(f.title LIKE ? OR f.brief LIKE ? OR f.result LIKE ? OR f.transcript LIKE ?)")
                args = args + [f"%{w}%"] * 4
            cond = " AND ".join(where + like)
            base = f"FROM fts f JOIN missions m ON m.id = f.id WHERE {cond}"
            total = con.execute(f"SELECT count(*) {base}", args).fetchone()[0]
            rows = [dict(r, snip=_like_snip(r, words)) for r in con.execute(
                f"SELECT {cols}, f.title AS ft, f.brief, f.result, f.transcript {base} "
                f"ORDER BY m.started DESC LIMIT ? OFFSET ?", args + [limit, offset]).fetchall()]
            for r in rows:
                for k in ("ft", "brief", "result", "transcript"):
                    r.pop(k, None)
        else:
            cond = ("WHERE " + " AND ".join(where)) if where else ""
            total = con.execute(f"SELECT count(*) FROM missions m {cond}", args).fetchone()[0]
            rows = con.execute(f"SELECT {cols}, m.snippet AS snip FROM missions m {cond} "
                               f"ORDER BY m.started DESC LIMIT ? OFFSET ?",
                               args + [limit, offset]).fetchall()
        indexed = con.execute("SELECT count(*) FROM missions").fetchone()[0]
    finally:
        con.close()
    now = time.time()
    return {"rows": [_row(r, stars, now) for r in rows], "total": total, "offset": offset,
            "limit": limit, "indexed": indexed, "indexing": _st["working"], "fts": fts,
            "mode": "fts" if text and fts else ("like" if text else "recent")}


def _ev_out(i, e):
    out = {"i": i, "n": e.get("n"), "t": e.get("t"), "kind": str(e.get("kind") or ""),
           "text": _red(e.get("text"), 6000)}
    for k, n in (("tool", 80), ("detail", 2000), ("status", 20), ("result", 3000), ("agent", 60)):
        if e.get(k) not in (None, ""):
            out[k] = _red(e[k], n)
    if isinstance(e.get("args"), dict):
        out["args"] = _red(json.dumps(e["args"], ensure_ascii=False, indent=1), 3000)
    if e.get("final"):
        out["final"] = True
    if e.get("watch"):
        out["watch"] = True
    return out


def mission(ctx, q):
    mid = str(q.get("id") or "")
    if not MID.match(mid):
        return 400, {"error": "bad id"}
    after = _int(q.get("after"), 0, 0, 10 ** 7)
    d = _mroot(ctx) / mid
    con = _connect(ctx)
    try:
        row = con.execute("SELECT * FROM missions WHERE id=?", (mid,)).fetchone()
        ftsrow = con.execute("SELECT brief, result FROM fts WHERE id=?", (mid,)).fetchone()
    finally:
        con.close()
    m = jb.read_json(d / "mission.json", None)
    if not isinstance(m, dict):
        if not row:
            return 404, {"error": "no such mission"}
        # folder gone: serve what the index kept
        return {"meta": dict(row, star=mid in _stars(ctx), gone=True), "task": "",
                "result": _red(ftsrow["result"] if ftsrow else "", 40000),
                "plan": _red(ftsrow["brief"] if ftsrow else "", 40000),
                "touched": [], "commits": [], "events": {"items": [], "next": 0, "total": 0,
                                                         "more": False, "source": "index"}}
    evs, src = _load_events(d, m)
    page = [_ev_out(after + i, e) for i, e in enumerate(evs[after:after + PAGE])]
    events = {"items": page, "next": after + len(page), "total": len(evs),
              "more": after + len(page) < len(evs), "source": src}
    if after:
        return {"id": mid, "events": events}
    task = jb.read_json(d / "task.json", {}) or {}
    touched, commits = _touched(d, evs)
    fin = _finished(m)
    st = m.get("started")
    now = time.time()
    meta = {"id": mid, "num": row["num"] if row else None, "title": str(m.get("title") or "Mission"),
            "status": m.get("status"), "model": m.get("model"), "started": st,
            "updated": m.get("updated"), "finished": fin,
            "duration": round(fin - st, 1) if fin and st else None,
            "tools": m.get("tools"), "self": bool(m.get("self")), "app": m.get("app"),
            "priority": m.get("priority"), "intent": _red(m.get("intent"), 300),
            "watch_reason": _red(m.get("watch_reason"), 600), "rerun_as": m.get("rerun_as"),
            "star": mid in _stars(ctx),
            "flags": [f for f in ("dismissed", "solved", "stop", "feedback.jsonl") if (d / f).exists()],
            "stale": any(s["id"] == mid for s in _stale_list(ctx)),
            "running": m.get("status") in ("running", "queued") and now - float(m.get("updated") or 0) < STALE_S}
    return {"meta": meta, "task": _red(task.get("task") or m.get("task"), 40000),
            "result": _red(_result(d, m, evs), 40000), "plan": _red(_plan(d, m, task), 40000),
            "touched": touched, "commits": commits, "events": events}


def stats(ctx, q=None):
    _kick(ctx)
    con = _connect(ctx)
    try:
        by = {r[0]: r[1] for r in con.execute("SELECT status, count(*) FROM missions GROUP BY status")}
        touched = con.execute("SELECT count(DISTINCT path) FROM touched").fetchone()[0]
    finally:
        con.close()
    stale = _stale_list(ctx)
    return {"total": sum(by.values()), "by_status": by, "touched_paths": touched,
            "indexing": _st["working"], "fts": _has_fts(), "error": _st["error"],
            "stale": len(stale), "starred": len(_stars(ctx)),
            "backup": dict(_backup.get("last") or jb.read_json(Path(ctx["data_dir"]) / "backup.json", {}) or {},
                           running=_backup["running"])}


def stale(ctx, body=None):
    got = _stale_list(ctx, max_age=0)
    if not got:
        summary = "Nothing stale: no mission claims to be running without a live runner."
    else:
        summary = f"{len(got)} stale: " + "; ".join(f"{s['title'][:40]} ({s['why']})" for s in got[:5])
    return {"ok": True, "count": len(got), "missions": got[:20], "summary": summary}


def reindex(ctx, body=None):
    _kick(ctx, force=True)
    return {"ok": True, "indexing": True,
            "summary": "Rebuilding the missions index in the background."}


def relaunch(ctx, body):
    mid = str(body.get("id") or "")
    d = _mroot(ctx) / mid
    if not MID.match(mid) or not d.is_dir():
        return 400, {"error": "bad id"}
    meta = jb.read_json(d / "task.json", {}) or {}
    m = jb.read_json(d / "mission.json", {}) or {}
    task = str(meta.get("task") or m.get("brief") or m.get("task") or "").strip()
    if not task:
        return 400, {"error": "this mission has no brief to relaunch"}
    model = str(meta.get("model") or "")
    if model == "copilot agent" or " " in model:
        model = ""   # an agent-bridge mission: relaunch on the default model
    args = {"task": task, "title": str(meta.get("title") or m.get("title") or "Mission"),
            "model": model, "max_s": _int(meta.get("max_s"), 0, 0, 10 ** 6),
            "then": meta.get("then") if isinstance(meta.get("then"), dict) else None,
            "priority": _int(meta.get("priority"), 0, -100, 100)}
    argv = [str(ctx["venv_python"]), "-c", LAUNCH]
    if body.get("dry_run"):
        return {"ok": True, "dry_run": True, "argv": argv, "cwd": str(ctx["backtalk"]),
                "stdin": dict(args, task=f"<{len(task)} chars>")}
    try:
        rc, out, err = jb.run(argv, timeout=60, cwd=str(ctx["backtalk"]), input_text=json.dumps(args))
        got = json.loads(out.strip().splitlines()[-1])
    except Exception as e:
        ctx["log"]("error", where="archive_relaunch", id=mid, error=repr(e)[:300])
        return 500, {"error": "relaunch failed"}
    new, why = got.get("id"), got.get("why")
    if not new:
        return 409, {"error": f"not started: {why}"}
    queued = why == "queued"
    ctx["note"](f"Missions Archive: relaunched \"{args['title']}\" as mission {new}"
                + (" (queued)." if queued else "."))
    ctx["log"]("archive_relaunch", id=mid, new_id=new, queued=queued)
    _st["last_scan"] = 0
    return {"ok": True, "id": new, "queued": queued,
            "summary": f"Relaunched as {new}" + (", queued." if queued else ".")}


def _backup_run(ctx):
    root = _mroot(ctx)
    out = BACKUP_DIR / f"missions-{time.strftime('%Y%m%d')}.zip"
    part = out.with_name(out.name + ".part")
    dbcopy = Path(ctx["data_dir"]) / "missions-backup.db"
    files = skipped = 0
    try:
        BACKUP_DIR.mkdir(parents=True, exist_ok=True)
        with zipfile.ZipFile(part, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as z:
            for dirpath, _, names in os.walk(root):
                for fn in names:
                    p = Path(dirpath) / fn
                    try:
                        data = p.read_bytes()
                        zi = zipfile.ZipInfo.from_file(p, ".voice_mission/" + p.relative_to(root).as_posix())
                    except (OSError, ValueError):
                        skipped += 1
                        continue
                    z.writestr(zi, data, compress_type=zipfile.ZIP_DEFLATED)
                    files += 1
            try:
                src = sqlite3.connect(str(_db_path(ctx)), timeout=15)
                dst = sqlite3.connect(str(dbcopy))
                with dst:
                    src.backup(dst)
                src.close()
                dst.close()
                z.write(dbcopy, "missions.db")
                files += 1
            except (sqlite3.Error, OSError):
                skipped += 1
        os.replace(part, out)
        for old in sorted(BACKUP_DIR.glob("missions-*.zip"), key=lambda p: p.name, reverse=True)[BACKUP_KEEP:]:
            try:
                old.unlink()
            except OSError:
                pass
        size = out.stat().st_size
        res = {"ok": True, "path": str(out), "bytes": size, "files": files, "skipped": skipped,
               "t": time.time()}
        ctx["note"](f"Missions Archive: backed up {files} files ({size / 1e6:.1f} MB) to OneDrive "
                    f"Jarvis Backups as {out.name}" + (f", {skipped} unreadable skipped." if skipped else "."))
    except Exception as e:
        res = {"ok": False, "error": str(e)[:300], "t": time.time()}
        try:
            part.unlink()
        except OSError:
            pass
    finally:
        try:
            dbcopy.unlink()
        except OSError:
            pass
    _backup.update(running=False, last=res)
    jb.write_json(Path(ctx["data_dir"]) / "backup.json", res)
    ctx["log"]("archive_backup", ok=res["ok"], bytes=res.get("bytes"), files=files)


def backup(ctx, body=None):
    if _backup["running"]:
        return {"ok": True, "running": True, "summary": "A backup is already running."}
    _backup["running"] = True
    threading.Thread(target=_backup_run, args=(ctx,), daemon=True, name="archive-backup").start()
    return {"ok": True, "running": True, "target": str(BACKUP_DIR),
            "summary": "Backing up all mission folders and the index to OneDrive."}


def star(ctx, body):
    mid = str(body.get("id") or "")
    if not MID.match(mid):
        return 400, {"error": "bad id"}
    s = _stars(ctx)
    if body.get("on"):
        s[mid] = time.time()
    else:
        s.pop(mid, None)
    jb.write_json(Path(ctx["data_dir"]) / "stars.json", s)
    return {"ok": True, "id": mid, "star": mid in s}


GET = {"search": search, "mission": mission, "stats": stats, "stale": stale}
POST = {"reindex": reindex, "relaunch": relaunch, "stale": stale, "backup": backup, "star": star}


def handle(method, action, query, body, ctx):
    fn = (GET if method == "GET" else POST).get(action)
    if not fn:
        return 404, {"error": "no such action"}
    return fn(ctx, query if method == "GET" else (body or {}))


def status(ctx):
    _kick(ctx)
    end = time.time() + 1.5   # an incremental pass is usually done well within the 3 s budget
    while _st["indexing"] and time.time() < end:
        time.sleep(0.05)
    n = len(_stale_list(ctx))
    notes = []
    if n:
        notes.append(f"{n} stale mission{'s' if n != 1 else ''}")
    if _st["working"]:
        notes.append("indexing missions")
    if not _has_fts():
        notes.append("FTS5 missing, using slower LIKE search")
    if _st["error"]:
        notes.append(_st["error"][:120])
    return {"state": "warn" if n or not _has_fts() or _st["error"] else "ok", "badge": n,
            "note": "; ".join(notes)}


def _cli_ctx():
    here = Path(__file__).resolve()
    backtalk = here.parents[3] / "backtalk"
    cfg = jb.read_json(backtalk / "backtalk.json", {}) or {}
    bus = Path(os.path.expanduser(cfg.get("signals_dir") or "") or backtalk)
    data = bus / ".voice_apps" / "archive"
    data.mkdir(parents=True, exist_ok=True)
    note = lambda text: jb.append_jsonl(bus / ".voice_apps" / "notes.jsonl",  # noqa: E731
                                        {"t": time.time(), "app": "archive", "text": str(text)[:500]})
    return {"app": "archive", "app_dir": here.parent, "data_dir": data, "bus": bus,
            "missions": bus / ".voice_mission", "note": note,
            "log": lambda kind, **kw: print(kind, json.dumps(kw, default=str), flush=True)}


if __name__ == "__main__":
    # nightly task (tools/Register-JarvisAppTasks.ps1): python api.py backup
    if sys.argv[1:] != ["backup"]:
        raise SystemExit("usage: python api.py backup")
    _backup["running"] = True
    _backup_run(_cli_ctx())
    print(json.dumps(_backup.get("last"), default=str))
    sys.exit(0 if (_backup.get("last") or {}).get("ok") else 1)
