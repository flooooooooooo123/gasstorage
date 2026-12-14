/* Gas Winter Monitor - front end. Plain JS and SVG, no libraries.
   Data comes from /api/data (see server.py). The outlook model runs here so the
   scenario controls respond instantly. */
"use strict";
(() => {
  // ------------------------------------------------------------------ settings
  const DEFAULTS = { capacity: 247.5, target: 30, weather: "avg", importChange: 0, noLng: false };
  const C = {
    blue: "#4f9cf0", orange: "#f0703a", aqua: "#22b88f", yellow: "#d28e05", violet: "#9887ef",
    gray: "#6f7d99", text: "#e8edf7", text2: "#94a0b8", surface: "#111a2e",
  };
  // Stacking order bottom -> top; this order passed the palette validator (adjacent pairs).
  const POWER_COLORS = { coal_other: C.violet, bio_hydro: C.aqua, gas: C.orange, wind: C.blue, solar: C.yellow };
  const WEATHER = { min: "weather.min", avg: "weather.avg", max: "weather.max" }; // labels come from i18n.js
  const GAS_POWER_EFFICIENCY = 0.5; // assumption for the "gas burned for power" estimate
  const DAY = 86400000;
  const REFRESH_MS = 30 * 60 * 1000;
  const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;

  const state = {
    data: null, model: null, proj: null, autoFactor: 1,
    params: { ...DEFAULTS, factor: 100 },
    projRefs: null, firstRender: true, tween: null,
  };
  let mode = null; // "server" (python server.py) or "static" (data.json); set on the first load

  // ------------------------------------------------------------------ helpers
  const $ = (id) => document.getElementById(id);
  const NS = "http://www.w3.org/2000/svg";
  function S(tag, attrs, parent) {
    const node = document.createElementNS(NS, tag);
    for (const k in attrs) if (attrs[k] !== undefined && attrs[k] !== null) node.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(node);
    return node;
  }
  function T(parent, x, y, text, attrs = {}) {
    const node = S("text", { x, y, ...attrs }, parent);
    node.textContent = text;
    return node;
  }
  function H(tag, attrs = {}, parent, text) {
    const node = document.createElement(tag);
    for (const k in attrs) node.setAttribute(k, attrs[k]);
    if (text !== undefined) node.textContent = text;
    if (parent) parent.appendChild(node);
    return node;
  }
  // ------------------------------------------------------------------ language
  // German is the default; the choice is kept in localStorage.
  const LANGS = { de: "de-DE", en: "en-GB" };
  let LANG = (() => { try { const v = localStorage.getItem("gwm-lang"); return LANGS[v] ? v : "de"; } catch { return "de"; } })();
  function t(key, vars) {
    const dict = window.I18N || {};
    let s = (dict[LANG] && dict[LANG][key]) ?? (dict.en && dict.en[key]) ?? key;
    if (vars && typeof s === "string") s = s.replace(/\{(\w+)\}/g, (m, k) => (vars[k] !== undefined ? vars[k] : m));
    return s;
  }
  const tr = t; // alias for functions where "t" is a timestamp
  const country = (name) => (LANG === "de" ? t("country." + name) : name);
  const wPhrase = (w) => t("weatherPhrase." + w);
  const wAdj = (w) => t("weatherAdj." + w);

  const nf = {};
  function fmt(v, d = 0) {
    if (v === null || v === undefined || Number.isNaN(v)) return "–";
    const key = LANG + d;
    nf[key] ||= new Intl.NumberFormat(LANGS[LANG], { useGrouping: false, minimumFractionDigits: d, maximumFractionDigits: d });
    return nf[key].format(v);
  }
  const signed = (v, d = 0) => (v > 0 ? "+" : v < 0 ? "−" : "±") + fmt(Math.abs(v), d);
  let fD, fDY, fMon, fLocalDay, fLocalHour, fTime, fDT;
  function setLocale() {
    const loc = LANGS[LANG];
    fD = new Intl.DateTimeFormat(loc, { day: "numeric", month: "short", timeZone: "UTC" });
    fDY = new Intl.DateTimeFormat(loc, { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
    fMon = new Intl.DateTimeFormat(loc, { month: "short", timeZone: "UTC" });
    fLocalDay = new Intl.DateTimeFormat(loc, { weekday: "short", day: "numeric" });
    fLocalHour = new Intl.DateTimeFormat(loc, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
    fTime = new Intl.DateTimeFormat(loc, { hour: "2-digit", minute: "2-digit" });
    fDT = new Intl.DateTimeFormat(loc, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  }
  setLocale();
  const toMs = (iso) => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10));
  const mean = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0);
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const easeOut = (t) => 1 - Math.pow(1 - t, 3);

  function isoWeek(ms) {
    const d = new Date(ms);
    const day = (d.getUTCDay() + 6) % 7; // Mon=0
    const thu = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day + 3));
    const year = thu.getUTCFullYear();
    const firstThu = new Date(Date.UTC(year, 0, 4));
    const week = 1 + Math.round((thu - firstThu) / DAY / 7 - ((firstThu.getUTCDay() + 6) % 7 - 3) / 7);
    return { year, week, weekday: day };
  }
  function isoWeekMonday(year, week) {
    const jan4 = Date.UTC(year, 0, 4);
    const jan4Day = (new Date(jan4).getUTCDay() + 6) % 7;
    return jan4 - jan4Day * DAY + (week - 1) * 7 * DAY;
  }
  // Axis scale: a clean step (1, 2, 2.5, 5 x 10^n) and the ticks from 0 to just above max.
  function niceTicks(max, count = 5) {
    const raw = max / count;
    const p = Math.pow(10, Math.floor(Math.log10(raw)));
    const n = raw / p;
    const step = (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * p;
    const top = Math.ceil(max / step - 1e-9) * step;
    const ticks = [];
    for (let v = 0; v <= top + step / 2; v += step) ticks.push(+v.toFixed(6));
    return { max: top, ticks };
  }
  function nearest(xs, v) {
    let lo = 0, hi = xs.length - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (xs[mid] < v) lo = mid; else hi = mid; }
    return Math.abs(xs[lo] - v) <= Math.abs(xs[hi] - v) ? lo : hi;
  }

  // Animated number: counts from the value currently shown to the new value.
  function countTo(el, value, decimals = 0, suffix = "") {
    if (value === null || value === undefined || Number.isNaN(value)) { el.textContent = "–"; el.dataset.v = ""; return; }
    const from = el.dataset.v !== undefined && el.dataset.v !== "" ? +el.dataset.v : (reduceMotion ? value : 0);
    el.dataset.v = value;
    if (reduceMotion || from === value) { el.textContent = fmt(value, decimals) + suffix; return; }
    const start = performance.now(), dur = state.firstRender ? 1400 : 500;
    cancelAnimationFrame(+el.dataset.raf || 0);
    const step = (now) => {
      const t = clamp((now - start) / dur, 0, 1);
      el.textContent = fmt(from + (value - from) * easeOut(t), decimals) + suffix;
      if (t < 1) el.dataset.raf = requestAnimationFrame(step);
    };
    el.dataset.raf = requestAnimationFrame(step);
  }

  // ------------------------------------------------------------------ tooltip
  const tt = $("tooltip");
  function showTooltip(content, pos) {
    tt.textContent = "";
    H("div", { class: "tt-title" }, tt, content.title);
    for (const r of content.rows || []) {
      const row = H("div", { class: "tt-row" }, tt);
      const left = H("span", {}, row);
      if (r.color) { const k = H("i", { class: "tt-key" }, left); k.style.setProperty("--k", r.color); }
      left.appendChild(document.createTextNode(r.label));
      H("b", {}, row, r.value);
    }
    if (content.note) H("div", { class: "tt-note" }, tt, content.note);
    tt.hidden = false;
    const w = tt.offsetWidth, h = tt.offsetHeight;
    let x = pos.x + 18, y = pos.y - h / 2;
    if (x + w > innerWidth - 8) x = pos.x - w - 18;
    y = clamp(y, 8, innerHeight - h - 8);
    tt.style.left = x + "px";
    tt.style.top = y + "px";
  }
  const hideTooltip = () => { tt.hidden = true; };

  // ------------------------------------------------------------------ plot scaffolding
  function createPlot(el, o) {
    el.textContent = "";
    const W = Math.max(300, el.clientWidth), Hh = o.height;
    const m = { t: 18, r: 18, b: 30, l: 46, ...(o.margin || {}) };
    const w = W - m.l - m.r, h = Hh - m.t - m.b;
    const svg = S("svg", { viewBox: `0 0 ${W} ${Hh}`, width: W, height: Hh, role: "img", "aria-label": o.label }, el);
    const g = S("g", { transform: `translate(${m.l},${m.t})` }, svg);
    const [x0, x1] = o.x, [y0, y1] = o.y;
    const x = (v) => ((v - x0) / (x1 - x0)) * w;
    const xInv = (px) => x0 + (px / w) * (x1 - x0);
    const y = (v) => h - ((v - y0) / (y1 - y0)) * h;
    const layers = {};
    for (const k of ["grid", "band", "area", "refs", "lines", "labels", "hover"]) layers[k] = S("g", { class: "layer-" + k }, g);
    for (const t of o.yTicks) {
      S("line", { class: "gridline", x1: 0, x2: w, y1: y(t), y2: y(t) }, layers.grid);
      T(layers.grid, -10, y(t) + 4, o.yFmt(t), { class: "tick", "text-anchor": "end" });
    }
    S("line", { class: "baseline", x1: 0, x2: w, y1: h, y2: h }, layers.grid);
    for (const t of o.xTicks) {
      if (t.v < x0 || t.v > x1) continue;
      S("line", { class: "baseline", x1: x(t.v), x2: x(t.v), y1: h, y2: h + 4 }, layers.grid);
      T(layers.grid, x(t.v) + (t.offset || 0), h + 19, t.label, { class: "tick", "text-anchor": t.anchor || "middle" });
    }
    return { svg, g, W, H: Hh, w, h, m, x, xInv, y, layers };
  }
  function linePath(pts, x, y) {
    let d = "", pen = false;
    for (const [a, b] of pts) {
      if (b === null || b === undefined) { pen = false; continue; }
      d += (pen ? "L" : "M") + x(a).toFixed(1) + "," + y(b).toFixed(1);
      pen = true;
    }
    return d;
  }
  function bandPath(lower, upper, x, y) {
    if (!lower.length) return "";
    let d = "M" + lower.map(([a, b]) => x(a).toFixed(1) + "," + y(b).toFixed(1)).join("L");
    d += "L" + upper.slice().reverse().map(([a, b]) => x(a).toFixed(1) + "," + y(b).toFixed(1)).join("L") + "Z";
    return d;
  }
  function drawIn(path, delay = 0) {
    if (!state.firstRender || reduceMotion) return;
    const len = path.getTotalLength();
    path.style.setProperty("--len", len);
    path.style.setProperty("--delay", delay + "s");
    path.classList.add("draw-in");
    path.addEventListener("animationend", () => { path.classList.remove("draw-in"); path.style.removeProperty("--len"); }, { once: true });
  }
  function fadeIn(node, delay = 0.3) {
    if (!state.firstRender || reduceMotion) return;
    node.style.setProperty("--delay", delay + "s");
    node.classList.add("fade-in");
  }
  function monthTicks(x0, x1, withYearAtJan = true) {
    const out = [];
    const d = new Date(x0);
    let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
    if (t < x0) t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
    while (t <= x1) {
      const dt = new Date(t);
      let label = fMon.format(t);
      if (withYearAtJan && dt.getUTCMonth() === 0) label += " " + dt.getUTCFullYear();
      out.push({ v: t, label });
      t = Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 1);
    }
    return out;
  }
  // Crosshair + tooltip + keyboard for line/area charts.
  function crosshair(plot, xs, info) {
    const { layers, w, h, x } = plot;
    const line = S("line", { class: "crosshair", y1: 0, y2: h, visibility: "hidden" }, layers.hover);
    const dots = S("g", {}, layers.hover);
    const hit = S("rect", { class: "hit", x: 0, y: 0, width: w, height: h, tabindex: 0, "aria-label": t("chart.hit") }, layers.hover);
    let idx = xs.length - 1;
    function show(i, evt) {
      idx = clamp(i, 0, xs.length - 1);
      const d = info(idx);
      if (!d) return hide();
      const px = x(xs[idx]);
      line.setAttribute("x1", px); line.setAttribute("x2", px); line.setAttribute("visibility", "visible");
      dots.textContent = "";
      for (const dt of d.dots || []) if (dt.v !== null && dt.v !== undefined) S("circle", { class: "hover-dot", cx: px, cy: plot.y(dt.v), r: 4.5, fill: dt.color }, dots);
      let pos;
      if (evt) pos = { x: evt.clientX, y: evt.clientY };
      else { const r = hit.getBoundingClientRect(); pos = { x: r.left + (px / w) * r.width, y: r.top + r.height / 2 }; }
      showTooltip(d, pos);
    }
    function hide() { line.setAttribute("visibility", "hidden"); dots.textContent = ""; hideTooltip(); }
    hit.addEventListener("pointermove", (e) => {
      const r = hit.getBoundingClientRect();
      show(nearest(xs, plot.xInv(((e.clientX - r.left) / r.width) * w)), e);
    });
    hit.addEventListener("pointerleave", hide);
    hit.addEventListener("focus", () => show(idx));
    hit.addEventListener("blur", hide);
    hit.addEventListener("keydown", (e) => {
      if (e.key === "ArrowLeft") { show(idx - 1); e.preventDefault(); }
      if (e.key === "ArrowRight") { show(idx + 1); e.preventDefault(); }
    });
  }
  function table(container, headers, rows) {
    container.textContent = "";
    const wrap = H("div", { class: "table-wrap" }, container);
    const tbl = H("table", {}, wrap);
    const tr = H("tr", {}, H("thead", {}, tbl));
    headers.forEach((h) => H("th", { scope: "col" }, tr, h));
    const body = H("tbody", {}, tbl);
    rows.forEach((r) => { const row = H("tr", {}, body); r.forEach((c) => H("td", {}, row, c)); });
  }

  // ------------------------------------------------------------------ model
  function buildModel(data) {
    const st = data.storage;
    const cur = st.current.points.map((p) => ({ t: toMs(p.d), pct: p.pct }));
    const prevRaw = st.previous ? st.previous.points : [];
    // Last season aligned to this season's dates (same day and month, one year later).
    const prevAligned = prevRaw.map((p) => ({ t: Date.UTC(+p.d.slice(0, 4) + 1, +p.d.slice(5, 7) - 1, +p.d.slice(8, 10)), pct: p.pct }));
    const storageMap = new Map([...prevRaw.map((p) => [toMs(p.d), p.pct]), ...cur.map((p) => [p.t, p.pct])]);
    const last = cur[cur.length - 1];

    const lastDate = new Date(last.t);
    const y = lastDate.getUTCFullYear(), mo = lastDate.getUTCMonth() + 1;
    const sy = mo >= 4 ? y : y - 1; // storage year starts 1 April
    const summer = mo >= 4 && mo <= 9;
    const seasonStart = summer ? Date.UTC(sy, 3, 1) : Date.UTC(sy, 9, 1);
    const end = Date.UTC(sy + 1, 3, 1);
    const targetDate = Date.UTC(sy + 1, 1, 1);

    const imp = new Map(data.imports.days.map((d) => [toMs(d.d), d]));
    const exp = new Map(data.exports.days.map((d) => [toMs(d.d), d.total]));
    const prod = new Map(data.production.map((d) => [toMs(d.d), d.v]));
    const supplyDays = [...imp.keys()].filter((t) => exp.has(t) && prod.has(t)).sort((a, b) => a - b).slice(-14);
    const base = {
      days: supplyDays.length,
      from: supplyDays[0], to: supplyDays[supplyDays.length - 1],
      imp: mean(supplyDays.map((t) => imp.get(t).total)),
      lng: mean(supplyDays.map((t) => imp.get(t).by["LNG terminals"] || 0)),
      exp: mean(supplyDays.map((t) => exp.get(t))),
      prod: mean(supplyDays.map((t) => prod.get(t))),
    };

    const cons = data.consumption;
    const profile = { min: cons.min, avg: cons.avg, max: cons.max };
    const actual = [];
    for (const [yr, vals] of Object.entries(cons.years)) vals.forEach((v, i) => { if (v !== null) actual.push({ year: +yr, week: cons.weeks[i], v }); });
    actual.sort((a, b) => a.year - b.year || a.week - b.week);
    const recent = actual.slice(-8);
    const autoFactor = recent.reduce((s, a) => s + a.v, 0) / recent.reduce((s, a) => s + profile.avg[a.week - 1], 0);

    // Calibration weeks: complete weeks with consumption, flows and storage.
    const calib = [];
    for (let i = actual.length - 1; i >= 0 && calib.length < 6; i--) {
      const a = actual[i];
      const mon = isoWeekMonday(a.year, a.week);
      const days = Array.from({ length: 7 }, (_, k) => mon + k * DAY);
      if (!days.every((t) => imp.has(t) && exp.has(t) && prod.has(t))) continue;
      const s0 = storageMap.get(mon - DAY), s1 = storageMap.get(days[6]);
      if (s0 === undefined || s1 === undefined) continue;
      calib.push({
        year: a.year, week: a.week, C: a.v,
        I: mean(days.map((t) => imp.get(t).total)), E: mean(days.map((t) => exp.get(t))), P: mean(days.map((t) => prod.get(t))),
        dropPct: s0 - s1,
      });
    }

    return { cur, prevAligned, storageMap, last, sy, seasonStart, end, targetDate, imp, exp, prod, base, profile, actual, autoFactor, calib };
  }

  function profileValue(M, weather, week) {
    const p = M.profile[weather];
    if (week >= 1 && week <= p.length) return p[week - 1];
    return (p[p.length - 1] + p[0]) / 2; // ISO week 53
  }
  // Daily consumption from the weekly profile, interpolated between week centres (Thursdays).
  function consumptionAt(M, weather, t) {
    const { week, weekday } = isoWeek(t);
    const centre = t + (3 - weekday) * DAY;
    const v0 = profileValue(M, weather, week);
    const other = t >= centre ? isoWeek(centre + 7 * DAY) : isoWeek(centre - 7 * DAY);
    const v1 = profileValue(M, weather, other.week);
    return v0 + (v1 - v0) * (Math.abs(t - centre) / (7 * DAY));
  }
  function residualFor(M, cap) {
    if (!M.calib.length) return 0;
    return mean(M.calib.map((w) => w.C - (w.I - w.E + w.P + ((w.dropPct / 100) * cap * 1000) / 7)));
  }
  function project(M, p, weather) {
    const cap = p.capacity;
    const residual = residualFor(M, cap);
    const impF = 1 + p.importChange / 100;
    const supply = M.base.imp * impF - (p.noLng ? M.base.lng * impF : 0) - M.base.exp + M.base.prod;
    let s = (M.last.pct / 100) * cap;
    const pts = [[M.last.t, M.last.pct]];
    for (let t = M.last.t; t < M.end; t += DAY) {
      const cons = consumptionAt(M, weather, t) * (p.factor / 100);
      const withdrawal = cons - supply - residual; // GWh/day, negative = injection
      s = clamp(s - withdrawal / 1000, 0, cap);
      pts.push([t + DAY, (s / cap) * 100]);
    }
    return { pts, supply, residual };
  }
  function summarize(M, P, target) {
    const at = (t) => { const p = P.pts.find((q) => q[0] >= t); return p ? p[1] : null; };
    const feb = M.targetDate >= M.last.t ? at(M.targetDate) : M.storageMap.get(M.targetDate) ?? null;
    const endPct = P.pts[P.pts.length - 1][1];
    const below = M.last.pct < target ? "already" : P.pts.find((q) => q[1] < target)?.[0] ?? null;
    const empty = P.pts.find((q) => q[1] <= 0.05)?.[0] ?? null;
    return { feb, endPct, below, empty };
  }
  function computeAll() {
    const M = state.model, p = state.params;
    const proj = {};
    for (const w of Object.keys(WEATHER)) proj[w] = project(M, p, w);
    state.proj = proj;
    state.summary = {};
    for (const w of Object.keys(WEATHER)) state.summary[w] = summarize(M, proj[w], p.target);
  }

  // ------------------------------------------------------------------ hero: tank + facts
  function renderTank() {
    const M = state.model, p = state.params;
    const pct = M.last.pct;
    const level = $("tankLevel");
    const surfaceY = 230 - 2.2 * pct;
    requestAnimationFrame(() => { level.style.transform = `translateY(${surfaceY - 20}px)`; });

    const marks = $("tankMarks");
    marks.textContent = "";
    const ty = 230 - 2.2 * p.target;
    const tg = S("g", { class: "tank-mark target" }, marks);
    S("line", { x1: 10, x2: 170, y1: ty, y2: ty }, tg);
    T(tg, 20, ty - 6, t("tank.minimum", { v: fmt(p.target), date: fD.format(M.targetDate) }), {});
    const lastYear = M.prevAligned.find((q) => q.t === M.last.t);
    if (lastYear) {
      const ly = 230 - 2.2 * lastYear.pct;
      const lg = S("g", { class: "tank-mark last" }, marks);
      S("line", { x1: 142, x2: 170, y1: ly, y2: ly }, lg);
      T(lg, 160, ly - 6, t("tank.lastyear"), { "text-anchor": "end" });
    }
    countTo($("heroPct"), pct, 1);
    const twh = (pct / 100) * p.capacity;
    $("heroTwh").textContent = t("tank.twh", { v: fmt(twh, 1), cap: fmt(p.capacity, 1) });

    const pp = t("unit.pp");
    const prevPt = M.cur[M.cur.length - 2];
    $("dayChange").textContent = prevPt ? `${signed(pct - prevPt.pct, 2)} ${pp}` : "–";
    $("lastYear").textContent = lastYear ? `${fmt(lastYear.pct, 1)} % (${signed(pct - lastYear.pct, 1)} ${pp})` : "–";

    const lastWeek = M.actual[M.actual.length - 1];
    const days = lastWeek ? (twh * 1000) / Math.max(1, lastWeek.v - M.base.prod) : null;
    countTo($("coverDays"), days, 0, " " + t("unit.days"));
    $("coverDays").title = t("fact.cover.title");
    $("storageAsOf").textContent = t("asof.storage", { date: fDY.format(M.last.t) });
  }

  const ICONS = {
    good: '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.2 4.2L19 7" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    warning: '<svg viewBox="0 0 24 24"><path d="M12 7v6.5M12 17.2v.3" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"/></svg>',
    critical: '<svg viewBox="0 0 24 24"><path d="M7 7l10 10M17 7L7 17" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"/></svg>',
  };
  const GLOW = { good: "rgba(10,172,35,.35)", warning: "rgba(251,179,21,.30)", critical: "rgba(220,60,61,.38)" };

  function renderVerdict() {
    const M = state.model, p = state.params, w = p.weather;
    const s = state.summary[w];
    const target = p.target;
    const feb = s.feb;
    const febDate = fD.format(M.targetDate), endDate = fD.format(M.end);
    let st, title, text;
    if (s.empty) {
      st = "critical";
      title = t("status.critical.title", { date: fD.format(s.empty) });
      text = t("status.critical.text", { wdat: t("weatherDat." + w), end: endDate });
    } else if (feb !== null && feb < target) {
      st = "warning";
      title = t("status.warning.title", { t: fmt(target), date: febDate });
      text = t("status.warning.text", { feb: fmt(feb, 1), date: febDate, diff: fmt(target - feb, 1), endDate, end: fmt(s.endPct, 1) });
    } else {
      st = "good";
      title = t("status.good.title");
      text = feb !== null
        ? t("status.good.text", { feb: fmt(feb, 1), date: febDate, t: fmt(target), end: fmt(s.endPct, 1), endDate })
        : t("status.good.textNoFeb", { end: fmt(s.endPct, 1), endDate });
    }
    const box = $("status");
    if (box.dataset.state !== st) {
      box.dataset.state = st;
      $("statusIcon").innerHTML = ICONS[st];
      box.classList.remove("pop"); void box.offsetWidth; box.classList.add("pop");
      $("verdictCard").style.setProperty("--status-glow", GLOW[st]);
    }
    const parts = [wPhrase(w), p.importChange === 0 ? t("status.imports.asnow") : t("status.imports.change", { v: signed(p.importChange) })];
    if (p.noLng) parts.push(t("status.nolng"));
    $("statusLabel").textContent = t("state." + st) + " · " + parts.join(" · ");
    $("statusTitle").textContent = title;
    $("statusText").textContent = text;

    // tiles
    countTo($("tileFeb"), feb, 1, " %");
    $("tileFebLabel").textContent = t("tile.feb", { date: febDate });
    const febSub = $("tileFebSub");
    febSub.textContent = "";
    if (feb !== null) {
      const ok = feb >= target;
      H("span", { class: ok ? "ok" : "bad" }, febSub, ok ? t("tile.aboveTarget", { v: fmt(feb - target, 1) }) : t("tile.belowTarget", { v: fmt(target - feb, 1) }));
    }
    countTo($("tileEnd"), s.endPct, 1, " %");
    $("tileEndLabel").textContent = t("tile.end", { date: endDate });
    $("tileEndSub").textContent = t("tile.twhLeft", { v: fmt((s.endPct / 100) * p.capacity, 1) });
    $("tileBelowLabel").textContent = t("tile.below", { t: fmt(target) });
    $("tileBelow").textContent = s.below === "already" ? t("tile.already") : s.below ? fD.format(s.below) : t("tile.notBefore", { date: endDate });
    $("tileBelowSub").textContent = s.empty ? t("tile.emptyOn", { date: fD.format(s.empty) })
      : s.below === "already" ? t("tile.alreadySub")
      : s.below ? t("tile.daysFrom", { n: Math.round((s.below - M.last.t) / DAY) }) : t("tile.staysAbove");

    const last8 = M.cur.slice(-8);
    const ppDay = last8.length > 1 ? (last8[0].pct - last8[last8.length - 1].pct) / (last8.length - 1) : 0;
    countTo($("tileWithdraw"), (ppDay / 100) * p.capacity * 1000, 0, " GWh");
    $("tileWithdrawSub").textContent = t("tile.withdrawSub", { v: fmt(ppDay, 2) });

    // scenario strip
    const strip = $("scenarioStrip");
    if (!strip.children.length) {
      for (const k of Object.keys(WEATHER)) {
        const d = H("div", { class: "scen", "data-w": k }, strip);
        H("span", { class: "scen-name" }, d, "");
        H("b", {}, d, "–");
        const bar = H("div", { class: "bar" }, d);
        H("i", {}, bar); H("u", {}, bar);
      }
    }
    for (const node of strip.children) {
      const k = node.dataset.w, sk = state.summary[k];
      node.classList.toggle("active", k === w);
      node.querySelector(".scen-name").textContent = t("scen.name", { w: wPhrase(k), date: febDate });
      const v = sk.feb;
      node.querySelector("b").textContent = v === null ? "–" : `${fmt(v, 1)} %` + (sk.empty ? t("scen.empty", { date: fD.format(sk.empty) }) : "");
      node.querySelector(".bar i").style.width = `${clamp(v ?? 0, 0, 100)}%`;
      node.querySelector(".bar u").style.left = `${target}%`;
    }
  }

  // ------------------------------------------------------------------ projection chart
  function renderProjection() {
    const M = state.model, p = state.params, P = state.proj, w = p.weather;
    const el = $("projChart");
    const x0 = M.seasonStart, x1 = M.end;
    const plot = createPlot(el, {
      height: 350, margin: { r: 70, t: 22 }, x: [x0, x1], y: [0, 100],
      yTicks: [0, 20, 40, 60, 80, 100], yFmt: (v) => v + " %", xTicks: monthTicks(x0, x1), label: t("proj.title"),
    });
    const { x, y, layers, w: pw, h } = plot;
    const last = M.prevAligned.filter((q) => q.t >= x0 && q.t <= x1).map((q) => [q.t, q.pct]);
    const actual = M.cur.filter((q) => q.t >= x0).map((q) => [q.t, q.pct]);

    // latest-data marker
    const lx = x(M.last.t);
    S("line", { class: "today-line", x1: lx, x2: lx, y1: -8, y2: h }, layers.refs);
    T(layers.refs, lx + 6, -8, t("proj.latest"), { class: "today-label" });

    // target reference line (full width) + marker on the target date
    const ty = y(p.target);
    S("line", { class: "refline", x1: 0, x2: pw, y1: ty, y2: ty }, layers.refs);
    const targetRight = T(layers.refs, pw + 6, ty + 4, `${fmt(p.target)} %`, { class: "reflabel" });
    T(layers.refs, 6, ty - 7, t("proj.minLabel", { date: fD.format(M.targetDate), t: fmt(p.target) }), { class: "reflabel" });
    S("line", { x1: x(M.targetDate), x2: x(M.targetDate), y1: ty - 7, y2: ty + 7, stroke: C.text2, "stroke-width": 1.5 }, layers.refs);

    const band = S("path", { d: bandPath(P.min.pts, P.max.pts, x, y), fill: C.orange, "fill-opacity": 0.13 }, layers.band);
    fadeIn(band, 1.1);
    const lastPath = S("path", { class: "series-line", d: linePath(last, x, y), stroke: C.gray, "stroke-width": 1.5 }, layers.lines);
    drawIn(lastPath, 0.1);
    const actPath = S("path", { class: "series-line", d: linePath(actual, x, y), stroke: C.blue }, layers.lines);
    drawIn(actPath, 0.3);
    const projPath = S("path", { class: "series-line", d: linePath(P[w].pts, x, y), stroke: C.orange }, layers.lines);
    drawIn(projPath, 1.1);

    // labels: actual end, projection on target date, projection end
    const actEnd = S("g", {}, layers.labels);
    S("circle", { cx: lx, cy: y(M.last.pct), r: 5, fill: C.blue, stroke: C.surface, "stroke-width": 2 }, actEnd);
    T(actEnd, lx - 8, y(M.last.pct) - 10, `${fmt(M.last.pct, 1)} %`, { class: "end-label", "text-anchor": "end" });
    fadeIn(actEnd, 1.2);
    const febDot = S("g", {}, layers.labels);
    const febC = S("circle", { r: 5, fill: C.orange, stroke: C.surface, "stroke-width": 2 }, febDot);
    const febT = T(febDot, 0, 0, "", { class: "end-label", "text-anchor": "middle" });
    const endDot = S("g", {}, layers.labels);
    const endC = S("circle", { r: 5, fill: C.orange, stroke: C.surface, "stroke-width": 2 }, endDot);
    const endT = T(endDot, pw + 8, 0, "", { class: "end-label" });
    fadeIn(febDot, 2.2); fadeIn(endDot, 2.4);

    state.projRefs = { plot, band, projPath, febC, febT, febDot, endC, endT, targetRight };
    placeProjLabels(P);

    crosshair(plot, buildDays(x0, x1), (i) => {
      const t = x0 + i * DAY;
      const a = M.storageMap.get(t);
      const lw = M.prevAligned.find((q) => q.t === t);
      const pr = state.proj[state.params.weather].pts.find((q) => q[0] === t);
      const mn = state.proj.min.pts.find((q) => q[0] === t), mx = state.proj.max.pts.find((q) => q[0] === t);
      const cap = state.params.capacity;
      const rows = [];
      const dots = [];
      if (a !== undefined && t <= M.last.t) { rows.push({ label: tr("legend.thisWinter"), value: `${fmt(a, 1)} % · ${fmt((a / 100) * cap, 1)} TWh`, color: C.blue }); dots.push({ v: a, color: C.blue }); }
      if (pr && t > M.last.t) {
        rows.push({ label: tr("tt.outlook", { w: wAdj(state.params.weather) }), value: `${fmt(pr[1], 1)} % · ${fmt((pr[1] / 100) * cap, 1)} TWh`, color: C.orange });
        dots.push({ v: pr[1], color: C.orange });
        if (mn && mx) rows.push({ label: tr("tt.range"), value: `${fmt(mx[1], 1)}–${fmt(mn[1], 1)} %`, color: "rgba(240,112,58,.45)" });
      }
      if (lw) { rows.push({ label: tr("legend.lastWinter"), value: `${fmt(lw.pct, 1)} %`, color: C.gray }); dots.push({ v: lw.pct, color: C.gray }); }
      if (!rows.length) return null;
      return { title: fDY.format(t), rows, dots };
    });

    // legend
    const lg = $("projLegend");
    lg.textContent = "";
    const item = (cls, color, text) => { const li = H("li", {}, lg); const k = H("i", { class: "key " + cls }, li); k.style.setProperty("--k", color); li.appendChild(document.createTextNode(text)); };
    item("", C.blue, t("legend.thisWinter"));
    item("", C.orange, t("legend.outlook", { w: wAdj(w) }));
    item("band", C.orange, t("legend.range"));
    item("", C.gray, t("legend.lastWinter"));
    item("dash", C.text2, t("legend.minimum"));
  }
  function buildDays(x0, x1) { const xs = []; for (let t = x0; t <= x1; t += DAY) xs.push(t); return xs; }
  function placeProjLabels(P) {
    const R = state.projRefs, M = state.model, w = state.params.weather;
    if (!R) return;
    const { x, y, w: pw } = R.plot;
    const pts = P[w].pts;
    const feb = pts.find((q) => q[0] >= M.targetDate);
    if (feb && M.targetDate > M.last.t) {
      R.febDot.setAttribute("visibility", "visible");
      R.febC.setAttribute("cx", x(feb[0])); R.febC.setAttribute("cy", y(feb[1]));
      R.febT.setAttribute("x", x(feb[0])); R.febT.setAttribute("y", y(feb[1]) - 12);
      R.febT.textContent = `${fmt(feb[1], 1)} %`;
    } else R.febDot.setAttribute("visibility", "hidden");
    const end = pts[pts.length - 1];
    R.endC.setAttribute("cx", pw); R.endC.setAttribute("cy", y(end[1]));
    R.endT.setAttribute("y", y(end[1]) + 4);
    R.endT.textContent = `${fmt(end[1], 1)} %`;
    R.targetRight.setAttribute("visibility", Math.abs(y(end[1]) - y(state.params.target)) < 15 ? "hidden" : "visible");
  }
  // Smoothly morph the projection lines from the old to the new scenario.
  function tweenProjection(oldProj, newProj) {
    const R = state.projRefs;
    if (!R || !oldProj || reduceMotion) { renderProjection(); return; }
    const w = state.params.weather;
    const same = (a, b) => a.pts.length === b.pts.length;
    if (!same(oldProj.min, newProj.min) || !same(oldProj[w], newProj[w])) { renderProjection(); return; }
    // the old "selected" line is whatever was drawn; read it from the previous weather if it changed
    const fromSel = state.lastDrawnSel || oldProj[w];
    cancelAnimationFrame(state.tween);
    const start = performance.now(), dur = 550;
    const lerp = (A, B, k) => A.map((q, i) => [q[0], q[1] + (B[i][1] - q[1]) * k]);
    const { x, y } = R.plot;
    const step = (now) => {
      const k = easeOut(clamp((now - start) / dur, 0, 1));
      const sel = lerp(fromSel.pts, newProj[w].pts, k);
      const mn = lerp(oldProj.min.pts, newProj.min.pts, k), mx = lerp(oldProj.max.pts, newProj.max.pts, k);
      R.projPath.setAttribute("d", linePath(sel, x, y));
      R.band.setAttribute("d", bandPath(mn, mx, x, y));
      placeProjLabels({ [w]: { pts: sel } });
      if (k < 1) state.tween = requestAnimationFrame(step);
    };
    state.tween = requestAnimationFrame(step);
    // legend text for the selected weather
    const lgItems = $("projLegend").children;
    if (lgItems[1]) lgItems[1].lastChild.textContent = t("legend.outlook", { w: wAdj(w) });
  }

  function renderProjTable() {
    const M = state.model, P = state.proj, cap = state.params.capacity;
    const rows = [];
    for (let t = M.seasonStart; t <= M.end; t += 7 * DAY) {
      const a = t <= M.last.t ? M.storageMap.get(t) : undefined;
      const lw = M.prevAligned.find((q) => q.t === t);
      const v = (k) => { const q = P[k].pts.find((r) => r[0] === t); return q ? fmt(q[1], 1) : ""; };
      rows.push([fDY.format(t), a !== undefined ? fmt(a, 1) : "", a !== undefined ? fmt((a / 100) * cap, 1) : "", v("min"), v("avg"), v("max"), lw ? fmt(lw.pct, 1) : ""]);
    }
    table($("projTable"), tr("projTable.head"), rows);
  }

  // ------------------------------------------------------------------ flows (one-day balance)
  function renderFlows() {
    const M = state.model, data = state.data, cap = state.params.capacity;
    // Latest day with imports, exports, production and a storage change.
    const days = [...M.imp.keys()].filter((t) => M.exp.has(t) && M.prod.has(t) && M.storageMap.has(t) && M.storageMap.has(t - DAY)).sort((a, b) => a - b);
    const el = $("flows");
    el.textContent = "";
    if (!days.length) { H("p", { class: "muted" }, el, tr("flows.none")); return; }
    const t = days[days.length - 1];
    const im = M.imp.get(t).by;
    const exDay = data.exports.days.find((d) => toMs(d.d) === t).by;
    const storage = ((M.storageMap.get(t - DAY) - M.storageMap.get(t)) / 100) * cap * 1000;

    const fold = (obj, otherLabel, min = 25) => {
      const items = Object.entries(obj).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
      const big = items.filter(([, v]) => v >= min), small = items.filter(([, v]) => v < min);
      const out = big.map(([k, v]) => ({ label: country(k), v }));
      const rest = small.reduce((s, [, v]) => s + v, 0);
      if (rest > 0) out.push({ label: otherLabel, v: rest, note: small.map(([k, v]) => `${country(k)} ${fmt(v)}`).join(", ") });
      return out;
    };
    const inputs = fold(im, tr("flows.otherImports")).map((d) => ({ ...d, kind: "import" }));
    inputs.push({ label: tr("flows.production"), v: M.prod.get(t), kind: "production" });
    const outputs = fold(exDay, tr("flows.otherExports")).map((d) => ({ ...d, kind: "export" }));
    if (storage > 0) inputs.push({ label: tr("flows.fromStorage"), v: storage, kind: "storage" });
    else if (storage < 0) outputs.push({ label: tr("flows.intoStorage"), v: -storage, kind: "storage" });
    const totalIn = inputs.reduce((s, d) => s + d.v, 0);
    const totalOutKnown = outputs.reduce((s, d) => s + d.v, 0);
    outputs.unshift({ label: tr("flows.use"), v: Math.max(0, totalIn - totalOutKnown), kind: "use", note: tr("flows.useNote") });

    $("flowSub").textContent = tr("flows.sub", { date: fDY.format(t) });

    const W = Math.max(340, el.clientWidth);
    const n = Math.max(inputs.length, outputs.length);
    const Hh = Math.max(320, n * 38 + 60);
    const svg = S("svg", { viewBox: `0 0 ${W} ${Hh}`, width: W, height: Hh, role: "img", "aria-label": tr("flows.aria", { date: fDY.format(t) }) }, el);
    const top = 26, avail = Hh - top - 10;
    const labelW = Math.min(150, W * 0.26);
    const xL = labelW, xR = W - labelW, xH = W / 2, hubW = 14, nodeW = 6;
    const total = Math.max(totalIn, outputs.reduce((s, d) => s + d.v, 0));
    const MIN_SLOT = 30, GAP = 6;
    const fits = (sc, list) => list.reduce((s, d) => s + Math.max(d.v * sc, MIN_SLOT), 0) + GAP * (list.length - 1) <= avail;
    let scale = avail / total;
    while (scale > 0.001 && !(fits(scale, inputs) && fits(scale, outputs))) scale *= 0.97;
    const hubH = total * scale, hubY = top + (avail - hubH) / 2;

    T(svg, xL - 10, 14, tr("flows.sources"), { class: "flow-head", "text-anchor": "end" });
    T(svg, xR + 10, 14, tr("flows.dest"), { class: "flow-head" });

    // Each node gets a slot of at least MIN_SLOT px; the band sits centred in its slot.
    const layout = (list) => {
      const slots = list.map((d) => Math.max(d.v * scale, MIN_SLOT));
      const free = avail - slots.reduce((s, v) => s + v, 0);
      const gap = list.length > 1 ? Math.min(24, Math.max(GAP, free / (list.length - 1))) : 0;
      const used = slots.reduce((s, v) => s + v, 0) + gap * (list.length - 1);
      let yy = top + (avail - used) / 2;
      return list.map((d, i) => {
        const hgt = Math.max(1.5, d.v * scale);
        const y0 = yy + (slots[i] - hgt) / 2;
        const o = { ...d, y0, y1: y0 + hgt };
        yy += slots[i] + gap;
        return o;
      });
    };
    const L = layout(inputs), R = layout(outputs);
    const COLOR = { import: C.blue, production: C.blue, storage: C.violet, export: C.aqua, use: C.aqua };
    let hubIn = hubY, hubOut = hubY;
    const bands = S("g", {}, svg);
    const draw = (d, side, i) => {
      const hgt = d.y1 - d.y0;
      let a0, a1, b0, b1, xa, xb;
      if (side === "in") { xa = xL + nodeW; xb = xH - hubW / 2; a0 = d.y0; a1 = d.y1; b0 = hubIn; b1 = hubIn + d.v * scale; hubIn = b1; }
      else { xa = xH + hubW / 2; xb = xR - nodeW; b0 = d.y0; b1 = d.y1; a0 = hubOut; a1 = hubOut + d.v * scale; hubOut = a1; }
      const xm = (xa + xb) / 2;
      const g = S("g", { class: "flow-g", tabindex: 0, "aria-label": tr("flows.itemAria", { label: d.label, v: fmt(d.v) }) }, bands);
      S("path", { class: "flow-band" + (side === "out" ? " out" : ""), fill: COLOR[d.kind], d: `M${xa},${a0}C${xm},${a0} ${xm},${b0} ${xb},${b0}L${xb},${b1}C${xm},${b1} ${xm},${a1} ${xa},${a1}Z` }, g);
      const mid = `M${xa},${(a0 + a1) / 2}C${xm},${(a0 + a1) / 2} ${xm},${(b0 + b1) / 2} ${xb},${(b0 + b1) / 2}`;
      if (!reduceMotion && hgt > 2.5) {
        const pt = S("path", { class: "flow-particles", d: mid, stroke: COLOR[d.kind], "stroke-width": clamp(hgt * 0.28, 1.5, 4), "stroke-dasharray": "2 28" }, g);
        pt.style.animationDuration = `${clamp(2600 - d.v * 0.6, 900, 2600)}ms`;
        pt.style.animationDelay = `${-i * 370}ms`;
      }
      // node + labels
      const nx = side === "in" ? xL : xR - nodeW;
      S("rect", { x: nx, y: d.y0, width: nodeW, height: Math.max(2, hgt), rx: 2, fill: COLOR[d.kind] }, g);
      const lx = side === "in" ? xL - 10 : xR + 10, anchor = side === "in" ? "end" : "start";
      const cy = (d.y0 + d.y1) / 2;
      T(g, lx, cy - 2, d.label, { class: "flow-label", "text-anchor": anchor });
      T(g, lx, cy + 13, `${fmt(d.v)} GWh`, { class: "flow-value", "text-anchor": anchor });
      const showTip = (pos) => {
        showTooltip({ title: d.label, rows: [{ label: side === "in" ? tr("flows.into") : tr("flows.out"), value: `${fmt(d.v)} ${tr("unit.gwhDay")}`, color: COLOR[d.kind] }, { label: tr("flows.share"), value: `${fmt((d.v / totalIn) * 100, 1)} %` }], note: d.note }, { x: pos.clientX, y: pos.clientY });
      };
      g.addEventListener("pointermove", showTip);
      g.addEventListener("pointerleave", hideTooltip);
      g.addEventListener("focus", () => { const b = g.getBoundingClientRect(); showTip({ clientX: b.left + b.width / 2, clientY: b.top + b.height / 2 }); });
      g.addEventListener("blur", hideTooltip);
    };
    L.forEach((d, i) => draw(d, "in", i));
    R.forEach((d, i) => draw(d, "out", i + L.length));
    // hub
    const hub = S("g", { class: "flow-hub" }, svg);
    S("rect", { x: xH - hubW / 2, y: hubY, width: hubW, height: hubH, rx: 4, class: "flow-node" }, hub);
    T(hub, xH, hubY - 8, tr("flows.germany"), { "text-anchor": "middle", "font-size": 12.5, "font-weight": 600 });
    T(hub, xH, hubY + hubH + 18, `${fmt(totalIn)} GWh`, { "text-anchor": "middle", class: "flow-value" });
    if (state.firstRender && !reduceMotion) {
      bands.style.opacity = 0; bands.style.transition = "opacity 1.2s ease .4s";
      requestAnimationFrame(() => requestAnimationFrame(() => { bands.style.opacity = 1; }));
    }

    table($("flowTable"), tr("flowTable.head"), [
      ...inputs.map((d) => [d.label + (d.note && d.kind === "import" ? ` (${d.note})` : ""), tr("flows.in"), fmt(d.v)]),
      ...outputs.map((d) => [d.label + (d.note && d.kind === "export" ? ` (${d.note})` : ""), tr("flows.outDir"), fmt(d.v)]),
    ]);
  }

  // ------------------------------------------------------------------ power mix
  function renderPower() {
    const pw = state.data.power;
    const el = $("powerChart");
    if (!pw) { el.textContent = t("power.unavailable"); return; }
    const hours = pw.hours, keys = pw.groups.map((g) => g.key);
    const label = Object.fromEntries(pw.groups.map((g) => [g.key, t("power." + g.key)]));
    const totals = hours.map((_, i) => keys.reduce((s, k) => s + pw.series[k][i], 0));
    const { max: yMax, ticks } = niceTicks(Math.max(...totals) / 1000, 4);
    // daily ticks at local midnight
    const xt = [];
    for (const h of hours) { const d = new Date(h); if (d.getHours() === 0) xt.push({ v: h, label: fLocalDay.format(d) }); }
    const plot = createPlot(el, { height: 260, margin: { l: 56, r: 10 }, x: [hours[0], hours[hours.length - 1]], y: [0, yMax], yTicks: ticks, yFmt: (v) => fmt(v) + " GW", xTicks: xt, label: t("power.aria") });
    const { x, y, layers, w, h } = plot;
    const clipId = "powerClip" + Math.random().toString(36).slice(2, 7);
    const clip = S("clipPath", { id: clipId }, S("defs", {}, plot.svg));
    const clipRect = S("rect", { x: 0, y: -10, width: state.firstRender && !reduceMotion ? 0 : w, height: h + 20 }, clip);
    layers.area.setAttribute("clip-path", `url(#${clipId})`);
    let base = hours.map(() => 0);
    for (const k of keys) {
      const topv = base.map((b, i) => b + pw.series[k][i] / 1000);
      const lower = hours.map((t, i) => [t, base[i]]), upper = hours.map((t, i) => [t, topv[i]]);
      S("path", { d: bandPath(lower, upper, x, y), fill: POWER_COLORS[k], "fill-opacity": 0.82, stroke: C.surface, "stroke-width": 1.5, "stroke-linejoin": "round" }, layers.area);
      base = topv;
    }
    if (state.firstRender && !reduceMotion) {
      const t0 = performance.now() + 300, dur = 1800;
      const step = (now) => {
        const k = easeOut(clamp((now - t0) / dur, 0, 1));
        clipRect.setAttribute("width", (w * k).toFixed(1));
        if (k < 1) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    }
    crosshair(plot, hours, (i) => {
      const rows = keys.slice().reverse().map((k) => ({ label: label[k], value: `${fmt(pw.series[k][i] / 1000, 1)} GW`, color: POWER_COLORS[k] }));
      rows.push({ label: t("power.total"), value: `${fmt(totals[i] / 1000, 1)} GW` });
      return { title: fLocalHour.format(new Date(hours[i])), rows, note: t("power.gasShare", { v: fmt((pw.series.gas[i] / totals[i]) * 100, 1) }) };
    });

    // legend with 7-day shares (top of stack first)
    const sum = Object.fromEntries(keys.map((k) => [k, pw.series[k].reduce((s, v) => s + v, 0)]));
    const all = Object.values(sum).reduce((s, v) => s + v, 0);
    const lg = $("powerLegend");
    lg.textContent = "";
    keys.slice().reverse().forEach((k) => {
      const li = H("li", {}, lg);
      const key = H("i", { class: "key swatch" }, li); key.style.setProperty("--k", POWER_COLORS[k]);
      li.appendChild(document.createTextNode(label[k] + " "));
      H("b", {}, li, `${fmt((sum[k] / all) * 100)} %`);
    });

    // gas in the power sector
    const gasTWh = sum.gas / 1e6; // MWh -> TWh
    const gasFuelGWhDay = (sum.gas / 1000 / GAS_POWER_EFFICIENCY) / 7;
    const lastWeek = state.model.actual[state.model.actual.length - 1];
    const box = $("gasPower");
    box.textContent = "";
    const tile = (lbl, val, sub) => { const d = H("div", { class: "tile" }, box); H("span", { class: "tile-label" }, d, lbl); H("span", { class: "tile-value" }, d, val); H("span", { class: "tile-sub" }, d, sub); };
    tile(t("power.tile1"), `${fmt((sum.gas / all) * 100, 1)} %`, t("power.tile1Sub"));
    tile(t("power.tile2"), `${fmt(gasTWh, 2)} TWh`, t("power.tile2Sub"));
    tile(t("power.tile3"), `≈ ${fmt(gasFuelGWhDay)} ${t("unit.gwhDay")}`, lastWeek ? t("power.tile3Sub", { v: fmt((gasFuelGWhDay / lastWeek.v) * 100) }) : t("power.tile3SubNoWeek"));

    const first = new Date(hours[0]), lastH = new Date(hours[hours.length - 1]);
    $("powerSub").textContent = t("power.sub", { from: fLocalHour.format(first), to: fLocalHour.format(lastH) });

    // daily table
    const byDay = new Map();
    hours.forEach((hh, i) => {
      const d = new Date(hh); const key = d.toDateString();
      if (!byDay.has(key)) byDay.set(key, { d, v: Object.fromEntries(keys.map((k) => [k, 0])) });
      keys.forEach((k) => { byDay.get(key).v[k] += pw.series[k][i]; });
    });
    table($("powerTable"), [t("powerTable.day"), ...keys.map((k) => label[k] + " GWh"), t("powerTable.share")], [...byDay.values()].map(({ d, v }) => {
      const tot = keys.reduce((s, k) => s + v[k], 0);
      return [fLocalDay.format(d), ...keys.map((k) => fmt(v[k] / 1000)), fmt((v.gas / tot) * 100, 1)];
    }));
  }

  // ------------------------------------------------------------------ consumption per week
  function renderConsumption() {
    const M = state.model, cons = state.data.consumption, p = state.params;
    const el = $("consChart");
    const sy = M.sy;
    const weeks = [];
    for (let wk = 40; wk <= 52; wk++) weeks.push({ week: wk, year: sy });
    for (let wk = 1; wk <= 13; wk++) weeks.push({ week: wk, year: sy + 1 });
    const get = (yr, wk) => { const col = cons.years[String(yr)]; const v = col ? col[wk - 1] : null; return v === undefined ? null : v; };
    const thisW = weeks.map((o, i) => [i, get(o.year, o.week)]);
    const lastW = weeks.map((o, i) => [i, get(o.year - 1, o.week)]);
    const avg = weeks.map((o, i) => [i, cons.avg[o.week - 1]]);
    const lo = weeks.map((o, i) => [i, cons.min[o.week - 1]]);
    const hi = weeks.map((o, i) => [i, cons.max[o.week - 1]]);
    let lastIdx = -1;
    thisW.forEach(([i, v]) => { if (v !== null) lastIdx = i; });
    const scen = lastIdx >= 0 ? weeks.map((o, i) => [i, i < lastIdx ? null : i === lastIdx ? thisW[i][1] : profileValue(M, p.weather, o.week) * (p.factor / 100)]) : [];
    const vals = [...hi, ...thisW, ...lastW, ...scen].map((q) => q[1]).filter((v) => v !== null);
    const { max: yMax, ticks } = niceTicks(Math.max(...vals) * 1.04, 5);
    const xt = [];
    let prevMonth = -1;
    weeks.forEach((o, i) => {
      const mon = isoWeekMonday(o.year, o.week);
      const thu = new Date(mon + 3 * DAY);
      if (thu.getUTCMonth() !== prevMonth) { prevMonth = thu.getUTCMonth(); xt.push({ v: i, label: fMon.format(thu) }); }
    });
    const plot = createPlot(el, { height: 290, margin: { r: 70 }, x: [0, weeks.length - 1], y: [0, yMax], yTicks: ticks, yFmt: (v) => fmt(v), xTicks: xt, label: t("cons.title") });
    const { x, y, layers } = plot;
    const band = S("path", { d: bandPath(lo, hi, x, y), fill: C.gray, "fill-opacity": 0.22 }, layers.band);
    fadeIn(band, 0.2);
    const avgP = S("path", { class: "series-line", d: linePath(avg, x, y), stroke: C.gray, "stroke-width": 1.5 }, layers.lines);
    drawIn(avgP, 0.2);
    const lastP = S("path", { class: "series-line", d: linePath(lastW, x, y), stroke: C.aqua }, layers.lines);
    drawIn(lastP, 0.4);
    const scenP = S("path", { class: "series-line", d: linePath(scen, x, y), stroke: C.orange }, layers.lines);
    drawIn(scenP, 1.4);
    const thisP = S("path", { class: "series-line", d: linePath(thisW, x, y), stroke: C.blue }, layers.lines);
    drawIn(thisP, 0.7);
    if (lastIdx >= 0) {
      const g = S("g", {}, layers.labels);
      S("circle", { cx: x(lastIdx), cy: y(thisW[lastIdx][1]), r: 5, fill: C.blue, stroke: C.surface, "stroke-width": 2 }, g);
      T(g, x(lastIdx), y(thisW[lastIdx][1]) - 12, fmt(thisW[lastIdx][1]), { class: "end-label", "text-anchor": "middle" });
      fadeIn(g, 1.4);
    }
    crosshair(plot, weeks.map((_, i) => i), (i) => {
      const o = weeks[i];
      const rows = [];
      const dots = [];
      if (thisW[i][1] !== null) { rows.push({ label: t("legend.thisWinter"), value: fmt(thisW[i][1]), color: C.blue }); dots.push({ v: thisW[i][1], color: C.blue }); }
      else if (scen[i] && scen[i][1] !== null) { rows.push({ label: t("tt.outlook", { w: wAdj(p.weather) }), value: fmt(scen[i][1]), color: C.orange }); dots.push({ v: scen[i][1], color: C.orange }); }
      if (lastW[i][1] !== null) { rows.push({ label: t("legend.lastWinter"), value: fmt(lastW[i][1]), color: C.aqua }); dots.push({ v: lastW[i][1], color: C.aqua }); }
      rows.push({ label: t("cons.avg"), value: fmt(avg[i][1]), color: C.gray });
      rows.push({ label: t("cons.band"), value: `${fmt(lo[i][1])}–${fmt(hi[i][1])}` });
      const mon = isoWeekMonday(o.year, o.week);
      return { title: t("cons.week", { w: o.week, from: fD.format(mon), to: fDY.format(mon + 6 * DAY) }), rows, dots, note: t("cons.note") };
    });
    const lg = $("consLegend");
    lg.textContent = "";
    const item = (cls, color, text) => { const li = H("li", {}, lg); const k = H("i", { class: "key " + cls }, li); k.style.setProperty("--k", color); li.appendChild(document.createTextNode(text)); };
    const thisLabel = `${sy}/${String(sy + 1).slice(2)}`, lastLabel = `${sy - 1}/${String(sy).slice(2)}`;
    item("", C.blue, t("cons.winter", { y: thisLabel }));
    item("", C.orange, t("legend.outlook", { w: wAdj(p.weather) }));
    item("", C.aqua, t("cons.winter", { y: lastLabel }));
    item("", C.gray, t("cons.avg"));
    item("band", C.gray, t("cons.band"));

    table($("consTable"), t("consTable.head").map((h) => h.replace("{a}", thisLabel).replace("{b}", lastLabel)),
      weeks.map((o, i) => [t("cons.weekShort", { w: o.week, y: o.year }), fmt(thisW[i][1]), fmt(lastW[i][1]), fmt(avg[i][1]), fmt(lo[i][1]), fmt(hi[i][1]), scen[i] && scen[i][1] !== null && i > lastIdx ? fmt(scen[i][1]) : ""]));
  }

  // ------------------------------------------------------------------ method numbers
  function renderMethod() {
    const M = state.model, p = state.params, P = state.proj[p.weather];
    $("methodNumbers").textContent = t("method.numbers", {
      imp: fmt(M.base.imp), lng: fmt(M.base.lng), exp: fmt(M.base.exp), prod: fmt(M.base.prod),
      from: fD.format(M.base.from), to: fDY.format(M.base.to), supply: fmt(P.supply),
      f: fmt(p.factor), af: fmt(state.autoFactor * 100), res: signed(P.residual), n: M.calib.length,
    });
  }

  // ------------------------------------------------------------------ controls
  function syncControls() {
    const p = state.params;
    for (const b of $("weather").querySelectorAll("button")) b.setAttribute("aria-pressed", String(b.dataset.w === p.weather));
    placeThumb();
    const cf = $("consFactor"); cf.value = p.factor; $("consFactorOut").textContent = `${fmt(p.factor)} %`; setFill(cf);
    const ic = $("importChange"); ic.value = p.importChange; $("importChangeOut").textContent = p.importChange === 0 ? t("ctl.asnow") : `${signed(p.importChange)} %`; setFill(ic);
    $("noLng").checked = p.noLng;
    $("capacity").value = p.capacity;
    $("target").value = p.target;
  }
  function setFill(input) {
    const v = ((input.value - input.min) / (input.max - input.min)) * 100;
    input.style.setProperty("--fill", v + "%");
  }
  function placeThumb() {
    const seg = $("weather"), btn = seg.querySelector('button[aria-pressed="true"]'), thumb = seg.querySelector(".seg-thumb");
    if (!btn) return;
    thumb.style.left = btn.offsetLeft + "px";
    thumb.style.width = btn.offsetWidth + "px";
  }
  function onParamsChanged({ full = false } = {}) {
    const oldProj = state.proj;
    const prevSel = oldProj ? oldProj[state.prevWeather || state.params.weather] : null;
    computeAll();
    syncControls();
    renderVerdict();
    renderTank();
    if (full) renderProjection();
    else { state.lastDrawnSel = prevSel; tweenProjection(oldProj, state.proj); }
    renderProjTable();
    renderConsumption();
    renderMethod();
    state.prevWeather = state.params.weather;
  }
  function bindControls() {
    $("weather").addEventListener("click", (e) => {
      const b = e.target.closest("button"); if (!b) return;
      state.prevWeather = state.params.weather;
      state.params.weather = b.dataset.w; onParamsChanged();
    });
    $("consFactor").addEventListener("input", (e) => { state.prevWeather = state.params.weather; state.params.factor = +e.target.value; onParamsChanged(); });
    $("consAuto").addEventListener("click", () => { state.prevWeather = state.params.weather; state.params.factor = Math.round(state.autoFactor * 100); onParamsChanged(); });
    $("importChange").addEventListener("input", (e) => { state.prevWeather = state.params.weather; state.params.importChange = +e.target.value; onParamsChanged(); });
    $("noLng").addEventListener("change", (e) => { state.prevWeather = state.params.weather; state.params.noLng = e.target.checked; onParamsChanged(); });
    $("capacity").addEventListener("change", (e) => { const v = +e.target.value; if (v >= 50 && v <= 500) { state.params.capacity = v; onParamsChanged({ full: true }); renderFlows(); } });
    $("target").addEventListener("change", (e) => { const v = +e.target.value; if (v >= 0 && v <= 100) { state.params.target = v; onParamsChanged({ full: true }); } });
    $("resetAll").addEventListener("click", () => { state.params = { ...DEFAULTS, factor: Math.round(state.autoFactor * 100) }; onParamsChanged({ full: true }); renderFlows(); });
    $("refreshBtn").addEventListener("click", () => load(true));
    $("langSwitch").addEventListener("click", (e) => { const b = e.target.closest("button[data-lang]"); if (b) setLang(b.dataset.lang); });
    let rt;
    addEventListener("resize", () => { clearTimeout(rt); rt = setTimeout(() => { if (state.model) { placeThumb(); renderAllCharts(); } }, 150); });
  }

  // ------------------------------------------------------------------ load + render
  function renderAllCharts() {
    renderProjection(); renderProjTable(); renderFlows(); renderPower(); renderConsumption();
  }
  function showAlerts(errors) {
    const box = $("alerts");
    box.textContent = "";
    state.errors = errors;
    for (const [k, msg] of Object.entries(errors || {})) {
      const d = H("div", { class: "alert" }, box);
      H("strong", {}, d, `${t("src." + k)}: `);
      d.appendChild(document.createTextNode(msg));
    }
  }
  // Local: python server.py answers /api/data. Static hosting (GitHub Pages): a workflow
  // writes data.json next to index.html, and /api/data does not exist.
  async function fetchData(force) {
    if (mode !== "static") {
      try {
        const res = await fetch("/api/data" + (force ? "?force=1" : ""), { cache: "no-store" });
        if (res.ok && (res.headers.get("content-type") || "").includes("application/json")) { mode = "server"; return await res.json(); }
        if (mode === "server") throw new Error(`HTTP ${res.status}`);
      } catch (err) {
        if (mode === "server") throw err;
      }
    }
    const res = await fetch("data.json", { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    mode = "static";
    return res.json();
  }
  async function load(force = false) {
    const btn = $("refreshBtn");
    btn.classList.add("spinning");
    $("app").classList.add("dim");
    try {
      const data = await fetchData(force);
      showAlerts(data.errors);
      const required = ["storage", "imports", "exports", "production", "consumption"];
      const missing = required.filter((k) => !data[k]);
      if (missing.length) throw new Error(t("alert.missing", { list: missing.map((k) => t("src." + k)).join(", ") }));
      state.data = data;
      state.model = buildModel(data);
      state.autoFactor = state.model.autoFactor;
      if (state.firstRender) state.params.factor = Math.round(state.autoFactor * 100);
      computeAll();
      syncControls();
      renderTank();
      renderVerdict();
      renderAllCharts();
      renderMethod();
      state.prevWeather = state.params.weather;
      const live = $("live");
      live.classList.remove("err"); live.classList.add("ok");
      state.loadedAt = mode === "static" ? new Date(data.generated) : new Date();
      renderLive();
      $("app").classList.remove("loading");
      if (state.firstRender) {
        document.querySelectorAll(".reveal").forEach((n, i) => n.style.setProperty("--i", i));
        document.body.classList.add("ready");
        setTimeout(() => { state.firstRender = false; }, 50);
      }
    } catch (err) {
      const live = $("live");
      live.classList.remove("ok"); live.classList.add("err");
      state.loadedAt = null;
      $("liveText").textContent = t("live.err");
      const box = $("alerts");
      const d = H("div", { class: "alert" }, box);
      H("strong", {}, d, t("alert.error"));
      d.appendChild(document.createTextNode(t("alert.hint", { msg: err.message })));
      document.body.classList.add("ready");
    } finally {
      btn.classList.remove("spinning");
      $("app").classList.remove("dim");
    }
  }

  // ------------------------------------------------------------------ language switch
  function renderLive() {
    if (state.model && state.loadedAt) {
      $("liveText").textContent = mode === "static"
        ? t("live.static", { date: fD.format(state.model.last.t), when: fDT.format(state.loadedAt) })
        : t("live.ok", { date: fD.format(state.model.last.t), time: fTime.format(state.loadedAt) });
    }
    else if (!state.model) $("liveText").textContent = t("live.loading");
  }
  function applyStatic() {
    document.documentElement.lang = LANG;
    document.title = t("doc.title");
    document.querySelectorAll("[data-i18n]").forEach((n) => { n.textContent = t(n.dataset.i18n); });
    document.querySelectorAll("[data-i18n-title]").forEach((n) => { n.title = t(n.dataset.i18nTitle); });
    document.querySelectorAll("[data-i18n-aria]").forEach((n) => { n.setAttribute("aria-label", t(n.dataset.i18nAria)); });
    for (const b of document.querySelectorAll("#langSwitch button")) b.setAttribute("aria-pressed", String(b.dataset.lang === LANG));
  }
  function setLang(lang) {
    if (!LANGS[lang] || lang === LANG) return;
    LANG = lang;
    try { localStorage.setItem("gwm-lang", lang); } catch { /* private mode: keep it for this visit only */ }
    setLocale();
    applyStatic();
    placeThumb();
    if (state.model) {
      $("scenarioStrip").textContent = "";
      syncControls(); renderTank(); renderVerdict(); renderAllCharts(); renderMethod(); renderLive();
      if (state.errors) showAlerts(state.errors);
    } else renderLive();
    const main = $("app");
    main.classList.remove("relabel"); void main.offsetWidth; main.classList.add("relabel");
  }

  applyStatic();
  bindControls();
  load();
  setInterval(() => load(false), REFRESH_MS);
})();
