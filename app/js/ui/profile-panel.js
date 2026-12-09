/**
 * T45 (REFACTOR.md §8.5 Phase C) — the data-profile panel factory.
 *
 * Owns the SVG chart building that used to live as init() closures:
 * `renderProfile` (baseline UI path: bands, axes, ticks, silhouette fill,
 * ridge line, lap dividers) and `drawMergedProfile` (T22 merged timeline:
 * spliced x-axis, boundary markers, per-run chips + stats table). Every DOM
 * op, order, class/id/attribute, and info-line string is preserved unchanged
 * from the pre-T45 closures (decisions D1-star, D4) — the enclosure changed, not behavior.
 *
 * `deps` is the ONLY channel to the outside world (D5): element refs, read
 * accessors (getState/getMergeNotice), and callbacks owned by init()
 * (clearMergeNotice/onRunToggled/resolveRuns). The module never imports
 * ../ui.js and never touches the DOM at module top level (Node-safe, §9).
 */

import { buildProfileData, downsample, lapRegions, spliceRuns, mergeRunAggregates } from '../dataprofile.js';
import { FIT_EPOCH_OFFSET_SECONDS, fmtElapsed, fmtClock, fmtDistM, fmtNum } from './format.js';

/**
 * Create the profile-panel renderer.
 * @param <class 'object'> deps — see module header; members:
 *   profileInfo, profileHolder, profileEmpty, chipsEl, statsEl (element refs),
 *   getState() -> session state (READ-ONLY through this accessor),
 *   getMergeNotice()/clearMergeNotice() (T23 one-shot notice, owned by ui.js),
 *   resolveRuns(fitFile, data) -> lapRuns(data.points, data.laps, lapSportFallbacks(…))
 *     (the t30-pinned expression, kept in ui.js per REFACTOR.md §12),
 *   onRunToggled(runI) (chip click: init toggles mergeRunSel + re-renders +
 *     refreshes the Save-merge button).
 * @returns {render: () => void}
 */
export function createProfilePanel(deps) {
  const { profileInfo, profileHolder, profileEmpty, chipsEl, statsEl,
          getState, getMergeNotice, clearMergeNotice, resolveRuns, onRunToggled } = deps;

  const PROFILE_MAX_POINTS = 1500;
  const render = () => {
    const state = getState(); // T45: fresh read-only snapshot via the deps accessor (D5)
    if (!profileHolder) return;
    profileHolder.replaceChildren();
    // T22: the per-run chips + merged stats table live outside the SVG; clear
    // them on every render (only the merged branch below repopulates them).
    if (chipsEl) { chipsEl.replaceChildren(); chipsEl.hidden = true; }
    if (statsEl) { statsEl.replaceChildren(); statsEl.hidden = true; }
    const setInfo = (text) => {
      if (!profileInfo) return;
      // T23 — a one-shot merge confirmation rides along on the next non-empty
      // info line, then clears (renderProfile runs right after every merge).
      const notice = getMergeNotice(); // T45: mergeNotice stays owned by ui.js
      if (notice && text !== '') {
        text = `${text} · ${notice}`;
        clearMergeNotice();
      }
      profileInfo.textContent = text;
      profileInfo.hidden = text === '';
    };
    if (!state.fitFile) {
      setInfo('');
      if (profileEmpty) {
        profileEmpty.textContent = 'Open a .fit file to see its data profile.';
        profileEmpty.hidden = false;
      }
      return;
    }
    let data;
    try {
      data = buildProfileData(state.fitFile);
    } catch (err) {
      setInfo('');
      if (profileEmpty) {
        profileEmpty.textContent = `Could not build the data profile: ${err && err.message ? err.message : String(err)}`;
        profileEmpty.hidden = false;
      }
      return;
    }
    if (data.points.length === 0) {
      setInfo('');
      if (profileEmpty) {
        profileEmpty.textContent = 'No timestamped record (20) messages — nothing to profile.';
        profileEmpty.hidden = false;
      }
      return;
    }

    // T22 — opt-in merged lap view: when active AND there is something to
    // merge (at least one multi-lap run, or ≥ 2 runs), hand the whole plot to
    // the merged renderer. The normal per-lap path below is unchanged.
    const runs = resolveRuns(state.fitFile, data); // T45: deps-provided; the t30-pinned run-resolution
                                                   // expression stays in ui.js (§12 — fix placement, not the test)
    const singleLapOnly = runs.length === 1 && runs[0].lapIdxs.length === 1;
    if (state.mergeMode && runs.length > 0 && !singleLapOnly) {
      drawMergedProfile(data, runs, setInfo);
      return;
    }

    const pts = downsample(data.points, PROFILE_MAX_POINTS);
    const W = 960, H = 280, PL = 64, PR = 18, PT = 30, PB = 40;
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.setAttribute('class', 'dp-svg');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'Data profile: record altitude over time with lap dividers');
    const el = (tag, attrs) => {
      const e = document.createElementNS(NS, tag);
      for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
      return e;
    };

    const ts = pts.map((p) => p.t);
    const minT = Math.min(...ts), maxT = Math.max(...ts);
    const x = (t) => (maxT > minT
      ? PL + ((t - minT) / (maxT - minT)) * (W - PL - PR)
      : PL + (W - PL - PR) / 2);

    const elevs = pts.map((p) => p.elev).filter((v) => typeof v === 'number' && Number.isFinite(v));
    const hasElev = elevs.length > 0;
    const minV = hasElev ? Math.min(...elevs) : 0;
    const maxV = hasElev ? Math.max(...elevs) : 1;
    const y = (v) => (maxV > minV
      ? H - PB - ((v - minV) / (maxV - minV)) * (H - PT - PB)
      : PT + (H - PT - PB) / 2);

    const fmtTick = (epoch) => {
      // `epoch` is FIT-epoch seconds; add the offset before the Date conversion.
      const d = new Date((epoch + FIT_EPOCH_OFFSET_SECONDS) * 1000);
      const p = (n) => String(n).padStart(2, '0');
      return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    };
    const fmtV = (v) => (Number.isInteger(v) ? String(v) : v.toFixed(1));

    // Lap regions (T21): one background band per lap (19) message — band i
    // spans the record range the lap covers (region.startIdx..region.endIdx).
    // FIT semantics: a lap's timestamp (253) is the moment the lap ENDED, so
    // lap 1's region starts at the first record (ride start) and lap i's
    // starts where lap i−1 ended (lap i−1's 253). In the sample the two
    // bands tile the whole plot: 64 → x(lap-1 end) → 942.
    const regions = lapRegions(data.points, data.laps);
    const sel = state.selection;
    let selLapIdx = null;
    if (sel && sel.type === 19 && Array.isArray(sel.messages) && typeof sel.index === 'number' && sel.index >= 0 && sel.index < sel.messages.length) {
      const selMsg = sel.messages[sel.index];
      const li = data.laps.findIndex((l) => l.msg === selMsg); // exact object-identity match (T21: immune to index drift)
      if (li >= 0 && li < regions.length) selLapIdx = li;
    }
    regions.forEach((region, ri) => {
      const x0 = x(data.points[region.startIdx].t);
      const x1 = x(data.points[region.endIdx].t);
      let cls = ri % 2 === 0 ? 'dp-band' : 'dp-band-alt';
      if (selLapIdx !== null) cls += ri === selLapIdx ? ' dp-band-sel' : ' dp-band-dim';
      svg.append(el('rect', { x: x0, y: PT, width: Math.max(0, x1 - x0), height: H - PB - PT, class: cls }));
    });

    // Axes
    svg.append(el('line', { x1: PL, y1: PT, x2: PL, y2: H - PB, class: 'dp-axis' }));
    svg.append(el('line', { x1: PL, y1: H - PB, x2: W - PR, y2: H - PB, class: 'dp-axis' }));

    // X ticks (5, local time)
    for (let k = 0; k < 5; k++) {
      const t = maxT > minT ? minT + (k * (maxT - minT)) / 4 : minT;
      const tx = x(t);
      svg.append(el('line', { x1: tx, y1: H - PB, x2: tx, y2: H - PB + 5, class: 'dp-axis' }));
      const label = el('text', { x: tx, y: H - PB + 18, class: 'dp-tick', 'text-anchor': k === 0 ? 'start' : (k === 4 ? 'end' : 'middle') });
      label.textContent = fmtTick(t);
      svg.append(label);
    }
    // Y ticks (min / mid / max of the plotted metric)
    if (hasElev) {
      for (const v of [maxV, (maxV + minV) / 2, minV]) {
        const ty = y(v);
        svg.append(el('line', { x1: PL - 5, y1: ty, x2: PL, y2: ty, class: 'dp-axis' }));
        const label = el('text', { x: PL - 9, y: ty + 4, class: 'dp-tick', 'text-anchor': 'end' });
        label.textContent = fmtV(v);
        svg.append(label);
      }
    }

    // Altitude polyline (points with null/invalid elevation are skipped → gaps)
    const linePts = pts.filter((p) => typeof p.elev === 'number' && Number.isFinite(p.elev));
    // T24 — filled silhouette (the reference-dashboard look): the SAME finite-elev
    // vertices as the dp-line polyline, closed down to the plot baseline.
    // Purely additive: the ridge stroke stays on top and keeps defining the
    // texture. Emitted only with ≥ 2 vertices (mirrors the polyline rule:
    // 1 point → the dp-dot below, 0 → nothing).
    if (linePts.length >= 2) {
      const yBase = (H - PB).toFixed(2);
      let d = `M ${x(linePts[0].t).toFixed(2)},${yBase}`;
      for (const p of linePts) d += ` L ${x(p.t).toFixed(2)},${y(p.elev).toFixed(2)}`;
      d += ` L ${x(linePts[linePts.length - 1].t).toFixed(2)},${yBase} Z`;
      svg.append(el('path', { d, class: 'dp-fill' }));
    }
    if (linePts.length >= 2) {
      svg.append(el('polyline', {
        points: linePts.map((p) => `${x(p.t).toFixed(2)},${y(p.elev).toFixed(2)}`).join(' '),
        class: 'dp-line',
      }));
    } else if (linePts.length === 1) {
      const p = linePts[0];
      svg.append(el('circle', { cx: x(p.t).toFixed(2), cy: y(p.elev).toFixed(2), r: 3, class: 'dp-dot' }));
    }

    // Lap dividers (T21): one vertical line + "Lap N" label at each region's
    // START — the moment the lap begins. Lap 1's divider stays at the first
    // record (ride start); lap 2's divider is the lap-1→lap-2 boundary: the
    // first record at/after lap 1's timestamp 253 (lap 1's END — a lap's 253
    // is when it ended, not when it started; verified on the sample file,
    // where lap 2's startTime field 2 equals lap 1's 253 exactly).
    regions.forEach((region) => {
      const dx = x(data.points[region.startIdx].t);
      svg.append(el('line', { x1: dx, y1: PT - 8, x2: dx, y2: H - PB, class: 'dp-lap' }));
      const label = el('text', { x: dx, y: PT - 12, class: 'dp-lap-label', 'text-anchor': dx < PL + 30 ? 'start' : 'middle' });
      label.textContent = region.label;
      svg.append(label);
    });

    profileHolder.append(svg);
    if (profileEmpty) profileEmpty.hidden = true;
    const baseInfo = `Data profile — ${pts.length} of ${data.points.length} record points (display capped at ${PROFILE_MAX_POINTS}) · ${data.laps.length} lap divider${data.laps.length === 1 ? '' : 's'} · metric: altitude (m)`;
    setInfo(selLapIdx !== null
      ? `${baseInfo} · ${regions[selLapIdx].label} selected (${fmtTick(regions[selLapIdx].startT)} – ${fmtTick(regions[selLapIdx].endT)})`
      : baseInfo);
  };

  // T22 — merged lap view renderer (only called when the toggle is on AND
  // there is something to merge). Draws the same altitude profile on the
  // MERGED timeline: every lap region is offset by the cumulative record-span
  // duration of the regions before it (the same arithmetic spliceRuns uses),
  // so consecutive same-sport laps read as one continuous lap. Lap boundaries
  // become subtle non-blocking markers (dp-boundary); run starts keep the T21
  // hard divider + label (a sport change is a hard boundary in BOTH modes).
  // Per-lap sub-bands + the T21 object-identity selection highlight are
  // preserved, so per-lap access via the laps panel / ◀▶ still works. One
  // chip per run (click selects the whole run) and a stats table with a
  // merged row per run above the kept per-lap rows.
  const drawMergedProfile = (data, runs, setInfo) => {
    const state = getState(); // T45: fresh read-only snapshot via the deps accessor (D5)
    const mergedPts = spliceRuns(data.points, runs);
    if (mergedPts.length === 0) return; // defensive: runs always cover ≥ 1 point
    const pts = downsample(mergedPts, PROFILE_MAX_POINTS);
    const W = 960, H = 280, PL = 64, PR = 18, PT = 30, PB = 40;
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.setAttribute('class', 'dp-svg');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'Data profile: merged lap view — record altitude over spliced elapsed time');
    const el = (tag, attrs) => {
      const e = document.createElementNS(NS, tag);
      for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
      return e;
    };

    // Merged-timeline geometry (x = elapsed seconds from the first record).
    const ts = pts.map((p) => p.t);
    const minT = Math.min(...ts), maxT = Math.max(...ts);
    const x = (t) => (maxT > minT
      ? PL + ((t - minT) / (maxT - minT)) * (W - PL - PR)
      : PL + (W - PL - PR) / 2);
    const elevs = pts.map((p) => p.elev).filter((v) => typeof v === 'number' && Number.isFinite(v));
    const hasElev = elevs.length > 0;
    const minV = hasElev ? Math.min(...elevs) : 0;
    const maxV = hasElev ? Math.max(...elevs) : 1;
    const y = (v) => (maxV > minV
      ? H - PB - ((v - minV) / (maxV - minV)) * (H - PT - PB)
      : PT + (H - PT - PB) / 2);
    const fmtV = (v) => (Number.isInteger(v) ? String(v) : v.toFixed(1));

    // Merged-timeline offset of every lap region — the same cumulative-span
    // arithmetic spliceRuns uses (regions tile their run: region i's endT ===
    // region i+1's startT, so offsets stay gap- and overlap-free at joins).
    const regionOffset = new Map(); // global lap/region index → merged offset at its startT
    {
      let o = 0;
      for (const run of runs) {
        run.lapIdxs.forEach((lapI, k) => {
          const region = run.regions[k];
          regionOffset.set(lapI, o);
          const span = region.endT - region.startT;
          o += Number.isFinite(span) && span > 0 ? span : 0;
        });
      }
    }

    // Per-lap sub-bands (T21 semantics preserved) + selection highlight by
    // object identity against the selected inspector message.
    const regions = lapRegions(data.points, data.laps);
    const sel = state.selection;
    let selLapIdx = null;
    if (sel && sel.type === 19 && Array.isArray(sel.messages) && typeof sel.index === 'number' && sel.index >= 0 && sel.index < sel.messages.length) {
      const selMsg = sel.messages[sel.index];
      const li = data.laps.findIndex((l) => l.msg === selMsg);
      if (li >= 0 && li < regions.length) selLapIdx = li;
    }
    regions.forEach((region, ri) => {
      const o = regionOffset.get(ri) || 0;
      const x0 = x(o + (data.points[region.startIdx].t - region.startT));
      const x1 = x(o + (data.points[region.endIdx].t - region.startT));
      let cls = ri % 2 === 0 ? 'dp-band' : 'dp-band-alt';
      if (selLapIdx !== null) cls += ri === selLapIdx ? ' dp-band-sel' : ' dp-band-dim';
      svg.append(el('rect', { x: x0, y: PT, width: Math.max(0, x1 - x0), height: H - PB - PT, class: cls }));
    });

    // Selected-run overlay (chip selection) — subtle accent wash over the run.
    if (state.mergeRunSel !== null && runs[state.mergeRunSel]) {
      const run = runs[state.mergeRunSel];
      const o = regionOffset.get(run.lapIdxs[0]) || 0;
      const span = run.endT - run.startT;
      const x0 = x(o);
      const x1 = x(o + (Number.isFinite(span) && span > 0 ? span : 0));
      svg.append(el('rect', { x: x0, y: PT, width: Math.max(0, x1 - x0), height: H - PB - PT, class: 'dp-run-sel' }));
    }

    // Axes
    svg.append(el('line', { x1: PL, y1: PT, x2: PL, y2: H - PB, class: 'dp-axis' }));
    svg.append(el('line', { x1: PL, y1: H - PB, x2: W - PR, y2: H - PB, class: 'dp-axis' }));

    // X ticks (5) — merged elapsed time (H:MM:SS / M:SS), NOT wall-clock.
    for (let k = 0; k < 5; k++) {
      const t = maxT > minT ? minT + (k * (maxT - minT)) / 4 : minT;
      const tx = x(t);
      svg.append(el('line', { x1: tx, y1: H - PB, x2: tx, y2: H - PB + 5, class: 'dp-axis' }));
      const label = el('text', { x: tx, y: H - PB + 18, class: 'dp-tick', 'text-anchor': k === 0 ? 'start' : (k === 4 ? 'end' : 'middle') });
      label.textContent = fmtElapsed(t);
      svg.append(label);
    }
    // Y ticks (min / mid / max of the plotted metric)
    if (hasElev) {
      for (const v of [maxV, (maxV + minV) / 2, minV]) {
        const ty = y(v);
        svg.append(el('line', { x1: PL - 5, y1: ty, x2: PL, y2: ty, class: 'dp-axis' }));
        const label = el('text', { x: PL - 9, y: ty + 4, class: 'dp-tick', 'text-anchor': 'end' });
        label.textContent = fmtV(v);
        svg.append(label);
      }
    }

    // Altitude polyline on the merged timeline (null elevations → gaps).
    const linePts = pts.filter((p) => typeof p.elev === 'number' && Number.isFinite(p.elev));
    // T24 — filled silhouette, identical construction to renderProfile (the
    // merged renderer shares `downsample`, so it gains the same fill path):
    // the same finite-elev vertices closed at the baseline, under the stroke.
    if (linePts.length >= 2) {
      const yBase = (H - PB).toFixed(2);
      let d = `M ${x(linePts[0].t).toFixed(2)},${yBase}`;
      for (const p of linePts) d += ` L ${x(p.t).toFixed(2)},${y(p.elev).toFixed(2)}`;
      d += ` L ${x(linePts[linePts.length - 1].t).toFixed(2)},${yBase} Z`;
      svg.append(el('path', { d, class: 'dp-fill' }));
    }
    if (linePts.length >= 2) {
      svg.append(el('polyline', {
        points: linePts.map((p) => `${x(p.t).toFixed(2)},${y(p.elev).toFixed(2)}`).join(' '),
        class: 'dp-line',
      }));
    } else if (linePts.length === 1) {
      const p = linePts[0];
      svg.append(el('circle', { cx: x(p.t).toFixed(2), cy: y(p.elev).toFixed(2), r: 3, class: 'dp-dot' }));
    }

    // Subtle lap-boundary markers INSIDE each run (T22): the T21 divider idea
    // softened — thin, light, dashed, unlabelled — visible but not blocking.
    runs.forEach((run) => {
      const o = regionOffset.get(run.lapIdxs[0]) || 0;
      run.regions.forEach((region, k) => {
        if (k === 0) return; // the run's own start gets the hard divider below
        const bx = x(o + (region.startT - run.startT));
        svg.append(el('line', { x1: bx, y1: PT, x2: bx, y2: H - PB, class: 'dp-boundary' }));
      });
    });
    // Run dividers: hard T21-style boundary + label at each run's START — a
    // sport change is a hard visual boundary in BOTH modes.
    runs.forEach((run) => {
      const o = regionOffset.get(run.lapIdxs[0]) || 0;
      const dx = x(o);
      svg.append(el('line', { x1: dx, y1: PT - 8, x2: dx, y2: H - PB, class: 'dp-lap' }));
      const label = el('text', { x: dx, y: PT - 12, class: 'dp-lap-label', 'text-anchor': dx < PL + 30 ? 'start' : 'middle' });
      label.textContent = `${run.label} · ${run.sportDisplay}`;
      svg.append(label);
    });

    profileHolder.append(svg);
    if (profileEmpty) profileEmpty.hidden = true;

    // Merged aggregates per run (chips + stats table share them).
    const aggs = runs.map((run) => mergeRunAggregates(data.points, run));

    // One chip per run (T22): "Laps N–M · sport · total time · total distance".
    // Clicking selects the whole run (click again clears); per-lap selection
    // remains available via the laps panel / ◀▶ cycle within the run.
    if (chipsEl) {
      chipsEl.replaceChildren();
      chipsEl.hidden = false;
      runs.forEach((run, runI) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = state.mergeRunSel === runI ? 'dp-chip dp-chip-sel' : 'dp-chip';
        b.textContent = `${run.label} · ${run.sportDisplay} · ${fmtElapsed(aggs[runI].durationS)} · ${fmtDistM(aggs[runI].distanceM)}`;
        b.title = state.mergeRunSel === runI ? 'Click to clear the run selection' : 'Click to select this run';
        b.addEventListener('click', () => {
          onRunToggled(runI); // T45: init toggles mergeRunSel, re-renders, refreshes Save-merge (glue stays per §8.5)
        });
        chipsEl.append(b);
      });
    }

    // Stats table (T22): one merged row per run, with the per-lap rows kept
    // below it (per-lap values recomputed with the SAME aggregate rules on
    // each single-lap slice, so merged and per-lap rows stay comparable).
    if (statsEl) {
      statsEl.replaceChildren();
      statsEl.hidden = false;
      const table = document.createElement('table');
      table.className = 'dp-stats';
      const thead = document.createElement('thead');
      const htr = document.createElement('tr');
      for (const h of ['Run / lap', 'Sport', 'Duration', 'Distance', 'Avg HR (bpm)', 'Max HR (bpm)', 'Avg speed (m/s)', 'Max speed (m/s)', 'Ascent (m)']) {
        const th = document.createElement('th');
        th.textContent = h;
        htr.append(th);
      }
      thead.append(htr);
      table.append(thead);
      const tbody = document.createElement('tbody');
      const addRow = (labelText, cls, sportText, a) => {
        const tr = document.createElement('tr');
        tr.className = cls;
        const cells = [labelText, sportText, fmtElapsed(a.durationS), fmtDistM(a.distanceM),
          fmtNum(a.avgHr, 0), fmtNum(a.maxHr, 0), fmtNum(a.avgSpeed, 2), fmtNum(a.maxSpeed, 2), fmtNum(a.ascentM, 0)];
        for (const c of cells) {
          const td = document.createElement('td');
          td.textContent = c;
          tr.append(td);
        }
        tbody.append(tr);
      };
      runs.forEach((run, runI) => {
        addRow(`${run.label} (merged)`, 'dp-stats-merged', run.sportDisplay, aggs[runI]);
        run.lapIdxs.forEach((lapI, k) => {
          const single = mergeRunAggregates(data.points, { msgs: [run.msgs[k]], regions: [run.regions[k]] });
          addRow(run.regions[k].label, 'dp-stats-lap', run.sportDisplay, single);
        });
      });
      table.append(tbody);
      statsEl.append(table);
    }

    // Info line.
    const sportList = [...new Set(runs.map((r) => r.sportDisplay))].join(', ');
    let text = `Data profile — merged view · ${pts.length} of ${mergedPts.length} record points (display capped at ${PROFILE_MAX_POINTS})` +
      ` · ${runs.length} run${runs.length === 1 ? '' : 's'}: ${runs.map((r) => r.label).join(', ')}` +
      ` · sport${runs.length === 1 ? '' : 's'}: ${sportList} · metric: altitude (m) · x axis: elapsed (lap boundaries spliced)`;
    if (state.mergeRunSel !== null && runs[state.mergeRunSel]) {
      const run = runs[state.mergeRunSel];
      text += ` · ${run.label} selected (${fmtClock(run.startT)} – ${fmtClock(run.endT)})`;
    } else if (selLapIdx !== null) {
      text += ` · ${regions[selLapIdx].label} selected (${fmtClock(regions[selLapIdx].startT)} – ${fmtClock(regions[selLapIdx].endT)})`;
    }
    setInfo(text);
  };
  return { render };
}
