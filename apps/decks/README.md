# Presentations (`decks`)

Every presentation Jarvis made, in one library: open it in Chrome, play it on the face, rename it, tag it, rebuild its page.

## Data

- Decks: `C:\Users\geir\JarvisVault\02 - Resources\Presentations\<Title> - <date>.json`, images in `<Title> - <date> - images\`. Source of truth.
- Pages: standalone HTML in `D:\opt\src\Jarvis\overviews\`, built by `C:\Users\geir\.copilot\skills\overview\build_presentation.py`. A deck is paired with `<kebab(deck title or file title)>-slides-<date>.html`; HTML with no deck is a `page` entry.
- Index: `Presentations\library.json` (`{version, updated, items[]}`). Each item: `id` (minted once, kept on rename), `kind` deck|page, `title`, `heading` (the deck's own title), `date`, `tags`, `deck`, `html`, `images`, `thumb`, `slides`, `created`, `last_played`, `play_count`, `missing`. Every `list` syncs it with disk: new files get entries, vanished ones are flagged `missing`, never deleted.
- Thumbnails: `Presentations\_thumbs\<id>.png`, 640x360, headless Chrome of `html#1` (laid out at 1280x720, half scale) with a throwaway profile in %TEMP%. A deck without a page is built to %TEMP% first. Made one at a time in a background thread; failures retry after 10 minutes.

## Backend (`api.py`)

| Action | What |
|---|---|
| GET `list?q=&tag=` | Synced library, newest first; queues missing thumbs |
| GET `find?q=` | Best fuzzy match (title, deck title, tags) with `score`, `ambiguous`, `alternatives`; for voice "replay the Suno deck" |
| GET `html?id=` | The page itself (phone VIEW). A CSP meta tag is injected (no fetch, frames, forms); `file:///` links to other library pages become `html?id=`, relative refs become `asset` |
| GET `asset?id=&p=` | Media/CSS/fonts from the entry's images folder or overviews only; `..` refused |
| GET `thumb?id=` | The png |
| POST `open {id, dry_run}` | PC only: Chrome, Default profile, new window. From the phone: 409 with the `html` route |
| POST `play {id, dry_run}` | `<venv python> present.py show <deck>` in `ai-visualizer`; bumps play count, notes "Playing X on the face" |
| POST `play_latest {dry_run}` | Same for the newest deck (chip) |
| POST `rename {id, title}` | Moves deck JSON, images folder and HTML together, rewrites image paths in the JSON, keeps the id; 409 if a target exists. The title inside the HTML changes on the next rebuild |
| POST `tags {id, tags[]}` | Lower-case, dashes for spaces, max 12 |
| POST `rebuild {id}` | Runs `build_presentation.py <deck> --out <page>` in the background (202); the page polls `list` |
| POST `sync` / `thumbs` | Rescan + missing thumbs / regenerate every thumb |

## Test

```
node --check apps/decks/app.js
backtalk/.venv/Scripts/python -m py_compile apps/decks/api.py
python ai-visualizer/server.py --port 8802 --no-open
```

Then `http://127.0.0.1:8802/apps/decks/` and `/popout.html?app=decks`. Use `dry_run: true` for `play` and `open`: the test server shares the live bus, so a real `play` takes over the face.
