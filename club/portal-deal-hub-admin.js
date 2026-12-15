/* =====================================================================
 * Super Connector Club - the Deal Hub admin dashboard.
 *
 * Ella and Ash's desk: the key numbers, five charts, and the table of
 * every row every Super Connector has shared.
 *
 * ONE FETCH. POST /portal-sc-admin is called once, with no filters, and
 * everything on the page is worked out in the browser from the rows it
 * returns: the six numbers, all five charts, the search, the six filters
 * and the paging. There is no second route and no reporting endpoint,
 * which also means a filter never changes the numbers above it -- those
 * are always the whole picture.
 *
 * WHO MAY SEE THIS IS NOT DECIDED HERE. POST /portal-sc-admin answers only
 * for an address on portal_admins and refuses with a 403 otherwise, so
 * this page shows a refusal rather than data if it is ever opened by
 * someone else. portal-access.js also sends a non-admin away on sight,
 * which is a courtesy and not the gate.
 *
 * NO CHARTING LIBRARY. Every chart is inline SVG built with createElement,
 * sized in a viewBox and scaled by CSS, with its colours from the brand
 * tokens and every value written on the chart. Nothing is fetched.
 *
 * createElement + textContent only. A connections file is other people's
 * text and is treated as hostile.
 * ===================================================================== */
(function (window, document) {
  'use strict';

  var L = window.TRLive;
  var P = window.TRPortal;
  if (!L || !P) return;

  var SVG_NS = 'http://www.w3.org/2000/svg';

  // The seven statuses, in the order Ella reads them, and the one place
  // their labels are written on this page.
  var STATUSES = [
    ['submitted', 'Submitted'],
    ['accepted', 'Accepted'],
    ['already_talking', 'Already talking'],
    ['passed', 'Passed'],
    ['intro_made', 'Intro made'],
    ['call_booked', 'Call booked'],
    ['signed', 'Signed']
  ];

  // The pipeline, in the order a lead moves through it. Passed is NOT in
  // here: it is the way out, so it is drawn on its own, muted, under the
  // bars rather than inside them.
  var PIPELINE = ['submitted', 'accepted', 'already_talking', 'intro_made', 'call_booked', 'signed'];

  // The five areas the sorting prompt writes, and what a row that says
  // something else is counted as.
  var AREAS = ['Brand', 'Founder community', 'Expert speaker', 'Founder', 'Other'];

  /* The five commission paths from the signed agreement, in the order the
     agreement sets them out, with its own wording. */
  var PATHS = [
    ['team_5', '5% We do the outreach'],
    ['connector_10', '10% You bring the deal'],
    ['accelerator_20', '20% Founder into the accelerator'],
    ['community_20', '20% Founder community'],
    ['none', 'No path yet']
  ];

  function pathLabel(value) {
    for (var i = 0; i < PATHS.length; i++) if (PATHS[i][0] === value) return PATHS[i][1];
    return 'No path yet';
  }

  var PAGE_SIZE = 25;
  var WEEKS_SHOWN = 8;
  var DAY = 24 * 60 * 60 * 1000;

  // The CSV's columns, in order. Key, then heading.
  var EXPORT = [
    ['created_at', 'Uploaded'],
    ['connector', 'Connector'],
    ['first_name', 'First Name'],
    ['last_name', 'Last Name'],
    ['linkedin_url', 'LinkedIn URL'],
    ['company', 'Company'],
    ['position', 'Position'],
    ['connected_on', 'Connected On'],
    ['area', 'Area'],
    ['tier', 'Tier'],
    ['warmth', 'Warm or Cold'],
    ['who_reaches', 'Who reaches out'],
    ['reason', 'Reason'],
    ['is_lead', 'Lead or Network'],
    ['is_duplicate', 'Duplicate'],
    ['status', 'Status'],
    ['commission_path', 'Commission path'],
    ['logged', 'Logged']
  ];

  /* Every row the Worker returned, and the page the table is showing. The
     filters narrow `allRows` into `shown`; the numbers never look at
     `shown`, so they are the whole picture whatever is filtered. */
  var allRows = [];
  var shown = [];
  var page = 1;

  /* ---- small helpers ---------------------------------------------------- */

  function statusLabel(value) {
    for (var i = 0; i < STATUSES.length; i++) if (STATUSES[i][0] === value) return STATUSES[i][1];
    return 'Submitted';
  }

  function call(name, body) {
    var url = P.endpoint(name);
    var token = P.token();
    if (!url || !token) return Promise.resolve({ status: 0, data: null });
    body = body || {};
    body.token = token;
    return P.post(url, body);
  }

  function shortDate(value) {
    var d = value ? new Date(value) : null;
    if (!d || isNaN(d.getTime())) return '';
    try {
      return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
    } catch (e) {
      return d.toISOString().slice(0, 10);
    }
  }

  function clockTime(d) {
    try {
      return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    } catch (e) {
      return d.toISOString().slice(11, 16);
    }
  }

  function pill(text, modifier) {
    return L.el('span', 'trp-sc-pill' + (modifier ? ' is-' + modifier : ''), text);
  }

  function count(n) { return Number(n || 0).toLocaleString('en-GB'); }

  function personName(row) {
    return [L.str(row.first_name), L.str(row.last_name)].filter(Boolean).join(' ') ||
      L.str(row.linkedin_url).replace(/^https:\/\/www\.linkedin\.com\//, '') || 'Unnamed';
  }

  function areaOf(row) {
    var area = L.str(row.area);
    for (var i = 0; i < AREAS.length; i++) {
      if (area.toLowerCase() === AREAS[i].toLowerCase()) return AREAS[i];
    }
    return 'Other';
  }

  // Monday of the week a date falls in, as a timestamp, so rows group the
  // way a week is actually counted.
  function weekStart(value) {
    var d = value ? new Date(value) : null;
    if (!d || isNaN(d.getTime())) return null;
    var day = (d.getDay() + 6) % 7;                   // Monday = 0
    var start = new Date(d.getFullYear(), d.getMonth(), d.getDate() - day);
    return start.getTime();
  }

  function thisWeekStart() { return weekStart(new Date()); }

  /* ---- SVG ---------------------------------------------------------------
     Small wrappers so a chart reads as what it draws rather than as a wall
     of setAttribute. */

  function svg(tag, attrs) {
    var node = document.createElementNS(SVG_NS, tag);
    for (var key in attrs) {
      if (Object.prototype.hasOwnProperty.call(attrs, key)) node.setAttribute(key, String(attrs[key]));
    }
    return node;
  }

  function svgText(x, y, text, attrs) {
    var node = svg('text', attrs || {});
    node.setAttribute('x', String(x));
    node.setAttribute('y', String(y));
    node.textContent = text;
    return node;
  }

  function chartCard(title) {
    var card = L.el('section', 'trp-ad-chart');
    card.appendChild(L.el('h3', 'trp-ad-chart-h', title));
    return card;
  }

  function nothingYet(card, line) {
    card.appendChild(L.el('p', 'trp-ad-chart-empty', line));
    return card;
  }

  /* ---- the key numbers ---------------------------------------------------
     All six counted from every row, never from the filtered set. "+N this
     week" counts rows stamped since Monday. */

  function stats(rows) {
    var leads = rows.filter(function (r) { return r.is_lead === true; });
    var week = thisWeekStart();
    var since = function (list) {
      return list.filter(function (r) { return weekStart(r.created_at) === week; }).length;
    };
    var withStatus = function (status) {
      return leads.filter(function (r) { return r.status === status; });
    };

    var connectors = {};
    rows.forEach(function (r) { connectors[r.member_id] = true; });

    var warm = leads.filter(function (r) { return r.warmth === 'warm'; });
    var pct = leads.length ? Math.round((warm.length / leads.length) * 100) : 0;

    return [
      { n: count(Object.keys(connectors).length), l: 'Super Connectors who uploaded' },
      { n: count(leads.length), l: 'Leads', d: since(leads) },
      { n: count(warm.length) + ' · ' + pct + '%', l: 'Warm leads', d: since(warm) },
      { n: count(withStatus('accepted').length), l: 'Accepted', d: since(withStatus('accepted')) },
      { n: count(withStatus('intro_made').length), l: 'Intros made', d: since(withStatus('intro_made')) },
      { n: count(withStatus('signed').length), l: 'Signed', d: since(withStatus('signed')) }
    ];
  }

  function renderStats(rows) {
    var target = document.querySelector('[data-sc-stats]');
    if (!target) return;
    L.clear(target);

    stats(rows).forEach(function (card) {
      var box = L.el('div', 'trp-ad-stat');
      box.appendChild(L.el('span', 'trp-ad-stat-n', card.n));
      box.appendChild(L.el('span', 'trp-ad-stat-l', card.l));
      // Only where there is something to say. A zero is not news.
      if (card.d) box.appendChild(L.el('span', 'trp-ad-stat-d', '+' + count(card.d) + ' this week'));
      target.appendChild(box);
    });
  }

  /* ---- a. the lead pipeline ---------------------------------------------
     Horizontal bars, one per stage, with the count written at the end of
     each. Passed is under them, muted, because it is not a stage a lead
     moves through -- it is the way out. */

  function pipelineChart(rows) {
    var card = chartCard('Lead pipeline');
    var leads = rows.filter(function (r) { return r.is_lead === true; });
    if (!leads.length) return nothingYet(card, 'No leads yet.');

    var counts = PIPELINE.map(function (status) {
      return { label: statusLabel(status), n: leads.filter(function (r) { return r.status === status; }).length };
    });
    var passed = leads.filter(function (r) { return r.status === 'passed'; }).length;

    var most = Math.max.apply(null, counts.map(function (c) { return c.n; }).concat([1]));
    var rowH = 32;
    var labelW = 116;
    var width = 420;
    var barW = width - labelW - 44;
    var height = counts.length * rowH;

    var chart = svg('svg', {
      viewBox: '0 0 ' + width + ' ' + height,
      role: 'img',
      'aria-label': 'Lead pipeline: ' + counts.map(function (c) { return c.label + ' ' + c.n; }).join(', ')
    });

    counts.forEach(function (c, i) {
      var y = i * rowH;
      chart.appendChild(svgText(0, y + 20, c.label, {
        'font-size': '12', fill: 'var(--trp-soft)'
      }));
      // The track, so an empty stage still reads as a stage.
      chart.appendChild(svg('rect', {
        x: labelW, y: y + 8, width: barW, height: 14, rx: 7, fill: 'var(--trp-sagelt)'
      }));
      if (c.n) {
        chart.appendChild(svg('rect', {
          x: labelW, y: y + 8, width: Math.max(4, (c.n / most) * barW), height: 14, rx: 7,
          fill: 'var(--trp-green)'
        }));
      }
      chart.appendChild(svgText(width, y + 20, String(c.n), {
        'font-size': '12', 'font-weight': '600', 'text-anchor': 'end', fill: 'var(--trp-deep)'
      }));
    });

    card.appendChild(chart);
    card.appendChild(L.el('p', 'trp-ad-chart-empty',
      'Passed: ' + count(passed) + (passed === 1 ? ' lead' : ' leads')));
    return card;
  }

  /* ---- b. leads by area --------------------------------------------------- */

  function areaChart(rows) {
    var card = chartCard('Leads by area');
    var leads = rows.filter(function (r) { return r.is_lead === true; });
    if (!leads.length) return nothingYet(card, 'No leads yet.');

    var counts = AREAS.map(function (area) {
      return { label: area, n: leads.filter(function (r) { return areaOf(r) === area; }).length };
    });
    var most = Math.max.apply(null, counts.map(function (c) { return c.n; }).concat([1]));
    var rowH = 32;
    var labelW = 116;
    var width = 420;
    var barW = width - labelW - 44;

    var chart = svg('svg', {
      viewBox: '0 0 ' + width + ' ' + counts.length * rowH,
      role: 'img',
      'aria-label': 'Leads by area: ' + counts.map(function (c) { return c.label + ' ' + c.n; }).join(', ')
    });

    counts.forEach(function (c, i) {
      var y = i * rowH;
      chart.appendChild(svgText(0, y + 20, c.label, { 'font-size': '12', fill: 'var(--trp-soft)' }));
      chart.appendChild(svg('rect', {
        x: labelW, y: y + 8, width: barW, height: 14, rx: 7, fill: 'var(--trp-sagelt)'
      }));
      if (c.n) {
        chart.appendChild(svg('rect', {
          x: labelW, y: y + 8, width: Math.max(4, (c.n / most) * barW), height: 14, rx: 7,
          fill: 'var(--trp-olive)'
        }));
      }
      chart.appendChild(svgText(width, y + 20, String(c.n), {
        'font-size': '12', 'font-weight': '600', 'text-anchor': 'end', fill: 'var(--trp-deep)'
      }));
    });

    card.appendChild(chart);
    return card;
  }

  /* ---- c. leads per week, last eight ---------------------------------------
     Columns rather than bars, because this one is a time series and reads
     left to right. Every value is written above its column. */

  function weeksChart(rows) {
    var card = chartCard('Leads per week');
    var leads = rows.filter(function (r) { return r.is_lead === true; });
    if (!leads.length) return nothingYet(card, 'No leads yet.');

    var start = thisWeekStart();
    var weeks = [];
    for (var w = WEEKS_SHOWN - 1; w >= 0; w--) {
      var at = start - w * 7 * DAY;
      weeks.push({
        at: at,
        label: new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }),
        n: leads.filter(function (r) { return weekStart(r.created_at) === at; }).length
      });
    }

    var most = Math.max.apply(null, weeks.map(function (x) { return x.n; }).concat([1]));
    var width = 420;
    var height = 180;
    var top = 24;
    var floor = height - 28;
    var slot = width / weeks.length;
    var barW = Math.min(28, slot - 10);

    var chart = svg('svg', {
      viewBox: '0 0 ' + width + ' ' + height,
      role: 'img',
      'aria-label': 'Leads per week: ' + weeks.map(function (x) { return x.label + ' ' + x.n; }).join(', ')
    });

    chart.appendChild(svg('line', {
      x1: 0, y1: floor, x2: width, y2: floor, stroke: 'var(--trp-line)', 'stroke-width': 1
    }));

    weeks.forEach(function (x, i) {
      var cx = i * slot + slot / 2;
      var h = x.n ? Math.max(4, ((floor - top) * x.n) / most) : 0;
      if (h) {
        chart.appendChild(svg('rect', {
          x: cx - barW / 2, y: floor - h, width: barW, height: h, rx: 6, fill: 'var(--trp-green)'
        }));
      }
      chart.appendChild(svgText(cx, floor - h - 8, String(x.n), {
        'font-size': '12', 'font-weight': '600', 'text-anchor': 'middle', fill: 'var(--trp-deep)'
      }));
      chart.appendChild(svgText(cx, height - 8, x.label, {
        'font-size': '11', 'text-anchor': 'middle', fill: 'var(--trp-soft)'
      }));
    });

    card.appendChild(chart);
    return card;
  }

  /* ---- d. the leaderboard -------------------------------------------------
     Five names with three numbers each, which reads better as rows than as
     bars. Ranked by leads, then by warm leads. */

  function boardChart(rows) {
    var card = chartCard('Top Super Connectors');
    var leads = rows.filter(function (r) { return r.is_lead === true; });
    if (!leads.length) return nothingYet(card, 'No leads yet.');

    var by = {};
    leads.forEach(function (r) {
      var key = r.member_id;
      if (!by[key]) by[key] = { name: L.str(r.connector) || 'Unnamed', leads: 0, warm: 0, accepted: 0 };
      by[key].leads += 1;
      if (r.warmth === 'warm') by[key].warm += 1;
      if (r.status === 'accepted') by[key].accepted += 1;
    });

    var top = Object.keys(by).map(function (k) { return by[k]; })
      .sort(function (a, b) { return (b.leads - a.leads) || (b.warm - a.warm); })
      .slice(0, 5);

    var table = L.el('table', 'trp-ad-board');
    var thead = L.el('thead');
    var head = L.el('tr');
    ['Connector', 'Leads', 'Warm', 'Accepted'].forEach(function (h) {
      head.appendChild(L.el('th', null, h));
    });
    thead.appendChild(head);
    table.appendChild(thead);

    var body = L.el('tbody');
    top.forEach(function (person) {
      var tr = L.el('tr');
      tr.appendChild(L.el('td', null, person.name));
      tr.appendChild(L.el('td', null, count(person.leads)));
      tr.appendChild(L.el('td', null, count(person.warm)));
      tr.appendChild(L.el('td', null, count(person.accepted)));
      body.appendChild(tr);
    });
    table.appendChild(body);

    card.appendChild(table);
    return card;
  }

  /* ---- leads by commission path -------------------------------------------
     Beside "Leads by area", because the two answer different questions: what
     kind of lead it is, and what it earns on. */
  function pathChart(rows) {
    var card = chartCard('By commission path');
    var leads = rows.filter(function (r) { return r.is_lead === true; });
    if (!leads.length) return nothingYet(card, 'No leads yet.');

    var counts = PATHS.map(function (pair) {
      return {
        label: pair[1],
        n: leads.filter(function (r) { return (r.commission_path || 'none') === pair[0]; }).length
      };
    });
    var most = Math.max.apply(null, counts.map(function (c) { return c.n; }).concat([1]));
    var rowH = 32;
    var labelW = 210;
    var width = 420;
    var barW = width - labelW - 44;

    var chart = svg('svg', {
      viewBox: '0 0 ' + width + ' ' + counts.length * rowH,
      role: 'img',
      'aria-label': 'Leads by commission path: ' +
        counts.map(function (c) { return c.label + ' ' + c.n; }).join(', ')
    });

    counts.forEach(function (c, i) {
      var y = i * rowH;
      chart.appendChild(svgText(0, y + 20, c.label, { 'font-size': '12', fill: 'var(--trp-soft)' }));
      chart.appendChild(svg('rect', {
        x: labelW, y: y + 8, width: barW, height: 14, rx: 7, fill: 'var(--trp-sagelt)'
      }));
      if (c.n) {
        chart.appendChild(svg('rect', {
          x: labelW, y: y + 8, width: Math.max(4, (c.n / most) * barW), height: 14, rx: 7,
          fill: 'var(--trp-green)'
        }));
      }
      chart.appendChild(svgText(width, y + 20, String(c.n), {
        'font-size': '12', 'font-weight': '600', 'text-anchor': 'end', fill: 'var(--trp-deep)'
      }));
    });

    card.appendChild(chart);
    return card;
  }

  function renderCharts(rows) {
    var target = document.querySelector('[data-sc-charts]');
    if (!target) return;
    L.clear(target);
    [pipelineChart(rows), areaChart(rows), pathChart(rows), weeksChart(rows), boardChart(rows)]
      .forEach(function (card) { target.appendChild(card); });
  }

  /* ---- the filters, the search, and the paging ---------------------------- */

  function filterValues() {
    var out = {};
    var nodes = document.querySelectorAll('[data-sc-filter]');
    for (var i = 0; i < nodes.length; i++) {
      var key = nodes[i].getAttribute('data-sc-filter');
      var value = nodes[i].value;
      if (!value) continue;
      if (key === 'duplicates') out.duplicates = value === 'yes';
      else out[key] = value;
    }
    var box = document.querySelector('[data-sc-search]');
    var term = box ? L.str(box.value).toLowerCase() : '';
    if (term) out.search = term;
    return out;
  }

  function anyFilter() {
    var f = filterValues();
    // Leads is the default, so it is not "a filter" for the purposes of
    // Clear filters -- clearing puts it back rather than removing it.
    return Object.keys(f).some(function (k) { return !(k === 'kind' && f.kind === 'lead'); });
  }

  // The rows the table is showing. Leads first by default, which is what
  // the kind filter starts on; Network rows are behind that filter.
  function applyFilters(rows) {
    var f = filterValues();
    return rows.filter(function (r) {
      if (f.kind && (f.kind === 'lead') !== (r.is_lead === true)) return false;
      if (f.connector && String(r.member_id) !== f.connector) return false;
      if (f.warmth && r.warmth !== f.warmth) return false;
      if (f.status && r.status !== f.status) return false;
      if (f.path && r.commission_path !== f.path) return false;
      if (typeof f.duplicates === 'boolean' && r.is_duplicate !== f.duplicates) return false;
      if (f.search) {
        var hay = [personName(r), L.str(r.company)].join(' ').toLowerCase();
        if (hay.indexOf(f.search) < 0) return false;
      }
      return true;
    });
  }

  function fillStatusFilter() {
    var select = document.querySelector('[data-sc-filter="status"]');
    if (!select || select.options.length > 1) return;
    STATUSES.forEach(function (pair) {
      var option = L.el('option', null, pair[1]);
      option.value = pair[0];
      select.appendChild(option);
    });
  }

  function fillPathFilter() {
    var select = document.querySelector('[data-sc-filter="path"]');
    if (!select || select.options.length > 1) return;
    PATHS.forEach(function (pair) {
      var option = L.el('option', null, pair[1]);
      option.value = pair[0];
      select.appendChild(option);
    });
  }

  function fillConnectorFilter(connectors) {
    var select = document.querySelector('[data-sc-filter="connector"]');
    if (!select) return;
    var chosen = select.value;
    while (select.options.length > 1) select.remove(1);
    connectors.forEach(function (person) {
      var option = L.el('option', null, L.str(person.name) || 'Unnamed');
      option.value = L.str(person.id);
      select.appendChild(option);
    });
    select.value = chosen;
  }

  /* ---- one row ------------------------------------------------------------ */

  function statusPicker(row) {
    var select = L.el('select', 'trp-sc-input trp-ad-status');
    select.setAttribute('aria-label', 'Status for ' + personName(row));
    STATUSES.forEach(function (pair) {
      var option = L.el('option', null, pair[1]);
      option.value = pair[0];
      select.appendChild(option);
    });
    select.value = row.status || 'submitted';

    select.addEventListener('change', function () {
      var wanted = select.value;
      select.disabled = true;
      call('scStatusUrl', { row_id: row.id, status: wanted }).then(function (result) {
        select.disabled = false;
        if (result.status === 200 && result.data && result.data.ok === true) {
          row.status = wanted;
          // The numbers above are counted from these rows, so they move with
          // it rather than waiting for a reload.
          renderStats(allRows);
          renderCharts(allRows);
          return;
        }
        // Put the picker back to what the server still believes, so the
        // table never shows a status that was not saved.
        select.value = row.status || 'submitted';
        window.alert(result.status === 403
          ? 'Only an admin can change a status.'
          : 'That did not save. Try again in a moment.');
      }, function () {
        select.disabled = false;
        select.value = row.status || 'submitted';
      });
    });

    return select;
  }

  /* The three dots, and the one thing behind them. Delete asks first, in
     the menu rather than in a browser dialog, so the row it is about is
     still on screen while the question is being read. */
  function rowMenu(row, reload) {
    var wrap = L.el('div', 'trp-ad-menu');

    var dots = L.el('button', 'trp-ad-dots');
    dots.type = 'button';
    dots.setAttribute('aria-label', 'More for ' + personName(row));
    dots.setAttribute('aria-expanded', 'false');
    var icon = svg('svg', { viewBox: '0 0 24 24', fill: 'currentColor', 'aria-hidden': 'true' });
    [6, 12, 18].forEach(function (cy) {
      icon.appendChild(svg('circle', { cx: 12, cy: cy, r: 1.75 }));
    });
    dots.appendChild(icon);

    var pop = L.el('div', 'trp-ad-pop');
    pop.hidden = true;

    /* The commission path, in the menu rather than as a tenth column: it is
       changed now and then, not read at a glance, and the table is already
       wide. Goes through the same admin route the status does. */
    var pathLine = L.el('p', 'trp-ad-pop-line', 'Commission path');
    var pathPick = L.el('select', 'trp-sc-input trp-ad-status');
    pathPick.setAttribute('aria-label', 'Commission path for ' + personName(row));
    PATHS.forEach(function (pair) {
      var option = L.el('option', null, pair[1]);
      option.value = pair[0];
      pathPick.appendChild(option);
    });
    pathPick.value = row.commission_path || 'none';
    pathPick.addEventListener('click', function (event) { event.stopPropagation(); });
    pathPick.addEventListener('change', function () {
      var wanted = pathPick.value;
      pathPick.disabled = true;
      call('scStatusUrl', { row_id: row.id, path: wanted }).then(function (result) {
        pathPick.disabled = false;
        if (result.status === 200 && result.data && result.data.ok === true) {
          row.commission_path = wanted;
          renderCharts(allRows);
          return;
        }
        pathPick.value = row.commission_path || 'none';
        window.alert(result.status === 403
          ? 'Only an admin can change a commission path.'
          : 'That did not save. Try again in a moment.');
      }, function () {
        pathPick.disabled = false;
        pathPick.value = row.commission_path || 'none';
      });
    });

    var ask = L.el('button', 'trp-ad-pop-act', 'Delete this upload');
    ask.type = 'button';

    var sure = L.el('p', 'trp-ad-pop-line',
      'Deletes the whole upload this row came from. Every row in it goes too.');
    sure.hidden = true;
    var yes = L.el('button', 'trp-ad-pop-act', 'Yes, delete it');
    yes.type = 'button';
    yes.hidden = true;
    var no = L.el('button', 'trp-ad-pop-act', 'Keep it');
    no.type = 'button';
    no.hidden = true;

    var step = function (confirming) {
      ask.hidden = confirming;
      pathLine.hidden = confirming;
      pathPick.hidden = confirming;
      sure.hidden = !confirming;
      yes.hidden = !confirming;
      no.hidden = !confirming;
    };

    var shut = function () {
      pop.hidden = true;
      dots.setAttribute('aria-expanded', 'false');
      step(false);
    };

    dots.addEventListener('click', function (event) {
      event.stopPropagation();
      var open = pop.hidden;
      // Only one menu at a time.
      var others = document.querySelectorAll('.trp-ad-pop');
      for (var i = 0; i < others.length; i++) others[i].hidden = true;
      pop.hidden = !open;
      dots.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (!open) step(false);
    });

    ask.addEventListener('click', function () { step(true); });
    no.addEventListener('click', shut);

    yes.addEventListener('click', function () {
      yes.disabled = true;
      yes.textContent = 'Deleting…';
      call('scDeleteUrl', { upload_id: row.upload_id }).then(function (result) {
        if (result.status === 200 && result.data && result.data.ok === true) { reload(); return; }
        yes.disabled = false;
        yes.textContent = 'Yes, delete it';
        window.alert('That did not delete. Try again in a moment.');
      }, function () {
        yes.disabled = false;
        yes.textContent = 'Yes, delete it';
      });
    });

    pop.appendChild(pathLine);
    pop.appendChild(pathPick);
    pop.appendChild(ask);
    pop.appendChild(sure);
    pop.appendChild(yes);
    pop.appendChild(no);
    wrap.appendChild(dots);
    wrap.appendChild(pop);
    return wrap;
  }

  // The LinkedIn mark. Its path is the official glyph, drawn at 24px.
  function linkedInLink(row) {
    var href = L.safeUrl(L.str(row.linkedin_url));
    if (!href) return null;
    var link = L.el('a', 'trp-ad-in');
    link.href = href.href;
    link.target = '_blank';
    link.rel = 'noopener';
    link.setAttribute('aria-label', 'Open ' + personName(row) + ' on LinkedIn');
    var mark = svg('svg', { viewBox: '0 0 24 24', fill: 'currentColor', 'aria-hidden': 'true' });
    mark.appendChild(svg('path', {
      d: 'M4.98 3.5A2.5 2.5 0 112.5 6 2.5 2.5 0 014.98 3.5zM3 8.98h4V21H3zM9.5 8.98h3.83v1.64h.05a4.2 4.2 0 013.78-2.08c4.04 0 4.79 2.66 4.79 6.12V21h-4v-5.5c0-1.31-.02-3-1.83-3s-2.12 1.43-2.12 2.9V21h-4z'
    }));
    link.appendChild(mark);
    return link;
  }

  var COLUMNS = ['Logged', 'Connector', 'Person', 'Company', 'Area', 'Commission path',
                 'Warm/Cold', 'Lead', 'Status', ''];

  function table(rows, reload) {
    var wrap = L.el('div', 'trp-ad-wrap');
    var scroll = L.el('div', 'trp-ad-scroll');
    var el = L.el('table', 'trp-ad-table');

    var thead = L.el('thead');
    var headRow = L.el('tr');
    COLUMNS.forEach(function (text) { headRow.appendChild(L.el('th', null, text)); });
    thead.appendChild(headRow);
    el.appendChild(thead);

    var tbody = L.el('tbody');
    rows.forEach(function (row) {
      var tr = L.el('tr');

      var cell = function (label, content) {
        var td = L.el('td');
        td.setAttribute('data-label', label);
        if (typeof content === 'string') td.textContent = content;
        else if (content) td.appendChild(content);
        tr.appendChild(td);
        return td;
      };

      // "Logged" rather than "Date": the first lead logged is the one that
      // gets the credit, so this is the column that settles it.
      cell('Logged', shortDate(row.created_at));
      cell('Connector', L.str(row.connector));

      var person = cell('Person');
      var group = L.el('span', 'trp-ad-person');
      group.appendChild(L.el('span', 'trp-ad-person-name', personName(row)));
      var mark = linkedInLink(row);
      if (mark) group.appendChild(mark);
      person.appendChild(group);

      cell('Company', L.str(row.company));
      cell('Area', L.str(row.area));
      cell('Commission path', pathLabel(row.commission_path));
      cell('Warm/Cold', row.warmth === 'warm' ? pill('Warm', 'warm') : pill('Cold'));

      // Lead or Network, and the duplicate badge only where it is set.
      var kind = cell('Lead');
      var badges = L.el('span', 'trp-ad-badges');
      badges.appendChild(row.is_lead ? pill('Lead', 'lead') : pill('Network'));
      if (row.is_duplicate) badges.appendChild(pill('Duplicate', 'dupe'));
      kind.appendChild(badges);

      cell('Status', statusPicker(row));
      cell('', rowMenu(row, reload));

      tbody.appendChild(tr);
    });
    el.appendChild(tbody);

    scroll.appendChild(el);
    wrap.appendChild(scroll);
    return wrap;
  }

  function pager(total, reload) {
    var pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    var box = L.el('div', 'trp-ad-pager');

    var first = total ? (page - 1) * PAGE_SIZE + 1 : 0;
    var last = Math.min(page * PAGE_SIZE, total);
    box.appendChild(L.el('span', 'trp-ad-pager-at',
      count(first) + '–' + count(last) + ' of ' + count(total)));

    var acts = L.el('div', 'trp-ad-pager-acts');
    var back = L.el('button', 'trp-ad-page', 'Previous');
    back.type = 'button';
    back.disabled = page <= 1;
    back.addEventListener('click', function () { page -= 1; draw(reload); });
    var on = L.el('button', 'trp-ad-page', 'Next');
    on.type = 'button';
    on.disabled = page >= pages;
    on.addEventListener('click', function () { page += 1; draw(reload); });
    acts.appendChild(back);
    acts.appendChild(on);
    box.appendChild(acts);

    return box;
  }

  /* ---- the empty states ---------------------------------------------------- */

  function emptyAll() {
    var box = L.el('div', 'trp-ad-empty');
    box.appendChild(L.el('h3', 'trp-ad-empty-h', 'Nothing shared yet'));
    box.appendChild(L.el('p', 'trp-ad-empty-l',
      'As soon as a Super Connector uploads their list, their leads show up here.'));
    return box;
  }

  function emptyFiltered(reload) {
    var box = L.el('div', 'trp-ad-empty');
    box.appendChild(L.el('h3', 'trp-ad-empty-h', 'No rows match those filters'));
    box.appendChild(L.el('p', 'trp-ad-empty-l',
      'Try a different connector or status, or clear the filters to see everything again.'));
    var go = L.el('button', 'trp-btn trp-dh-btn', 'Clear filters');
    go.type = 'button';
    go.addEventListener('click', function () { clearFilters(reload); });
    box.appendChild(go);
    return box;
  }

  /* ---- drawing the table -------------------------------------------------- */

  function draw(reload) {
    var target = document.querySelector('[data-sc-admin-rows]');
    if (!target) return;
    L.clear(target);

    if (!allRows.length) { target.appendChild(emptyAll()); return; }

    shown = applyFilters(allRows);
    if (!shown.length) { target.appendChild(emptyFiltered(reload)); return; }

    var pages = Math.max(1, Math.ceil(shown.length / PAGE_SIZE));
    if (page > pages) page = pages;
    if (page < 1) page = 1;

    var leads = shown.filter(function (r) { return r.is_lead === true; }).length;
    var dupes = shown.filter(function (r) { return r.is_duplicate === true; }).length;
    target.appendChild(L.el('p', 'trp-ad-count',
      count(shown.length) + ' rows · ' + count(leads) + ' leads · ' +
      count(dupes) + ' duplicates'));

    target.appendChild(table(shown.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE), reload));
    target.appendChild(pager(shown.length, reload));
  }

  function clearFilters(reload) {
    var nodes = document.querySelectorAll('[data-sc-filter]');
    for (var i = 0; i < nodes.length; i++) {
      // Leads is the default the page opens on, so clearing restores it
      // rather than showing every network row.
      nodes[i].value = nodes[i].getAttribute('data-sc-filter') === 'kind' ? 'lead' : '';
    }
    var box = document.querySelector('[data-sc-search]');
    if (box) box.value = '';
    page = 1;
    draw(reload);
  }

  function stamp() {
    var slot = document.querySelector('[data-sc-updated]');
    if (slot) slot.textContent = clockTime(new Date());
  }

  /* ---- load ----------------------------------------------------------------
     One request, no filters: everything else is worked out from what it
     brings back. */

  function load() {
    var target = document.querySelector('[data-sc-admin-rows]');
    if (!target) return;

    call('scAdminUrl', {}).then(function (result) {
      if (result.status === 403) {
        L.clear(target);
        target.appendChild(L.el('p', 'trp-sc-note is-bad', 'This dashboard is for admins only.'));
        return;
      }
      if (result.status !== 200 || !result.data || result.data.ok !== true) {
        L.clear(target);
        target.appendChild(L.el('p', 'trp-sc-note is-bad', P.messages.unavailable));
        return;
      }

      allRows = Array.isArray(result.data.rows) ? result.data.rows : [];
      fillConnectorFilter(Array.isArray(result.data.connectors) ? result.data.connectors : []);
      renderStats(allRows);
      renderCharts(allRows);
      draw(load);
      stamp();
    }, function () {
      L.clear(target);
      target.appendChild(L.el('p', 'trp-sc-note is-bad', P.messages.unavailable));
    });
  }

  /* ---- export -------------------------------------------------------------- */

  function csvCell(value) {
    var text = value == null ? '' : String(value);
    // A leading =, +, - or @ is what a spreadsheet reads as a formula, so
    // it is defused with a leading apostrophe. The quotes are doubled and
    // the whole cell quoted, which covers commas and newlines.
    if (/^[=+\-@]/.test(text)) text = "'" + text;
    return '"' + text.replace(/"/g, '""') + '"';
  }

  function exportCsv(rows) {
    var lines = [EXPORT.map(function (pair) { return csvCell(pair[1]); }).join(',')];

    rows.forEach(function (row) {
      lines.push(EXPORT.map(function (pair) {
        var key = pair[0];
        var value = row[key];
        if (key === 'created_at') value = shortDate(value);
        else if (key === 'is_lead') value = row.is_lead ? 'Lead' : 'Network';
        else if (key === 'is_duplicate') value = row.is_duplicate ? 'Yes' : 'No';
        else if (key === 'status') value = statusLabel(row.status);
        else if (key === 'warmth') value = row.warmth === 'warm' ? 'Warm' : 'Cold';
        else if (key === 'commission_path') value = pathLabel(row.commission_path);
        // Uploaded and Logged are the same instant; both are in the export
        // because "Logged" is the word the agreement uses for what settles
        // who gets the credit.
        else if (key === 'logged') value = shortDate(row.created_at);
        return csvCell(value);
      }).join(','));
    });

    // ﻿ so Excel opens it as UTF-8 rather than guessing.
    var blob = new window.Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    var url = window.URL.createObjectURL(blob);
    var link = L.el('a');
    link.href = url;
    link.download = 'super-connector-rows.csv';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.setTimeout(function () { window.URL.revokeObjectURL(url); }, 1000);
  }

  /* ---- mount --------------------------------------------------------------- */

  var started = false;

  function start() {
    if (started) return;
    started = true;

    fillStatusFilter();
    fillPathFilter();

    var filters = document.querySelectorAll('[data-sc-filter]');
    for (var i = 0; i < filters.length; i++) {
      filters[i].addEventListener('change', function () { page = 1; draw(load); });
    }

    var search = document.querySelector('[data-sc-search]');
    if (search) {
      search.addEventListener('input', function () { page = 1; draw(load); });
    }

    var refresh = document.querySelector('[data-sc-refresh]');
    if (refresh) refresh.addEventListener('click', load);

    var clear = document.querySelector('[data-sc-clear]');
    if (clear) clear.addEventListener('click', function () { clearFilters(load); });

    var exporter = document.querySelector('[data-sc-export]');
    if (exporter) {
      exporter.addEventListener('click', function () {
        // What is on screen, filters and all: an export of a filtered table
        // that quietly held everything would be a trap.
        if (!shown.length) { window.alert('Nothing to export yet.'); return; }
        exportCsv(shown);
      });
    }

    // A click anywhere else shuts an open row menu.
    document.addEventListener('click', function () {
      var pops = document.querySelectorAll('.trp-ad-pop');
      for (var j = 0; j < pops.length; j++) pops[j].hidden = true;
    });

    load();
  }

  document.addEventListener('trportal:data', function () { start(); });
  if (window.TR_PORTAL_DATA) start();

  // For the tests.
  window.TRDealHubAdmin = {
    csvCell: csvCell,
    statuses: STATUSES,
    paths: PATHS,
    pathLabel: pathLabel,
    exportColumns: EXPORT,
    pageSize: PAGE_SIZE,
    stats: stats,
    areaOf: areaOf,
    weekStart: weekStart,
    rows: function () { return allRows; },
    shown: function () { return shown; }
  };

})(window, document);
