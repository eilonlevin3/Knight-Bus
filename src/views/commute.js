// Open a Favorite Commute: its stops, chosen routes and live buses. Docs: docs/user-flows.md#4-using-a-favorite-commute
// @req REQ-COMM-10 @req REQ-COMM-1 @req REQ-COMM-2 @req REQ-COMM-3 @req REQ-COMM-6 @req REQ-COMM-7 @req REQ-COMM-8 @req REQ-COMM-11 @req REQ-NAV-2

import { h } from '../lib/dom.js';
import { t, locale, arrow } from '../i18n.js';
import { storagePrefix } from '../config.js';
import { createMap, stopLayer, userMarker, locateButton, flagMarker, legendControl, legendHtml } from '../map.js';
import { loadSchedule } from '../cityData.js';
import { timesAtStop } from '../lib/schedule.js';
import { israelNow, clock } from '../lib/israelTime.js';
import { plusMinus } from '../lib/ghosts.js';
import { watchPosition } from '../location.js';
import { LiveLines } from '../liveLines.js';
import { commuteViewPoints } from '../lib/mapFit.js';
import { readView } from '../lib/savedView.js';
import { draggableSheet, PANEL_SIZES } from '../lib/sheetDrag.js';
import { commuteName } from '../lib/names.js';
import { track, trackDetail, bucket, hourOfDay, weekday } from '../analytics.js';
import { liveSummary, routeBadge, routeTitle, selectAllRow, liveStatusLine } from './liveInfo.js';
import { showRouteInfo } from './lineInfo.js';
import { platformText, stopHazard } from './stopInfo.js';

export async function render(root, ctx, { slot }) {
  const fav = ctx.favorites[slot];
  if (!fav) return ctx.go(`#/edit/${slot}`);
  const city = await ctx.getCity(fav.cityId);
  // Route ids saved before the data merged a route's alternatives still work (REQ-DATA-10).
  for (const st of fav.stops) st.routeIds = city.currentRouteIds(st.routeIds);

  const mapEl = h('div', { class: 'map' });
  const sheet = h('section', { class: 'sheet' });
  const screen = h('main', { class: 'map-screen dynamic' }, mapEl, sheet);
  root.append(screen);

  const first = city.stops.get(fav.stops[0]?.stopId);
  // Back from a route opened by its number (REQ-NAV-2): the commute as it was left.
  const back = ctx.takeReturn();
  const map = createMap(mapEl, back ? back.view.center : first ? [first.lat, first.lon] : city.meta.center, back ? back.view.zoom : 15);
  const showMe = userMarker(map);
  showMe(ctx.position);
  locateButton(map, ctx, showMe); // REQ-LOC-4
  const stopWatch = watchPosition((p) => { ctx.position = p; showMe(p); });
  const stops = stopLayer(map, city, { selectedIds: () => fav.stops.map((s) => s.stopId) });
  const flags = ['origin', 'destination'].filter((k) => fav[k]).map((k) => flagMarker(map, k, fav[k]));
  // A route in the map key opens that route's screen (REQ-NAV-2).
  const legend = legendControl(map, { onRoute: (id) => { const r = city.routes.get(id); if (r) ctx.openRoute(r); } });

  // Every (stop, line) pair in the favorite. Unchecking one hides it here only; the favorite is unchanged.
  const all = fav.stops.flatMap((s) => s.routeIds.map((routeId) => ({ stopId: s.stopId, routeId })));
  const key = (e) => `${e.stopId}|${e.routeId}`;
  const hidden = new Set(back?.hidden || []);

  // Next arrivals at each stop (REQ-COMM-11). How many to list, per stop, kept on this
  // phone: 0 (none), 1 (the next bus) or 3 (the next three). The arrow goes 0 → 1 → 3 → 0.
  const ARRIVALS_STEPS = [0, 1, 3];
  const arrivalsKey = (stopId) => `${storagePrefix}arrivals.${slot}.${stopId}`;
  const arrivalsShown = (stopId) => {
    let raw = null;
    try { raw = localStorage.getItem(arrivalsKey(stopId)); } catch { /* not kept */ }
    return raw !== null && ARRIVALS_STEPS.includes(Number(raw)) ? Number(raw) : 1;
  };
  const setArrivalsShown = (stopId, n) => { try { localStorage.setItem(arrivalsKey(stopId), String(n)); } catch {} };
  // Timetables, for routes with no live bus on the way (weekend routes, or none set out yet).
  const schedules = new Map(); // route id -> timetable file, or null
  Promise.all([...new Set(all.map((e) => e.routeId))].map((id) => loadSchedule(id).then((s) => schedules.set(id, s))))
    .then(() => paint());

  let rows = [];
  let updatedAt = null;
  let reportedLive = false;
  // In a Favorite Commute the ghost of the bus coming next shows by itself (REQ-RT-13).
  // Live traffic: the ghosts learn from the buses on screen how long stretches take now (REQ-RT-15).
  const lines = new LiveLines(map, city, {
    autoGhosts: true,
    liveTraffic: true,
    onUpdate: (r) => {
      rows = r;
      updatedAt = new Date();
      paint();
      // Once per visit: did the live data have an answer?
      if (!reportedLive && r.length) {
        reportedLive = true;
        const withLive = r.filter((x) => !x.noLive);
        track('live_seen', {
          city: city.id, lines: bucket(r.length),
          next_buses: bucket(withLive.reduce((n, x) => n + x.next.length, 0)),
          lines_with_bus: bucket(withLive.filter((x) => x.next.length).length),
          errors: withLive.some((x) => x.error) ? 1 : 0,
        });
        trackDetail('live_seen', { slot, rows: r.map((x) => ({ stop: x.stop.id, line: x.route.id, next: x.next.map((b) => b.stopsAway), passed: x.passed.map((b) => b.stopsAway), noLive: x.noLive })) });
      }
    },
  });
  all.forEach((e) => lines.colorOf(e.routeId)); // fixed colors, even while some are hidden

  function show() {
    lines.set(all.filter((e) => !hidden.has(key(e))));
    paintLegend();
    paint();
  }

  function paintLegend() {
    legend.update(legendHtml(lines.legendItems(), fav, { liveGhosts: true }));
  }

  // Where the map opens. The view the person chose in the editor, if any (REQ-FAV-6).
  // Otherwise: the chosen stops and about one kilometer of each chosen route coming to
  // them (REQ-COMM-2). The start point and destination are drawn, but may be out of view.
  // A chosen view also says how high the panel is and whether the map key is open.
  const ownView = readView(ctx.user, slot);
  if (ownView && ownView.keyOpen === false) legend.setOpen(false);
  function fitCommute() {
    if (ownView) return map.setView([ownView.lat, ownView.lon], ownView.zoom);
    const pts = commuteViewPoints(city, fav);
    if (!pts.length) return;
    const keyWidth = legend.width() || 0;
    map.fitBounds(L.latLngBounds(pts), {
      paddingTopLeft: [Math.min(keyWidth + 12, mapEl.offsetWidth / 2), 24],
      paddingBottomRight: [24, 24],
      maxZoom: 17,
    });
  }

  // The next arrivals at a stop from the routes shown there: live estimates first; the
  // timetable for a route with no live bus coming, and after its last live one.
  function arrivals(stopId, count) {
    const live = lines.arrivalsAt(stopId);
    const out = [...live];
    const { day, minutes } = israelNow();
    const secondsNow = minutes * 60 + new Date().getSeconds();
    for (const e of all) {
      if (e.stopId !== stopId || hidden.has(key(e))) continue;
      const schedule = schedules.get(e.routeId);
      const route = city.routes.get(e.routeId);
      if (!schedule || !route) continue;
      const lastLive = Math.max(-Infinity, ...live.filter((a) => a.route.id === e.routeId).map((a) => a.seconds));
      const after = Number.isFinite(lastLive) ? lastLive + 300 : -30;
      // Today's trips, and yesterday's that run past midnight (minutes from 24:00 on).
      const times = [
        ...timesAtStop(schedule, stopId, day).map((x) => x.minute),
        ...timesAtStop(schedule, stopId, (day + 6) % 7).map((x) => x.minute - 1440),
      ];
      for (const minute of times) {
        const seconds = minute * 60 - secondsNow;
        if (seconds > after && seconds < 6 * 3600) out.push({ route, color: lines.colorOf(e.routeId), seconds, timetable: true });
      }
    }
    return out.sort((a, b) => a.seconds - b.seconds).slice(0, count);
  }

  function arrivalsBox(st) {
    const n = arrivalsShown(st.stopId);
    const label = n === 0 ? t('Next arrivals') : n === 1 ? t('Next arrival') : t('Next 3 arrivals');
    const list = n ? arrivals(st.stopId, n) : [];
    const { minutes } = israelNow();
    return h('div', { class: 'arrivals' },
      h('button', {
        class: `arrivals-toggle${n ? ' open' : ''}`, 'aria-expanded': String(n > 0),
        onclick: () => {
          const next = ARRIVALS_STEPS[(ARRIVALS_STEPS.indexOf(n) + 1) % ARRIVALS_STEPS.length];
          setArrivalsShown(st.stopId, next);
          track('arrivals_toggled', { shown: next });
          paint();
        },
      }, h('span', { class: 'arrivals-arrow', 'aria-hidden': 'true' }, n === 3 ? '▾▾' : n === 1 ? '▾' : '▸'), ` ${label}`),
      n && !list.length ? h('small', { class: 'muted' }, updatedAt ? t('No bus on the way from the routes shown.') : t('Loading…')) : null,
      ...list.map((a) => h('div', { class: 'arrival-row' },
        routeBadge(a.route, a.color),
        h('span', { class: 'arrival-dest' }, `${arrow()} ${a.route.dest}`),
        h('b', { class: 'arrival-when' }, a.seconds < 45 ? t('now') : t('in {n} min', { n: Math.round(a.seconds / 60) })),
        h('small', { class: 'muted' }, clock(minutes + Math.round(a.seconds / 60))),
        a.timetable
          ? h('small', { class: 'muted', title: t('From the timetable: no live bus on the way yet') }, '🕒')
          : h('small', { class: 'muted', title: a.live ? t('Estimated with live traffic') : t('Estimated from the last signal') }, `${plusMinus(a.plus)}${a.live ? ' ⚡' : ''}`))));
  }

  function paint() {
    const sections = fav.stops.map((st) => {
      const stop = city.stops.get(st.stopId);
      const stopRows = st.routeIds.map((id) => {
        const route = city.routes.get(id);
        if (!route) return h('div', { class: 'line-row' }, h('small', { class: 'muted' }, t('Route {id} no longer runs.', { id })));
        const k = key({ stopId: st.stopId, routeId: id });
        const on = !hidden.has(k);
        const live = on ? rows.find((r) => r.stop.id === st.stopId && r.route.id === id) : null;
        return h('label', { class: `line-row ${on ? 'on' : 'off'}` },
          h('input', {
            type: 'checkbox',
            checked: on,
            'aria-label': t('Show route {n} on the map', { n: route.label }),
            onchange: (e) => {
              if (e.target.checked) hidden.delete(k); else hidden.add(k);
              track('line_toggled', { on: e.target.checked ? 1 : 0 });
              trackDetail('line_toggled', { slot, stop: st.stopId, line: id, on: e.target.checked });
              show();
            },
          }),
          routeBadge(route, on ? lines.colorOf(id) : null),
          h('span', { class: 'line-text' },
            routeTitle(route, () => showRouteInfo(ctx, city, route, st.stopId)),
            on ? liveSummary(live) : h('small', { class: 'muted' }, t('Hidden from the map'))));
      });
      return h('div', { class: 'stop-section' },
        h('span', { class: 'stop-head' },
          h('button', {
            class: 'stop-title',
            onclick: () => stop && map.setView([stop.lat, stop.lon], 17),
          }, `${stop?.icon || '🚏'} ${st.stopName}`, h('span', { class: 'muted' }, ` · ${st.stopCode}${platformText(stop) ? ` · ${platformText(stop)}` : ''}`)),
          stop ? stopHazard(city, stop) : null),
        arrivalsBox(st),
        ...stopRows);
    });

    const scroll = sheet.scrollTop;
    sheet.replaceChildren(
      h('div', { class: 'row between sticky-top' },
        h('button', { class: 'link', onclick: () => ctx.go(`#/edit/${slot}`) }, t('✎ Edit')),
        h('h2', {}, commuteName(fav, slot)),
        // Close, like closing a stop: back to the home screen with the map left where it is,
        // not moved back to the person (REQ-COMM-10).
        h('button', {
          class: 'nav-button', 'aria-label': t('Close this Favorite Commute'),
          onclick: () => {
            const c = map.getCenter();
            ctx.homeView = { center: [c.lat, c.lng], zoom: map.getZoom() };
            ctx.go('#/home');
          },
        }, t('✕ Close'))),
      h('p', { class: 'muted small' }, t('Uncheck a route to hide it here. Your Favorite Commute stays the same.')),
      selectAllRow(
        () => { hidden.clear(); track('routes_select_all', { where: 'commute' }); show(); },
        () => { all.forEach((e) => hidden.add(key(e))); track('routes_clear_all', { where: 'commute' }); show(); }),
      ...sections,
      h('div', { class: 'row between' },
        h('small', { class: 'muted' }, updatedAt ? liveStatusLine(rows, updatedAt) : t('Loading…')),
        h('button', { class: 'link small', onclick: () => lines.refresh() }, t('↻ Refresh'))),
    );
    sheet.scrollTop = scroll;
  }

  // Drag the panel down for more map, up for more list.
  const panel = draggableSheet(screen, sheet, {
    start: PANEL_SIZES[ownView?.panel] || PANEL_SIZES.half,
    onResize: () => map.invalidateSize({ pan: false }),
    onSnap: (size) => track('panel_dragged', { size }),
  });

  // What to keep if a route number takes the person away (REQ-NAV-2).
  ctx.saveForReturn = () => {
    const c = map.getCenter();
    return { hidden: [...hidden], view: { center: [c.lat, c.lng], zoom: map.getZoom() } };
  };

  show();
  setTimeout(() => { map.invalidateSize(); if (!back) fitCommute(); }, 0);
  track('commute_opened', {
    slot, city: city.id, hour: hourOfDay(), weekday: weekday(), stops: fav.stops.length, lines: bucket(all.length),
    has_start: fav.origin ? 1 : 0, has_destination: fav.destination ? 1 : 0, own_view: ownView ? 1 : 0,
  });
  trackDetail('commute_opened', { slot, commute: fav, position: ctx.position });

  return () => {
    panel.destroy();
    stopWatch();
    lines.destroy();
    legend.remove();
    flags.forEach((m) => m.remove());
    stops.destroy();
    map.remove();
  };
}
