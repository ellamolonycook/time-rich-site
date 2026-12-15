/* =====================================================================
 * Super Connector Club - the admin table.
 *
 * Every row every Super Connector has shared, newest first, with the five
 * filters, a status picker on each row, Export to CSV and Delete.
 *
 * WHO MAY SEE THIS IS NOT DECIDED HERE. POST /portal-sc-admin answers only
 * for an address on portal_admins, and refuses with a 403 otherwise, so
 * this page shows an empty refusal rather than data if it is ever opened
 * by someone else. portal-access.js also sends a non-admin away on sight,
 * which is a courtesy and not the gate.
 *
 * createElement + textContent only.
 * ===================================================================== */
(function (window, document) {
  'use strict';

  var L = window.TRLive;
  var P = window.TRPortal;
  if (!L || !P) return;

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
    ['status', 'Status']
  ];

  var lastRows = [];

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

  function pill(text, modifier) {
    return L.el('span', 'trp-sc-pill' + (modifier ? ' is-' + modifier : ''), text);
  }

  /* ---- the filters -------------------------------------------------- */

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
    return out;
  }

  // The status filter's options and the connector filter's options are both
  // filled in rather than written into the page, so they can never name a
  // status the server would refuse or a connector who has no rows.
  function fillStatusFilter() {
    var select = document.querySelector('[data-sc-filter="status"]');
    if (!select || select.options.length > 1) return;
    STATUSES.forEach(function (pair) {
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

  /* ---- one row ------------------------------------------------------- */

  function statusPicker(row) {
    var select = L.el('select', 'trp-sc-input');
    select.setAttribute('aria-label', 'Status for this row');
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

  function deleteButton(row, onDone) {
    var button = L.el('button', 'trp-copy', 'Delete');
    button.type = 'button';
    button.setAttribute('aria-label', 'Delete the upload this row came from');
    button.addEventListener('click', function () {
      if (!window.confirm('Delete the whole upload this row came from? Every row in it goes too.')) return;
      button.disabled = true;
      button.textContent = 'Deleting…';
      call('scDeleteUrl', { upload_id: row.upload_id }).then(function (result) {
        if (result.status === 200 && result.data && result.data.ok === true) { onDone(); return; }
        button.disabled = false;
        button.textContent = 'Delete';
        window.alert('That did not delete. Try again in a moment.');
      }, function () {
        button.disabled = false;
        button.textContent = 'Delete';
      });
    });
    return button;
  }

  function table(rows, reload) {
    var wrap = L.el('div', 'trp-sc-table-wrap');
    var el = L.el('table', 'trp-sc-table');

    var headings = ['Uploaded', 'Connector', 'Person', 'Company', 'Area', 'Warm or cold',
                    'Lead', 'Status', ''];
    var thead = L.el('thead');
    var headRow = L.el('tr');
    headings.forEach(function (text) { headRow.appendChild(L.el('th', null, text)); });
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

      cell('Uploaded', shortDate(row.created_at));
      cell('Connector', L.str(row.connector));

      var name = [L.str(row.first_name), L.str(row.last_name)].filter(Boolean).join(' ');
      var person = cell('Person');
      var link = L.el('a', null, name || L.str(row.linkedin_url)
        .replace(/^https:\/\/www\.linkedin\.com\//, ''));
      var href = L.safeUrl(L.str(row.linkedin_url));
      if (href) { link.href = href.href; link.target = '_blank'; link.rel = 'noopener'; }
      person.appendChild(link);
      if (row.is_duplicate) {
        person.appendChild(document.createTextNode(' '));
        person.appendChild(pill('Duplicate', 'dupe'));
      }

      cell('Company', L.str(row.company));
      cell('Area', L.str(row.area));
      cell('Warm or cold', row.warmth === 'warm' ? pill('Warm', 'warm') : pill('Cold'));
      cell('Lead', row.is_lead ? pill('Lead', 'lead') : pill('Network'));
      cell('Status', statusPicker(row));
      cell('', deleteButton(row, reload));

      tbody.appendChild(tr);
    });
    el.appendChild(tbody);

    wrap.appendChild(el);
    return wrap;
  }

  /* ---- export -------------------------------------------------------- */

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

  /* ---- load ----------------------------------------------------------- */

  function load() {
    var target = document.querySelector('[data-sc-admin-rows]');
    if (!target) return;

    call('scAdminUrl', filterValues()).then(function (result) {
      L.clear(target);

      if (result.status === 403) {
        target.appendChild(L.el('p', 'trp-sc-note is-bad',
          'This table is for admins only.'));
        return;
      }
      if (result.status !== 200 || !result.data || result.data.ok !== true) {
        target.appendChild(L.el('p', 'trp-sc-note is-bad', P.messages.unavailable));
        return;
      }

      var rows = Array.isArray(result.data.rows) ? result.data.rows : [];
      lastRows = rows;
      fillConnectorFilter(Array.isArray(result.data.connectors) ? result.data.connectors : []);

      if (!rows.length) {
        target.appendChild(L.el('p', 'trp-sc-note', 'Nothing matches those filters yet.'));
        return;
      }

      var leads = rows.filter(function (r) { return r.is_lead === true; }).length;
      var dupes = rows.filter(function (r) { return r.is_duplicate === true; }).length;
      target.appendChild(L.el('p', 'trp-sc-count',
        rows.length.toLocaleString('en-GB') + ' rows · ' +
        leads.toLocaleString('en-GB') + ' leads · ' +
        dupes.toLocaleString('en-GB') + ' duplicates'));
      target.appendChild(table(rows, load));
    }, function () {
      L.clear(target);
      target.appendChild(L.el('p', 'trp-sc-note is-bad', P.messages.unavailable));
    });
  }

  /* ---- mount ------------------------------------------------------------ */

  var started = false;

  function start() {
    if (started) return;
    started = true;

    fillStatusFilter();

    var filters = document.querySelectorAll('[data-sc-filter]');
    for (var i = 0; i < filters.length; i++) filters[i].addEventListener('change', load);

    var refresh = document.querySelector('[data-sc-refresh]');
    if (refresh) refresh.addEventListener('click', load);

    var exporter = document.querySelector('[data-sc-export]');
    if (exporter) {
      exporter.addEventListener('click', function () {
        if (!lastRows.length) { window.alert('Nothing to export yet.'); return; }
        exportCsv(lastRows);
      });
    }

    load();
  }

  document.addEventListener('trportal:data', function () { start(); });
  if (window.TR_PORTAL_DATA) start();

  // For the tests.
  window.TRDealHubAdmin = {
    csvCell: csvCell,
    statuses: STATUSES,
    exportColumns: EXPORT
  };

})(window, document);
