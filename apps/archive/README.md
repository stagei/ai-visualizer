# Missions Archive (`archive`)

Every mission Jarvis ever ran, searchable: title, brief, result and transcript. A mission opens into its result, plan, files touched (links open in VS Code), commits and the full transcript, with RELAUNCH (a new mission with the same brief, title, model override, time cap and priority) and STAR.

## Data

- Source, read-only: `backtalk/.voice_mission/<id>/` — `mission.json` (events capped at 400), `task.json` (full brief), `watchdog.json`, and when present `events.jsonl` (every event, `tool_done` lines folded into their tool event), `result.md`, `plan.md`, `touched.json`. Old missions get their files from tool events whose detail or args is a file path.
- Index: `backtalk/.voice_archive/missions.db` (SQLite, WAL). Tables `missions`, `touched`, and `fts` (FTS5 over title, brief, result, transcript; a plain table with LIKE search if this Python's sqlite3 has no FTS5). A mission is re-indexed only when one of its files changes (mtimes in `missions.sig`). Indexing runs in a background thread, at most every 30 s, kicked by searches and the status probe; rows for folders that disappear are kept.
- Stars: `backtalk/.voice_apps/archive/stars.json`. Last backup: `backup.json` beside it.
- Backup: `D:\OneDrive - Personal\OneDrive\Jarvis Backups\missions-YYYYMMDD.zip` (the whole `.voice_mission` folder plus a consistent copy of `missions.db`), newest 14 kept. Nightly at 02:30 by the `\Jarvis\Jarvis Archive Backup` task (`tools/Register-JarvisAppTasks.ps1`), which runs `api.py backup` synchronously.

## API (`/apps/archive/api/<action>`)

| | Action | What |
|---|---|---|
| GET | `search?q=&status=&limit=&offset=` | Newest first without `q`; FTS rank with `q` (prefix match per word). `status`: `done`, `failed` (also crashed, lost), `stopped` (also cancelled), `running` (also queued), `starred`. Snippet hits are wrapped in `\x01`…`\x02`. |
| GET | `mission?id=&after=` | Meta, task, result, plan, touched, commits, transcript page of 150 (`after` = the previous page's `next`). |
| GET | `stats` | Counts by status, stale count, index state, last backup. |
| POST | `reindex` | Re-index every folder in the background. |
| POST | `relaunch {id, dry_run?}` | Runs `mission.launch(...)` in the backtalk venv; `dry_run` returns the command only. |
| POST/GET | `stale` | Missions whose `mission.json` says running/queued but the runner pid is gone or nothing updated it for an hour. |
| POST | `backup` | Starts the zip in the background, returns at once. |
| POST | `star {id, on}` | Star or unstar. |

Chips: What's stale?, Rebuild index, Back up to OneDrive. Relaunch and backup post one line to the conversation feed.

## Test

```
node --check apps/archive/app.js
backtalk/.venv/Scripts/python -m py_compile apps/archive/api.py
python ai-visualizer/server.py --port 8801 --no-open
```

Then open `http://127.0.0.1:8801/apps/archive/` and `/popout.html?app=archive`. Test relaunch with `{"id": "<id>", "dry_run": true}` so no real mission starts.
