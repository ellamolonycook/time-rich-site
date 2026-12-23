/* Speaker & Mentor Nominations — superhumanfounders.com/nominate/
 *
 * The screen engine, progress bar, Back/Continue behaviour and thank-you
 * handoff are the fellowship form's (wip/fellowship-3-per-screen, e0e8ad5),
 * copied rather than shared because the two pages live on different sites.
 *
 * Three things here are new:
 *
 *   1. The form forks on Q1. "Myself" skips screen 2; "Someone else" skips
 *      screens 8 and 9 and rewrites screens 3 to 7 into "they" wording. The
 *      fork lives in one place -- active() -- so the progress bar, Back,
 *      validation and the submit check all agree about which screens exist.
 *
 *   2. Answers are saved to localStorage as they are typed, not on Continue,
 *      and survive a reload. They are cleared only after a 2xx from the
 *      Worker, so a failed submit never costs anybody their answers.
 *
 *   3. Nothing the page decides about the fork is trusted by the Worker: the
 *      payload carries the Q1 answer and the Worker recomputes which fields
 *      were required from it.
 */
(function () {
  'use strict';

  var FORM_ENDPOINT = 'https://time-rich-forms.timerich.workers.dev/nominations';
  var SUBMIT_ERROR = 'Something went wrong. Please try again, or email emc@timerich.ai.';
  var STORE_KEY = 'sfNominate';
  var THANKS_KEY = 'sfNominateThanks';
  // Relative, not /nominate/thanks/: the page has to work both live at
  // superhumanfounders.com/nominate/ and on a preview that serves the repo
  // under a prefix. Every asset on the page is addressed the same way.
  var THANKS_URL = 'thanks/';
  var MIN_TEXT = 15;

  // Mirrors the Worker's caps, so a value is never sent that the Worker will
  // only cut down. The Worker caps again regardless: this is a courtesy, not
  // a guarantee.
  var MAX_SHORT = 300;
  var MAX_LONG = 2000;
  var MAX_URL = 500;

  var form = document.getElementById('nomForm');
  if (!form) return;

  var progress = document.getElementById('progress');
  var bar = document.getElementById('bar');
  var barFill = document.getElementById('barFill');
  var progLbl = document.getElementById('progressLabel');

  var allScreens = Array.prototype.slice.call(form.querySelectorAll('section.screen'));
  var answers = {};
  var idx = 0;
  var submitting = false;
  var resumeTo = 0;

  /* ---- the fork -------------------------------------------------------
   * One function decides which screens and which blocks are in play. Every
   * other part of the page asks it rather than testing Q1 itself. */
  function path() {
    return answers.nominating === 'Someone else' ? 'peer' : 'self';
  }
  function onPath(el) {
    var p = el.getAttribute('data-path');
    return !p || p === path();
  }
  function active() {
    return allScreens.filter(onPath);
  }
  function screenAt(i) {
    var list = active();
    return list[Math.max(0, Math.min(i, list.length - 1))];
  }
  function indexOfScreen(el) {
    return active().indexOf(el);
  }

  /* ---- blocks ---------------------------------------------------------- */
  function blocksOf(el) {
    return Array.prototype.slice.call(el.querySelectorAll('.q-block')).filter(onPath);
  }
  function keyOf(block) { return block.getAttribute('data-key') || ''; }
  function isSelect(block) { return block.hasAttribute('data-select'); }
  function isMulti(block) { return block.hasAttribute('data-multi'); }
  function otherOf(block) { return block.getAttribute('data-other') || ''; }
  function otherInput(block) { return block.querySelector('.q-other input'); }
  function inputOf(block) {
    return block.querySelector('.q-field:not(.q-other) input, .q-field:not(.q-other) textarea');
  }
  function isAnswered(v) { return Array.isArray(v) ? v.length > 0 : !!v; }
  function asList(v) { return Array.isArray(v) ? v : (v ? [v] : []); }
  function fieldsOf(el) {
    return Array.prototype.slice.call(el.querySelectorAll('.q-block input:not([type=hidden]), .q-block textarea'))
      .filter(function (f) {
        var block = f.closest('.q-block');
        if (!block || !onPath(block)) return false;
        var other = f.closest('.q-other');
        return !other || !other.hidden;
      });
  }

  /* Required-ness is a property of the block and the path, never of the
   * browser: data-optional is never required, data-req="self" is required
   * only when nominating yourself, everything else is always required. */
  function isRequired(block) {
    if (block.hasAttribute('data-optional')) return false;
    var req = block.getAttribute('data-req');
    if (!req) return true;
    return req === path();
  }

  /* ---- store ----------------------------------------------------------
   * localStorage, written on every keystroke and every option tap, so a
   * reload or a closed tab costs nothing. Cleared only by a successful
   * submit. */
  function hasProgress() {
    for (var k in answers) {
      if (Object.prototype.hasOwnProperty.call(answers, k) && isAnswered(answers[k])) return true;
    }
    return false;
  }
  function save() {
    try {
      if (!hasProgress()) { localStorage.removeItem(STORE_KEY); return; }
      var el = screenAt(idx);
      localStorage.setItem(STORE_KEY, JSON.stringify({ answers: answers, screen: el ? el.id : '' }));
    } catch (e) { /* private mode, a full quota: the form still works */ }
  }
  function load() {
    try {
      var raw = localStorage.getItem(STORE_KEY);
      if (!raw) return null;
      var d = JSON.parse(raw);
      return (d && typeof d === 'object') ? d : null;
    } catch (e) { return null; }
  }
  function clearStore() {
    try { localStorage.removeItem(STORE_KEY); } catch (e) {}
  }

  /* ---- wording --------------------------------------------------------
   * Every node carrying data-peer holds the "they" wording for its own text.
   * The markup ships the "you" wording, so the page reads correctly before
   * any of this runs. */
  var WORDING = Array.prototype.slice.call(form.querySelectorAll('[data-peer]')).map(function (node) {
    return { node: node, self: node.innerHTML, peer: node.getAttribute('data-peer') };
  });
  function paintWording() {
    var peer = path() === 'peer';
    WORDING.forEach(function (w) {
      w.node.innerHTML = peer ? w.peer : w.self;
    });
  }

  /* ---- progress -------------------------------------------------------- */
  function steps() {
    return active().filter(function (s) { return s.hasAttribute('data-step'); });
  }
  function paintProgress() {
    var el = screenAt(idx);
    if (!el || !el.hasAttribute('data-step')) { progress.hidden = true; return; }
    var list = steps();
    var at = list.indexOf(el) + 1;
    var total = list.length;
    progress.hidden = false;
    progLbl.textContent = at + ' of ' + total;
    barFill.style.transform = 'scaleX(' + (at / total) + ')';
    bar.setAttribute('aria-valuemin', '1');
    bar.setAttribute('aria-valuemax', String(total));
    bar.setAttribute('aria-valuenow', String(at));
    // The eyebrow says the same thing, for anyone who never looks up at the bar.
    var label = el.querySelector('[data-step-label]');
    if (label) label.textContent = 'Step ' + at + ' of ' + total;
  }

  /* ---- errors ---------------------------------------------------------- */
  function setError(block, msg) {
    var slot = block.querySelector('.q-error');
    if (slot) slot.textContent = msg || '';
    var input = inputOf(block);
    if (input) {
      if (msg) input.setAttribute('aria-invalid', 'true');
      else input.removeAttribute('aria-invalid');
    }
  }
  function clearErrors(el) {
    blocksOf(el).forEach(function (block) { setError(block, ''); });
  }

  /* ---- screen transition (the fellowship form's) ----------------------- */
  var TIMING = (function () {
    var cs = getComputedStyle(document.documentElement);
    var ms = function (name, fallback) {
      var v = parseFloat(cs.getPropertyValue(name));
      return isNaN(v) ? fallback : v;
    };
    return {
      exit: ms('--q-exit', 240),
      enter: ms('--q-enter', 380),
      offset: ms('--q-offset', 60),
      stagger: ms('--q-stagger', 45)
    };
  })();

  allScreens.forEach(function (s) {
    Array.prototype.forEach.call(s.children, function (child, n) {
      child.style.setProperty('--i', String(n));
    });
  });

  function arrivalMs(el) {
    return TIMING.offset + Math.max(0, el.children.length - 1) * TIMING.stagger + TIMING.enter;
  }
  function partArrivalMs(el, node) {
    var host = node;
    while (host && host.parentNode !== el) host = host.parentNode;
    var n = host ? Array.prototype.indexOf.call(el.children, host) : 0;
    return TIMING.offset + Math.max(0, n) * TIMING.stagger + TIMING.enter;
  }

  var reduceMotion = (function () {
    try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; }
    catch (e) { return false; }
  })();

  var leaving = null, arriving = null, endTimer = null, focusTimer = null, rafHandle = 0;

  function nextTwoFrames(fn) {
    if (rafHandle) cancelAnimationFrame(rafHandle);
    rafHandle = requestAnimationFrame(function () {
      rafHandle = requestAnimationFrame(function () { rafHandle = 0; fn(); });
    });
  }

  function finishTransition() {
    if (endTimer) { clearTimeout(endTimer); endTimer = null; }
    if (focusTimer) { clearTimeout(focusTimer); focusTimer = null; }
    if (rafHandle) { cancelAnimationFrame(rafHandle); rafHandle = 0; }
    if (arriving) {
      arriving.classList.remove('q-in-run', 'q-in-below', 'q-in-above', 'q-will');
      arriving = null;
    }
    if (leaving) {
      leaving.hidden = true;
      leaving.classList.remove('is-leaving', 'q-exit', 'q-will', 'q-below', 'q-above');
      leaving.removeAttribute('aria-hidden');
      leaving = null;
    }
    form.classList.remove('q-busy');
  }

  function focusTargetOf(el) { return el.querySelector('.q-title, h1'); }
  function focusScreen(el) {
    var target = focusTargetOf(el);
    if (!target) return;
    try { target.focus({ preventScroll: true }); } catch (e) { target.focus(); }
  }

  function show(i, opts) {
    opts = opts || {};
    var prev = screenAt(idx);
    var list = active();
    idx = Math.max(0, Math.min(i, list.length - 1));
    var el = list[idx];
    var scrolled = window.pageYOffset || document.documentElement.scrollTop || 0;

    finishTransition();
    paintWording();
    clearErrors(el);
    paintOthers(el);

    var swapping = prev !== el && prev && !prev.hidden && !reduceMotion && !opts.entrance;
    // Screen-to-screen moves animate; the first paint does not. The intro is a
    // long screen, and staggering its dozen blocks in would hold the Start
    // button back by about a second on a page somebody just opened.
    var entering = !reduceMotion && swapping;
    var forward = list.indexOf(el) >= list.indexOf(prev);
    var outEnd = forward ? 'q-above' : 'q-below';
    var inStart = forward ? 'q-in-below' : 'q-in-above';

    if (scrolled > 8) window.scrollTo(0, 0);

    allScreens.forEach(function (s) { if (s !== el && !(swapping && s === prev)) s.hidden = true; });
    if (swapping) {
      prev.classList.add('is-leaving', 'q-will');
      prev.setAttribute('aria-hidden', 'true');
      leaving = prev;
    }
    if (entering) {
      form.classList.add('q-busy');
      el.classList.add(inStart);
      arriving = el;
    }
    el.hidden = false;

    paintProgress();

    if (entering) {
      nextTwoFrames(function () {
        if (arriving !== el) return;
        if (leaving === prev && swapping) {
          prev.classList.add('q-exit');
          prev.classList.add(outEnd);
        }
        el.classList.add('q-in-run');
        el.classList.remove(inStart);
      });
      if (!opts.entrance) {
        focusTimer = setTimeout(function () {
          focusTimer = null;
          if (screenAt(idx) === el) focusScreen(el);
        }, partArrivalMs(el, focusTargetOf(el)) + 40);
      }
      endTimer = setTimeout(function () {
        endTimer = null;
        finishTransition();
      }, arrivalMs(el) + 80);
    } else if (!opts.entrance) {
      focusScreen(el);
    }

    if (!opts.noHistory) pushState();
    save();
  }

  /* ---- history --------------------------------------------------------- */
  function hashFor(i) {
    var el = screenAt(i);
    if (!el || el.id === 's-intro') return '';
    return '#' + el.id.replace(/^s-/, 'q');
  }
  var pushed = 0;
  function pushState() {
    var url = location.pathname + location.search + hashFor(idx);
    try { history.pushState({ sfNominate: screenAt(idx).id }, '', url); pushed++; } catch (e) {}
  }
  function stripHash() {
    try { history.replaceState({ sfNominate: 's-intro' }, '', location.pathname + location.search); } catch (e) {}
  }
  window.addEventListener('popstate', function (e) {
    pushed = Math.max(0, pushed - 1);
    var id = (e.state && typeof e.state.sfNominate === 'string') ? e.state.sfNominate : 's-intro';
    var el = document.getElementById(id);
    var at = el ? indexOfScreen(el) : 0;
    show(at < 0 ? 0 : at, { noHistory: true });
  });

  /* ---- reading and writing a block ------------------------------------- */
  function readBlock(block) {
    if (isSelect(block)) {
      var on = Array.prototype.slice.call(block.querySelectorAll('.opt[aria-pressed="true"]'))
        .map(function (b) { return b.getAttribute('data-value'); });
      if (isMulti(block)) return on;
      return on.length ? on[0] : '';
    }
    var input = inputOf(block);
    return input ? input.value.trim() : '';
  }
  function writeBlock(block, value) {
    if (isSelect(block)) {
      var want = isMulti(block) ? asList(value) : null;
      Array.prototype.forEach.call(block.querySelectorAll('.opt'), function (b) {
        var v = b.getAttribute('data-value');
        var on = want ? want.indexOf(v) > -1 : v === value;
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
      return;
    }
    var input = inputOf(block);
    if (input) input.value = value || '';
  }

  /* An "Other" option reveals a short text field, and hides it again when it
   * is turned off. The text is stored under <key>_other. */
  function otherOn(block) {
    var other = otherOf(block);
    if (!other) return false;
    return asList(readBlock(block)).indexOf(other) > -1;
  }
  function paintOther(block) {
    var wrap = block.querySelector('.q-other');
    if (!wrap) return;
    var on = otherOn(block);
    wrap.hidden = !on;
    if (!on) {
      var input = otherInput(block);
      if (input) input.value = '';
      delete answers[keyOf(block) + '_other'];
    }
  }
  function paintOthers(el) {
    blocksOf(el).forEach(paintOther);
  }

  /* ---- validation ------------------------------------------------------ */
  function normaliseUrl(v) {
    v = String(v || '').trim();
    if (!v) return '';
    if (!/^https?:\/\//i.test(v)) v = 'https://' + v.replace(/^\/+/, '');
    return v;
  }
  function looksLikeUrl(v) {
    var url = normaliseUrl(v);
    try {
      var parsed = new URL(url);
      return /^[^\s.]+(\.[^\s.]+)+$/.test(parsed.hostname);
    } catch (e) { return false; }
  }
  function isEmail(v) {
    return /^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(String(v || '').trim());
  }

  var PICK_ONE = 'Pick one.';
  var URL_FIELDS = {
    nominator_linkedin: 'Paste the link to your profile (linkedin.com/in/…).',
    nominee_linkedin: 'Paste the link to their profile (linkedin.com/in/…).',
    nominee_website: 'That doesn’t look like a link — check it over?',
    loom: 'Paste the Loom link (loom.com/share/…).',
    public_link: 'That doesn’t look like a link — check it over?'
  };
  var MISSING = {
    nominating: PICK_ONE,
    nominator_name: 'Please add your name.',
    nominator_email: 'Please add your email.',
    know_them: PICK_ONE,
    taught_you: 'Tell us what they taught you.',
    tell_them: PICK_ONE,
    nominee_name: 'Please add their full name.',
    nominee_email: 'Please add your email.',
    nominee_linkedin: 'Paste the LinkedIn profile URL.',
    based_in: 'City and country, please.',
    lane: PICK_ONE,
    audience_type: PICK_ONE,
    format: PICK_ONE,
    session_outcome: 'Finish the sentence — what will founders have made?',
    result: 'One number and what it counts.',
    platform: PICK_ONE,
    audience_band: PICK_ONE,
    loom: 'Paste a Loom link, 5 to 10 minutes.',
    commitments: 'Tick each one — all five are part of the nomination.',
    timing: 'Pick at least one.',
    heard_from: PICK_ONE,
    share_ok: PICK_ONE
  };
  var LONG_TEXT = { taught_you: 1, session_outcome: 1 };

  function validateBlock(block) {
    var key = keyOf(block);
    var raw = readBlock(block);
    var required = isRequired(block);
    var filled = isAnswered(raw);

    if (required && !filled) {
      return MISSING[key] || (isSelect(block) ? PICK_ONE : 'This one is needed.');
    }
    if (required && block.hasAttribute('data-require-all')) {
      var need = block.querySelectorAll('.opt').length;
      if (asList(raw).length < need) return MISSING[key] || 'All of them need ticking.';
    }
    if (filled && otherOf(block) && otherOn(block)) {
      var other = otherInput(block);
      if (other && !other.value.trim()) return 'Tell us which, in a few words.';
    }
    if (filled && Object.prototype.hasOwnProperty.call(URL_FIELDS, key) && !looksLikeUrl(raw)) {
      return URL_FIELDS[key];
    }
    if (filled && (key === 'nominator_email' || key === 'nominee_email') && !isEmail(raw)) {
      return 'That email doesn’t look right — check it over?';
    }
    if (required && LONG_TEXT[key] && String(raw).length < MIN_TEXT) {
      return 'A little more — at least a sentence.';
    }
    return '';
  }

  function blockComplete(block) {
    if (!isRequired(block)) return true;
    var v = answers[keyOf(block)];
    if (block.hasAttribute('data-require-all')) {
      return asList(v).length >= block.querySelectorAll('.opt').length;
    }
    return isAnswered(v);
  }
  function screenComplete(el) {
    return blocksOf(el).every(blockComplete);
  }
  function firstIncompleteIndex() {
    var list = active();
    for (var i = 1; i < list.length; i++) {
      if (!screenComplete(list[i])) return i;
    }
    return list.length - 1;
  }

  /* ---- committing ------------------------------------------------------ */
  function commitBlock(block) {
    var key = keyOf(block);
    if (!key) return;
    answers[key] = readBlock(block);
    var other = otherInput(block);
    if (other && otherOn(block)) answers[key + '_other'] = other.value.trim();
  }
  function commitScreen(el) {
    blocksOf(el).forEach(commitBlock);
    save();
  }

  function advance() {
    var el = screenAt(idx);
    var blocks = blocksOf(el);
    var firstBad = null;
    blocks.forEach(function (block) {
      var msg = validateBlock(block);
      setError(block, msg);
      if (msg && !firstBad) firstBad = block;
    });
    if (firstBad) {
      var target = inputOf(firstBad) || firstBad.querySelector('.opt') || firstBad.querySelector('.q-label');
      if (target) { try { target.focus(); } catch (e) {} }
      return;
    }
    commitScreen(el);
    show(idx + 1);
  }

  function goBack() {
    commitScreen(screenAt(idx));
    if (pushed > 0) { history.back(); return; }
    show(idx - 1, { noHistory: true });
    try { history.replaceState({ sfNominate: screenAt(idx).id }, '', location.pathname + location.search + hashFor(idx)); } catch (e) {}
  }

  /* ---- events ---------------------------------------------------------- */
  var startBtn = document.getElementById('startBtn');
  if (startBtn) {
    startBtn.addEventListener('click', function () {
      show(idx === 0 ? (resumeTo || 1) : idx);
    });
  }

  form.addEventListener('click', function (e) {
    var next = e.target.closest('[data-next]');
    if (next) { e.preventDefault(); advance(); return; }
    var back = e.target.closest('[data-back]');
    if (back) { e.preventDefault(); goBack(); return; }

    var opt = e.target.closest('.opt');
    if (!opt) return;
    e.preventDefault();
    var block = opt.closest('.q-block');
    if (!block) return;

    if (isMulti(block)) {
      // A single-option group (the LinkedIn label, the Substack opt-in) is a
      // checkbox: tapping it again turns it off.
      opt.setAttribute('aria-pressed', opt.getAttribute('aria-pressed') === 'true' ? 'false' : 'true');
    } else {
      Array.prototype.forEach.call(block.querySelectorAll('.opt'), function (b) {
        b.setAttribute('aria-pressed', b === opt ? 'true' : 'false');
      });
    }
    setError(block, '');
    commitBlock(block);
    paintOther(block);
    // Q1 changes which screens exist, so the bar and the wording are repainted
    // the moment it is answered rather than on Continue.
    if (keyOf(block) === 'nominating') { paintWording(); paintProgress(); }
    save();
  });

  // Typing is saved as it happens, which is the whole point of the store.
  form.addEventListener('input', function (e) {
    var field = e.target;
    if (!field || !field.closest) return;
    var block = field.closest('.q-block');
    if (!block) return;
    var key = keyOf(block);
    if (!key) return;
    if (field.closest('.q-other')) answers[key + '_other'] = field.value.trim();
    else answers[key] = field.value.trim();
    save();
  });

  // Enter walks down the fields on the screen and continues from the last one.
  form.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter') return;
    var t = e.target;
    if (t.tagName === 'TEXTAREA') {
      if (e.metaKey || e.ctrlKey) { e.preventDefault(); advance(); }
      return;
    }
    if (t.tagName === 'INPUT' && t.type !== 'hidden') {
      e.preventDefault();
      var fields = fieldsOf(screenAt(idx));
      var at = fields.indexOf(t);
      if (at > -1 && at < fields.length - 1) { fields[at + 1].focus(); return; }
      advance();
    }
  });

  // Number keys pick an option, scoped to the group focus is actually in.
  document.addEventListener('keydown', function (e) {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    var activeEl = document.activeElement;
    var tag = (activeEl && activeEl.tagName) || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    var block = activeEl && activeEl.closest ? activeEl.closest('.q-block') : null;
    if (!block || !isSelect(block) || !screenAt(idx).contains(block)) return;
    var n = parseInt(e.key, 10);
    var opts = block.querySelectorAll('.opt');
    if (n >= 1 && n <= opts.length) { e.preventDefault(); opts[n - 1].click(); }
  });

  /* ---- submit ---------------------------------------------------------- */
  function text(key, max) {
    var v = answers[key];
    if (Array.isArray(v)) v = v.join(', ');
    return String(v == null ? '' : v).trim().slice(0, max);
  }
  function url(key) {
    var v = text(key, MAX_URL);
    return v ? normaliseUrl(v).slice(0, MAX_URL) : '';
  }
  function list(key) {
    return asList(answers[key]).map(function (v) { return String(v).slice(0, MAX_SHORT); });
  }

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    if (submitting) return;

    var list2 = active();
    var firstBad = -1;
    for (var i = 1; i < list2.length; i++) {
      if (!screenComplete(list2[i])) { firstBad = i; break; }
    }
    if (firstBad > -1) {
      document.getElementById('e-submit').textContent = 'One question still needs an answer — taking you back to it.';
      setTimeout(function () { show(firstBad); }, 600);
      return;
    }

    var payload = {
      form_version: 'sf-nominations-v1',
      nominating: text('nominating', MAX_SHORT),

      nominator_name: text('nominator_name', MAX_SHORT),
      nominator_email: text('nominator_email', 200),
      nominator_linkedin: url('nominator_linkedin'),
      know_them: text('know_them', MAX_SHORT),
      know_them_other: text('know_them_other', MAX_SHORT),
      taught_you: text('taught_you', MAX_LONG),
      tell_them: text('tell_them', MAX_SHORT),

      nominee_name: text('nominee_name', MAX_SHORT),
      nominee_email: text('nominee_email', 200),
      nominee_linkedin: url('nominee_linkedin'),
      nominee_website: url('nominee_website'),
      based_in: text('based_in', MAX_SHORT),

      lane: text('lane', MAX_SHORT),
      lane_other: text('lane_other', MAX_SHORT),
      audience_type: text('audience_type', MAX_SHORT),
      format: text('format', MAX_SHORT),

      session_outcome: text('session_outcome', MAX_LONG),
      result: text('result', MAX_SHORT),

      platform: text('platform', MAX_SHORT),
      platform_other: text('platform_other', MAX_SHORT),
      audience_band: text('audience_band', MAX_SHORT),
      community: text('community', MAX_SHORT),

      loom: url('loom'),
      public_link: url('public_link'),
      commitments: list('commitments'),
      linkedin_label: list('linkedin_label').length > 0,

      timing: list('timing'),
      partner_interest: list('partner_interest'),
      heard_from: text('heard_from', MAX_SHORT),
      heard_from_other: text('heard_from_other', MAX_SHORT),
      share_ok: text('share_ok', MAX_SHORT),
      substack_optin: list('substack_optin').length > 0,

      _gotcha: document.getElementById('f-gotcha').value
    };

    var btn = document.getElementById('submitBtn');
    var idleLabel = btn.textContent;
    submitting = true;
    btn.disabled = true;
    btn.textContent = 'Sending…';
    document.getElementById('e-submit').textContent = '';

    function failed() {
      submitting = false;
      btn.disabled = false;
      btn.textContent = idleLabel;
      document.getElementById('e-submit').textContent = SUBMIT_ERROR;
    }

    // Only a 2xx clears the store and leaves the page. Anything else keeps
    // every answer exactly where it is.
    function saved() {
      try {
        localStorage.setItem(THANKS_KEY, JSON.stringify({
          nominating: payload.nominating,
          nominee: payload.nominee_name
        }));
      } catch (err) {}
      answers = {};
      clearStore();
      stripHash();
      window.location.replace(THANKS_URL);
    }

    fetch(FORM_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }).then(function (res) {
      if (res && res.ok) saved();
      else failed();
    }).catch(failed);
  });

  /* ---- in-app browsers -------------------------------------------------- */
  function isInAppBrowser() {
    var ua = navigator.userAgent || '';
    return /Instagram|FBAN|FBAV|FB_IAB|Messenger|Line\/|TikTok|Musical_ly|Snapchat|Pinterest|Twitter|LinkedInApp/i.test(ua);
  }

  /* ---- boot ------------------------------------------------------------- */
  var stored = load();
  if (stored) {
    answers = stored.answers || {};
    allScreens.forEach(function (el) {
      Array.prototype.slice.call(el.querySelectorAll('.q-block')).forEach(function (block) {
        var key = keyOf(block);
        if (key && isAnswered(answers[key])) writeBlock(block, answers[key]);
        var other = otherInput(block);
        if (other && isAnswered(answers[key + '_other'])) other.value = answers[key + '_other'];
      });
    });
  }
  paintWording();
  allScreens.forEach(paintOthers);

  var hint = document.getElementById('inappHint');
  if (hint && isInAppBrowser()) hint.hidden = false;

  var fromHash = location.hash ? document.getElementById(location.hash.replace(/^#q/, 's-')) : null;
  var startAt = 0;
  if (hasProgress()) {
    var requested = 0;
    if (fromHash && indexOfScreen(fromHash) > 0) requested = indexOfScreen(fromHash);
    else if (stored && stored.screen) {
      var el = document.getElementById(stored.screen);
      if (el && indexOfScreen(el) > 0) requested = indexOfScreen(el);
    }
    startAt = Math.min(requested, firstIncompleteIndex());
  }
  if (startAt === 0) stripHash();
  resumeTo = hasProgress() ? firstIncompleteIndex() : 0;

  var resumeNote = document.getElementById('resumeNote');
  if (resumeNote && startAt === 0 && hasProgress()) resumeNote.hidden = false;

  idx = 0;
  show(startAt, { noHistory: true, entrance: true });
  try { history.replaceState({ sfNominate: screenAt(idx).id }, '', location.pathname + location.search + hashFor(idx)); } catch (e) {}
})();
