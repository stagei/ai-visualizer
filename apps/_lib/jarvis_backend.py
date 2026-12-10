"""Shared helpers for app backends (apps/<id>/api.py). Standard library only:
backends run inside the face server, which is not the backtalk venv.

    import sys; sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "_lib"))
    import jarvis_backend as jb
"""
import json
import os
import subprocess
import tempfile
import time
from pathlib import Path

CHROME = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
SECRETS = Path(r"D:\OneDrive - Personal\OneDrive\Jarvis Secrets\secrets.json")
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def open_in_chrome(target):
    """Geir's rule: Chrome, Default profile, always a new window."""
    subprocess.Popen([CHROME, "--profile-directory=Default", "--new-window", str(target)],
                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                     stderr=subprocess.DEVNULL, creationflags=NO_WINDOW, close_fds=True)


def secret(name):
    """Value of one entry in secrets.json, read at call time. Never return it
    to a page, never log it."""
    try:
        data = json.loads(SECRETS.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    entry = data.get(name) if isinstance(data, dict) else None
    if isinstance(entry, dict):
        return entry.get("value")
    return entry


def secret_names():
    try:
        data = json.loads(SECRETS.read_text(encoding="utf-8"))
        return sorted(data) if isinstance(data, dict) else []
    except (OSError, ValueError):
        return []


def read_json(path, default=None):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default


def write_json(path, obj):
    """Atomic write with a unique temp file (several writers may race)."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=path.name + ".", suffix=".tmp", dir=str(path.parent))
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=1)
    for _ in range(50):
        try:
            os.replace(tmp, path)
            return
        except PermissionError:
            time.sleep(0.05)
    os.remove(tmp)
    raise PermissionError(f"could not replace {path}")


def run(args, timeout=60, cwd=None, input_text=None):
    """-> (returncode, stdout, stderr) as text; never opens a console window."""
    p = subprocess.run([str(a) for a in args], cwd=cwd, input=input_text, capture_output=True,
                       text=True, encoding="utf-8", errors="replace", timeout=timeout,
                       creationflags=NO_WINDOW)
    return p.returncode, p.stdout, p.stderr


def pwsh(script_path, *args, timeout=120):
    return run(["pwsh.exe", "-NoProfile", "-NonInteractive", "-File", script_path, *args],
               timeout=timeout)


def append_jsonl(path, obj):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "a", encoding="utf-8") as f:
        f.write(json.dumps(obj, ensure_ascii=False) + "\n")
