"""Gas Winter Monitor - local server.

Serves the web app in ./static and one JSON endpoint, /api/data, that collects
public data:

* Gas (storage level, imports, exports, domestic production, consumption, LNG
  terminal use): Bundesnetzagentur gas dashboard, https://www.bundesnetzagentur.de/gasversorgung
* Power generation mix: SMARD (Bundesnetzagentur), CC BY 4.0, "Bundesnetzagentur | SMARD.de"

Run:  python server.py            -> opens http://127.0.0.1:8765
      python server.py --port 9000 --no-browser
      python server.py --export static/data.json   -> writes the data once and exits
                                                      (used by the GitHub Pages workflow)

Standard library only, no packages to install.

Pitfalls (checked 2026-12-14):
* The Bundesnetzagentur CSVs are the "CSV" download buttons of the dashboard
  charts, not a documented API. If the Bundesnetzagentur rebuilds a chart its
  ID changes and that source fails: open the chart page, search the HTML for
  "renderCSV&id=" and update BNETZA_CSV below.
* Storage data lags 1 to 2 days, imports and exports about 1 day, consumption
  is a weekly average (ISO weeks, GWh/day).
* SMARD: nuclear (filter 1224) has no data since 2024 and is left out. The
  filter IDs were checked against Energy-Charts values for the same hour.
"""

from __future__ import annotations

import argparse
import csv
import io
import json
import threading
import time
import urllib.request
import webbrowser
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timezone
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

STATIC_DIR = Path(__file__).resolve().parent / "static"
USER_AGENT = "Mozilla/5.0 (gas-winter-monitor; local dashboard)"
CACHE_TTL_SECONDS = 20 * 60
MIN_FORCE_INTERVAL_SECONDS = 60

BNETZA_BASE = (
    "https://www.bundesnetzagentur.de/SiteGlobals/Functions/SVG/_functions/"
    "csv_export.html?view=renderCSV&id="
)
BNETZA_CSV = {
    "imports": 870296,          # Gasimporte in GWh/Tag, per country of entry + LNG
    "exports": 870298,          # Gasexporte in GWh/Tag
    "production": 870300,       # Gasförderung in Deutschland in GWh/Tag
    "storage_season": 870304,   # Speicherfüllstand in %, current and last season
    "storage_recent": 870306,   # Speicherfüllstand last 30 days incl. daily change
    "consumption": 870330,      # Gasverbrauch gesamt, weekly mean in GWh/Tag
    "lng_use": 1115558,         # Auslastung LNG-Terminals in %
}

COUNTRY_EN = {
    "Tschechien": "Czechia",
    "Niederlande": "Netherlands",
    "Belgien": "Belgium",
    "Polen": "Poland",
    "Norwegen": "Norway",
    "Dänemark": "Denmark",
    "Frankreich": "France",
    "Österreich": "Austria",
    "Schweiz": "Switzerland",
    "Russland": "Russia",
    "LNG": "LNG terminals",
}

SMARD_URL = "https://www.smard.de/app/chart_data/{f}/DE/"
# Groups in stacking order (bottom to top). The colors are assigned in app.js.
SMARD_GROUPS = [
    ("coal_other", "Coal & other fossil", [1223, 4069, 1227, 4070]),  # lignite, hard coal, other conventional, pumped storage
    ("bio_hydro", "Biomass & hydro", [4066, 1226, 1228]),             # biomass, hydro, other renewables
    ("gas", "Natural gas", [4071]),
    ("wind", "Wind", [4067, 1225]),                                   # onshore, offshore
    ("solar", "Solar", [4068]),
]
POWER_HOURS = 7 * 24


# --------------------------------------------------------------------------- fetch

def fetch_text(url: str) -> str:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=40) as resp:
        return resp.read().decode("utf-8-sig")


def fetch_json(url: str):
    return json.loads(fetch_text(url))


def to_num(value: str):
    value = value.strip()
    if not value:
        return None
    return float(value.replace(".", "").replace(",", ".")) if "," in value else float(value)


def read_bnetza_csv(chart_id: int) -> tuple[list[str], list[list[str]]]:
    text = fetch_text(BNETZA_BASE + str(chart_id))
    rows = [r for r in csv.reader(io.StringIO(text), delimiter=";") if r and any(c.strip() for c in r)]
    if len(rows) < 2:
        raise ValueError(f"chart {chart_id}: no data rows")
    header = [h.strip() for h in rows[0]]
    return header, [[c.strip() for c in r] for r in rows[1:]]


def parse_day(value: str) -> str:
    return datetime.strptime(value, "%d.%m.%Y").date().isoformat()


# --------------------------------------------------------------------------- gas sources

def load_flows(chart_id: int, total_prefix: str) -> dict:
    header, rows = read_bnetza_csv(chart_id)
    cols = header[1:]
    total_idx = next(i for i, c in enumerate(cols) if c.startswith(total_prefix))
    names = [COUNTRY_EN.get(c, c) for i, c in enumerate(cols) if i != total_idx]
    days = []
    for r in rows[-120:]:
        vals = [to_num(v) for v in r[1:]]
        by_country = {COUNTRY_EN.get(c, c): vals[i] for i, c in enumerate(cols) if i != total_idx}
        days.append({"d": parse_day(r[0]), "total": vals[total_idx], "by": by_country})
    return {"unit": "GWh/day", "countries": names, "days": days}


def load_production() -> list:
    _, rows = read_bnetza_csv(BNETZA_CSV["production"])
    return [{"d": parse_day(r[0]), "v": to_num(r[1])} for r in rows[-120:]]


def load_storage() -> dict:
    header, rows = read_bnetza_csv(BNETZA_CSV["storage_season"])
    # Header like ".;04/2025-03/2026;04/2026-03/2027": one column per storage year (April to March).
    seasons = []
    for col, label in enumerate(header[1:], start=1):
        start_year = int(label.split("-")[0].split("/")[1])
        points = []
        for r in rows:
            if col >= len(r):
                continue
            v = to_num(r[col])
            if v is None:
                continue
            day, month = (int(x) for x in r[0].strip(".").split(".")[:2])
            year = start_year if month >= 4 else start_year + 1
            points.append({"d": date(year, month, day).isoformat(), "pct": v})
        seasons.append({"label": label, "startYear": start_year, "points": points})
    seasons.sort(key=lambda s: s["startYear"])

    # The 30-day chart is often one day newer than the season chart.
    _, recent_rows = read_bnetza_csv(BNETZA_CSV["storage_recent"])
    recent = [{"d": parse_day(r[0]), "pct": to_num(r[2])} for r in recent_rows if len(r) > 2 and to_num(r[2]) is not None]
    current = {p["d"]: p["pct"] for p in seasons[-1]["points"]}
    for p in recent:
        current[p["d"]] = p["pct"]
    seasons[-1]["points"] = [{"d": d, "pct": v} for d, v in sorted(current.items())]
    return {"unit": "% of working gas capacity", "current": seasons[-1], "previous": seasons[-2] if len(seasons) > 1 else None}


def load_consumption() -> dict:
    header, rows = read_bnetza_csv(BNETZA_CSV["consumption"])
    years, ref = {}, {}
    for col, label in enumerate(header[1:], start=1):
        values = [to_num(r[col]) if col < len(r) else None for r in rows]
        if label.isdigit():
            years[label] = values
        elif label.startswith("Durchschnitt"):
            ref["avg"] = values
        elif label.startswith("Minimum"):
            ref["min"] = values
        elif label.startswith("Maximum"):
            ref["max"] = values
    if set(ref) != {"avg", "min", "max"}:
        raise ValueError("consumption: reference columns 2018-2021 not found")
    weeks = [int(r[0]) for r in rows]
    return {"unit": "GWh/day, weekly mean", "weeks": weeks, "years": years, **ref}


def load_lng_use() -> dict:
    header, rows = read_bnetza_csv(BNETZA_CSV["lng_use"])
    last = rows[-1]
    return {"d": parse_day(last[0]), "germany": to_num(last[1]), "unit": "% utilisation",
            "series": [{"d": parse_day(r[0]), "v": to_num(r[1])} for r in rows[-90:]]}


# --------------------------------------------------------------------------- power (SMARD)

def load_smard_filter(filter_id: int) -> dict[int, float]:
    base = SMARD_URL.format(f=filter_id)
    stamps = fetch_json(base + "index_hour.json")["timestamps"][-2:]
    values: dict[int, float] = {}
    for ts in stamps:
        try:
            data = fetch_json(base + f"{filter_id}_DE_hour_{ts}.json")
        except Exception:  # newest weekly file may not exist yet
            continue
        for t, v in data.get("series", []):
            if v is not None:
                values[int(t)] = float(v)
    if not values:
        raise ValueError(f"SMARD filter {filter_id}: no values")
    return values


def load_power() -> dict:
    filters = sorted({f for _, _, ids in SMARD_GROUPS for f in ids})
    with ThreadPoolExecutor(max_workers=6) as pool:
        per_filter = dict(zip(filters, pool.map(load_smard_filter, filters)))
    # Last hour for which every filter has a value.
    last = min(max(v) for v in per_filter.values())
    hours = [last - 3600_000 * i for i in range(POWER_HOURS - 1, -1, -1)]
    series = {}
    for key, _, ids in SMARD_GROUPS:
        series[key] = [round(sum(per_filter[f].get(h, 0.0) for f in ids), 1) for h in hours]
    return {
        "unit": "MW (hourly mean)",
        "groups": [{"key": k, "label": label} for k, label, _ in SMARD_GROUPS],
        "hours": hours,
        "series": series,
    }


# --------------------------------------------------------------------------- assemble + cache

SOURCES = {
    "storage": load_storage,
    "imports": partial(load_flows, BNETZA_CSV["imports"], "Deutschland"),
    "exports": partial(load_flows, BNETZA_CSV["exports"], "Deutschland"),
    "production": load_production,
    "consumption": load_consumption,
    "lng": load_lng_use,
    "power": load_power,
}

_cache: dict = {"at": 0.0, "payload": None}
_lock = threading.Lock()


def collect() -> dict:
    payload: dict = {"generated": datetime.now(timezone.utc).isoformat(timespec="seconds"), "errors": {}}
    previous = _cache["payload"] or {}

    def run(item):
        name, loader = item
        try:
            return name, loader(), None
        except Exception as exc:  # keep the other sources alive
            return name, None, f"{type(exc).__name__}: {exc}"

    with ThreadPoolExecutor(max_workers=len(SOURCES)) as pool:
        for name, value, error in pool.map(run, SOURCES.items()):
            if error:
                payload["errors"][name] = error
                if previous.get(name) is not None:  # fall back to the last good copy
                    payload[name] = previous[name]
                    payload["errors"][name] += " (showing the last good copy)"
                else:
                    payload[name] = None
            else:
                payload[name] = value
    return payload


def get_payload(force: bool = False) -> dict:
    with _lock:
        age = time.time() - _cache["at"]
        stale = age > CACHE_TTL_SECONDS
        if _cache["payload"] is None or stale or (force and age > MIN_FORCE_INTERVAL_SECONDS):
            _cache["payload"] = collect()
            _cache["at"] = time.time()
        return _cache["payload"]


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(STATIC_DIR), **kwargs)

    def do_GET(self):
        url = urlparse(self.path)
        if url.path == "/api/data":
            body = json.dumps(get_payload(force="force=1" in url.query)).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        super().do_GET()

    def end_headers(self):
        if not self.path.startswith("/api/"):
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def log_message(self, fmt, *args):
        if "/api/" in (args[0] if args else ""):
            super().log_message(fmt, *args)


REQUIRED_SOURCES = ("storage", "imports", "exports", "production", "consumption")


def export(path: str) -> int:
    """Write the payload to a file for static hosting. Exit code 1 if a required
    source is missing, so the workflow fails and the last good site stays online."""
    payload = collect()
    missing = [name for name in REQUIRED_SOURCES if payload.get(name) is None]
    for name, error in payload["errors"].items():
        print(f"WARNING {name}: {error}")
    if missing:
        print(f"ERROR missing required data: {', '.join(missing)}; nothing written")
        return 1
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps(payload, separators=(",", ":")), encoding="utf-8")
    latest = payload["storage"]["current"]["points"][-1]
    print(f"Wrote {target} ({target.stat().st_size // 1024} KB), storage {latest['pct']} % on {latest['d']}")
    return 0


def main():
    parser = argparse.ArgumentParser(description="Gas Winter Monitor (local)")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--no-browser", action="store_true")
    parser.add_argument("--export", metavar="PATH", help="write the data to PATH once and exit")
    args = parser.parse_args()
    if args.export:
        raise SystemExit(export(args.export))

    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    url = f"http://127.0.0.1:{args.port}"
    print(f"Gas Winter Monitor running on {url}  (Ctrl+C to stop)")
    threading.Thread(target=get_payload, daemon=True).start()  # warm the cache
    if not args.no_browser:
        threading.Timer(0.8, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
