# Gas Winter Monitor

Local web app: will Germany's gas storage last the winter? Live public data, scenario sliders, animated charts.

## Run

```
python server.py
```

Opens http://127.0.0.1:8765. Needs Python 3.9 or later, no packages. On Windows you can also double-click `start.cmd`.

The page is in German by default; the DE/EN switch at the top changes the language, and the browser remembers
the choice. All texts are in `static/i18n.js`.

## Publish (GitHub Pages)

`.github/workflows/pages.yml` fetches the data every 3 hours (and on every push to `main`), writes
`static/data.json` and publishes `static/`. On GitHub Pages the page reads `data.json`; run locally it reads
`/api/data` from `server.py`.

One-time setup: Settings → Pages → Source "GitHub Actions", then Actions → "Update data and publish" →
Run workflow. If a required source fails, the run fails and the last published version stays online.

## Data

| What | Source | Update |
| --- | --- | --- |
| Storage level, imports, exports, production, consumption, LNG use | Bundesnetzagentur gas dashboard (CSV downloads of its charts) | daily, consumption weekly |
| Power generation mix | SMARD.de (Bundesnetzagentur), CC BY 4.0 | hourly |

The server caches the data for 20 minutes; the page reloads it every 30 minutes, or when you click Refresh.

The Bundesnetzagentur CSV links are not a documented API. If a source stops working, see the note at the
top of `server.py`.

## Model

Storage changes each day by supply minus consumption:

- Supply: 14-day average of imports minus exports plus domestic production, changed by the import slider
  and the "No LNG" switch.
- Consumption: weekly profile of 2018–2021 (lowest week = mild, average = normal, highest week = cold), scaled
  to the current level (last 8 weeks compared with the 2018–2021 average).
- A calibration term (mean gap of the last 6 weeks) makes the model reproduce the withdrawals that were measured.

Fixed defaults, editable under "Advanced": working gas capacity 247.5 TWh (BDEW), target 30 % on 1 February
(GasSpFüllstV, in force until 31 March 2027).

Not modelled: lower withdrawal rates at low fill levels, imports that rise with prices, demand that responds
to prices.
