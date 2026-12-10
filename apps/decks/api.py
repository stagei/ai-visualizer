"""Presentations Library backend: every deck JSON in the vault and every
standalone page in overviews/, indexed in Presentations/library.json.

The index is synced with disk on each list: new files get entries, vanished
files are flagged missing (never deleted). An entry's id is minted once and
survives renames, so voice and links keep working."""
import difflib
import hashlib
import html as htmllib
import json
import mimetypes
import os
import re
import shutil
import sys
import tempfile
import threading
import time
import urllib.parse
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "_lib"))
import jarvis_backend as jb  # noqa: E402

BUILD = Path.home() / ".copilot" / "skills" / "overview" / "build_presentation.py"
DATE = re.compile(r"(\d{4}-\d{2}-\d{2})")
DATE_TAIL = re.compile(r"\s*-\s*(\d{4}-\d{2}-\d{2})$")
BAD_NAME = re.compile(r'[<>:"/\\|?*\x00-\x1f]')
STOP = {"the", "a", "an", "deck", "decks", "presentation", "presentations", "slides", "slide",
        "slideshow", "overview", "page", "replay", "play", "show", "open", "on", "face", "in",
        "browser", "my", "me", "about", "of", "for", "to", "please", "that", "one"}
SEED_TAGS = {"jarvis", "suno", "oslo", "news", "homey", "nasdaq", "systemanalyzer", "priorities"}
ASSET_TYPES = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".mp4", ".webm", ".css", ".woff", ".woff2", ".ttf"}
# Defence in depth for pages served at the face origin: no fetch/XHR, no frames
# (a same-origin frame would have its own unrestricted fetch), no forms.
CSP = (b'<meta http-equiv="Content-Security-Policy" content="connect-src \'none\'; '
       b'frame-src \'none\'; worker-src \'none\'; form-action \'none\'; base-uri \'none\'">')
REF = re.compile(rb'(\s(?:src|href)\s*=\s*)(["\'])([^"\'<>]{1,2000})\2', re.I)

_lock = threading.RLock()
_heads = {}                         # deck path -> (mtime, info)
_thumbs = {"queue": [], "force": set(), "busy": None, "failed": {}, "thread": None}
_jobs = {}                          # id -> {"state": "rebuilding"|"failed", "error": str}
_thumb_mtime = {}                   # id -> png mtime, so the page refetches a new thumb


# ---- paths and index ---------------------------------------------------------
def _paths(ctx):
    pres = Path(ctx["vault"]) / "02 - Resources" / "Presentations"
    return pres, Path(ctx["jarvis"]) / "overviews", pres / "library.json", pres / "_thumbs"


def _load(ctx):
    lib = jb.read_json(_paths(ctx)[2], {}) or {}
    items = lib.get("items") if isinstance(lib, dict) else None
    return [e for e in items if isinstance(e, dict) and e.get("id")] if isinstance(items, list) else []


def _save(ctx, items):
    items.sort(key=lambda e: (e.get("date") or "", e.get("created") or 0), reverse=True)
    jb.write_json(_paths(ctx)[2], {"version": 1, "updated": int(time.time()), "items": items})


def _get(items, eid):
    return next((e for e in items if e.get("id") == eid), None)


def kebab(s):
    s = re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")
    return s[:60].strip("-") or "presentation"


def _words(s):
    return re.findall(r"[a-z0-9æøå]+", str(s).lower())


def _day(p):
    m = DATE.search(p.stem)
    return m.group(1) if m else time.strftime("%Y-%m-%d", time.localtime(p.stat().st_mtime))


def _deck_info(p):
    mt = p.stat().st_mtime
    got = _heads.get(str(p))
    if got and got[0] == mt:
        return got[1]
    d = jb.read_json(p)
    if not isinstance(d, dict) or not isinstance(d.get("slides"), list):
        info = None
    else:
        info = {"heading": str(d.get("title") or ""), "slides": len(d["slides"])}
    _heads[str(p)] = (mt, info)
    return info


def _page_title(p):
    try:
        with open(p, "rb") as f:
            head = f.read(65536).decode("utf-8", "replace")
    except OSError:
        return p.stem
    m = re.search(r"<title[^>]*>(.*?)</title>", head, re.I | re.S)
    return htmllib.unescape(m.group(1)).strip() if m and m.group(1).strip() else p.stem


def _seed(*texts):
    tags = []
    first = DATE_TAIL.sub("", texts[0])
    if " - " in first:
        prefix = re.sub(r"\s+", "-", first.split(" - ")[0].strip().lower())
        if len(prefix) <= 24:
            tags.append(prefix)
    words = set(_words(" ".join(texts)))
    tags += sorted(t for t in SEED_TAGS & words if t not in tags)
    return tags[:6]


def _new(items, kind, key, **fields):
    eid = hashlib.sha1(f"{kind}:{key}:{time.time()}".encode()).hexdigest()[:10]
    e = {"id": eid, "kind": kind, "title": "", "heading": "", "date": "", "tags": [], "deck": None,
         "html": None, "images": None, "thumb": None, "slides": None, "created": None,
         "last_played": None, "play_count": 0, "missing": False}
    e.update(fields)
    items.append(e)
    return e


def _match_html(deck, info, htmls, owned):
    """The overview page built from this deck: <kebab(title)>-slides-<date>.html,
    by the deck's own title or the file's title; same date preferred."""
    stem_title = DATE_TAIL.sub("", deck.stem)
    prefixes = {kebab(info["heading"]) + "-slides-", kebab(stem_title) + "-slides-"} - {"presentation-slides-"}
    day = _day(deck)
    hits = [h for h in htmls if h.as_posix() not in owned and any(h.name.startswith(p) for p in prefixes)]
    hits.sort(key=lambda h: (day in h.name, h.stat().st_mtime), reverse=True)
    return hits[0] if hits else None


def sync(ctx):
    pres, over, _, thumbs = _paths(ctx)
    with _lock:
        items = _load(ctx)
        before = json.dumps(items, sort_keys=True)
        decks = sorted(p for p in pres.glob("*.json") if p.name != "library.json") if pres.is_dir() else []
        htmls = sorted(over.glob("*.html")) if over.is_dir() else []
        by_deck = {e["deck"]: e for e in items if e.get("deck")}
        by_html = {e["html"]: e for e in items if e.get("html")}
        seen, owned = set(), {e["html"] for e in items if e.get("kind") == "deck" and e.get("html")}
        for p in decks:
            info = _deck_info(p)
            if info is None:
                continue
            key = p.as_posix()
            e = by_deck.get(key)
            if e is None:
                h = _match_html(p, info, htmls, owned)
                page = by_html.get(h.as_posix()) if h else None
                if page and page.get("kind") == "page":
                    e = page
                    e.update(kind="deck", deck=key)
                else:
                    title = DATE_TAIL.sub("", p.stem)
                    e = _new(items, "deck", p.name, title=title, date=_day(p), deck=key,
                             html=h.as_posix() if h else None, created=int(p.stat().st_mtime),
                             tags=_seed(title, info["heading"]))
                by_deck[key] = e
            if e.get("html") and not Path(e["html"]).is_file():
                e["html"] = None
            if not e.get("html"):
                h = _match_html(p, info, htmls, owned)
                e["html"] = h.as_posix() if h else None
            if e.get("html"):
                owned.add(e["html"])
            imgs = p.with_name(p.stem + " - images")
            e.update(heading=info["heading"], slides=info["slides"], missing=False,
                     images=imgs.as_posix() if imgs.is_dir() else None)
            seen.add(e["id"])
        for e in items:   # a deck that vanished still owns its page
            if e.get("kind") == "deck" and e["id"] not in seen and e.get("html"):
                owned.add(e["html"])
        for h in htmls:
            key = h.as_posix()
            if key in owned:
                continue
            e = by_html.get(key)
            if e is None:
                title = _page_title(h)
                e = _new(items, "page", h.name, title=title, date=_day(h), html=key,
                         created=int(h.stat().st_mtime), tags=_seed(title))
            e["missing"] = False
            seen.add(e["id"])
        for e in items:
            if e["id"] not in seen:
                e["missing"] = True
            t = thumbs / f"{e['id']}.png"
            e["thumb"] = t.name if t.is_file() else None
            _thumb_mtime[e["id"]] = int(t.stat().st_mtime) if e["thumb"] else None
        if json.dumps(items, sort_keys=True) != before or not _paths(ctx)[2].is_file():
            _save(ctx, items)
        else:
            items.sort(key=lambda e: (e.get("date") or "", e.get("created") or 0), reverse=True)
        return items


# ---- thumbnails ----------------------------------------------------------------
def _shoot(url, out):
    work = Path(tempfile.mkdtemp(prefix="jarvis-decks-"))
    shot = work / "shot.png"
    try:
        jb.run([jb.CHROME, "--headless=new", f"--user-data-dir={work / 'profile'}", f"--screenshot={shot}",
                # 1280x720 layout (the desktop slide, not the phone one) at half scale = a 640x360 png
                "--window-size=1280,720", "--force-device-scale-factor=0.5",
                "--hide-scrollbars", "--virtual-time-budget=5000",
                "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--mute-audio", url],
               timeout=90)
        if shot.is_file() and shot.stat().st_size > 0:
            out.parent.mkdir(parents=True, exist_ok=True)
            shutil.move(str(shot), str(out))
            return True
        return False
    finally:
        for _ in range(20):   # Chrome's helpers let go of the profile a moment after exit
            shutil.rmtree(work, ignore_errors=True)
            if not work.exists():
                break
            time.sleep(0.5)


def _make_thumb(ctx, e):
    out = _paths(ctx)[3] / f"{e['id']}.png"
    if e.get("html") and Path(e["html"]).is_file():
        url = Path(e["html"]).as_uri() + ("#1" if e.get("kind") == "deck" or "-slides-" in e["html"] else "")
        return _shoot(url, out)
    if e.get("deck") and Path(e["deck"]).is_file() and BUILD.is_file():
        tmp = Path(tempfile.mkdtemp(prefix="jarvis-decks-build-"))
        try:
            page = tmp / "deck.html"
            jb.run([ctx["venv_python"], BUILD, e["deck"], "--out", page], timeout=180)
            return page.is_file() and _shoot(page.as_uri() + "#1", out)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
    return False


def _thumb_worker(ctx):
    while True:
        with _lock:
            if not _thumbs["queue"]:
                _thumbs["busy"] = None
                return
            eid = _thumbs["queue"].pop(0)
            _thumbs["busy"] = eid
            force = eid in _thumbs["force"]
            _thumbs["force"].discard(eid)
            e = _get(_load(ctx), eid)
        if not e or e.get("missing") or (not force and (_paths(ctx)[3] / f"{eid}.png").is_file()):
            continue
        try:
            ok = _make_thumb(ctx, e)
        except Exception as ex:  # one bad page must not stop the queue
            ok = False
            ctx["log"]("decks_thumb_error", id=eid, error=repr(ex)[:300])
        with _lock:
            if not ok:
                _thumbs["failed"][eid] = time.time()
            items = _load(ctx)
            got = _get(items, eid)
            if got and ok:
                got["thumb"] = f"{eid}.png"
                _save(ctx, items)


def queue_thumbs(ctx, items, force=False):
    now = time.time()
    with _lock:
        n = 0
        for e in items:
            if e.get("missing") or (not e.get("html") and not e.get("deck")):
                continue
            if not force and (e.get("thumb") or now - _thumbs["failed"].get(e["id"], 0) < 600):
                continue
            if e["id"] not in _thumbs["queue"] and e["id"] != _thumbs["busy"]:
                _thumbs["queue"].append(e["id"])
                n += 1
            if force:
                _thumbs["force"].add(e["id"])
                _thumbs["failed"].pop(e["id"], None)
        t = _thumbs["thread"]
        if _thumbs["queue"] and not (t and t.is_alive()):
            t = threading.Thread(target=_thumb_worker, args=(dict(ctx),), daemon=True, name="decks-thumbs")
            _thumbs["thread"] = t
            t.start()
        return n


def _pending():
    return len(_thumbs["queue"]) + (1 if _thumbs["busy"] else 0)


# ---- search --------------------------------------------------------------------
def score(q, e):
    qt = [t for t in _words(q) if t not in STOP] or _words(q)
    if not qt:
        return 0.0
    hay = _words(" ".join([e.get("title") or "", e.get("heading") or "", " ".join(e.get("tags") or [])]))
    hit = 0.0
    for t in qt:
        best = 0.0
        for w in hay:
            if w == t:
                best = 1.0
                break
            if len(t) >= 3 and w.startswith(t):
                best = max(best, 0.9)
            elif abs(len(t) - len(w)) <= 2:
                best = max(best, difflib.SequenceMatcher(None, t, w).ratio())
        hit += best if best >= 0.75 else 0.0
    whole = difflib.SequenceMatcher(None, " ".join(qt), (e.get("title") or "").lower()).ratio()
    return round(0.8 * hit / len(qt) + 0.2 * whole, 3)


def _public(e):
    job = _jobs.get(e["id"]) or {}
    t = _thumb_mtime.get(e["id"])
    return {**e, "busy": job.get("state") == "rebuilding", "job_error": job.get("error"), "thumb_v": t}


# ---- actions -------------------------------------------------------------------
def _write_deck(path, data):
    fd, tmp = tempfile.mkstemp(prefix=path.name + ".", suffix=".tmp", dir=str(path.parent))
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


def _taken(src, dst):
    if not dst.exists():
        return False
    try:
        return not os.path.samefile(src, dst)   # a case-only rename is not a clash
    except OSError:
        return True


def rename(ctx, e, new):
    new = re.sub(r"\s+", " ", BAD_NAME.sub("", str(new or ""))).strip().rstrip(". ")[:100]
    if not new:
        return 400, {"error": "empty title"}
    if new == e.get("title"):
        return {"ok": True, "item": e}
    deck = Path(e["deck"]) if e.get("deck") else None
    imgs = deck.with_name(deck.stem + " - images") if deck else None
    plan = []   # (src, dst); the deck JSON is rewritten last, the rest is moved
    if deck:
        if not deck.is_file():
            return 409, {"error": "the deck file is missing"}
        m = DATE_TAIL.search(deck.stem)
        stem = new + (f" - {m.group(1)}" if m else "")
        plan.append((deck, deck.with_name(stem + ".json")))
        if imgs.is_dir():
            plan.append((imgs, deck.with_name(stem + " - images")))
    if e.get("html") and Path(e["html"]).is_file():
        h = Path(e["html"])
        m = DATE.search(h.stem)
        name = kebab(new) + ("-slides" if e.get("kind") == "deck" else "") + (f"-{m.group(1)}" if m else "")
        plan.append((h, h.with_name(name + ".html")))
    if not plan:
        return 409, {"error": "no files to rename"}
    clash = [str(d) for s, d in plan if _taken(s, d)]
    if clash:
        return 409, {"error": "target exists: " + clash[0]}
    moved = []
    try:
        for src, dst in plan:
            if src != deck:
                os.rename(src, dst)
                moved.append((src, dst))
        if deck:
            data = json.loads(deck.read_text(encoding="utf-8"))
            new_imgs = next((d for s, d in moved if s == imgs), None)
            if new_imgs:
                old_dir, new_dir = imgs.as_posix() + "/", new_imgs.as_posix() + "/"
                for s in data.get("slides") or []:
                    for k in ("image", "video"):
                        v = s.get(k) if isinstance(s, dict) else None
                        if isinstance(v, str) and v.replace("\\", "/").lower().startswith(old_dir.lower()):
                            s[k] = new_dir + v.replace("\\", "/")[len(old_dir):]
            dst = plan[0][1]
            if dst.exists():          # case-only rename of the same file
                _write_deck(deck, data)
                os.rename(deck, dst)
            else:
                _write_deck(dst, data)
                os.remove(deck)
    except (OSError, ValueError) as ex:
        for src, dst in reversed(moved):
            try:
                os.rename(dst, src)
            except OSError:
                pass
        if deck and deck.is_file() and plan[0][1].is_file() and not plan[0][1].samefile(deck):
            plan[0][1].unlink(missing_ok=True)
        return 500, {"error": f"rename failed, rolled back: {ex}"}
    paths = {s.as_posix(): d.as_posix() for s, d in plan}
    for k in ("deck", "html", "images"):
        if e.get(k) in paths:
            e[k] = paths[e[k]]
    e["title"] = new
    return {"ok": True, "item": e, "moved": paths}


def _rebuild_job(ctx, eid, deck, out):
    try:
        rc, so, se = jb.run([ctx["venv_python"], BUILD, deck, "--out", out], timeout=300)
        if rc != 0 or not Path(out).is_file():
            raise RuntimeError((se or so or f"exit {rc}").strip()[-300:])
        with _lock:
            items = _load(ctx)
            e = _get(items, eid)
            if e:
                e["html"] = Path(out).as_posix()
                _save(ctx, items)
        _jobs.pop(eid, None)
        if e:
            queue_thumbs(ctx, [e], force=True)
        ctx["log"]("decks_rebuild", id=eid, out=str(out))
    except Exception as ex:
        _jobs[eid] = {"state": "failed", "error": str(ex)[:300]}
        ctx["log"]("decks_rebuild_error", id=eid, error=repr(ex)[:300])


def rebuild(ctx, e):
    if not BUILD.is_file():
        return 501, {"error": f"the overview builder is missing: {BUILD}"}
    if e.get("kind") != "deck" or not e.get("deck") or not Path(e["deck"]).is_file():
        return 400, {"error": "only a deck with its JSON on disk can be rebuilt"}
    if (_jobs.get(e["id"]) or {}).get("state") == "rebuilding":
        return 409, {"error": "already rebuilding"}
    out = Path(e["html"]) if e.get("html") else \
        _paths(ctx)[1] / f"{kebab(e.get('heading') or e['title'])}-slides-{time.strftime('%Y-%m-%d')}.html"
    if not e.get("html") and out.exists():
        return 409, {"error": f"{out.name} already exists and belongs to another entry"}
    _jobs[e["id"]] = {"state": "rebuilding", "error": None}
    threading.Thread(target=_rebuild_job, args=(dict(ctx), e["id"], e["deck"], str(out)),
                     daemon=True, name="decks-rebuild").start()
    return 202, {"ok": True, "started": True, "out": out.as_posix()}


def play(ctx, e, dry):
    if not e.get("deck") or not Path(e["deck"]).is_file():
        return 400, {"error": "only decks play on the face; this one has no deck JSON"}
    here = Path(ctx["app_dir"]).parent.parent
    cmd = [str(ctx["venv_python"]), "present.py", "show", e["deck"]]
    if dry:
        return {"ok": True, "dry_run": True, "cmd": cmd, "cwd": str(here), "title": e["title"]}
    rc, so, se = jb.run(cmd, timeout=25, cwd=str(here))
    if rc != 0:
        return 500, {"error": (se or so or f"exit {rc}").strip()[-300:]}
    with _lock:
        items = _load(ctx)
        x = _get(items, e["id"])
        if x:
            x["play_count"] = int(x.get("play_count") or 0) + 1
            x["last_played"] = int(time.time())
            _save(ctx, items)
    ctx["note"](f"Playing {e['title']} on the face")
    ctx["log"]("decks_play", id=e["id"], title=e["title"])
    return {"ok": True, "playing": e["title"], "out": so.strip()[-200:]}


def open_pc(ctx, e, dry):
    if ctx.get("phone"):
        return 409, {"error": "Open runs on the PC; on the phone use the html route",
                     "html": f"/apps/decks/api/html?id={e['id']}"}
    if not e.get("html") or not Path(e["html"]).is_file():
        return 404, {"error": "no HTML page yet; REBUILD makes one" if e.get("deck") else "the page is missing"}
    target = str(Path(e["html"]))
    if dry:
        return {"ok": True, "dry_run": True,
                "cmd": [jb.CHROME, "--profile-directory=Default", "--new-window", target]}
    jb.open_in_chrome(target)
    ctx["log"]("decks_open", id=e["id"])
    return {"ok": True}


def serve_html(ctx, e, items):
    if not e.get("html") or not Path(e["html"]).is_file():
        return 404, {"error": "no HTML page for this entry"}
    data = Path(e["html"]).read_bytes()
    data, n = re.subn(rb"<head[^>]*>", lambda m: m.group(0) + CSP, data, count=1, flags=re.I)
    if not n:
        data = CSP + data
    pages = {Path(x["html"]).as_posix().lower(): x["id"] for x in items if x.get("html")}

    def fix(m):
        v = m.group(3).decode("utf-8", "replace").strip()
        if v.lower().startswith("file:"):
            u = urllib.parse.urlsplit(v)
            hit = pages.get(urllib.parse.unquote(u.path).lstrip("/").lower())
            if not hit:
                return m.group(0)
            v = f"/apps/decks/api/html?id={hit}" + (f"#{u.fragment}" if u.fragment else "")
        elif re.match(r"^([a-z][a-z0-9+.-]*:|#|/)", v, re.I):
            return m.group(0)
        else:
            v = f"/apps/decks/api/asset?id={e['id']}&p={urllib.parse.quote(v)}"
        return m.group(1) + m.group(2) + htmllib.escape(v).encode() + m.group(2)

    # the header sandbox gives the page an opaque origin: it can never reach
    # the face's chat key or POST routes, even through a popup
    return (200, REF.sub(fix, data), "text/html; charset=utf-8",
            {"Content-Security-Policy": "sandbox allow-scripts allow-popups"})


def serve_asset(ctx, e, rel):
    rel = urllib.parse.unquote(str(rel or "")).split("#")[0].split("?")[0].replace("\\", "/")
    parts = [p for p in rel.split("/") if p not in ("", ".")]
    if not parts or ".." in parts or ":" in rel or rel.startswith("/"):
        return 400, {"error": "bad path"}
    if Path(parts[-1]).suffix.lower() not in ASSET_TYPES:
        return 403, {"error": "file type not served"}
    bases = [Path(e["images"])] if e.get("images") else []
    bases += [Path(e["html"]).parent] if e.get("html") else []
    bases.append(_paths(ctx)[1])
    for base in bases:
        f = base.joinpath(*parts).resolve()
        if f.is_file() and f.is_relative_to(base.resolve()):
            return 200, f.read_bytes(), mimetypes.guess_type(f.name)[0] or "application/octet-stream"
    return 404, {"error": "not found"}


def _listing(ctx, items, q="", tag=""):
    tag = tag.strip().lower()
    out = [e for e in items if not tag or tag in (e.get("tags") or [])]
    if q.strip():
        out = [e for e in out if score(q, e) >= 0.5]
    tags = sorted({t for e in items for t in e.get("tags") or []})
    counts = {"deck": sum(e.get("kind") == "deck" for e in items),
              "page": sum(e.get("kind") == "page" for e in items),
              "missing": sum(bool(e.get("missing")) for e in items)}
    return {"items": [_public(e) for e in out], "tags": tags, "counts": counts,
            "total": len(items), "thumbs_pending": _pending()}


def handle(method, action, query, body, ctx):
    pres = _paths(ctx)[0]
    if not pres.is_dir():
        return 503, {"error": f"Presentations folder missing: {pres}"}
    if method == "GET":
        if action == "list":
            items = sync(ctx)
            queue_thumbs(ctx, items)
            return _listing(ctx, items, query.get("q", ""), query.get("tag", ""))
        if action == "find":
            items = [e for e in sync(ctx) if not e.get("missing")]
            ranked = sorted(((score(query.get("q", ""), e), e) for e in items),
                            key=lambda x: x[0], reverse=True)
            best = ranked[0] if ranked and ranked[0][0] >= 0.5 else None
            return {"q": query.get("q", ""), "match": _public(best[1]) if best else None,
                    "score": best[0] if best else 0,
                    "ambiguous": bool(best and len(ranked) > 1 and ranked[1][0] >= best[0] - 0.05),
                    "alternatives": [{"id": e["id"], "title": e["title"], "score": s}
                                     for s, e in ranked[1:4] if s >= 0.3]}
        e = _get(_load(ctx), query.get("id", ""))
        if action in ("html", "thumb", "asset") and not e:
            return 404, {"error": "no such entry"}
        if action == "html":
            return serve_html(ctx, e, _load(ctx))
        if action == "thumb":
            t = _paths(ctx)[3] / f"{e['id']}.png"
            return (200, t.read_bytes(), "image/png") if t.is_file() else (404, {"error": "no thumbnail yet"})
        if action == "asset":
            return serve_asset(ctx, e, query.get("p", ""))
        return 404, {"error": f"unknown action {action}"}

    body = body or {}
    dry = bool(body.get("dry_run"))
    if action == "sync":
        items = sync(ctx)
        return {"ok": True, "total": len(items), "thumbs_queued": queue_thumbs(ctx, items)}
    if action == "thumbs":
        items = sync(ctx)
        return {"ok": True, "thumbs_queued": queue_thumbs(ctx, items, force=True)}
    items = _load(ctx)
    if action == "play_latest":
        items.sort(key=lambda x: (x.get("date") or "", x.get("created") or 0), reverse=True)
        e = next((x for x in items if x.get("deck") and not x.get("missing") and Path(x["deck"]).is_file()), None)
        return play(ctx, e, dry) if e else (404, {"error": "no deck to play"})
    e = _get(items, str(body.get("id") or ""))
    if not e:
        return 404, {"error": "no such entry"}
    if action == "open":
        return open_pc(ctx, e, dry)
    if action == "play":
        return play(ctx, e, dry)
    if action == "rebuild":
        return rebuild(ctx, e)
    with _lock:
        items = _load(ctx)
        e = _get(items, e["id"])
        if action == "tags":
            raw = body.get("tags")
            raw = raw.split(",") if isinstance(raw, str) else raw if isinstance(raw, list) else []
            tags = []
            for t in raw:
                t = re.sub(r"\s+", "-", str(t).strip().lower())[:24]
                if t and t not in tags:
                    tags.append(t)
            e["tags"] = tags[:12]
            _save(ctx, items)
            return {"ok": True, "item": _public(e)}
        if action == "rename":
            r = rename(ctx, e, body.get("title"))
            if isinstance(r, dict) and r.get("ok"):
                _save(ctx, items)
                ctx["log"]("decks_rename", id=e["id"], title=e["title"])
                r["item"] = _public(e)
            return r
    return 404, {"error": f"unknown action {action}"}


def status(ctx):
    pres = _paths(ctx)[0]
    if not pres.is_dir():
        return {"state": "warn", "badge": 0, "note": f"Presentations folder missing: {pres}"}
    return {"state": "ok", "badge": 0, "note": ""}
