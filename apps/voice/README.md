# Voice Studio (`voice`)

Tune Jarvis's voice by ear: pick a Kokoro voice, set speed and the pause between sentences, hear it, compare it with what is live, then apply it. No config edits, no restart.

## How it works

- **Tuning file:** `backtalk/.voice_tuning`, the same file and keys as the `feature/norwegian-voice` branch: `{"en": {voice, blend_voice, blend, speed, pause_ms, pitch_st, expr}, "no": {...}}`. Missing file or keys mean the `backtalk.json` voice and speed.
- **Live hook:** `backtalk/backtalk/mouth.py` (`_live_tuning`, `_kokoro_tuning`) re-reads the file when its mtime changes and applies `en.voice`, `en.speed` and `en.pause_ms` to the next Kokoro sentence. The pause is silence written into the same long-lived output stream. A broken file falls back to the config. Voices must match the accent pipeline loaded at startup (first letter of the config voice); others are preview-only.
- **Not live yet:** `pitch_st`, `expr`, `blend`, `blend_voice` and the language need the Norwegian voice branch. The app shows them disabled and leaves their values in the file. With ElevenLabs enabled, tuning shapes only the Kokoro fallback.
- **Previews:** `POST render` runs `backtalk.voice_preview` in the backtalk venv on a background thread (one at a time), writes `data_dir/previews/<id>.wav` (newest 20 kept), and the page polls `preview_status` then plays `api/preview?id=` in an `<audio>` element. That means it plays on the device that opened the app, never through the live voice line.

## Data

`backtalk/.voice_apps/voice/`: `presets.json` (`{"presets": [{name, lang, voice, rating 0-5, settings, saved}]}`), `previews/*.wav`, `undo.json` (the tuning file before the last apply, reset or undo).

## API

| Method | Action | What |
|---|---|---|
| GET | `tuning` | current (file merged over config), saved file, ranges, samples, live keys |
| GET | `voices` | known English Kokoro voices with language, installed (HF cache) and live-able |
| GET | `presets` | saved presets |
| GET | `preview_status?id=`, `preview?id=` | render state; the WAV (`audio/wav`) |
| POST | `render {text, voice, speed, pause}` | start a render, returns `id` |
| POST | `render_current` | chip "Test current voice": render the live tuning |
| POST | `apply {voice, speed, pause}` | write `.voice_tuning` (atomic), feed note |
| POST | `reset` | chip "Reset to config": drop the `en` section |
| POST | `undo` | restore the file as it was before the last change |
| POST | `save_preset {name, rating, settings}`, `delete_preset {name}`, `rate {name, rating}` | presets |

## Test

```
node --check ai-visualizer/apps/voice/app.js
backtalk/.venv/Scripts/python -m py_compile ai-visualizer/apps/voice/api.py backtalk/backtalk/voice_preview.py backtalk/backtalk/mouth.py
backtalk/.venv/Scripts/python -m backtalk.voice_preview --text "Good evening, sir." --voice bm_lewis --speed 1.0 --pause 0.3 --out %TEMP%/vs.wav   (cwd backtalk)
```

Test server: set `JARVIS_VOICE_TUNING` to a temp file first (the live `.voice_tuning` is then never touched, and no feed note is sent), then run `ai-visualizer/server.py --port 8805 --no-open` and open `/apps/voice/` and `/popout.html?app=voice`.
