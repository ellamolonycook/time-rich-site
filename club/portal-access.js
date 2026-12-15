/* =====================================================================
 * Time Rich accelerator portal - email access and content rendering.
 *
 * No dependencies, no build step. Plain fetch and vanilla DOM.
 *
 * Needs portal-config.js loaded first, and portal-content.css for the
 * "trp-" classes it produces.
 *
 * Public API (window.TRPortal)
 *   signIn(code)              -> Promise<{ok:true, data} | {ok:false, reason}>
 *   load()                    -> same, using the stored code
 *   signOut()                 -> void, forgets the stored code
 *   hasCode()                 -> boolean
 *   renderWeeks(el, data)     -> fills el with the week cards
 *   renderSessions(el, data)  -> fills el with the session rows
 *
 * reason is "bad_code" (the code was rejected) or "unavailable"
 * (no config, network failure, or a non-200 from the API).
 *
 * Auto-mount
 *   On DOMContentLoaded the script wires up any of these it finds:
 *     [data-portal-login]    a form; its input value is passed to signIn
 *     [data-portal-signout]  a button; signs out and reloads
 *     [data-portal-name]     gets the member's first name
 *     [data-portal-members-link]  hidden "Members" nav link; shown when
 *                            POST /portal-directory answers 200
 *     [data-portal-weeks]    gets the week cards
 *     [data-portal-sessions] gets the session rows
 *   If any of name/weeks/sessions are present it calls load() to fill them.
 *   With no valid session it shows [data-portal-login] if the page has
 *   one, and otherwise sends the browser to the sign-in page.
 *
 * Gating
 *   The script keeps a state on <html>: data-tr-portal="loading" | "in" | "out".
 *   portal-content.css turns that into .trp-when-in / .trp-when-out /
 *   .trp-when-loading, so a page can hide member content until a code
 *   has actually loaded without needing any page-specific JavaScript.
 *
 * Safety notes
 *   - The email is sent in a POST body only, once, to sign in. What the
 *     browser keeps afterwards is the session token, not the address.
 *     Neither is ever put in a URL or written to the console.
 *   - Nothing from the API is ever passed to innerHTML. Text goes in with
 *     textContent; elements are built with createElement.
 *   - An embed URL is never taken from the API as-is. The host is matched
 *     against a short allow-list, the id is checked against a strict
 *     pattern, and the src is rebuilt from that id. Anything else falls
 *     back to a plain link.
 *   - Every link URL must parse as absolute and be https:.
 * ===================================================================== */
(function (window, document) {
  'use strict';

  /* The session token, and when it stops being any use. Both are kept
     because a browser that has been shut for a month should ask for the
     email again rather than send a token the server will refuse. */
  var STORAGE_KEY = 'tr_portal_session';
  var LEGACY_KEY  = 'tr_portal_code';          // the old passcode, cleared on sight
  var STATE_ATTR  = 'data-tr-portal';

  var MSG = {
    bad_code:    "We couldn't find that email. Use the email you joined with, or contact emc@timerichclub.com.",
    rate_limited: "Too many attempts. Try again in a few minutes.",
    unavailable: "The portal is unavailable right now. Please try again in a few minutes."
  };

  /* ---- state on <html>, so CSS can gate the page ------------------- */

  function setState(value) {
    try {
      if (document.documentElement) {
        document.documentElement.setAttribute(STATE_ATTR, value);
      }
    } catch (e) { /* non-fatal */ }
  }

  setState('loading');

  /* ---- storage: every call wrapped, private mode must not throw ---- */

  function readSession() {
    try {
      var raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      var saved = JSON.parse(raw);
      if (!saved || typeof saved.token !== 'string' || !saved.token) return null;
      // An expiry that has passed is the same as no session at all.
      if (saved.expires_at && new Date(saved.expires_at).getTime() <= Date.now()) return null;
      return saved;
    } catch (e) { return null; }
  }

  function readCode() {
    var saved = readSession();
    return saved ? saved.token : null;
  }

  function writeSession(token, expiresAt) {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify({
        token: token,
        expires_at: expiresAt || null
      }));
    } catch (e) { /* the session still works, it just will not persist */ }
  }

  function clearCode() {
    try { window.localStorage.removeItem(STORAGE_KEY); }
    catch (e) { /* non-fatal */ }
    // A passcode left over from the old sign-in is no longer used for
    // anything, so it should not sit in storage either.
    try { window.localStorage.removeItem(LEGACY_KEY); }
    catch (e) { /* non-fatal */ }
  }

  function hasCode() {
    return !!readCode();
  }

  /* ---- the payload cache -------------------------------------------------

     Every portal page fetched the whole payload again on load, so moving from
     the dashboard to Resources meant a loading state and then a page that
     grew under the reader, for data that had not changed in the two seconds
     since the last page asked for it.

     The answer is kept in sessionStorage: this tab, this browsing session,
     gone when the tab closes. It is never localStorage, because this is a
     member's own name, their progress and their session links, and a shared
     laptop should not keep them on disk.

     It is stamped with the session token it was fetched for, and a cache
     whose stamp does not match the token in hand is discarded unread, so one
     member can never be shown another's data after a sign-out and a sign-in
     on the same machine. Signing out clears it outright as well; the stamp is
     the belt to that pair of braces.

     TTL is deliberately short. The cache is there to carry a member across a
     click, not to let the page go stale: whatever it draws, a live fetch is
     already on its way and will redraw from the answer. */

  var PAYLOAD_CACHE_KEY = 'tr_portal_payload';
  var PAYLOAD_TTL_MS = 10 * 60 * 1000;

  function readPayloadCache() {
    var token = readCode();
    if (!token) return null;
    try {
      var raw = window.sessionStorage.getItem(PAYLOAD_CACHE_KEY);
      if (!raw) return null;
      var saved = JSON.parse(raw);
      if (!saved || saved.token !== token) return null;
      if (!saved.at || Date.now() - saved.at > PAYLOAD_TTL_MS) return null;
      if (!saved.data || saved.data.ok !== true) return null;
      return saved.data;
    } catch (e) { return null; }
  }

  function writePayloadCache(data) {
    var token = readCode();
    if (!token || !data || data.ok !== true) return;
    try {
      window.sessionStorage.setItem(PAYLOAD_CACHE_KEY,
        JSON.stringify({ token: token, at: Date.now(), data: data }));
    } catch (e) { /* private mode, or the quota: the page still works */ }
  }

  function clearPayloadCache() {
    try { window.sessionStorage.removeItem(PAYLOAD_CACHE_KEY); }
    catch (e) { /* non-fatal */ }
  }

  /* ---- the one API call -------------------------------------------- */


  /* Both calls go to the Worker rather than straight to Supabase. The
     login one has to, because that is where the per-IP rate limit lives,
     and the session one follows it so there is a single door. */
  function portalEndpoint(name) {
    var cfg = window.TR_PORTAL_CONFIG;
    var url = cfg && typeof cfg[name] === 'string' ? cfg[name].trim() : '';
    return url || null;
  }

  function post(url, payload) {
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }).then(function (response) {
      return response.json().then(function (data) {
        return { status: response.status, data: data };
      }, function () {
        return { status: response.status, data: null };
      });
    }, function () {
      return { status: 0, data: null };
    });
  }

  /* Email in. On success the token and its expiry are kept; the address
     itself is not stored anywhere. */
  function signIn(email) {
    var trimmed = (typeof email === 'string') ? email.trim().toLowerCase() : '';
    if (!trimmed) return Promise.resolve({ ok: false, reason: 'bad_code' });

    var endpoint = portalEndpoint('loginUrl');
    if (!endpoint) return Promise.resolve({ ok: false, reason: 'unavailable' });

    return post(endpoint, { email: trimmed }).then(function (result) {
      var data = result.data;
      if (result.status === 429) return { ok: false, reason: 'rate_limited' };
      if (result.status === 404) return { ok: false, reason: 'bad_code' };
      if (result.status !== 200 || !data || data.ok !== true || !data.token) {
        return { ok: false, reason: 'unavailable' };
      }
      writeSession(data.token, data.expires_at);
      return { ok: true, data: data };
    });
  }

  function load() {
    var stored = readCode();
    if (!stored) return Promise.resolve({ ok: false, reason: 'bad_code' });

    var endpoint = portalEndpoint('sessionUrl');
    if (!endpoint) return Promise.resolve({ ok: false, reason: 'unavailable' });

    return post(endpoint, { token: stored }).then(function (result) {
      var data = result.data;
      // Only forget the session when the server actually refused it. A
      // network blip should not sign somebody out.
      if (result.status === 401) { clearCode(); clearPayloadCache(); return { ok: false, reason: 'bad_code' }; }
      if (result.status !== 200 || !data || data.ok !== true) {
        return { ok: false, reason: 'unavailable' };
      }
      writePayloadCache(data);
      return { ok: true, data: data };
    });
  }

  function signOut() {
    var token = readCode();
    var endpoint = portalEndpoint('logoutUrl');
    // Tell the server to forget the token too, so signing out on a shared
    // machine really does end the session. The browser forgets it either way.
    if (token && endpoint) { try { post(endpoint, { token: token }); } catch (e) { /* non-fatal */ } }
    clearCode();
    clearMembersLinkCache();
    clearPayloadCache();
  }

  function setProgress(target, done, crossed) {
    var token = readCode();
    var endpoint = portalEndpoint('progressUrl');
    var id = target && Number(target.id);
    var kind = target && target.kind;
    if (!token || !endpoint || !Number.isSafeInteger(id) || id <= 0 ||
        (kind !== 'item' && kind !== 'session')) return Promise.resolve(false);

    var payload = { token: token, done: Boolean(done) };
    payload[kind === 'item' ? 'item_id' : 'session_id'] = id;
    // Ticked or crossed off as not needed: both are saved to the account.
    if (kind === 'item' && typeof crossed === 'boolean') payload.crossed = crossed;
    return post(endpoint, payload).then(function (result) {
      return result.status === 200 && result.data && result.data.ok === true;
    });
  }

  function setSetup(step, done) {
    var token = readCode();
    var endpoint = portalEndpoint('progressUrl');
    if (!token || !endpoint || ['calendar', 'notion'].indexOf(step) < 0) return Promise.resolve(false);
    return post(endpoint, { token: token, setup_step: step, done: Boolean(done) }).then(function (result) {
      return result.status === 200 && result.data && result.data.ok === true;
    });
  }

  /* =====================================================================
   * WHERE A MEMBER LANDS AFTER SIGN-IN.
   *
   * THIS IS THE ONE PLACE THE LANDING RULE LIVES. Nothing else in the
   * portal decides where sign-in goes: club/signin.html asks this
   * function and sends the browser wherever it says.
   *
   * Today, as Ella has confirmed it: EVERYONE lands on the Deal Hub.
   * Every signed-in member gets that page -- a Super Connector to upload
   * to, and everybody else for the five steps, the prompts and the note
   * about joining. The accelerator is one click away in the menu for
   * anybody who has it.
   *
   * To send buyers back to the curriculum instead, return
   * ACCELERATOR_LANDING for a member whose accelerator is true. The
   * constant is kept here for exactly that, and because
   * guardAcceleratorPage needs SC_LANDING to send a connector somewhere.
   * ===================================================================== */

  var SC_LANDING = '/club/deal-hub';
  var ACCELERATOR_LANDING = '/club/curriculum';

  // data is still taken, and still passed by every caller, so putting a
  // member test back here is a change to this function and nothing else.
  function landingPath(data) {
    return SC_LANDING;
  }

  /* ---- the Deal Hub nav link, and the accelerator gate -----------------
   *
   * Both read the payload that has just arrived, so neither costs a
   * request and neither can disagree with what the server said.
   *
   * The Deal Hub link is in the menu for EVERY signed-in member, which is
   * what Ella confirmed: the page itself decides what each of them sees on
   * it. It is still marked hidden in the markup, so it appears when the
   * payload lands rather than sitting in the menu of a signed-out page.
   *
   * The gate is the other half of the rule in portal_payload: a page that
   * carries accelerator content marks itself with data-trp-accelerator on
   * <html>, and a member the server says is not in the accelerator is sent
   * to the Deal Hub instead. The payload for such a member already has no
   * weeks and no sessions in it, so this is a courtesy redirect rather
   * than the thing keeping the content back.
   */

  function revealDealHubLink(data) {
    var member = (data && data.member) || {};
    var i;

    // Everyone who is signed in. A member who is not on the Super Connector
    // allowlist still gets the page: the five steps, the three prompts and
    // the note about joining. What they do NOT get is the upload, and that
    // is decided on the page and again in Postgres, not by this link.
    var links = document.querySelectorAll('[data-portal-deal-hub-link]');
    for (i = 0; i < links.length; i++) links[i].hidden = false;

    // The lead dashboard sits beside it, for admins only. The dashboard
    // itself refuses anybody else in Postgres, so this is the signpost.
    var dash = document.querySelectorAll('[data-portal-lead-dash-link]');
    for (i = 0; i < dash.length; i++) dash[i].hidden = member.admin !== true;

    // The other side of it. A connector-only member has no accelerator
    // content in their payload at all, so Club, Accelerator and Resources in
    // the menu, and "Give feedback" in the footer, would be four links to a
    // page that sends them straight back. They come out rather than being
    // left there to be bounced off. Every separator beside a hidden footer
    // link carries the attribute too, so no dot is left stranded.
    //
    // This is tidiness, not the gate. The gate is portal_payload withholding
    // the content and guardAcceleratorPage turning those pages away.
    var accel = document.querySelectorAll('[data-portal-accelerator-link]');
    for (i = 0; i < accel.length; i++) accel[i].hidden = member.accelerator !== true;
  }

  function guardAcceleratorPage(data) {
    var root = document.documentElement;
    if (!root || !root.hasAttribute('data-trp-accelerator')) return false;
    var member = (data && data.member) || {};
    if (member.accelerator === true) return false;
    window.location.replace(SC_LANDING);
    return true;
  }

  /* The mirror of the above, for a page only a Super Connector may open:
     it marks itself with data-trp-super-connector and anyone the server
     does not name as a Super Connector or an admin is sent back.

     NO PAGE CARRIES THAT ATTRIBUTE TODAY. The Deal Hub used to, and does
     not any more: it is open to every signed-in member, and the page shows
     a member who is not on the allowlist the five steps, the prompts and
     the note about joining instead of the upload. The guard is kept
     because the next connector-only page would want it, and because its
     absence is the thing worth being explicit about. */
  function guardSuperConnectorPage(data) {
    var root = document.documentElement;
    if (!root || !root.hasAttribute('data-trp-super-connector')) return false;
    var member = (data && data.member) || {};
    if (member.super_connector === true || member.admin === true) return false;
    window.location.replace(landingPath(data));
    return true;
  }

  /* And the admin table, which is data-trp-portal-admin. Every row it
     shows comes from a Worker route Postgres refuses to answer for anyone
     who is not on the admin list, so this only saves a connector from
     looking at an empty page they were never meant to open. */
  function guardAdminPage(data) {
    var root = document.documentElement;
    if (!root || !root.hasAttribute('data-trp-portal-admin')) return false;
    var member = (data && data.member) || {};
    if (member.admin === true) return false;
    window.location.replace(landingPath(data));
    return true;
  }

  /* ---- Time Rich Members nav link ------------------------------------- */
  //
  // Every portal page carries a hidden "Members" link marked
  // [data-portal-members-link]. It is shown only when POST /portal-directory
  // answers 200 for this member: the directory is switched on, or they are
  // team. A 403 keeps it hidden. Anything else (network, Worker down) also
  // keeps it hidden but is not remembered, so the next page tries again.
  //
  // A definite answer is kept for ten minutes in localStorage, not
  // sessionStorage. The top nav is centred, so a fifth link appearing a second
  // after load pushes the other four sideways. Remembering the answer across
  // tabs and reloads means a returning member never sees that.
  //
  // The first time, when there is nothing remembered, the link keeps its box
  // while the Worker is asked. See [data-portal-members-link][data-pending] in
  // portal-content.css.

  var MEMBERS_LINK_CACHE = 'tr_members_link';
  var MEMBERS_LINK_TTL_MS = 10 * 60 * 1000;

  function readMembersLinkCache() {
    try {
      var cached = JSON.parse(window.localStorage.getItem(MEMBERS_LINK_CACHE) || 'null');
      if (cached && typeof cached.ok === 'boolean' && Date.now() - cached.at < MEMBERS_LINK_TTL_MS) return cached.ok;
    } catch (e) { /* storage off or unreadable: ask the Worker */ }
    return null;
  }

  function writeMembersLinkCache(ok) {
    try { window.localStorage.setItem(MEMBERS_LINK_CACHE, JSON.stringify({ ok: ok, at: Date.now() })); }
    catch (e) { /* storage off: just ask again next page */ }
  }

  function clearMembersLinkCache() {
    try { window.localStorage.removeItem(MEMBERS_LINK_CACHE); }
    catch (e) { /* nothing stored */ }
  }

  function revealMembersLink() {
    var links = document.querySelectorAll('[data-portal-members-link]');
    if (!links.length) return;

    var i;

    // Visible, invisible but still taking up room, or gone entirely.
    var show = function (ok) {
      for (i = 0; i < links.length; i++) {
        links[i].removeAttribute('data-pending');
        links[i].hidden = !ok;
      }
    };
    var reserve = function () {
      for (i = 0; i < links.length; i++) {
        links[i].hidden = false;
        links[i].setAttribute('data-pending', '');
      }
    };

    var cached = readMembersLinkCache();
    if (cached !== null) { show(cached); return; }

    var cfg = window.TR_PORTAL_CONFIG;
    var endpoint = (cfg && typeof cfg.directoryUrl === 'string') ? cfg.directoryUrl.trim() : '';
    var code = readCode();
    if (!endpoint || !code) return;

    reserve();

    fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: code })
    }).then(function (response) {
      if (response.status === 200 || response.status === 403) {
        writeMembersLinkCache(response.status === 200);
      }
      show(response.status === 200);
    }, function () { show(false); });
  }

  /* ---- small DOM helpers ------------------------------------------- */

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== null && text !== undefined) node.textContent = text;
    return node;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function str(value) {
    return (typeof value === 'string') ? value.trim() : '';
  }

  function num(value, fallback) {
    var n = Number(value);
    return isFinite(n) ? n : fallback;
  }

  /* ---- URLs and embeds ---------------------------------------------- */

  // Absolute https: only. Returns a URL object or null.
  function safeUrl(raw) {
    if (typeof raw !== 'string' || !raw) return null;
    var parsed;
    try { parsed = new URL(raw); } catch (e) { return null; }
    if (parsed.protocol !== 'https:') return null;
    return parsed;
  }

  var RE_LOOM  = /^[0-9a-fA-F]{32}$/;        // Loom share ids are 32 hex
  var RE_YT    = /^[A-Za-z0-9_-]{11}$/;      // YouTube ids are 11 chars
  var RE_VIMEO = /^[0-9]{6,12}$/;            // Vimeo ids are numeric
  var RE_VHASH = /^[0-9a-f]{6,20}$/;         // and an unlisted video's private hash

  // Build an embed src from an allowed host. The original URL is never
  // reused: the src is assembled from a pattern-checked id. Takes the URL
  // object the cards already hold, or a raw string from a page, which goes
  // through the same https-only check first. Anything unrecognised: null.
  function embedSrc(url) {
    if (typeof url === 'string') url = safeUrl(url);
    if (!url || !url.hostname) return null;
    var host  = url.hostname.toLowerCase().replace(/^www\./, '');
    var parts = url.pathname.split('/').filter(Boolean);
    var id;

    if (host === 'loom.com') {
      if (parts.length >= 2 && (parts[0] === 'share' || parts[0] === 'embed')) {
        id = parts[1].split('?')[0];
        if (RE_LOOM.test(id)) return 'https://www.loom.com/embed/' + id;
      }
      return null;
    }

    if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'youtube-nocookie.com') {
      id = url.searchParams.get('v');
      if (!id && parts.length >= 2 && parts[0] === 'embed') id = parts[1];
      if (id && RE_YT.test(id)) return 'https://www.youtube-nocookie.com/embed/' + id;
      return null;
    }

    if (host === 'youtu.be') {
      id = parts[0];
      if (id && RE_YT.test(id)) return 'https://www.youtube-nocookie.com/embed/' + id;
      return null;
    }

    if (host === 'vimeo.com' || host === 'player.vimeo.com') {
      id = (parts[0] === 'video') ? parts[1] : parts[0];
      /* An unlisted video needs its private hash or the embed answers with a
         privacy error. vimeo.com carries it in the path right after the id,
         player.vimeo.com in ?h=. A public link has neither and is unchanged. */
      var hash = (parts[0] === 'video') ? url.searchParams.get('h') : parts[1];
      if (id && RE_VIMEO.test(id)) {
        if (hash && RE_VHASH.test(hash)) {
          return 'https://player.vimeo.com/video/' + id + '?h=' + hash;
        }
        return 'https://player.vimeo.com/video/' + id;
      }
      return null;
    }

    return null;
  }

  function linkButton(url, label) {
    var a = el('a', 'trp-btn', label);
    a.href = url.href;                 // normalised, already checked https:
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    return a;
  }

  function videoFrame(src, title) {
    var wrap  = el('div', 'trp-video');
    var frame = document.createElement('iframe');
    frame.src = src;
    frame.title = title || 'Video';
    frame.setAttribute('loading', 'lazy');
    frame.allow = 'accelerometer; clipboard-write; encrypted-media; picture-in-picture; fullscreen';
    frame.referrerPolicy = 'strict-origin-when-cross-origin';
    frame.setAttribute('allowfullscreen', '');
    frame.setAttribute('frameborder', '0');
    wrap.appendChild(frame);
    return wrap;
  }

  /* ---- dates, in the viewer's own time zone -------------------------- */

  function toDate(value) {
    if (typeof value !== 'string' || !value) return null;
    var d = new Date(value);
    return isNaN(d.getTime()) ? null : d;
  }

  // "Monday, 26 October"
  function formatUnlockDate(value) {
    var d = toDate(value);
    if (!d) return null;
    try {
      return new Intl.DateTimeFormat(undefined, {
        weekday: 'long', day: 'numeric', month: 'long'
      }).format(d);
    } catch (e) {
      return d.toDateString();
    }
  }

  // "Mon 26 Oct, 12:00 pm EDT"
  function formatSessionDate(value) {
    var d = toDate(value);
    if (!d) return null;
    try {
      return new Intl.DateTimeFormat(undefined, {
        weekday: 'short', day: 'numeric', month: 'short',
        hour: 'numeric', minute: '2-digit', timeZoneName: 'short'
      }).format(d);
    } catch (e) {
      return d.toString();
    }
  }

  
  /* ---- items --------------------------------------------------------- */

  /* ---- gated skill downloads ---------------------------------------- */

  // A skill item's url is a file name in a private bucket, not a link. The
  // bytes come back only as a short-lived signed URL, and only after the
  // Worker has re-checked the code and the week's release date.
  function requestSkillUrl(itemId) {
    var cfg = window.TR_PORTAL_CONFIG;
    var endpoint = (cfg && typeof cfg.downloadUrl === 'string') ? cfg.downloadUrl.trim() : '';
    var code = readCode();
    if (!endpoint || !code) return Promise.resolve({ ok: false });

    return fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: code, item_id: itemId })
    }).then(function (response) {
      if (!response.ok) return { ok: false };          // 403 carries no detail
      return response.json().then(function (data) {
        var signed = safeUrl(data && data.url);
        return signed ? { ok: true, url: signed.href } : { ok: false };
      }, function () { return { ok: false }; });
    }, function () { return { ok: false }; });
  }

  function skillButton(item) {
    // The shared pill. It was a 12px-radius box at 36px tall with a shadow,
    // which is the one button on the site that did not match the rest.
    var button = el('button', 'trp-btn trp-btn-primary', 'Download skill');
    button.type = 'button';
    button.insertAdjacentHTML('afterbegin',
      '<svg class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">' +
      '<path stroke-linecap="round" stroke-linejoin="round" d="M12 4v11m0 0l-4-4m4 4l4-4M5 19h14">' +
      '</path></svg>');

    button.addEventListener('click', function (event) {
      event.preventDefault();
      if (button.disabled) return;
      var label = button.textContent;
      button.disabled = true;
      button.textContent = 'Preparing…';

      requestSkillUrl(item && item.id).then(function (result) {
        button.disabled = false;
        if (result.ok) {
          button.textContent = label;
          window.open(result.url, '_blank', 'noopener,noreferrer');
          return;
        }
        // Locked, expired or simply not available: one flat message, the
        // same one the server gives for every refusal.
        button.textContent = 'Not available';
        setTimeout(function () { button.textContent = label; }, 2500);
      });
    });

    return button;
  }

  function itemCard(item) {
    var url = safeUrl(item && item.url);
    var isLink = (item && item.kind === 'link') && url;
    var tag = isLink ? 'a' : 'div';
    var card = el(tag, 'block p-8 rounded-[1.5rem] bg-brand-offwhite border border-brand-green/10 shadow-sm card-lift group h-full relative overflow-hidden flex flex-col');
    if (isLink) card.href = url.href;

    var title = str(item && item.title) || 'Untitled';
    var body = str(item && item.body);
    
    // Eyebrow / Phase
    var eyebrow = el('div', 'text-[10px] font-mono tracking-[0.2em] uppercase text-brand-deep/80 font-bold mb-4');
    eyebrow.textContent = 'Module';
    card.appendChild(eyebrow);

    // Title
    card.appendChild(el('h3', 'text-xl font-bold text-brand-deep mb-3 group-hover:text-brand-mid transition-colors', title));

    // Video embedding
    var kind = str(item && item.kind);
    if (kind === 'video' && url) {
      var src = embedSrc(url);
      if (src) {
         var v = videoFrame(src, title);
         v.className = 'w-full aspect-video rounded-xl overflow-hidden mb-4 bg-brand-deep/5';
         card.appendChild(v);
      }
    }

    // Body
    if (body) {
       card.appendChild(el('p', 'text-sm text-brand-mid leading-relaxed mb-8 flex-1', body));
    }

    // Bottom action
    var bottom = el('div', 'flex items-center justify-between mt-auto pt-6 border-t border-brand-green/10');
    if (isLink) {
       bottom.appendChild(el('span', 'text-xs text-brand-mid font-medium', 'Open resource'));
    } else if (kind === 'video' && url && !embedSrc(url)) {
       var a = el('a', 'text-xs text-brand-mid font-medium hover:text-brand-deep', 'Watch video');
       a.href = url.href;
       a.target = '_blank';
       bottom.appendChild(a);
    } else if (kind === 'skill') {
       bottom.appendChild(el('span', 'text-xs text-brand-mid font-medium', 'Superhuman skill'));
    } else {
       bottom.appendChild(el('span', 'text-xs text-brand-mid font-medium', 'Content'));
    }

    if (kind === 'skill') {
       // The download button stands in for the chevron on a skill card.
       bottom.appendChild(skillButton(item));
    } else {
       var iconWrapper = el('div', 'w-8 h-8 rounded-full border border-brand-green/15 flex items-center justify-center group-hover:bg-brand-green group-hover:border-brand-green group-hover:text-brand-bg text-brand-deep transition-all duration-300');
       iconWrapper.innerHTML = '<svg class="w-4 h-4 transform group-hover:translate-x-0.5 transition-transform" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M9 5l7 7-7 7"></path></svg>';
       bottom.appendChild(iconWrapper);
    }

    card.appendChild(bottom);
    return card;
  }

  function sortedItems(week) {
    var items = (week && Array.isArray(week.items)) ? week.items.slice() : [];
    items.sort(function (a, b) {
      var d = num(a && a.sort, 0) - num(b && b.sort, 0);
      if (d !== 0) return d;
      return num(a && a.id, 0) - num(b && b.id, 0);
    });
    return items;
  }

  /* ---- weeks ---------------------------------------------------------- */

  function weekCard(week) {
    var card     = el('section', 'space-y-6 relative mb-16');
    var unlocked = week && week.unlocked === true;
    var title    = str(week && week.title);
    var summary  = str(week && week.summary);
    var weekNum  = num(week && week.id, 0) || 1;

    // Timeline line
    var line = el('div', 'absolute -left-8 top-0 bottom-0 w-px bg-brand-green/10 hidden lg:block');
    card.appendChild(line);

    // Header flex
    var head = el('div', 'flex items-center gap-4');
    var badge = el('div', 'w-8 h-8 rounded-full bg-brand-offwhite border border-brand-green/15 text-brand-deep flex items-center justify-center text-xs font-bold shadow-sm relative z-10 lg:-ml-[48px]');
    badge.textContent = weekNum;
    head.appendChild(badge);
    head.appendChild(el('h2', 'text-xl font-bold text-brand-deep', title || 'Untitled'));
    card.appendChild(head);

    // Summary
    if (summary) {
       card.appendChild(el('p', 'text-sm text-brand-mid max-w-2xl', summary));
    }

    if (!unlocked) {
      var lockedBox = el('div', 'p-8 rounded-[1.5rem] bg-brand-offwhite/50 border border-brand-green/10 flex items-center gap-4');
      lockedBox.innerHTML = '<div class="w-8 h-8 rounded-full bg-brand-deep/5 flex items-center justify-center"><svg class="w-4 h-4 text-brand-mid" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z"></path></svg></div>';
      var when = formatUnlockDate(week && week.release_at);
      lockedBox.appendChild(el('p', 'text-sm font-medium text-brand-mid', when ? ('Unlocks ' + when) : 'Unlocks soon'));
      card.appendChild(lockedBox);
      return card;
    }

    var items = sortedItems(week);
    if (!items.length) {
      card.appendChild(el('p', 'text-sm text-brand-mid/60 italic', 'Content coming soon.'));
      return card;
    }

    var grid = el('div', 'grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-6');
    items.forEach(function (item) { grid.appendChild(itemCard(item)); });
    card.appendChild(grid);

    return card;
  }

  function renderWeeks(target, data) {
    if (!target) return;
    clear(target);

    var weeks = (data && Array.isArray(data.weeks)) ? data.weeks.slice() : [];
    weeks.sort(function (a, b) { return num(a && a.id, 0) - num(b && b.id, 0); });

    if (!weeks.length) {
      target.appendChild(el('p', 'text-brand-mid', 'Content coming soon.'));
      return;
    }

    var container = el('div', 'space-y-16 lg:pl-12 pt-8');
    weeks.forEach(function (week) { container.appendChild(weekCard(week)); });
    target.appendChild(container);
  }

  /* ---- sessions -------------------------------------------------------- */

  function sessionRow(session, index) {
    var row = el('div', 'group flex flex-col md:flex-row items-start md:items-center justify-between p-6 lg:p-8 rounded-[1.5rem] bg-brand-offwhite border border-brand-green/10 shadow-sm transition-all hover:shadow-md card-lift mb-6');
    var isNext = index === 0;

    var leftSide = el('div', 'flex items-start gap-6 lg:gap-8');
    var iconBox = el('div', 'hidden sm:flex w-12 h-12 rounded-full bg-brand-deep/5 text-brand-deep items-center justify-center');
    if (isNext) {
       iconBox.innerHTML = '<svg class="w-5 h-5" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M15 10l4.553-2.276A1 1 0 0121 8.618v6.764a1 1 0 01-1.447.894L15 14M5 18h8a2 2 0 002-2V8a2 2 0 00-2-2H5a2 2 0 00-2 2v8a2 2 0 002 2z"></path></svg>';
    } else {
       iconBox.innerHTML = '<span class="text-xs font-bold">' + (index + 1) + '</span>';
       iconBox.className = 'hidden sm:flex w-12 h-12 rounded-full border border-brand-green/15 text-brand-mid/50 items-center justify-center';
       row.className = 'group flex flex-col md:flex-row items-start md:items-center justify-between p-6 lg:p-8 rounded-[1.5rem] bg-brand-offwhite/50 border border-brand-green/10 transition-all hover:bg-brand-offwhite mb-6';
       leftSide.className = 'flex items-start gap-6 lg:gap-8 opacity-75 group-hover:opacity-100 transition-opacity';
    }
    leftSide.appendChild(iconBox);

    var contentBox = el('div', 'space-y-2');
    var eyebrowFlex = el('div', 'flex items-center gap-3');
    var eyebrow = el('span', 'text-[10px] font-mono tracking-[0.2em] uppercase text-brand-deep/80 font-bold');
    eyebrow.textContent = 'Session ' + (index + 1);
    eyebrowFlex.appendChild(eyebrow);

    if (isNext) {
       var badge = el('div', 'bg-brand-deep/5 text-brand-deep text-[10px] font-bold px-2 py-0.5 rounded uppercase tracking-wider flex items-center gap-1.5 border border-brand-deep/10');
       badge.innerHTML = '<span class="w-1.5 h-1.5 rounded-full bg-brand-deep animate-pulse"></span>Up Next';
       eyebrowFlex.appendChild(badge);
    }
    contentBox.appendChild(eyebrowFlex);

    contentBox.appendChild(el('h3', isNext ? 'text-xl font-bold text-brand-deep' : 'text-lg font-bold text-brand-deep/80', str(session && session.title) || 'Untitled'));
    
    var when = formatSessionDate(session && session.starts_at);
    if (when) {
       contentBox.appendChild(el('p', isNext ? 'text-sm text-brand-mid font-medium' : 'text-sm text-brand-mid', when));
    }
    leftSide.appendChild(contentBox);
    row.appendChild(leftSide);

    var join = safeUrl(session && session.join_url);
    var rec  = safeUrl(session && session.recording_url);

    if (join || rec) {
      var actions = el('div', 'mt-6 md:mt-0 w-full md:w-auto flex flex-col sm:flex-row gap-3');
      if (join) {
         var jBtn = linkButton(join, 'Join via Zoom');
         jBtn.className = 'w-full md:w-auto px-6 py-3 bg-brand-green text-brand-offwhite text-xs font-semibold rounded-xl hover:bg-brand-mid transition-colors shadow-sm flex items-center justify-center gap-2';
         actions.appendChild(jBtn);
      }
      if (rec) {
         var rBtn = linkButton(rec, 'Watch recording');
         rBtn.className = 'w-full md:w-auto px-4 py-3 bg-brand-sagelt text-brand-deep text-xs font-semibold rounded-xl hover:bg-brand-sage transition-colors flex items-center justify-center';
         actions.appendChild(rBtn);
      }
      row.appendChild(actions);
    }
    // A session with no Join link and no recording simply has no buttons. It
    // used to grow a dead "Link coming soon" button that did nothing when a
    // member pressed it.

    return row;
  }

  function renderSessions(target, data) {
    if (!target) return;
    clear(target);

    var sessions = (data && Array.isArray(data.sessions)) ? data.sessions.slice() : [];
    sessions.sort(function (a, b) {
      var da = toDate(a && a.starts_at);
      var db = toDate(b && b.starts_at);
      return (da ? da.getTime() : 0) - (db ? db.getTime() : 0);
    });

    if (!sessions.length) {
      target.appendChild(el('p', 'text-brand-mid', 'No sessions scheduled yet.'));
      return;
    }

    var container = el('div', 'space-y-6 pt-8');
    sessions.forEach(function (session, index) { container.appendChild(sessionRow(session, index)); });
    target.appendChild(container);
  }
/* ---- auto-mount ------------------------------------------------------- */

  /* The JSON of the payload the page is currently drawn from. The refresh
     after a cached first paint usually brings back exactly what the cache
     held, and redrawing the page from identical data is a flash of every
     card being torn down and rebuilt for no reason. */
  var paintedJson = null;

  function sameAsPainted(data) {
    if (paintedJson === null) return false;
    try { return JSON.stringify(data) === paintedJson; }
    catch (e) { return false; }
  }

  function applyData(data) {
    // Nothing changed since the cached draw, so nothing is redrawn. The gate
    // is still opened below, because a cached draw leaves it open already and
    // setState is idempotent.
    if (sameAsPainted(data)) { setState('in'); return; }

    // Before anything is drawn: a member this page is not for is sent
    // somewhere it is, rather than being shown the frame of a page whose
    // content the server has already withheld.
    if (guardAcceleratorPage(data) || guardSuperConnectorPage(data) || guardAdminPage(data)) return;

    try { paintedJson = JSON.stringify(data); } catch (e) { paintedJson = null; }

    var first = str(data && data.member && data.member.first_name);
    var names = document.querySelectorAll('[data-portal-name]');
    for (var i = 0; i < names.length; i++) names[i].textContent = first;

    renderWeeks(document.querySelector('[data-portal-weeks]'), data);
    renderSessions(document.querySelector('[data-portal-sessions]'), data);

    // A page whose design does not match the generic markup above can listen
    // for this and render the payload itself. Fired before the gate opens, so
    // whatever it draws is in place by the time the page becomes visible.
    // Kept where a late listener can find it. Deferred scripts run one after
    // another, and microtasks flush in between, so a fetch that resolves
    // quickly can fire this event before the last of them has registered.
    try { window.TR_PORTAL_DATA = data; } catch (e) { /* non-writable window */ }

    try {
      document.dispatchEvent(new CustomEvent('trportal:data', { detail: data }));
    } catch (e) { /* no CustomEvent: the generic rendering above still ran */ }

    // Off the critical path: the page opens now, the link appears if allowed.
    revealMembersLink();
    // This one is free: the answer is already in the payload.
    revealDealHubLink(data);

    setState('in');
  }

  function errorSlot(form) {
    var slot = form.querySelector('[data-portal-error]');
    if (!slot) {
      slot = el('p', 'trp-error');
      slot.setAttribute('data-portal-error', '');
      form.appendChild(slot);
    }
    slot.className = 'trp-error';
    slot.setAttribute('role', 'alert');
    return slot;
  }

  function showMessage(text) {
    var form = document.querySelector('[data-portal-login]');
    if (form) { errorSlot(form).textContent = text; return; }

    // No login form on this page, so put it where the content would be.
    // [data-portal-message] is for a page that renders its own content and so
    // has neither hook: without it the page sits on its loading line forever
    // with nothing to say. club/prompts.html is one.
    var target = document.querySelector('[data-portal-weeks]') ||
                 document.querySelector('[data-portal-sessions]') ||
                 document.querySelector('[data-portal-message]');
    if (target) { clear(target); target.appendChild(el('p', 'trp-error', text)); }
  }

  /* ---- old .html addresses ----------------------------------------------
   * Every link in the portal is extensionless now (/club/resources), but
   * /club/resources.html is still served, and it is still what sits in
   * bookmarks and in the emails already sent. A member who arrives that way
   * gets the clean address in the bar instead, so the next thing they copy
   * out of it is the form we want.
   *
   * replaceState rather than a redirect: this is already the right document,
   * so there is nothing to fetch, nothing repaints, and Back still goes
   * where the member came from instead of landing on the address they just
   * left. The query string and the hash come along -- the sign-in link
   * carries a code in the query, and the FAQ links carry a hash.
   */
  function tidyAddress() {
    var loc = window.location;
    if (loc.protocol !== 'https:' && loc.protocol !== 'http:') return;
    if (!window.history || !window.history.replaceState) return;
    if (!/\.html$/.test(loc.pathname)) return;

    var clean = loc.pathname.replace(/\.html$/, '');

    try {
      window.history.replaceState(window.history.state, '',
                                  clean + loc.search + loc.hash);
    } catch (e) { /* nothing to do: the address bar was not ours to rewrite */ }
  }

  function signedOut() {
    if (document.querySelector('[data-portal-login]')) {
      setState('out');
    } else {
      // Not "./": that is /club, the Club home, which is a page this member
      // has just been refused. The sign-in page has an address of its own.
      window.location.replace('signin');
    }
  }

  // Signing out and then pressing Back used to bring the whole dashboard
  // straight back: the page comes from the back-forward cache, so nothing on
  // it runs again and the member's name, their next session and a live Join
  // link are all still on screen. On a shared laptop the next person sees it.
  //
  // pageshow is the one event that does fire on a restore, so the gate is
  // asked again there. Only a restored page is touched; a normal load has
  // already been through the gate on the way in.
  function guardRestoredPage() {
    window.addEventListener('pageshow', function (event) {
      if (!event || !event.persisted) return;
      if (hasCode()) return;
      if (document.querySelector('[data-portal-login]')) { setState('out'); return; }
      // Reload rather than replace. The browser is still finishing the back
      // navigation at this point, and rewriting the history entry underneath
      // it lands on a blank page. Reloading re-runs the gate from a settled
      // state, and the gate does the redirect itself.
      window.location.reload();
    });
  }

  function wireSignOut() {
    var buttons = document.querySelectorAll('[data-portal-signout]');
    for (var i = 0; i < buttons.length; i++) {
      buttons[i].addEventListener('click', function (event) {
        event.preventDefault();
        signOut();
        window.location.reload();
      });
    }
  }

  function wireLogin() {
    var form = document.querySelector('[data-portal-login]');
    if (!form) return;

    var input  = form.querySelector('input');
    var button = form.querySelector('button[type="submit"]') || form.querySelector('button');

    form.addEventListener('submit', function (event) {
      // Always stop the native submit: it would put the code in the URL.
      event.preventDefault();

      var slot = errorSlot(form);
      slot.textContent = '';

      var code = input ? input.value : '';
      if (button) { button.disabled = true; }
      form.setAttribute('aria-busy', 'true');

      signIn(code).then(function (result) {
        if (button) { button.disabled = false; }
        form.removeAttribute('aria-busy');

        if (result.ok) {
          if (input) input.value = '';
          applyData(result.data);
          return;
        }
        slot.textContent = MSG[result.reason] || MSG.unavailable;
      }, function () {
        if (button) { button.disabled = false; }
        form.removeAttribute('aria-busy');
        slot.textContent = MSG.unavailable;
      });
    });
  }

  function mount() {
    guardRestoredPage();
    wireSignOut();
    wireLogin();

    var wantsData = document.querySelector('[data-portal-weeks]') ||
                    document.querySelector('[data-portal-sessions]') ||
                    document.querySelector('[data-portal-name]') ||
                    // The Deal Hub pages render themselves from the payload
                    // and have none of the generic hooks above.
                    document.querySelector('[data-portal-deal-hub]');

    if (!wantsData) {
      // Nothing to fill. A login-only page shows its form; any other
      // page should just be visible.
      setState(document.querySelector('[data-portal-login]') ? 'out' : 'in');
      return;
    }

    if (!hasCode()) {
      signedOut();
      return;
    }

    /* Draw from the cache first if there is one, so a member moving through
       the nav sees the page they asked for straight away rather than a
       loading state. The fetch below still runs; applyData compares what it
       brings back with what is already on screen and leaves the page alone
       when the two match. */
    var cached = readPayloadCache();
    if (cached) applyData(cached);
    else setState('loading');

    load().then(function (result) {
      if (result.ok) { applyData(result.data); return; }

      if (result.reason === 'unavailable') {
        // Keep the stored code and say so, rather than bouncing the
        // member to the login page over a temporary failure. A page already
        // drawn from the cache keeps what it is showing: a failed refresh is
        // not a reason to replace real content with an error.
        if (cached) return;
        setState(document.querySelector('[data-portal-login]') ? 'out' : 'in');
        showMessage(MSG.unavailable);
        return;
      }

      signedOut();
    }, function () {
      if (cached) return;
      setState(document.querySelector('[data-portal-login]') ? 'out' : 'in');
      showMessage(MSG.unavailable);
    });
  }

  // Nothing here touches the DOM, so it does not wait for it.
  tidyAddress();

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount);
  } else {
    mount();
  }

  /* ---- exports ----------------------------------------------------------- */

  window.TRPortal = {
    signIn: signIn,
    load: load,
    signOut: signOut,
    setProgress: setProgress,
    setSetup: setSetup,
    hasCode: hasCode,
    readPayloadCache: readPayloadCache,
    writePayloadCache: writePayloadCache,
    clearPayloadCache: clearPayloadCache,
    renderWeeks: renderWeeks,
    renderSessions: renderSessions,
    // resources.html renders its own skill library and reuses this button, so
    // the gated-download flow lives in exactly one place.
    skillButton: skillButton,
    // curriculum.html plays a pinned welcome video inside the page rather
    // than as a card, and reuses these so the src is still assembled from a
    // pattern-checked id and never from the stored URL.
    embedSrc: embedSrc,
    videoFrame: videoFrame,
    revealMembersLink: revealMembersLink,
    // Super Connector Club. landingPath is the one place the after-sign-in
    // rule lives; token and post are what club/portal-deal-hub.js uses to
    // reach the five Deal Hub routes without a second copy of the fetch
    // plumbing or a second copy of where the token is kept.
    landingPath: landingPath,
    revealDealHubLink: revealDealHubLink,
    token: readCode,
    endpoint: portalEndpoint,
    post: post,
    messages: MSG
  };

})(window, document);
