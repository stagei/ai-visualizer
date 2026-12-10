# Daily Plan (`plan`)

The day in one view: appointments from every calendar, deadlines and priorities from `Active Priorities.md`, important unread mail headers, merged and deduped. Tap **GOT IT** to acknowledge. A morning delivery opens the plan on the face and has Jarvis read two lines; if the plan is still not acknowledged, one SMS goes out.

## Where things live

| What | Where |
|---|---|
| Page | `index.html`, `app.js` (shared `_lib` helpers) |
| App backend | `api.py`: loads `backtalk/backtalk/apps_plan.py` by path (standard library only); a build runs as `<venv python> -m backtalk.apps_plan build --date D` |
| Plan per day | `backtalk/.voice_plan/<date>.json`: `items` (kind `event`, `deadline`, `priority` or `mail`; `accounts`, `start`, `end` in UTC ISO, or dates when `all_day`), `sources`, `mail_counts`, `dedupe`, `delivered` |
| Ack state | `backtalk/.voice_plan/<date>.ack.json` `{acked, at, via, seen_on_phone}`. Delivered or seen on the phone is not acknowledged |
| Day's SMS | `backtalk/.voice_plan/<date>.sms.json` (at most one a day) |
| Settings | `backtalk/.voice_apps/plan/settings.json` `{redact, days_off}`; days off are `mon`..`sun` or `YYYY-MM-DD` |
| Failures of unattended runs | `backtalk/.voice_plan/plan.log` |
| Schedule | `tools/Register-JarvisAppTasks.ps1` (06:55 build, 07:00 morning, 08:05 remind; `-Unregister`), registered 2026-12-10 under `\Jarvis\` |

## Sources (each fails on its own, shown in the source row)

- **Microsoft 365**: calendar and focused unread mail for every profile in `graph-profiles.json` (Jarvis-Graph auth, GET only). The Azure CLI token is tried first for the `dedge` calendar; the Dedge tenant refuses it today (403), and the refusal is cached for the day in `.voice_plan/az_probe.json`.
- **Gmail mail**: `is:important is:unread` through `Read-GmailMail.ps1` (EXAMINE, `BODY.PEEK` headers, nothing marked read). Open goes to a Gmail search for that sender.
- **Gmail calendar**: add a `secrets.json` entry `gmail-calendar-ics` holding the calendar's private iCal address. It is parsed with the standard library: all-day dates, TZID, UTC, DURATION, RRULE (daily, weekly, monthly, yearly, BYDAY with ordinals, COUNT, UNTIL), EXDATE, moved instances, cancelled events. Until the entry exists, the source shows "not connected".
- **Active Priorities**: open `- [ ] **...**` items. A date in the title is its due date: due within 7 days (or overdue) makes it a deadline.

Dedupe: the same iCalUId/UID, or a start within 5 minutes plus the same normalised title, gives one row with every account badge.

## Backend actions (`/apps/plan/api/<action>`)

GET `today?date=` (plan, ack, building, settings, SMS preview; through the phone gateway it records `seen_on_phone`), `sources`, `sms_preview`. POST `build`, `ack {via}`, `sms_preview_post`, `remind {confirm: true, text}` (a real send only with `confirm` true; quiet hours 22:00-07:00 need `quiet_ok`), `settings {redact, days_off}`. Tile status: badge 1 when today's plan exists, is not acknowledged and it is past 07:00; warn when a source failed.

## SMS rules

Automatic (`remind`): only today's plan, only when not acknowledged, at most one a day, never before 08:00 or in quiet hours, never on days off. GSM-7 only (curly quotes, dashes and emoji are replaced or dropped), single segment 160 chars, multi-part 153 each, capped at 3 segments with "+N more". Work (M365) titles are redacted by default ("09:00 Dedge meeting"). Sent through Twilio-Handler like `smsbridge.py`. The page's SEND is an explicit request: it skips the schedule rules but still asks twice in quiet hours.

## CLI

```
cd D:\opt\src\Jarvis\backtalk
.venv\Scripts\python -m backtalk.apps_plan build [--date today|tomorrow|yesterday|YYYY-MM-DD]
.venv\Scripts\python -m backtalk.apps_plan morning --dry-run   # prints the open signal and the voice line
.venv\Scripts\python -m backtalk.apps_plan remind --dry-run    # prints the exact SMS and its segment count
.venv\Scripts\python -m backtalk.apps_plan ack --via face|phone|voice|sms
```

`morning` writes `backtalk/.voice_apps/open.json` `{"app": "plan", "t", "pin": true}` and, unless silent mode or quiet hours, one `.voice_inbox` line asking Jarvis to read two lines and to run `ack --via voice` when Geir says got it.

## Test

1. `node --check app.js`; `backtalk\.venv\Scripts\python -m py_compile api.py ..\..\..\backtalk\backtalk\apps_plan.py`.
2. Test face server on a spare port (8801-8809), open `/apps/plan/` and `/popout.html?app=plan`.
3. Never test `remind` without `--dry-run`, and never run `morning` without `--dry-run` while the live voice line runs.
