/* =====================================================================
 * Super Connector Club - the Deal Hub.
 *
 * A Super Connector's own page: their details, their upload, one person
 * at a time, and their own leads. Nothing here ever shows another
 * connector's rows, because the Worker route it reads only returns the
 * signed-in member's own.
 *
 * No dependencies except the portal's own helpers. SheetJS is used when
 * it is there and an .xlsx is chosen, and nothing else needs it: .csv is
 * parsed below, so a member whose network blocks the CDN can still
 * upload.
 *
 * createElement + textContent only. Nothing from a spreadsheet or from
 * the API is ever put through innerHTML -- a connections file is other
 * people's text and is treated as hostile.
 * ===================================================================== */
(function (window, document) {
  'use strict';

  var L = window.TRLive;
  var P = window.TRPortal;
  if (!L || !P) return;

  /* ---- what we read out of a spreadsheet -------------------------------
   *
   * Headers are matched loosely: lowercased, and everything that is not a
   * letter or a digit thrown away. So "LinkedIn URL", "linkedin_url",
   * "Linkedin  Url" and "LINKEDINURL" are all the same column.
   *
   * EMAIL AND PHONE ARE NOT ON THIS LIST, DELIBERATELY. A column that is
   * not matched is dropped on the floor here, and the Worker rebuilds
   * every row from its own allowlist afterwards, so neither can reach the
   * database even if this file is wrong.
   */
  var COLUMNS = [
    { key: 'first_name',   names: ['firstname', 'first', 'givenname'] },
    { key: 'last_name',    names: ['lastname', 'last', 'surname', 'familyname'] },
    { key: 'linkedin_url', names: ['linkedinurl', 'linkedin', 'url', 'profileurl', 'profile', 'linkedinprofile'] },
    { key: 'company',      names: ['company', 'organisation', 'organization', 'employer'] },
    { key: 'position',     names: ['position', 'title', 'jobtitle', 'role'] },
    { key: 'connected_on', names: ['connectedon', 'connected', 'connectiondate'] },
    { key: 'area',         names: ['area', 'category', 'type'] },
    { key: 'tier',         names: ['tier', 'brandtier'] },
    { key: 'warmth',       names: ['warmorcold', 'warmcold', 'warmth', 'warm'] },
    { key: 'who_reaches',  names: ['whoreachesout', 'whoreaches', 'whooutreach', 'outreach'] },
    { key: 'reason',       names: ['reason', 'why', 'fit'] },
    { key: 'is_lead',      names: ['submitaslead', 'lead', 'islead', 'submit'] }
  ];

  // A reasonable file. 8MB covers a 30,000-row export with room to spare,
  // and the row cap matches the Worker's.
  var MAX_BYTES = 8 * 1024 * 1024;
  var MAX_ROWS = 20000;
  var PREVIEW_ROWS = 20;

  var STATUS_LABELS = {
    submitted: 'Submitted',
    accepted: 'Accepted',
    already_talking: 'Already talking',
    passed: 'Passed',
    intro_made: 'Intro made',
    call_booked: 'Call booked',
    signed: 'Signed'
  };

  var MSG_BAD_URL =
    'That is not a LinkedIn profile or company URL. It needs to look like ' +
    'https://www.linkedin.com/in/their-name';

  /* ---- the one canonical LinkedIn URL ----------------------------------
   * The same rule as portal_sc_normalize_linkedin() in SQL and
   * scNormalizeLinkedIn() in the Worker. It is here only so a member gets
   * told straight away rather than after a round trip; the saved value is
   * always the one Postgres works out. */
  function normalizeLinkedIn(raw) {
    var v = (typeof raw === 'string' ? raw : String(raw == null ? '' : raw)).trim().toLowerCase();
    if (!v) return null;

    v = v.replace(/^[@\s]+/, '').replace(/[@\s]+$/, '');
    v = v.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
    v = v.split('?')[0].split('#')[0];
    v = v.replace(/\/+$/, '');
    if (/\s/.test(v)) return null;

    var parts = v.split('/');
    if (!/^([a-z0-9-]+\.)*linkedin\.com$/.test(parts[0] || '')) return null;
    if (parts.length < 3) return null;
    if (parts[1] !== 'in' && parts[1] !== 'company') return null;
    if (!parts[2] || parts[2].length > 200) return null;

    return 'https://www.linkedin.com/' + parts[1] + '/' + parts[2];
  }

  /* ---- small helpers ---------------------------------------------------- */

  function norm(header) {
    return String(header == null ? '' : header).toLowerCase().replace(/[^a-z0-9]/g, '');
  }

  function say(selector, text, tone) {
    var slot = document.querySelector(selector);
    if (!slot) return;
    slot.textContent = text || '';
    slot.className = 'trp-sc-note' + (tone ? ' is-' + tone : '');
  }

  function pill(text, modifier) {
    return L.el('span', 'trp-sc-pill' + (modifier ? ' is-' + modifier : ''), text);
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

  function personLabel(row) {
    var name = [L.str(row && row.first_name), L.str(row && row.last_name)]
      .filter(Boolean).join(' ');
    if (name) return name;
    // No name in the file: the URL is what we have, so it is what we show.
    var url = L.str(row && row.linkedin_url);
    return url.replace(/^https:\/\/www\.linkedin\.com\//, '') || 'Unnamed';
  }

  /* ---- talking to the Worker --------------------------------------------
   * One place, so the token is read from one place and a refusal reads the
   * same whichever route refused. */
  function call(name, body) {
    var url = P.endpoint(name);
    var token = P.token();
    if (!url || !token) return Promise.resolve({ status: 0, data: null });
    body = body || {};
    body.token = token;
    return P.post(url, body);
  }

  /* =====================================================================
   * 1. Your details.
   * ===================================================================== */

  var detailsEls = null;

  function details() {
    if (!detailsEls) {
      detailsEls = {
        name: document.getElementById('sc-name'),
        email: document.getElementById('sc-email'),
        linkedin: document.getElementById('sc-linkedin')
      };
    }
    return detailsEls;
  }

  // Prefilled from the member record, and only where the member has not
  // already typed something of their own.
  function prefillDetails(data) {
    var member = (data && data.member) || {};
    var els = details();
    if (els.name && !els.name.value) els.name.value = L.str(member.full_name);
    if (els.email && !els.email.value) els.email.value = L.str(member.email);
  }

  /* The three required fields, checked together so one message covers the
     set rather than three appearing one after another. Returns the values,
     or null with the message already on screen. */
  function requireDetails() {
    var els = details();
    var name = els.name ? els.name.value.trim() : '';
    var email = els.email ? els.email.value.trim() : '';
    var linkedin = els.linkedin ? els.linkedin.value.trim() : '';

    if (!name || !email || !linkedin) {
      say('[data-sc-details-error]',
        'Add your name, email and LinkedIn URL above first. Those three are the only things we need.',
        'bad');
      (els.name && !name ? els.name : els.email && !email ? els.email : els.linkedin).focus();
      return null;
    }
    if (!normalizeLinkedIn(linkedin)) {
      say('[data-sc-details-error]', 'Your own LinkedIn URL. ' + MSG_BAD_URL, 'bad');
      if (els.linkedin) els.linkedin.focus();
      return null;
    }

    say('[data-sc-details-error]', '');
    return { name: name, email: email, linkedin: linkedin };
  }

  /* =====================================================================
   * 2. Reading a spreadsheet.
   * ===================================================================== */

  /* A CSV parser that handles quotes, escaped quotes and newlines inside a
     field, which a LinkedIn export does have (job titles with commas).
     Small enough to keep, and it means .csv never waits on a CDN. */
  function parseCsv(text) {
    var rows = [];
    var row = [];
    var field = '';
    var quoted = false;
    var i = 0;

    // A byte order mark would otherwise become part of the first header.
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);

    for (; i < text.length; i++) {
      var c = text.charAt(i);

      if (quoted) {
        if (c === '"') {
          if (text.charAt(i + 1) === '"') { field += '"'; i++; }
          else quoted = false;
        } else {
          field += c;
        }
        continue;
      }

      if (c === '"') { quoted = true; continue; }
      if (c === ',') { row.push(field); field = ''; continue; }
      if (c === '\r') continue;
      if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; continue; }
      field += c;
    }
    if (field !== '' || row.length) { row.push(field); rows.push(row); }

    // LinkedIn's own export opens with a "Notes:" preamble above the real
    // header, so the first row that actually names a LinkedIn URL column
    // is taken as the header and anything above it is thrown away.
    return rows.filter(function (r) { return r.some(function (cell) { return String(cell).trim() !== ''; }); });
  }

  /* Rows of cells -> rows of our own keys. Returns
     { rows, skipped, headerFound }. */
  function mapRows(matrix) {
    var headerAt = -1;
    var map = null;

    for (var r = 0; r < Math.min(matrix.length, 20); r++) {
      var candidate = {};
      var found = false;
      for (var c = 0; c < matrix[r].length; c++) {
        var key = norm(matrix[r][c]);
        if (!key) continue;
        for (var k = 0; k < COLUMNS.length; k++) {
          if (COLUMNS[k].names.indexOf(key) >= 0 && candidate[COLUMNS[k].key] === undefined) {
            candidate[COLUMNS[k].key] = c;
            if (COLUMNS[k].key === 'linkedin_url') found = true;
          }
        }
      }
      if (found) { headerAt = r; map = candidate; break; }
    }

    if (headerAt < 0) return { rows: [], skipped: 0, headerFound: false };

    var out = [];
    var skipped = 0;
    for (var i = headerAt + 1; i < matrix.length; i++) {
      var line = matrix[i];
      var url = normalizeLinkedIn(line[map.linkedin_url]);
      if (!url) { skipped++; continue; }

      var row = { linkedin_url: url };
      for (var key in map) {
        if (!Object.prototype.hasOwnProperty.call(map, key)) continue;
        if (key === 'linkedin_url') continue;
        var cell = line[map[key]];
        var value = (cell == null ? '' : String(cell)).trim();
        if (value) row[key] = value;
      }
      out.push(row);
      if (out.length >= MAX_ROWS) break;
    }

    return { rows: out, skipped: skipped, headerFound: true };
  }

  function readFile(file) {
    return new Promise(function (resolve, reject) {
      var isXlsx = /\.xlsx$/i.test(file.name);
      var reader = new FileReader();

      reader.onerror = function () { reject(new Error('read_failed')); };
      reader.onload = function () {
        try {
          if (!isXlsx) { resolve(parseCsv(String(reader.result))); return; }
          if (!window.XLSX || !window.XLSX.read) { reject(new Error('no_xlsx')); return; }
          var book = window.XLSX.read(reader.result, { type: 'array' });
          var sheet = book.Sheets[book.SheetNames[0]];
          // header: 1 gives rows of cells rather than objects, so the loose
          // header matching above sees the real column names.
          resolve(window.XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false, defval: '' }));
        } catch (e) {
          reject(new Error('parse_failed'));
        }
      };

      if (isXlsx) reader.readAsArrayBuffer(file);
      else reader.readAsText(file);
    });
  }

  /* ---- the preview ------------------------------------------------------
     Shown before anything is sent, so a member can see what we read out of
     their file and what we are about to save. */
  function showPreview(parsed, file) {
    var box = document.querySelector('[data-sc-preview]');
    if (!box) return;
    L.clear(box);
    box.hidden = false;

    var leads = parsed.rows.filter(function (r) {
      return /^(yes|y|true|t|1)$/i.test(String(r.is_lead || '').trim());
    }).length;
    var warm = parsed.rows.filter(function (r) {
      return /^warm/i.test(String(r.warmth || '').trim());
    }).length;

    var head = L.el('div', 'trp-sc-preview-head');
    head.appendChild(L.el('p', 'trp-sc-preview-title',
      parsed.rows.length.toLocaleString('en-GB') + ' rows ready'));
    var confirm = L.el('button', 'trp-btn trp-btn-pastel', 'Confirm and upload');
    confirm.type = 'button';
    head.appendChild(confirm);
    box.appendChild(head);

    var summary = parsed.rows.length.toLocaleString('en-GB') + ' rows, of which ' +
      leads.toLocaleString('en-GB') + ' marked as leads and ' +
      warm.toLocaleString('en-GB') + ' warm.';
    if (parsed.skipped) {
      summary += ' ' + parsed.skipped.toLocaleString('en-GB') +
        ' rows had no LinkedIn URL we could read and will be left out.';
    }
    box.appendChild(L.el('p', 'trp-sc-count', summary));

    box.appendChild(rowTable(parsed.rows.slice(0, PREVIEW_ROWS).map(function (r) {
      return {
        first_name: r.first_name,
        last_name: r.last_name,
        linkedin_url: r.linkedin_url,
        company: r.company,
        warmth: /^warm/i.test(String(r.warmth || '')) ? 'warm' : 'cold',
        is_lead: /^(yes|y|true|t|1)$/i.test(String(r.is_lead || '').trim()),
        is_duplicate: false,
        status: null,
        created_at: null
      };
    }), { showStatus: false, showDate: false }));

    if (parsed.rows.length > PREVIEW_ROWS) {
      box.appendChild(L.el('p', 'trp-sc-note',
        'Showing the first ' + PREVIEW_ROWS + ' rows. All ' +
        parsed.rows.length.toLocaleString('en-GB') + ' go up when you confirm.'));
    }

    confirm.addEventListener('click', function () {
      var who = requireDetails();
      if (!who) return;

      confirm.disabled = true;
      confirm.textContent = 'Uploading…';
      say('[data-sc-file-error]', '');

      call('scUploadUrl', {
        name: who.name,
        linkedin: who.linkedin,
        source: 'file',
        filename: file ? file.name : '',
        rows: parsed.rows
      }).then(function (result) {
        confirm.disabled = false;
        confirm.textContent = 'Confirm and upload';
        afterUpload(result, '[data-sc-file-error]');
        if (result.status === 200 && result.data && result.data.ok === true) {
          box.hidden = true;
          L.clear(box);
          var input = document.getElementById('sc-file');
          if (input) input.value = '';
        }
      }, function () {
        confirm.disabled = false;
        confirm.textContent = 'Confirm and upload';
        say('[data-sc-file-error]', P.messages.unavailable, 'bad');
      });
    });
  }

  function wireFileInput() {
    var input = document.getElementById('sc-file');
    if (!input) return;

    input.addEventListener('change', function () {
      var box = document.querySelector('[data-sc-preview]');
      if (box) { box.hidden = true; L.clear(box); }

      var file = input.files && input.files[0];
      if (!file) { say('[data-sc-file-error]', ''); return; }

      if (!/\.(xlsx|csv)$/i.test(file.name)) {
        say('[data-sc-file-error]', 'That needs to be a .xlsx or a .csv file.', 'bad');
        return;
      }
      if (file.size > MAX_BYTES) {
        say('[data-sc-file-error]',
          'That file is bigger than 8MB. Save it as a .csv, or split it in two and upload each half.',
          'bad');
        return;
      }

      say('[data-sc-file-error]', 'Reading your file…');

      readFile(file).then(function (matrix) {
        var parsed = mapRows(matrix);
        if (!parsed.headerFound) {
          say('[data-sc-file-error]',
            'We could not find a LinkedIn URL column in that file. Add one called "LinkedIn URL" and try again.',
            'bad');
          return;
        }
        if (!parsed.rows.length) {
          say('[data-sc-file-error]',
            'None of those rows had a LinkedIn URL we could read.', 'bad');
          return;
        }
        say('[data-sc-file-error]', '');
        showPreview(parsed, file);
      }, function (err) {
        var reason = err && err.message;
        if (reason === 'no_xlsx') {
          say('[data-sc-file-error]',
            'The spreadsheet reader did not load. Reload the page, or save your file as a .csv, which needs nothing extra.',
            'bad');
          return;
        }
        say('[data-sc-file-error]',
          'We could not read that file. Save it as a .csv and try again.', 'bad');
      });
    });
  }

  /* =====================================================================
   * 3. One person at a time.
   * ===================================================================== */

  function wireSingleAdd() {
    var button = document.querySelector('[data-sc-one-add]');
    var urlInput = document.getElementById('sc-one-url');
    var warmth = document.getElementById('sc-one-warmth');
    if (!button || !urlInput) return;

    button.addEventListener('click', function () {
      var raw = urlInput.value.trim();
      if (!raw) {
        say('[data-sc-one-error]', 'Paste their LinkedIn URL first.', 'bad');
        urlInput.focus();
        return;
      }
      if (!normalizeLinkedIn(raw)) {
        say('[data-sc-one-error]', MSG_BAD_URL, 'bad');
        urlInput.focus();
        return;
      }

      var who = requireDetails();
      if (!who) return;

      button.disabled = true;
      button.textContent = 'Adding…';
      say('[data-sc-one-error]', '');

      call('scUploadUrl', {
        name: who.name,
        linkedin: who.linkedin,
        source: 'single',
        rows: [{ linkedin_url: raw, warmth: warmth ? warmth.value : 'cold' }]
      }).then(function (result) {
        button.disabled = false;
        button.textContent = 'Add this person';
        afterUpload(result, '[data-sc-one-error]');
        if (result.status === 200 && result.data && result.data.ok === true) urlInput.value = '';
      }, function () {
        button.disabled = false;
        button.textContent = 'Add this person';
        say('[data-sc-one-error]', P.messages.unavailable, 'bad');
      });
    });
  }

  /* What the member is told after an upload of either kind.
   *
   * THE DUPLICATE MESSAGE NEVER NAMES ANYONE. The server only ever sends a
   * count back, so there is nothing here that could name a connector even
   * by accident. */
  function afterUpload(result, slot) {
    var data = result && result.data;

    if (result.status === 401) {
      say(slot, 'Your session has expired. Sign in again.', 'bad');
      return;
    }
    if (result.status === 403) {
      say(slot, 'That account is not a Super Connector. Contact emc@timerichclub.com.', 'bad');
      return;
    }
    if (result.status !== 200 || !data || data.ok !== true) {
      say(slot, (data && data.message) || P.messages.unavailable, 'bad');
      return;
    }

    var lines = [];
    lines.push(data.saved.toLocaleString('en-GB') + ' saved, ' +
               data.leads.toLocaleString('en-GB') + ' of them as leads.');
    if (data.duplicates) {
      lines.push(data.duplicates === 1
        ? 'Someone already shared this person.'
        : 'Someone already shared ' + data.duplicates.toLocaleString('en-GB') +
          ' of these people.');
    }
    if (data.skipped) {
      lines.push(data.skipped.toLocaleString('en-GB') +
                 ' rows were left out because they had no LinkedIn URL we could read.');
    }
    say(slot, lines.join(' '), 'good');

    loadMyRows();
  }

  /* =====================================================================
   * 4. My leads. The connector's own rows, and nobody else's.
   * ===================================================================== */

  function rowTable(rows, options) {
    options = options || {};
    var wrap = L.el('div', 'trp-sc-table-wrap');
    var table = L.el('table', 'trp-sc-table');

    var columns = [
      { label: 'Person', get: personLabel },
      { label: 'Company', get: function (r) { return L.str(r.company); } },
      { label: 'Warm or cold', pill: function (r) { return r.warmth === 'warm' ? pill('Warm', 'warm') : pill('Cold'); } },
      { label: 'Lead', pill: function (r) { return r.is_lead ? pill('Lead', 'lead') : pill('Network'); } }
    ];
    if (options.showStatus !== false) {
      columns.push({ label: 'Status', get: function (r) { return STATUS_LABELS[r.status] || 'Submitted'; } });
    }
    if (options.showDate !== false) {
      columns.push({ label: 'Date', get: function (r) { return shortDate(r.created_at); } });
    }

    var thead = L.el('thead');
    var headRow = L.el('tr');
    columns.forEach(function (col) { headRow.appendChild(L.el('th', null, col.label)); });
    thead.appendChild(headRow);
    table.appendChild(thead);

    var tbody = L.el('tbody');
    rows.forEach(function (row) {
      var tr = L.el('tr');
      columns.forEach(function (col) {
        var td = L.el('td');
        td.setAttribute('data-label', col.label);
        if (col.pill) td.appendChild(col.pill(row));
        else td.textContent = col.get(row);
        tr.appendChild(td);
      });
      // The duplicate note rides on the Person cell, so it is never a
      // column of its own that could be sorted or exported by mistake.
      if (row.is_duplicate) {
        tr.firstChild.appendChild(document.createTextNode(' '));
        tr.firstChild.appendChild(pill('Already shared', 'dupe'));
      }
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);

    wrap.appendChild(table);
    return wrap;
  }

  function uploadList(uploads) {
    var box = L.el('div', 'space-y-3');
    box.appendChild(L.el('p', 'trp-sc-count', 'Your uploads'));

    uploads.forEach(function (upload) {
      var line = L.el('p', 'trp-sc-actions');
      var what = upload.source === 'single' ? 'One person' : (L.str(upload.filename) || 'A spreadsheet');
      line.appendChild(L.el('span', 'trp-sc-note',
        what + ' · ' + Number(upload.row_count || 0).toLocaleString('en-GB') +
        ' rows · ' + shortDate(upload.created_at)));

      var remove = L.el('button', 'trp-copy', 'Delete');
      remove.type = 'button';
      remove.setAttribute('aria-label', 'Delete this upload and all of its rows');
      remove.addEventListener('click', function () {
        if (!window.confirm('Delete this upload and all of its rows? This cannot be undone.')) return;
        remove.disabled = true;
        remove.textContent = 'Deleting…';
        call('scDeleteUrl', { upload_id: upload.id }).then(function (result) {
          if (result.status === 200 && result.data && result.data.ok === true) { loadMyRows(); return; }
          remove.disabled = false;
          remove.textContent = 'Delete';
          say('[data-sc-one-error]', P.messages.unavailable, 'bad');
        }, function () {
          remove.disabled = false;
          remove.textContent = 'Delete';
          say('[data-sc-one-error]', P.messages.unavailable, 'bad');
        });
      });
      line.appendChild(remove);
      box.appendChild(line);
    });

    return box;
  }

  function loadMyRows() {
    var target = document.querySelector('[data-sc-leads]');
    if (!target) return;

    call('scRowsUrl', {}).then(function (result) {
      L.clear(target);

      if (result.status === 403) {
        target.appendChild(L.el('p', 'trp-sc-note is-bad',
          'That account is not a Super Connector. Contact emc@timerichclub.com.'));
        return;
      }
      if (result.status !== 200 || !result.data || result.data.ok !== true) {
        target.appendChild(L.el('p', 'trp-sc-note is-bad', P.messages.unavailable));
        return;
      }

      var rows = Array.isArray(result.data.rows) ? result.data.rows : [];
      var uploads = Array.isArray(result.data.uploads) ? result.data.uploads : [];
      var leads = rows.filter(function (r) { return r.is_lead === true; });

      if (!rows.length) {
        target.appendChild(L.el('p', 'trp-sc-note',
          'Nothing yet. Upload your list, or add one person above.'));
        return;
      }

      target.appendChild(L.el('p', 'trp-sc-count',
        leads.length.toLocaleString('en-GB') + ' leads, out of ' +
        rows.length.toLocaleString('en-GB') + ' people you have shared.'));
      target.appendChild(rowTable(leads.length ? leads : rows, {}));
      if (uploads.length) target.appendChild(uploadList(uploads));
    }, function () {
      L.clear(target);
      target.appendChild(L.el('p', 'trp-sc-note is-bad', P.messages.unavailable));
    });
  }

  /* =====================================================================
   * 5. The Slack link, which is a config value and is hidden while empty.
   * ===================================================================== */

  function showSlack(data) {
    var row = document.querySelector('[data-sc-slack]');
    var link = document.querySelector('[data-sc-slack-link]');
    if (!row || !link) return;

    var url = L.safeUrl(L.str(data && data.super_connector_slack_url));
    if (!url) { row.hidden = true; return; }

    link.href = url.href;
    link.textContent = 'Join #super-connector-club on Slack';
    row.hidden = false;
  }

  /* =====================================================================
   * 6. The two audiences.
   *
   * The Deal Hub is open to every signed-in member. What differs is one
   * thing: an allowlisted Super Connector gets Your details, the upload,
   * Add one person and My leads; everybody else gets the join note where
   * those would be. The five steps, the three prompts and the Links list
   * are the same for both.
   *
   * THIS IS NOT THE LOCK. member.super_connector is the server's own
   * answer, read straight off the payload, and every upload route asks
   * Postgres again and is refused there for anyone not on the allowlist.
   * This is what a member sees, not what they are allowed to do.
   * ===================================================================== */

  function showForAudience(data) {
    var member = (data && data.member) || {};
    var connector = member.super_connector === true;
    var i;

    var mine = document.querySelectorAll('[data-sc-connector-only]');
    for (i = 0; i < mine.length; i++) mine[i].hidden = !connector;

    var locked = document.querySelectorAll('[data-sc-locked]');
    for (i = 0; i < locked.length; i++) locked[i].hidden = connector;

    return connector;
  }

  /* ---- mount ------------------------------------------------------------ */

  var started = false;

  function start(data) {
    var connector = showForAudience(data);
    prefillDetails(data);
    showSlack(data);
    // Nothing to wire and nothing to fetch for a member who has no upload on
    // the page. My leads in particular: asking for rows they cannot have is a
    // round trip that can only come back 403.
    //
    // started is set only once the wiring actually happens, so a page drawn
    // first from a stale cache that predates the allowlist still wires when
    // the live payload arrives and says Super Connector.
    if (started || !connector) return;
    started = true;
    wireFileInput();
    wireSingleAdd();
    loadMyRows();
  }

  // The payload may already be here: portal-access.js fires its event
  // before this script's listener is registered when the fetch is quick.
  document.addEventListener('trportal:data', function (event) { start(event.detail); });
  if (window.TR_PORTAL_DATA) start(window.TR_PORTAL_DATA);

  // Exported for the tests, and for nothing else. The three places this
  // rule is written -- here, the Worker and the migration -- are checked
  // against one case table in scripts/tests/super-connector.test.mjs.
  window.TRDealHub = {
    normalizeLinkedIn: normalizeLinkedIn,
    parseCsv: parseCsv,
    mapRows: mapRows,
    columns: COLUMNS
  };

})(window, document);
