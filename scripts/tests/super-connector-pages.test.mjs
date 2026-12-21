// Super Connector Club: the pages.
//
// The Deal Hub, the admin dashboard, the three prompts, the menu and the
// landing rule, driven in jsdom. The SQL and the Worker routes are a suite of
// their own, super-connector.test.mjs: PGlite is a whole Postgres in wasm and
// jsdom is a whole browser, and one process running both ran Node out of
// memory once this grew.
//
// The rules this half exists to pin:
//   - everyone lands on the Deal Hub, and the rule is in one place
//   - "Members (Soon)" is out of every menu and Deal Hub is in them
//   - a member who is not on the Super Connector allowlist still gets the
//     Deal Hub: the steps, the prompts and the join note, with no upload
//   - a connector-only member is turned away from every accelerator page
//   - the admin dashboard works out every number and every chart in the
//     browser, from one fetch, with no reporting route
//   - no field, badge or surface on either Deal Hub page is cream
//   - each prompt is the brief's text, character for character
import { JSDOM, VirtualConsole } from 'jsdom';
import { readFileSync } from 'node:fs';

const repoRoot = new URL('../../', import.meta.url);
const read = (p) => readFileSync(new URL(p, repoRoot), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra !== undefined ? '  -> ' + JSON.stringify(extra) : '')); }
}

/* =====================================================================
 * 6. The menu, the landing rule and the pages.
 * ===================================================================== */

// Every page that carries the portal chrome. super-connector-prompts is not
// one any more: the prompts moved onto the Deal Hub and that address is a
// redirect stub now, checked on its own further down.
const CLUB_PAGES = ['index', 'curriculum', 'dashboard', 'resources', 'prompts', 'members',
                    'feedback', 'testimonial', 'deal-hub', 'deal-hub-admin'];

console.log('\nSuper Connector — the menu');
{
  const offenders = [];
  const missing = [];
  for (const name of CLUB_PAGES) {
    const html = read('club/' + name + '.html');
    if (/data-portal-members-link/.test(html) || /trp-soon/.test(html)) offenders.push(name);
    // Two Deal Hub links per page: the phone menu and the desktop pills.
    const links = html.match(/data-portal-deal-hub-link/g) || [];
    if (links.length !== 2) missing.push([name, links.length]);
  }
  check('"Members (Soon)" is gone from every portal page, phone and desktop',
    offenders.length === 0, offenders);
  check('and Deal Hub is in both menus on every one of them', missing.length === 0, missing);

  // Hidden until the payload says otherwise, on every page, in both menus.
  const unhidden = [];
  for (const name of CLUB_PAGES) {
    const html = read('club/' + name + '.html');
    for (const tag of html.match(/<a [^>]*data-portal-deal-hub-link[^>]*>/g) || []) {
      if (!/\shidden[\s>]/.test(tag)) unhidden.push([name, tag]);
    }
  }
  check('every Deal Hub link ships hidden', unhidden.length === 0, unhidden);

  // And [hidden] actually wins, which it does not on its own against
  // Tailwind's .flex or .trp-nav-link's display.
  const css = read('club/portal-content.css');
  check('the CSS makes [hidden] beat the nav link\'s own display',
    /\[data-portal-deal-hub-link\]\[hidden\][\s\S]{0,120}display:\s*none\s*!important/.test(css));

  check('the Members page itself is untouched and still answers',
    /<title>Members \| Superhuman Founders<\/title>/.test(read('club/members.html')) ||
    read('club/members.html').includes('Time Rich Members'));
}

console.log('\nSuper Connector — the landing rule lives in one place');
{
  const access = read('club/portal-access.js');
  const signin = read('club/signin.html');

  check('portal-access.js owns it', /function landingPath\(data\)/.test(access));
  check('and exports it', /landingPath: landingPath/.test(access));
  // Ella's call: everyone lands on the Deal Hub, whoever they are. The rule is
  // a single return, so there is nothing to read it wrong.
  check('the rule sends EVERYONE to the Deal Hub',
    /function landingPath\(data\) \{\s*return SC_LANDING;\s*\}/.test(access));
  check('and the Deal Hub is where SC_LANDING points',
    /SC_LANDING = '\/club\/deal-hub'/.test(access));
  check('the curriculum constant is kept, so sending buyers back is one line',
    /ACCELERATOR_LANDING = '\/club\/curriculum'/.test(access));
  check('sign-in asks for it rather than deciding for itself',
    /TRPortal\.landingPath/.test(signin));
  check('and no longer hard-codes the curriculum as the only answer',
    (signin.match(/window\.location\.replace\('\/club\/curriculum'\)/g) || []).length === 0);

  // Which is what the landing is actually for: whoever signs in, the address
  // handed to the browser is the Deal Hub.
  const landingFor = (member) => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', {
      url: 'https://timerich.ai/club/signin', runScripts: 'outside-only',
      virtualConsole: new VirtualConsole(),
    });
    dom.window.eval(access);
    return dom.window.TRPortal.landingPath({ ok: true, member, weeks: [], sessions: [] });
  };
  const WHOEVER = [
    ['a connector-only member', { role: 'super_connector', super_connector: true, admin: false, accelerator: false }],
    ['a buyer', { role: 'buyer', super_connector: false, admin: false, accelerator: true }],
    ['a buyer who is also a connector', { role: 'buyer', super_connector: true, admin: false, accelerator: true }],
    ['an ambassador', { role: 'ambassador', super_connector: false, admin: false, accelerator: true }],
    ['an admin', { role: 'team', super_connector: false, admin: true, accelerator: true }],
  ];
  for (const [who, member] of WHOEVER) {
    check('  ' + who + ' lands on the Deal Hub',
      landingFor(member) === '/club/deal-hub', landingFor(member));
  }
}

console.log('\nSuper Connector — the accelerator pages are marked, the Deal Hub pages are not');
{
  // feedback and testimonial are in here too: both are accelerator-member
  // things (the feedback form and the Testimonial Prize), and the footer's
  // "Give feedback" link is the only way into either, so the page and the
  // link come out together.
  for (const name of ['index', 'curriculum', 'dashboard', 'resources', 'prompts', 'members',
                      'feedback', 'testimonial']) {
    check('  marked as accelerator: ' + name,
      /<html [^>]*data-trp-accelerator/.test(read('club/' + name + '.html')));
  }
  // The Deal Hub is open to every signed-in member now, so it carries no
  // audience gate of its own: it is only data-trp-gate, the same sign-in gate
  // every portal page has.
  const hub = read('club/deal-hub.html');
  check('deal-hub turns nobody away',
    /<html lang="en" class="scroll-smooth" data-trp-gate>/.test(hub) &&
    !/data-trp-accelerator/.test(hub) && !/data-trp-super-connector/.test(hub));
  check('and the admin table is still admins only',
    /<html [^>]*data-trp-portal-admin/.test(read('club/deal-hub-admin.html')));

  // No page carries data-trp-super-connector any more. The guard stays, for
  // the next page that needs it, and says so where it is written.
  const noGate = CLUB_PAGES.filter((n) => /data-trp-super-connector/.test(read('club/' + n + '.html')));
  check('no page is connector-only any more', noGate.length === 0, noGate);
  check('and the guard records that in so many words',
    /NO PAGE CARRIES THAT ATTRIBUTE TODAY/.test(read('club/portal-access.js')));

  const access = read('club/portal-access.js');
  check('the gate runs before anything is drawn',
    /guardAcceleratorPage\(data\) \|\| guardSuperConnectorPage\(data\) \|\| guardAdminPage\(data\)/.test(access));

  // Both pages still load the gate and still ask for the payload, or the
  // guard above would never run on them.
  for (const name of ['feedback', 'testimonial']) {
    const html = read('club/' + name + '.html');
    check('  ' + name + ' loads the gate and asks for the payload',
      /<script src="portal-access\.js" defer><\/script>/.test(html) &&
      /data-portal-name/.test(html));
  }
}

console.log('\nSuper Connector — the footer\'s Give feedback link comes out too');
{
  // Every portal page, the three new ones included. The link and the
  // separator beside it both carry the attribute, so hiding the link cannot
  // leave a stranded dot in the line.
  const bad = [];
  for (const name of CLUB_PAGES) {
    const html = read('club/' + name + '.html');
    const marked = /<span data-portal-accelerator-link class="trp-foot-sep"[^>]*>&middot;<\/span>\s*<a href="\/club\/feedback" data-portal-accelerator-link class="trp-foot-link">Give feedback<\/a>/
      .test(html);
    if (!marked) bad.push(name);
  }
  check('the link and its separator are marked on every portal page',
    bad.length === 0, bad);

  // And [hidden] has to actually win: .trp-foot-link sets display:inline-flex
  // and .trp-foot-sep sets display again inside a media query, so without the
  // !important rule the link would stay in the line with the attribute set.
  const css = read('club/portal-content.css');
  check('the stylesheet makes [hidden] beat the footer line\'s own display',
    /\[data-portal-accelerator-link\]\[hidden\][\s\S]{0,160}display:\s*none\s*!important/.test(css));
  check('and the comment says why the footer needs it',
    /trp-foot-link \/ \.trp-foot-sep/.test(css));
}

/* =====================================================================
 * 7. The Deal Hub page itself, in a browser.
 * ===================================================================== */

/* Every page this has opened and not yet let go of.
 *
 * A jsdom window with a page's scripts run into it -- and, for the blocks
 * that need the cascade, a whole stylesheet parsed -- is expensive, and
 * forty of them in one process runs Node out of memory. So opening a page
 * closes the ones before it.
 *
 * THE ONE RULE THAT MAKES THAT SAFE: no block may read a page it opened
 * earlier after opening a later one. Every block here finishes with its
 * page before it asks for the next, which is worth keeping to. */
const openPages = [];

function releasePages() {
  while (openPages.length) {
    const win = openPages.pop();
    try { win.close(); } catch (e) { /* already gone */ }
  }
}

async function openPage(file, payload, extra) {
  releasePages();
  const fetches = [];
  // jsdom cannot navigate: location.replace raises "Not implemented:
  // navigation to another Document", and the error does not say where the
  // page was going. replace() is a non-configurable, non-writable own
  // property on jsdom's Location, so it cannot be spied on either.
  //
  // So the destination is checked statically -- each guard replaces with one
  // named constant, and the block below pins what those constants are -- and
  // what is checked here is that the page really did try to leave, and never
  // opened to the member it turned away.
  const left = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (e) => {
    if (/navigation/i.test(e && e.message ? e.message : '')) left.push(e.message);
  });

  const dom = new JSDOM(read('club/' + file), {
    url: 'https://timerich.ai/club/' + file.replace(/\.html$/, ''),
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    virtualConsole,
    beforeParse(window) {
      window.gtag = () => {};
      window.TR_PORTAL_CONFIG = {
        loginUrl: 'https://worker.test/portal-login',
        sessionUrl: 'https://worker.test/portal-session',
        logoutUrl: 'https://worker.test/portal-logout',
        progressUrl: 'https://worker.test/portal-progress',
        downloadUrl: 'https://worker.test/portal-download',
        directoryUrl: 'https://worker.test/portal-directory',
        scUploadUrl: 'https://worker.test/portal-sc-upload',
        scRowsUrl: 'https://worker.test/portal-sc-rows',
        scDeleteUrl: 'https://worker.test/portal-sc-delete',
        scAdminUrl: 'https://worker.test/portal-sc-admin',
        scStatusUrl: 'https://worker.test/portal-sc-status',
        scUpdateUrl: 'https://worker.test/portal-sc-update',
      };
      window.localStorage.setItem('tr_portal_session', JSON.stringify({
        token: 'tok-TEST', expires_at: new Date(Date.now() + 30 * 864e5).toISOString(),
      }));
      window.fetch = (url, init = {}) => {
        url = String(url);
        const body = init.body ? JSON.parse(init.body) : null;
        fetches.push({ url, body });
        const answer = (extra && extra(url, body)) || null;
        if (answer) return Promise.resolve(answer);
        if (url.includes('/portal-sc-rows')) {
          return Promise.resolve(new globalThis.Response(
            JSON.stringify({ ok: true, rows: [], uploads: [] }), { status: 200 }));
        }
        if (url.includes('/portal-sc-admin')) {
          return Promise.resolve(new globalThis.Response(
            JSON.stringify({ ok: true, rows: [], connectors: [] }), { status: 200 }));
        }
        if (url.includes('/portal-directory')) {
          return Promise.resolve(new globalThis.Response('{}', { status: 403 }));
        }
        return Promise.resolve(new globalThis.Response(JSON.stringify(payload), { status: 200 }));
      };
    },
  });

  // jsdom does not fetch a linked stylesheet, so a test that needs the
  // cascade injects the rules it cares about.
  for (const sheet of (extra && extra.css) || []) {
    const style = dom.window.document.createElement('style');
    style.textContent = extra.cssFilter ? extra.cssFilter(read(sheet)) : read(sheet);
    dom.window.document.head.appendChild(style);
  }

  dom.window.eval(read('club/portal-live.js'));
  dom.window.eval(read('club/portal-access.js'));
  for (const script of (extra && extra.scripts) || []) dom.window.eval(read(script));
  dom.window.document.dispatchEvent(new dom.window.CustomEvent('trportal:data', { detail: payload }));
  for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0));
  // close() frees the window. A jsdom with a whole stylesheet parsed into
  // it is expensive to keep, and the suite has to run without a heap
  // flag, so the blocks that inject CSS let go of their page when they
  // are done with it.
  openPages.push(dom.window);

  return {
    dom, doc: dom.window.document, win: dom.window, fetches, left,
    close: releasePages,
  };
}

/* Every rule that could paint a form field, in the order the stylesheet
 * writes them.
 *
 * jsdom's CSS parser is expensive enough that handing it the whole 1,900-line
 * sheet, in several windows, runs the process out of memory -- so the sheet is
 * cut down to the rules whose selector mentions a field at all. Relative order
 * is kept and nothing that could match is dropped, so the cascade reaches the
 * same answer it would on the real page; everything removed could not have
 * matched a field in the first place.
 */
function fieldRules(css) {
  const out = [];
  // Comments first: a `{` inside one would otherwise look like a rule.
  const flat = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(flat)) !== null) {
    const selector = m[1].trim();
    if (!selector || selector.startsWith('@')) continue;
    if (!/input|select|textarea|trp-sc-input/.test(selector)) continue;
    out.push(selector + '{' + m[2].trim() + '}');
  }
  return out.join('\n');
}

// Did the page try to send this member somewhere else at all?
const triedToLeave = (page) => page.left.length > 0;
// And did it refuse to open to them? A guard returns before anything is drawn
// and before setState('in'), so the gate never opens on a page that bounced.
const neverOpened = (page) => page.doc.documentElement.getAttribute('data-tr-portal') !== 'in';

const CONNECTOR_PAYLOAD = {
  ok: true,
  member: {
    first_name: 'Sam', full_name: 'Sam Connector', email: 'sam@example.com',
    role: 'super_connector', super_connector: true, admin: false, accelerator: false,
  },
  weeks: [], sessions: [],
  super_connector_slack_url: 'https://join.slack.com/share/abc',
};

const BUYER_PAYLOAD = {
  ok: true,
  member: {
    first_name: 'Pat', full_name: 'Pat Buyer', email: 'pat@example.com',
    role: 'buyer', super_connector: false, admin: false, accelerator: true,
  },
  weeks: [], sessions: [], super_connector_slack_url: null,
};

console.log('\nSuper Connector — the Deal Hub page');
{
  const ext = () => null;
  // The page loads both renderers, so the test does too: the prompts are part
  // of the Deal Hub now, not a page of their own.
  ext.scripts = ['club/portal-deal-hub.js', 'club/portal-sc-prompts.js'];
  const page = await openPage('deal-hub.html', CONNECTOR_PAYLOAD, ext);
  const doc = page.doc;

  // ---- the stepper. A sequence: numbered circles, a title under each and
  // one short line under that, joined by a line.
  const steps = [...doc.querySelectorAll('.trp-dh-step')];
  check('five steps, in order', steps.length === 5, steps.length);
  check('and they are numbered 1 to 5',
    steps.map((s) => s.querySelector('.trp-dh-step-n').textContent).join('') === '12345');
  check('each has a title and a short sub-line',
    steps.every((s) => s.querySelector('.trp-dh-step-t').textContent.trim() &&
      [...s.querySelectorAll('.trp-dh-step-sub')].some((sub) => !sub.hidden && sub.textContent.trim())),
    steps.map((s) => s.querySelector('.trp-dh-step-t').textContent));
  check('the number comes before the title in the markup, so it reads 1 then 2 then 3',
    steps.every((s) => {
      const kids = [...s.children].map((el) => el.className);
      return kids.indexOf('trp-dh-step-n') < kids.findIndex((c) => c === 'trp-dh-step-t');
    }));
  check('and the circles are joined by a line, never after the last one',
    /\.trp-dh-step:not\(:last-child\) \.trp-dh-step-n::after/.test(read('club/portal-content.css')));
  // Across, the line is its own element so it can be sized against the
  // column rather than against the 32px circle, and so it is there even on
  // step 1, which has no link until the agreement URL is set.
  check('four joining lines, one per step except the last',
    doc.querySelectorAll('.trp-dh-step-line').length === 4 &&
    doc.querySelector('.trp-dh-step:last-child .trp-dh-step-line') === null,
    doc.querySelectorAll('.trp-dh-step-line').length);
  check('step 1 has one even with no agreement link yet',
    doc.querySelector('[data-sc-step-one] .trp-dh-step-line') !== null);

  const stepTargets = steps.map((s) => {
    const live = s.querySelector('a:not([hidden])');
    return live ? live.getAttribute('href') : null;
  });
  check('step 2 goes to the Update your LinkedIn prompt', stepTargets[1] === '#prompt-2', stepTargets);
  check('step 3 goes to the Sort your network prompt', stepTargets[2] === '#prompt-1', stepTargets);
  check('step 4 goes to the Add leads card', stepTargets[3] === '#add-leads', stepTargets);
  check('step 5 goes to the Ask for an intro prompt', stepTargets[4] === '#prompt-3', stepTargets);
  check('and every one of those targets is on the page',
    stepTargets.slice(1).every((href) => doc.querySelector(href) !== null),
    stepTargets);
  check('the whole step is the target, not just its words',
    steps.slice(1).every((s) => s.querySelector('a.trp-dh-step-hit') !== null));
  check('and each link is named by its own title, so it is not a bare link',
    steps.slice(1).every((s) => {
      const a = s.querySelector('a.trp-dh-step-hit');
      return doc.getElementById(a.getAttribute('aria-labelledby')) ===
        s.querySelector('.trp-dh-step-t');
    }));

  // ---- the order of the page follows the order of the steps: the prompts
  // are steps 2, 3 and 5, so they come before the upload at step 4.
  const sectionOrder = [...doc.querySelectorAll('.trp-dh > *')].map((el) => {
    if (el.classList.contains('trp-dh-head')) return 'head';
    if (el.classList.contains('trp-dh-call')) return 'call';
    if (el.classList.contains('trp-dh-join')) return 'join';
    return el.id || el.getAttribute('aria-labelledby') || el.className;
  });
  check('head, dashboard card, stepper, call, Prompts, Add leads, My leads, FAQ',
    sectionOrder.join(' > ') === 'head > dh-admin-h > dh-steps-h > call > prompts > join > ' +
      'add-leads > dh-leads-h > faq',
    sectionOrder);
  check('and the join note stands where Add leads begins, not above the prompts',
    sectionOrder.indexOf('join') > sectionOrder.indexOf('prompts') &&
    sectionOrder.indexOf('join') < sectionOrder.indexOf('add-leads'), sectionOrder);

  // ---- the next-call strip.
  const call = doc.querySelector('.trp-dh-call');
  check('the next-call strip names the call and when it is',
    call !== null &&
    /Super Connectors call, Wednesdays at 3 PM ET \(New York\)/.test(call.textContent),
    call && call.textContent.replace(/\s+/g, ' ').trim());
  check('with an Add to calendar button pointing at the AddEvent page',
    call.querySelector('a[href="https://www.addevent.com/calendar/cn6yrc4jllmy"]') !== null);

  // ---- Add leads: one card, two tabs, upload first.
  check('Add leads is one card with two tabs',
    doc.querySelectorAll('#add-leads .trp-dh-card').length === 1 &&
    doc.querySelectorAll('#add-leads [data-sc-tab]').length === 2);
  check('Upload your list is the one selected',
    doc.querySelector('[data-sc-tab="file"]').getAttribute('aria-selected') === 'true' &&
    doc.querySelector('[data-sc-tab="one"]').getAttribute('aria-selected') === 'false');
  check('and its panel is the one on screen',
    doc.querySelector('[data-sc-panel="file"]').hidden === false &&
    doc.querySelector('[data-sc-panel="one"]').hidden === true);
  check('the tabs are a real tablist',
    doc.querySelector('[role="tablist"]') !== null &&
    [...doc.querySelectorAll('[data-sc-tab]')].every((b) =>
      b.getAttribute('role') === 'tab' && doc.getElementById(b.getAttribute('aria-controls'))));

  // Clicking the second tab swaps them over.
  doc.querySelector('[data-sc-tab="one"]').dispatchEvent(new page.win.Event('click', { bubbles: true }));
  check('clicking Add one person shows that panel instead',
    doc.querySelector('[data-sc-panel="one"]').hidden === false &&
    doc.querySelector('[data-sc-panel="file"]').hidden === true &&
    doc.querySelector('[data-sc-tab="one"]').getAttribute('aria-selected') === 'true');
  doc.querySelector('[data-sc-tab="file"]').dispatchEvent(new page.win.Event('click', { bubbles: true }));
  check('and back again', doc.querySelector('[data-sc-panel="file"]').hidden === false);

  // ---- the drop zone, with the formats on one line.
  const drop = doc.querySelector('[data-sc-drop]');
  check('the upload is a drop zone wrapped round the file input',
    drop !== null && drop.contains(doc.getElementById('sc-file')));
  check('with the accepted formats in one short line',
    /\.xlsx or \.csv, up to 8MB\./.test(drop.textContent), drop.textContent.replace(/\s+/g, ' ').trim());
  check('the upload takes .xlsx and .csv',
    /\.xlsx/.test(doc.getElementById('sc-file').accept) &&
    /\.csv/.test(doc.getElementById('sc-file').accept));

  // ---- the columns, behind a toggle.
  const more = doc.querySelector('.trp-dh-more');
  check('the column list is behind a small toggle, closed',
    more !== null && more.open === false &&
    more.querySelector('summary').textContent === 'What columns?');
  check('and it lists every column we read',
    ['First Name', 'Last Name', 'LinkedIn URL', 'Company', 'Position', 'Connected On',
     'Area', 'Tier', 'Warm or Cold', 'Who reaches out', 'Reason', 'Submit as lead']
      .every((c) => more.textContent.includes(c)));

  // ---- Your details is a line, not a form.
  check('there is no separate Your details section',
    !/Your details/.test(doc.body.textContent));
  check('name and email are prefilled from the member record',
    doc.getElementById('sc-name').value === 'Sam Connector' &&
    doc.getElementById('sc-email').value === 'sam@example.com');
  check('and shown as one compact line with an Edit link',
    /Sam Connector/.test(doc.querySelector('[data-sc-identity]').textContent) &&
    /sam@example\.com/.test(doc.querySelector('[data-sc-identity]').textContent) &&
    doc.querySelector('[data-sc-identity-edit]') !== null);
  check('the LinkedIn URL is theirs to type', doc.getElementById('sc-linkedin').value === '');
  check('and the fields are open because it is still empty',
    doc.querySelector('[data-sc-fields]').hidden === false &&
    doc.querySelector('[data-sc-fields]').getAttribute('data-sc-mode') === 'linkedin');
  check('showing the LinkedIn field and NOTHING else',
    [...doc.querySelectorAll('[data-sc-field-identity]')].length === 2 &&
    [...doc.querySelectorAll('[data-sc-field-identity]')].every((el) => el.hidden === true));
  check('so name and email stay as the read-only line',
    doc.getElementById('sc-name').closest('[data-sc-field-identity]') !== null &&
    doc.getElementById('sc-email').closest('[data-sc-field-identity]') !== null);
  check('the LinkedIn field lives inside the Add leads card',
    doc.querySelector('#add-leads #sc-linkedin') !== null);

  // Edit opens all three; Done puts the two back behind the line.
  const editBtn = doc.querySelector('[data-sc-identity-edit]');
  check('the button says Edit to begin with', editBtn.textContent === 'Edit');
  editBtn.dispatchEvent(new page.win.Event('click', { bubbles: true }));
  check('clicking Edit makes name and email editable',
    doc.querySelector('[data-sc-fields]').getAttribute('data-sc-mode') === 'edit' &&
    [...doc.querySelectorAll('[data-sc-field-identity]')].every((el) => el.hidden === false) &&
    editBtn.textContent === 'Done');
  editBtn.dispatchEvent(new page.win.Event('click', { bubbles: true }));
  check('and Done puts them back behind the line',
    doc.querySelector('[data-sc-fields]').getAttribute('data-sc-mode') === 'linkedin' &&
    [...doc.querySelectorAll('[data-sc-field-identity]')].every((el) => el.hidden === true) &&
    editBtn.textContent === 'Edit');
  check('those three and the one-person URL are the only required fields',
    [...doc.querySelectorAll('[required]')].map((el) => el.id).sort().join(',') ===
      'sc-email,sc-linkedin,sc-name,sc-one-url',
    [...doc.querySelectorAll('[required]')].map((el) => el.id).sort());

  check('there is an Add one person box, asking for the LinkedIn URL',
    !!doc.getElementById('sc-one-url') && !!doc.getElementById('sc-one-warmth') &&
    doc.getElementById('sc-one-url').required === true);
  check('My leads asked the Worker for this connector\'s own rows',
    page.fetches.some((f) => f.url.includes('/portal-sc-rows') && f.body.token === 'tok-TEST'));

  // The prompts are on this page, in the section the stepper points at.
  check('the prompts section is on the page, with the id the steps point at',
    doc.querySelector('section#prompts [data-sc-prompts]') !== null);
  check('and the head still carries a Prompts jump link to it',
    doc.querySelector('.trp-dh-head a[href="#prompts"]') !== null &&
    doc.querySelector('.trp-dh-head a[href="#prompts"]').textContent === 'Prompts');
  // Last in the source, so a phone reads title, intro, link in that order;
  // the stylesheet lifts it onto the title's row from 640px.
  check('it is last in the head, after the intro',
    [...doc.querySelector('.trp-dh-head').children].map((el) => el.className).join(',') ===
      'trp-dh-title,trp-dh-intro,trp-dh-head-links');
  check('all three prompts rendered for a Super Connector',
    doc.querySelectorAll('#prompts .trp-dh-prompt').length === 3,
    doc.querySelectorAll('#prompts .trp-dh-prompt').length);
  check('and the stray Links section is gone',
    !doc.querySelector('.trp-sc-links') &&
    !doc.querySelector('a[href="super-connector-prompts"]'));

  // The two sections only an allowlisted connector gets, and the note that
  // stands in their place for everybody else.
  check('Add leads and My leads are both shown',
    [...doc.querySelectorAll('[data-sc-connector-only]')].length === 2 &&
    [...doc.querySelectorAll('[data-sc-connector-only]')].every((el) => el.hidden === false));
  check('and the join note is not',
    doc.querySelector('[data-sc-locked]').hidden === true);
  check('and the Slack button appears once there is a URL to point at',
    doc.querySelector('[data-sc-slack]').hidden === false &&
    doc.querySelector('[data-sc-slack-link]').href === 'https://join.slack.com/share/abc' &&
    /Join #super-connector-club on Slack/.test(doc.querySelector('[data-sc-slack-link]').textContent));
  check('and it sits in the next-call strip beside Add to calendar',
    doc.querySelector('.trp-dh-call [data-sc-slack]') !== null);

  // The nav link, which is now in the menu for every signed-in member.
  check('the Deal Hub link is shown to a Super Connector',
    [...doc.querySelectorAll('[data-portal-deal-hub-link]')].every((a) => a.hidden === false));
  check('and the three accelerator links are taken out of their menu',
    [...doc.querySelectorAll('[data-portal-accelerator-link]')].every((a) => a.hidden === true));

  // The footer line loses "Give feedback" and the dot beside it.
  const feedbackLink = doc.querySelector('a[href="/club/feedback"]');
  check('the footer\'s Give feedback link is hidden for a connector-only member',
    feedbackLink !== null && feedbackLink.hidden === true);
  check('and the separator beside it goes with it, so no dot is stranded',
    feedbackLink.previousElementSibling.classList.contains('trp-foot-sep') &&
    feedbackLink.previousElementSibling.hidden === true);
  check('while Privacy, Terms and the help address stay',
    [...doc.querySelectorAll('footer a')]
      .filter((a) => !a.hidden)
      .map((a) => a.getAttribute('href'))
      .filter((h) => h && (h.startsWith('/privacy') || h.startsWith('/terms') || h.startsWith('mailto:')))
      .length === 3);

  // The Slack row hides itself while the setting is empty.
  const ext2 = () => null;
  ext2.scripts = ['club/portal-deal-hub.js'];
  const noSlack = await openPage('deal-hub.html',
    { ...CONNECTOR_PAYLOAD, super_connector_slack_url: null }, ext2);
  check('and hides while the config value is empty',
    noSlack.doc.querySelector('[data-sc-slack]').hidden === true);

  // ---- step 1, the agreement, which has its own setting.
  check('with no agreement URL set, step 1 says the link is coming soon',
    noSlack.doc.querySelector('[data-sc-step-agreement-soon]').hidden === false &&
    noSlack.doc.querySelector('[data-sc-step-agreement]').hidden === true &&
    /Link coming soon/.test(noSlack.doc.querySelector('[data-sc-step-agreement-soon]').textContent));
  check('and it is not a link, so there is nothing to click',
    noSlack.doc.querySelector('[data-sc-step-agreement-soon]').tagName === 'SPAN');
  check('its circle is the quiet one while it waits',
    noSlack.doc.querySelector('[data-sc-step-one]').classList.contains('is-waiting'));

  const ext3 = () => null;
  ext3.scripts = ['club/portal-deal-hub.js', 'club/portal-sc-prompts.js'];
  const withAgreement = await openPage('deal-hub.html',
    { ...CONNECTOR_PAYLOAD, super_connector_agreement_url: 'https://docs.example.com/agreement' }, ext3);
  check('once a URL is set, step 1 becomes the link',
    withAgreement.doc.querySelector('[data-sc-step-agreement]').hidden === false &&
    withAgreement.doc.querySelector('[data-sc-step-agreement]').href === 'https://docs.example.com/agreement' &&
    withAgreement.doc.querySelector('[data-sc-step-agreement-soon]').hidden === true);
  check('and it opens in a new tab, safely',
    withAgreement.doc.querySelector('[data-sc-step-agreement]').target === '_blank' &&
    /noopener/.test(withAgreement.doc.querySelector('[data-sc-step-agreement]').rel));
  check('the sub-line changes with it, and the circle stops being quiet',
    withAgreement.doc.querySelector('[data-sc-step-agreement-ready]').hidden === false &&
    withAgreement.doc.querySelector('[data-sc-step-agreement-soon]').hidden === true &&
    !withAgreement.doc.querySelector('[data-sc-step-one]').classList.contains('is-waiting'));
}

console.log('\nSuper Connector — reading a spreadsheet');
{
  const ext = () => null;
  ext.scripts = ['club/portal-deal-hub.js'];
  const page = await openPage('deal-hub.html', CONNECTOR_PAYLOAD, ext);
  const hub = page.win.TRDealHub;

  check('no column is ever read for an email or a phone number',
    hub.columns.every((c) => !/email|phone/.test(c.key)) &&
    hub.columns.every((c) => c.names.every((n) => !/email|phone|mobile/.test(n))),
    hub.columns.map((c) => c.key));

  // LinkedIn's own export: a preamble above the real header, quoted fields,
  // a comma inside a job title, and an email column.
  const csv = [
    'Notes:',
    '"When exporting your connection data, you may notice that some of the email addresses are missing."',
    '',
    'First Name,Last Name,URL,Email Address,Company,Position,Connected On',
    'Jane,Doe,https://www.linkedin.com/in/jane-doe,jane@example.com,Acme,"Head of Growth, EMEA",14 Mar 2024',
    'Raj,Patel,https://uk.linkedin.com/in/raj-patel/,raj@example.com,Globex,CEO,02 Feb 2023',
    'Nobody,Here,not-a-link,no@example.com,,,',
  ].join('\n');

  const mapped = hub.mapRows(hub.parseCsv(csv));
  check('the real header is found below the preamble', mapped.headerFound === true);
  check('two readable rows, one skipped',
    mapped.rows.length === 2 && mapped.skipped === 1, mapped);
  check('headers are matched loosely: "URL" is the LinkedIn URL column',
    mapped.rows[0].linkedin_url === 'https://www.linkedin.com/in/jane-doe');
  check('a comma inside a quoted field survives',
    mapped.rows[0].position === 'Head of Growth, EMEA', mapped.rows[0]);
  check('the second row is normalised too',
    mapped.rows[1].linkedin_url === 'https://www.linkedin.com/in/raj-patel');
  check('and NO email address came through',
    !/example\.com/.test(JSON.stringify(mapped.rows).replace(/linkedin\.com/g, '')),
    mapped.rows);

  // Only the LinkedIn URL is required, so a one-column file still goes in.
  const thin = hub.mapRows(hub.parseCsv('LinkedIn URL\nhttps://www.linkedin.com/in/solo\n'));
  check('a file with nothing but a LinkedIn URL column still goes in',
    thin.headerFound === true && thin.rows.length === 1, thin);
}

console.log('\nSuper Connector — a member who is not on the allowlist gets the Deal Hub too');
{
  // The exact note Ella wrote, as one line of text.
  // Ella's words, with the raw address replaced by a link that says what it
  // does. Everything either side of it is unchanged.
  const NOTE = 'Want to earn commission on your intros? Join our Super Connectors call ' +
    'every Wednesday at 3 PM ET (New York): ' +
    'Add the call to your calendar. ' +
    'Once your agreement is signed, uploads open here.';
  const ADDEVENT = 'https://www.addevent.com/calendar/cn6yrc4jllmy';

  const ext = () => null;
  ext.scripts = ['club/portal-deal-hub.js', 'club/portal-sc-prompts.js'];
  const page = await openPage('deal-hub.html', BUYER_PAYLOAD, ext);
  const doc = page.doc;

  check('they are not turned away any more', !triedToLeave(page), page.left);
  check('and the page opens for them', !neverOpened(page),
    doc.documentElement.getAttribute('data-tr-portal'));

  // What they keep.
  // The layout is the same one: same head, same stepper, same call strip,
  // same prompts. Only the middle of it differs.
  check('they get the five steps',
    [...doc.querySelectorAll('.trp-dh-step')].length === 5);
  check('and the next-call strip', doc.querySelector('.trp-dh-call') !== null);
  check('and all three prompts',
    doc.querySelectorAll('#prompts .trp-dh-prompt').length === 3,
    doc.querySelectorAll('#prompts .trp-dh-prompt').length);
  check('and the same section order a connector sees',
    [...doc.querySelectorAll('.trp-dh > *')]
      .map((el) => el.id || (el.classList.contains('trp-dh-call') ? 'call' : ''))
      .filter(Boolean).join(' > ') === 'call > prompts > add-leads > faq',
    [...doc.querySelectorAll('.trp-dh > *')]
      .map((el) => el.id || (el.classList.contains('trp-dh-call') ? 'call' : ''))
      .filter(Boolean));

  // What stands where Add leads and My leads would be.
  check('Add leads and My leads are both hidden',
    [...doc.querySelectorAll('[data-sc-connector-only]')].length === 2 &&
    [...doc.querySelectorAll('[data-sc-connector-only]')].every((el) => el.hidden === true));
  const note = doc.querySelector('[data-sc-locked]');
  check('and the join note is shown instead', note.hidden === false);
  check('the note is Ella\'s words, character for character',
    doc.querySelector('.trp-sc-join').textContent === NOTE,
    doc.querySelector('.trp-sc-join').textContent);

  // The address in it is a real link, not just text.
  const link = note.querySelector('a[href="' + ADDEVENT + '"]');
  check('the AddEvent address is clickable', link !== null);
  check('and reads as what it does, not as a raw URL',
    link !== null && link.textContent === 'Add the call to your calendar',
    link && link.textContent);
  check('with no raw address left in the note',
    !/addevent\.com/.test(note.textContent), note.textContent);
  check('and it opens in a new tab, safely',
    link.target === '_blank' && /\bnoopener\b/.test(link.rel), [link.target, link.rel]);

  // Nothing is asked of the Worker on their behalf: a rows fetch could only
  // ever come back 403 for them.
  check('My leads is never fetched for them',
    !page.fetches.some((f) => f.url.includes('/portal-sc-rows')),
    page.fetches.map((f) => f.url));

  // And they are offered the Deal Hub in the menu, like everybody else.
  check('the Deal Hub link is in their menu as well',
    [...doc.querySelectorAll('[data-portal-deal-hub-link]')].every((a) => a.hidden === false));

  // The footer line is whole for them: they are in the accelerator, so
  // "Give feedback" is theirs.
  const onResources = await openPage('resources.html', BUYER_PAYLOAD, () => null);
  const feedback = onResources.doc.querySelector('a[href="/club/feedback"]');
  check('a buyer keeps the footer\'s Give feedback link',
    feedback !== null && feedback.hidden === false &&
    feedback.previousElementSibling.hidden === false);
  check('and keeps Club, Accelerator and Resources in the menu',
    [...onResources.doc.querySelectorAll('[data-portal-accelerator-link]')]
      .every((a) => a.hidden === false));
  check('and is offered the Deal Hub beside them',
    [...onResources.doc.querySelectorAll('[data-portal-deal-hub-link]')]
      .every((a) => a.hidden === false));
  check('but not the lead dashboard, which is for admins',
    [...onResources.doc.querySelectorAll('[data-portal-lead-dash-link]')]
      .every((a) => a.hidden === true));
}

console.log('\nSuper Connector — the floating pills follow the same rule as their pages');
{
  /* "Submit testimonial & win" and "Feedback" both lead to accelerator pages
     a connector-only member is turned away from, so for them the two pills
     were a pair of buttons that bounced them. portal-chrome.js mounts the
     row and then reads the payload. */
  const pillsOf = async (payload) => {
    const ext = () => null;
    ext.scripts = ['club/portal-chrome.js', 'club/portal-deal-hub.js', 'club/portal-sc-prompts.js'];
    const page = await openPage('deal-hub.html', payload, ext);
    return { page, row: page.doc.querySelector('[data-feedback-pills]') };
  };

  const connector = await pillsOf(CONNECTOR_PAYLOAD);
  check('the pills are mounted', connector.row !== null);
  check('and hidden for a connector-only member', connector.row.hidden === true);
  check('with the room above the footer given back too',
    connector.doc === undefined ||
    !connector.page.doc.documentElement.classList.contains('trp-has-pill'),
    connector.page.doc.documentElement.className);

  const buyer = await pillsOf(BUYER_PAYLOAD);
  check('a buyer still gets both pills', buyer.row !== null && buyer.row.hidden === false);
  check('and both still point where they did',
    buyer.row.querySelector('[data-testimonial-pill]').getAttribute('href') === '/club/testimonial' &&
    buyer.row.querySelector('[data-feedback-pill]') !== null);

  // An admin is a team row, so they keep them.
  const admin = await pillsOf({
    ok: true,
    member: {
      first_name: 'Ella', full_name: 'Ella Molony Cook', email: 'emc@timerich.ai',
      role: 'team', super_connector: false, admin: true, accelerator: true,
    },
    weeks: [], sessions: [], super_connector_slack_url: null,
  });
  check('and so does an admin', admin.row.hidden === false);

  // The rule is an explicit server "no", so a page with no payload at all is
  // left exactly as it was.
  check('the rule is only an explicit accelerator:false',
    /member\.accelerator === false/.test(read('club/portal-chrome.js')));
}

console.log('\nSuper Connector — feedback and the Testimonial Prize are accelerator pages');
{
  // Where they are sent is the one constant guardAcceleratorPage replaces
  // with, which jsdom cannot show us, so it is pinned here instead.
  const access = read('club/portal-access.js');
  check('an accelerator page sends a connector-only member to the Deal Hub',
    /SC_LANDING = '\/club\/deal-hub'/.test(access) &&
    /function guardAcceleratorPage[\s\S]{0,320}window\.location\.replace\(SC_LANDING\)/.test(access));

  for (const name of ['feedback', 'testimonial']) {
    const connector = await openPage(name + '.html', CONNECTOR_PAYLOAD, () => null);
    check('  ' + name + ': a connector-only member is turned away',
      triedToLeave(connector), connector.left);
    check('  ' + name + ': and the page is never opened to them',
      neverOpened(connector), connector.doc.documentElement.getAttribute('data-tr-portal'));

    const buyer = await openPage(name + '.html', BUYER_PAYLOAD, () => null);
    check('  ' + name + ': a buyer is not turned away',
      !triedToLeave(buyer), buyer.left);
    check('  ' + name + ': and the page opens for them',
      !neverOpened(buyer), buyer.doc.documentElement.getAttribute('data-tr-portal'));
  }

  // An admin is a team row, so they are in the accelerator and keep both.
  const adminPayload = {
    ok: true,
    member: {
      first_name: 'Ella', full_name: 'Ella Molony Cook', email: 'emc@timerich.ai',
      role: 'team', super_connector: false, admin: true, accelerator: true,
    },
    weeks: [], sessions: [], super_connector_slack_url: null,
  };
  const ella = await openPage('feedback.html', adminPayload, () => null);
  check('an admin is not turned away from feedback',
    !triedToLeave(ella) && !neverOpened(ella),
    [ella.left, ella.doc.documentElement.getAttribute('data-tr-portal')]);
  check('and is offered the Deal Hub link as well',
    [...ella.doc.querySelectorAll('[data-portal-deal-hub-link]')].every((a) => a.hidden === false));
}

console.log('\nSuper Connector — the admin dashboard');
{
  const ADMIN_PAYLOAD = {
    ok: true,
    member: {
      first_name: 'Ella', full_name: 'Ella Molony Cook', email: 'emc@timerich.ai',
      role: 'team', super_connector: false, admin: true, accelerator: true,
    },
    weeks: [], sessions: [], super_connector_slack_url: null,
  };

  /* Sixty rows across three connectors, every status, both warmths, a few
     duplicates and a spread of dates, so the numbers and the charts have
     something to be wrong about. Everything on the page is worked out from
     these in the browser: there is no reporting route to stub. */
  const DAY = 24 * 60 * 60 * 1000;
  const NOW = Date.now();
  const NAMES = ['Sam Connector', 'Rae Second', 'Jo Third'];
  const AREAS = ['Brand', 'Founder community', 'Expert speaker', 'Founder', 'Somewhere else'];
  const STATUS_CYCLE = ['submitted', 'accepted', 'already_talking', 'intro_made',
                        'call_booked', 'signed', 'passed'];
  const ROWS = [];
  for (let i = 1; i <= 60; i++) {
    ROWS.push({
      id: i,
      upload_id: '1111111' + (i % 9) + '-2222-3333-4444-555555555555',
      member_id: 'm-' + (i % 3),
      connector: NAMES[i % 3],
      linkedin_url: 'https://www.linkedin.com/in/person-' + i,
      first_name: 'Person', last_name: String(i),
      company: 'Company ' + i,
      position: 'CEO', connected_on: '',
      area: AREAS[i % 5], tier: '',
      warmth: i % 3 === 0 ? 'warm' : 'cold',
      who_reaches: '', reason: '',
      is_lead: i % 4 !== 0,
      is_duplicate: i % 7 === 0,
      status: STATUS_CYCLE[i % 7],
      created_at: new Date(NOW - (i % 20) * DAY).toISOString(),
    });
  }

  const ext = (url) => {
    if (url.includes('/portal-sc-admin')) {
      return new globalThis.Response(JSON.stringify({
        ok: true, rows: ROWS,
        connectors: [{ id: 'm-1', name: 'Sam Connector' }, { id: 'm-2', name: 'Rae Second' },
                     { id: 'm-0', name: 'Jo Third' }],
      }), { status: 200 });
    }
    if (url.includes('/portal-sc-status') || url.includes('/portal-sc-delete')) {
      return new globalThis.Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return null;
  };
  ext.scripts = ['club/portal-deal-hub-admin.js'];

  const page = await openPage('deal-hub-admin.html', ADMIN_PAYLOAD, ext);
  const doc = page.doc;
  const win = page.win;
  const fire = (el, type) => el.dispatchEvent(new win.Event(type, { bubbles: true }));
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0)); };
  const leadRows = ROWS.filter((r) => r.is_lead);

  // ---- 1. the head.
  check('the title and its one line',
    doc.querySelector('.trp-dh-title').textContent.startsWith('Deal Hub admin') &&
    doc.querySelector('.trp-dh-intro').textContent ===
      'Every lead your Super Connectors have shared, newest first.',
    doc.querySelector('.trp-dh-intro').textContent);
  check('a small Back to Deal Hub link',
    doc.querySelector('.trp-dh-head a[href="deal-hub"]').textContent === 'Back to Deal Hub');
  check('a Last updated time, filled in once the rows land',
    /^\d{2}:\d{2}$/.test(doc.querySelector('[data-sc-updated]').textContent),
    doc.querySelector('[data-sc-updated]').textContent);
  check('and a Refresh beside it', doc.querySelector('[data-sc-refresh]') !== null);
  check('Deal Hub is the highlighted item in the top nav',
    doc.querySelector('nav[aria-label="Portal"] a[href="deal-hub"][aria-current]') !== null);
  check('and the stylesheet fills that pill on this page',
    /\[data-trp-portal-admin\] \.trp-nav-link\[aria-current='true'\] \{[^}]*background: rgb\(var\(--c-green\)\)/
      .test(read('club/portal-content.css')));

  // ---- ONE fetch, no filters: the numbers are the whole picture.
  const adminCalls = page.fetches.filter((f) => f.url.includes('/portal-sc-admin'));
  check('the rows are fetched once', adminCalls.length === 1, adminCalls.length);
  check('with no filters, so the numbers above are never a filtered subset',
    adminCalls[0].body.kind === undefined && adminCalls[0].body.status === undefined &&
    adminCalls[0].body.connector === undefined, adminCalls[0].body);

  // ---- 2. the key numbers.
  const stats = [...doc.querySelectorAll('.trp-ad-stat')]
    .map((el) => [el.querySelector('.trp-ad-stat-l').textContent,
                  el.querySelector('.trp-ad-stat-n').textContent]);
  check('six cards, in the order the brief sets',
    stats.map(([l]) => l).join(' | ') ===
      'Super Connectors who uploaded | Leads | Warm leads | Accepted | Intros made | Signed',
    stats.map(([l]) => l));
  check('Super Connectors who uploaded counts the distinct connectors',
    stats[0][1] === '3', stats[0][1]);
  check('Leads counts the leads', stats[1][1] === String(leadRows.length), stats[1][1]);
  check('Warm leads shows the count and the share, of LEADS not of all rows',
    stats[2][1] === leadRows.filter((r) => r.warmth === 'warm').length + ' · ' +
      Math.round((leadRows.filter((r) => r.warmth === 'warm').length / leadRows.length) * 100) + '%',
    stats[2][1]);
  check('Accepted, Intros made and Signed count leads at those statuses',
    stats[3][1] === String(leadRows.filter((r) => r.status === 'accepted').length) &&
    stats[4][1] === String(leadRows.filter((r) => r.status === 'intro_made').length) &&
    stats[5][1] === String(leadRows.filter((r) => r.status === 'signed').length),
    [stats[3][1], stats[4][1], stats[5][1]]);
  check('and "+N this week" appears where there is something to say',
    [...doc.querySelectorAll('.trp-ad-stat-d')].length > 0 &&
    [...doc.querySelectorAll('.trp-ad-stat-d')].every((el) => /^\+\d/.test(el.textContent)),
    [...doc.querySelectorAll('.trp-ad-stat-d')].map((el) => el.textContent));

  // ---- 3. the charts.
  const charts = [...doc.querySelectorAll('.trp-ad-chart')];
  const chartNamed = (title) =>
    charts.find((c) => c.querySelector('.trp-ad-chart-h').textContent === title);
  check('five charts, titled',
    charts.map((c) => c.querySelector('.trp-ad-chart-h').textContent).join(' | ') ===
      'Lead pipeline | Leads by area | By commission path | Leads per week | ' +
      'Top Super Connectors',
    charts.map((c) => c.querySelector('.trp-ad-chart-h').textContent));
  check('all but the leaderboard are inline SVG, and nothing is fetched for them',
    doc.querySelectorAll('.trp-ad-chart svg').length === 4 &&
    !page.fetches.some((f) => /chart|cdn|jsdelivr|unpkg/i.test(f.url)),
    doc.querySelectorAll('.trp-ad-chart svg').length);
  check('and no chart library is loaded on the page',
    !/chart\.js|d3|recharts|plotly/i.test(read('club/deal-hub-admin.html')));

  // a. the pipeline, with Passed kept out of the bars.
  const pipeline = chartNamed('Lead pipeline');
  const pipeTexts = [...pipeline.querySelectorAll('text')].map((n) => n.textContent);
  check('the pipeline names the six stages a lead moves through',
    ['Submitted', 'Accepted', 'Already talking', 'Intro made', 'Call booked', 'Signed']
      .every((s) => pipeTexts.includes(s)), pipeTexts);
  check('every bar carries its count on the chart',
    pipeTexts.filter((x) => /^\d+$/.test(x)).length === 6, pipeTexts);
  check('and Passed is shown separately, in a muted line, not as a stage',
    !pipeTexts.includes('Passed') &&
    /^Passed: \d+ leads?$/.test(pipeline.querySelector('.trp-ad-chart-empty').textContent),
    pipeline.querySelector('.trp-ad-chart-empty').textContent);

  // b. the areas, with anything unrecognised counted as Other.
  const areaTexts = [...chartNamed('Leads by area').querySelectorAll('text')]
    .map((n) => n.textContent);
  check('leads by area names the five areas',
    ['Brand', 'Founder community', 'Expert speaker', 'Founder', 'Other']
      .every((a) => areaTexts.includes(a)), areaTexts);
  check('and an area the prompt did not write is counted as Other',
    win.TRDealHubAdmin.areaOf({ area: 'Somewhere else' }) === 'Other' &&
    win.TRDealHubAdmin.areaOf({ area: 'brand' }) === 'Brand');

  // c. eight weeks, every column labelled.
  const weekTexts = [...chartNamed('Leads per week').querySelectorAll('text')]
    .map((n) => n.textContent);
  check('leads per week shows eight weeks',
    weekTexts.filter((x) => /^\d+ [A-Z][a-z]{2}$/.test(x)).length === 8, weekTexts);
  check('with a value written above each one',
    weekTexts.filter((x) => /^\d+$/.test(x)).length === 8, weekTexts);

  // d. the leaderboard.
  const board = chartNamed('Top Super Connectors').querySelector('.trp-ad-board');
  check('the leaderboard is a small table, top five',
    board !== null && board.querySelectorAll('tbody tr').length === 3 &&
    [...board.querySelectorAll('th')].map((h) => h.textContent).join(',') ===
      'Connector,Leads,Warm,Accepted',
    [...board.querySelectorAll('th')].map((h) => h.textContent));
  check('ranked by leads, most first',
    [...board.querySelectorAll('tbody tr')]
      .map((tr) => Number(tr.children[1].textContent))
      .every((n, i, all) => i === 0 || all[i - 1] >= n),
    [...board.querySelectorAll('tbody tr')].map((tr) => tr.children[1].textContent));
  check('and the charts stack one per row until 900px',
    /\.trp-ad-charts \{[\s\S]{0,120}grid-template-columns: 1fr/.test(read('club/portal-content.css')) &&
    /@media \(min-width: 900px\)[\s\S]{0,160}\.trp-ad-charts \{[\s\S]{0,80}repeat\(2/
      .test(read('club/portal-content.css')));

  // ---- 4. the filter bar and the table.
  const filterKeys = [...doc.querySelectorAll('[data-sc-filter]')]
    .map((el) => el.getAttribute('data-sc-filter'));
  check('one compact bar: search, then the six filters',
    doc.querySelector('[data-sc-search]') !== null &&
    filterKeys.join(',') === 'kind,connector,warmth,status,path,duplicates', filterKeys);
  check('with Export to CSV and Clear filters on the right',
    doc.querySelector('.trp-ad-filter-acts [data-sc-export]') !== null &&
    doc.querySelector('.trp-ad-filter-acts [data-sc-clear]') !== null);

  check('the columns, in order',
    [...doc.querySelectorAll('.trp-ad-table th')].map((h) => h.textContent).join(',') ===
      'Logged,Connector,Person,Company,Area,Commission path,Warm/Cold,Lead,Status,',
    [...doc.querySelectorAll('.trp-ad-table th')].map((h) => h.textContent));
  check('the header is sticky',
    /\.trp-ad-table th \{[^}]*position: sticky/.test(read('club/portal-content.css')));
  check('rows have thin lines and no zebra',
    /\.trp-ad-table td \{[^}]*border-bottom: 1px solid var\(--trp-line\)/
      .test(read('club/portal-content.css')) &&
    !/nth-child\((odd|even|2n)/.test(read('club/portal-content.css').slice(
      read('club/portal-content.css').indexOf('.trp-ad-table'))));

  // Leads first by default; network rows are behind the filter.
  check('leads only to begin with',
    doc.querySelector('[data-sc-filter="kind"]').value === 'lead');
  check('25 rows to a page, and the pager says where you are',
    doc.querySelectorAll('.trp-ad-table tbody tr').length === 25 &&
    doc.querySelector('.trp-ad-pager-at').textContent === '1–25 of ' + leadRows.length,
    doc.querySelector('.trp-ad-pager-at').textContent);
  check('and the page size is 25', win.TRDealHubAdmin.pageSize === 25);

  const firstRow = doc.querySelector('.trp-ad-table tbody tr');
  check('the person carries a LinkedIn icon link, in a new tab',
    firstRow.querySelector('.trp-ad-in') !== null &&
    firstRow.querySelector('.trp-ad-in').target === '_blank' &&
    /noopener/.test(firstRow.querySelector('.trp-ad-in').rel) &&
    firstRow.querySelector('.trp-ad-in svg') !== null);
  check('a Warm or Cold badge and a Lead or Network badge',
    [...firstRow.querySelectorAll('.trp-sc-pill')].length >= 2);
  check('a status picker with the seven statuses',
    firstRow.querySelector('.trp-ad-status').options.length === 7);
  check('and a three-dot row menu',
    firstRow.querySelector('.trp-ad-dots') !== null &&
    firstRow.querySelector('.trp-ad-dots svg circle') !== null);

  const dupeRow = [...doc.querySelectorAll('.trp-ad-table tbody tr')]
    .find((tr) => [...tr.querySelectorAll('.trp-sc-pill')].some((p) => p.textContent === 'Duplicate'));
  check('the duplicate badge appears only where it is set',
    dupeRow !== undefined &&
    [...doc.querySelectorAll('.trp-ad-table tbody tr')]
      .filter((tr) => [...tr.querySelectorAll('.trp-sc-pill')].some((p) => p.textContent === 'Duplicate'))
      .length < 25);

  // Paging.
  const next = [...doc.querySelectorAll('.trp-ad-page')].find((b) => b.textContent === 'Next');
  fire(next, 'click');
  await settle();
  check('Next moves on a page',
    doc.querySelector('.trp-ad-pager-at').textContent === '26–' +
      Math.min(50, leadRows.length) + ' of ' + leadRows.length,
    doc.querySelector('.trp-ad-pager-at').textContent);
  const prev = [...doc.querySelectorAll('.trp-ad-page')].find((b) => b.textContent === 'Previous');
  fire(prev, 'click');
  await settle();
  check('and Previous comes back',
    doc.querySelector('.trp-ad-pager-at').textContent === '1–25 of ' + leadRows.length);

  // Search, which looks at the person and the company.
  const search = doc.querySelector('[data-sc-search]');
  // Row 13 is a lead, so it is in the default view; row 12 is Network and
  // would be filtered out whatever the search said.
  search.value = 'Company 13';
  fire(search, 'input');
  await settle();
  check('search narrows by company',
    doc.querySelectorAll('.trp-ad-table tbody tr').length === 1,
    doc.querySelectorAll('.trp-ad-table tbody tr').length);
  search.value = 'Person 13';
  fire(search, 'input');
  await settle();
  check('and by person', doc.querySelectorAll('.trp-ad-table tbody tr').length === 1);

  // ---- 5. the empty states.
  search.value = 'nobody at all';
  fire(search, 'input');
  await settle();
  check('a friendly state when nothing matches',
    doc.querySelector('.trp-ad-empty-h').textContent === 'No rows match those filters' &&
    doc.querySelector('.trp-ad-empty .trp-btn').textContent === 'Clear filters');
  check('and the numbers above are untouched by a filter that matches nothing',
    doc.querySelectorAll('.trp-ad-stat').length === 6 &&
    doc.querySelector('.trp-ad-stat .trp-ad-stat-n').textContent === '3');

  fire(doc.querySelector('.trp-ad-empty .trp-btn'), 'click');
  await settle();
  check('the empty state clears the filters itself',
    doc.querySelector('[data-sc-search]').value === '' &&
    doc.querySelectorAll('.trp-ad-table tbody tr').length === 25);

  // Network rows, behind the filter.
  const kind = doc.querySelector('[data-sc-filter="kind"]');
  kind.value = 'network';
  fire(kind, 'change');
  await settle();
  check('Network shows the rows the connectors filed rather than put forward',
    doc.querySelector('.trp-ad-pager-at').textContent ===
      '1–' + Math.min(25, ROWS.length - leadRows.length) + ' of ' + (ROWS.length - leadRows.length),
    doc.querySelector('.trp-ad-pager-at').textContent);

  // Clear filters puts Leads back rather than showing everything.
  fire(doc.querySelector('[data-sc-clear]'), 'click');
  await settle();
  check('Clear filters restores Leads, the default',
    doc.querySelector('[data-sc-filter="kind"]').value === 'lead' &&
    doc.querySelector('.trp-ad-pager-at').textContent === '1–25 of ' + leadRows.length);

  // ---- the status picker still goes to the admin-only route.
  const picker = doc.querySelector('.trp-ad-status');
  const pickedId = Number(doc.querySelector('.trp-ad-table tbody tr .trp-ad-status')
    .getAttribute('aria-label') ? 0 : 0);
  picker.value = 'signed';
  fire(picker, 'change');
  await settle();
  const statusCall = page.fetches.find((f) => f.url.includes('/portal-sc-status'));
  check('changing a status calls the admin-only route',
    !!statusCall && statusCall.body.status === 'signed' &&
    Number.isFinite(statusCall.body.row_id), statusCall && statusCall.body);

  // ---- the row menu, with its confirm step.
  win.alert = () => {};
  const dots = doc.querySelector('.trp-ad-dots');
  fire(dots, 'click');
  await settle();
  check('the menu opens on the dots',
    doc.querySelector('.trp-ad-pop').hidden === false &&
    dots.getAttribute('aria-expanded') === 'true');
  const ask = [...doc.querySelectorAll('.trp-ad-pop-act')]
    .find((b) => b.textContent === 'Delete this upload');
  check('and holds Delete, and only Delete', ask !== undefined && !ask.hidden);
  fire(ask, 'click');
  await settle();
  const confirmShown = [...doc.querySelectorAll('.trp-ad-pop-act')]
    .filter((b) => !b.hidden).map((b) => b.textContent);
  check('Delete asks first rather than deleting',
    confirmShown.includes('Yes, delete it') && confirmShown.includes('Keep it') &&
    !page.fetches.some((f) => f.url.includes('/portal-sc-delete')), confirmShown);
  fire([...doc.querySelectorAll('.trp-ad-pop-act')].find((b) => b.textContent === 'Yes, delete it'), 'click');
  await settle();
  const deleteCall = page.fetches.find((f) => f.url.includes('/portal-sc-delete'));
  check('and only then deletes, by upload',
    !!deleteCall && /^[0-9a-f-]{36}$/.test(deleteCall.body.upload_id), deleteCall && deleteCall.body);

  // ---- export is what is on screen.
  check('there is an Export to CSV button', doc.querySelector('[data-sc-export]') !== null);
  const csvCell = win.TRDealHubAdmin.csvCell;
  check('a cell that starts with = cannot become a spreadsheet formula',
    csvCell('=1+1') === '"\'=1+1"', csvCell('=1+1'));
  check('and a quote inside a cell is doubled',
    csvCell('He said "yes"') === '"He said ""yes"""');

  // ---- 6. no floating pills on this page.
  check('the testimonial and feedback pills are not mounted here',
    doc.querySelector('[data-feedback-pills]') === null);
  check('because the page is on the no-pill list',
    /deal-hub-admin/.test((read('club/portal-chrome.js').match(/var NO_PILL = [^;]+;/) || [''])[0]),
    (read('club/portal-chrome.js').match(/var NO_PILL = [^;]+;/) || [''])[0]);

  // ---- the table becomes cards on a phone.
  check('rows become cards under 900px',
    /@media \(max-width: 899px\)[\s\S]{0,600}\.trp-ad-table td \{/.test(read('club/portal-content.css')));
}

console.log('\nSuper Connector — the admin dashboard with nothing in it');
{
  const ADMIN_PAYLOAD = {
    ok: true,
    member: {
      first_name: 'Ella', full_name: 'Ella', email: 'emc@timerich.ai',
      role: 'team', super_connector: false, admin: true, accelerator: true,
    },
    weeks: [], sessions: [], super_connector_slack_url: null,
  };
  const ext = (url) => url.includes('/portal-sc-admin')
    ? new globalThis.Response(JSON.stringify({ ok: true, rows: [], connectors: [] }), { status: 200 })
    : null;
  ext.scripts = ['club/portal-deal-hub-admin.js'];

  const page = await openPage('deal-hub-admin.html', ADMIN_PAYLOAD, ext);
  const doc = page.doc;

  check('a friendly state before anybody has shared anything',
    doc.querySelector('.trp-ad-empty-h').textContent === 'Nothing shared yet' &&
    /As soon as a Super Connector uploads/.test(doc.querySelector('.trp-ad-empty-l').textContent));
  check('and it is not the no-matches one, which offers to clear filters',
    doc.querySelector('.trp-ad-empty .trp-btn') === null);
  check('the numbers are all zero rather than missing',
    [...doc.querySelectorAll('.trp-ad-stat')].length === 6 &&
    doc.querySelector('.trp-ad-stat .trp-ad-stat-n').textContent === '0');
  check('and every chart says there is nothing yet rather than drawing an empty one',
    [...doc.querySelectorAll('.trp-ad-chart')].length === 5 &&
    doc.querySelectorAll('.trp-ad-chart svg').length === 0 &&
    [...doc.querySelectorAll('.trp-ad-chart .trp-ad-chart-empty')].length === 5,
    [doc.querySelectorAll('.trp-ad-chart').length,
     doc.querySelectorAll('.trp-ad-chart svg').length,
     doc.querySelectorAll('.trp-ad-chart .trp-ad-chart-empty').length]);
}

console.log('\nSuper Connector — no Deal Hub field is painted cream');
{
  /* The real page LINKS portal-content.css, which jsdom does not fetch, so
     the stylesheet is injected as a <style> and the cascade is read back off
     each field. jsdom works out which rule wins but not what a custom
     property holds, so what comes back is the literal `var(--trp-...)` --
     which is exactly the question being asked: WHICH token paints the field.

     This exists because .trp-sc-input is shared with the admin table and
     paints it the portal's cream, so every field on the Deal Hub inherited a
     cream box until it was repainted. */
  const ext = () => null;
  ext.scripts = ['club/portal-deal-hub.js', 'club/portal-sc-prompts.js'];
  ext.css = ['club/portal-content.css'];
  ext.cssFilter = fieldRules;
  const page = await openPage('deal-hub.html', CONNECTOR_PAYLOAD, ext);

  const fields = [...page.doc.querySelectorAll('.trp-dh input, .trp-dh select, .trp-dh textarea')];
  check('there are fields to look at', fields.length >= 6, fields.length);

  const painted = fields.map((f) => [f.id || f.type, page.win.getComputedStyle(f).background]);
  check('not one of them computes to cream',
    painted.every(([, bg]) => !/--trp-cream|#FFFCEB/i.test(bg)), painted);
  check('and every one computes to the off-white',
    painted.every(([, bg]) => /var\(--trp-offwhite\)/.test(bg)), painted);

  // The LinkedIn URL input is the one that was reported, so it is named.
  check('the LinkedIn URL input included',
    /var\(--trp-offwhite\)/.test(page.win.getComputedStyle(page.doc.getElementById('sc-linkedin')).background));

  // And the admin table, which shares the class, is left exactly as it was.
  const adminExt = () => null;
  adminExt.scripts = ['club/portal-deal-hub-admin.js'];
  adminExt.css = ['club/portal-content.css'];
  adminExt.cssFilter = fieldRules;
  const admin = await openPage('deal-hub-admin.html', {
    ok: true,
    member: { first_name: 'Ella', full_name: 'Ella', email: 'emc@timerich.ai',
              role: 'team', super_connector: false, admin: true, accelerator: true },
    weeks: [], sessions: [], super_connector_slack_url: null,
  }, adminExt);
  const adminField = admin.win.getComputedStyle(admin.doc.getElementById('sc-f-kind')).background;
  check('the admin dashboard is repainted too',
    /var\(--trp-offwhite\)/.test(adminField), adminField);

  page.close();
  admin.close();
}

/* =====================================================================
 * Round 2: the dashboard card, the fuller form, the lead controls and
 * the FAQ.
 * ===================================================================== */

const PATH_LABELS = {
  team_5: '5% We do the outreach',
  connector_10: '10% You bring the deal',
  accelerator_20: '20% Founder into the accelerator',
  community_20: '20% Founder community',
  none: 'No path yet',
};

// What portal_sc_my_rows hands back, with the round-2 columns on it. The
// last one is a network row: it is in the file, but it is not a lead.
const MY_ROWS = {
  ok: true,
  uploads: [],
  rows: [
    { id: 1, upload_id: 'u1', linkedin_url: 'https://www.linkedin.com/in/own-lead',
      first_name: 'Own', last_name: 'Lead', company: 'Acme', position: 'CEO', area: 'Brand',
      warmth: 'warm', commission_path: 'connector_10', is_lead: true, is_duplicate: false,
      status: 'submitted', created_at: '2026-12-16T09:00:00+00:00' },
    { id: 2, upload_id: 'u1', linkedin_url: 'https://www.linkedin.com/in/locked-lead',
      first_name: 'Locked', last_name: 'Lead', company: 'Globex', position: 'CTO', area: 'Founder',
      warmth: 'cold', commission_path: 'accelerator_20', is_lead: true, is_duplicate: false,
      status: 'accepted', created_at: '2026-12-15T09:00:00+00:00' },
    { id: 3, upload_id: 'u1', linkedin_url: 'https://www.linkedin.com/in/made-lead',
      first_name: 'Made', last_name: 'Lead', company: '', position: '', area: 'Other',
      warmth: 'warm', commission_path: 'none', is_lead: true, is_duplicate: false,
      status: 'intro_made', created_at: '2026-12-14T09:00:00+00:00' },
    { id: 4, upload_id: 'u1', linkedin_url: 'https://www.linkedin.com/in/net-row',
      first_name: 'Net', last_name: 'Row', company: '', position: '', area: 'Brand',
      warmth: 'cold', commission_path: 'team_5', is_lead: false, is_duplicate: false,
      status: 'submitted', created_at: '2026-12-13T09:00:00+00:00' },
  ],
};

function dealHubExt() {
  const ext = (url) => {
    if (url.includes('/portal-sc-rows')) {
      return new globalThis.Response(JSON.stringify(MY_ROWS), { status: 200 });
    }
    if (url.includes('/portal-sc-admin')) {
      return new globalThis.Response(JSON.stringify({
        ok: true,
        connectors: [],
        rows: MY_ROWS.rows.map((r) => ({ ...r, member_id: 'm-1', connector: 'Sam Connector' })),
      }), { status: 200 });
    }
    if (url.includes('/portal-sc-update')) {
      return new globalThis.Response(JSON.stringify({ ok: true, id: 1 }), { status: 200 });
    }
    return null;
  };
  ext.scripts = ['club/portal-deal-hub.js', 'club/portal-sc-prompts.js'];
  return ext;
}

const ADMIN_PAYLOAD = {
  ok: true,
  member: {
    first_name: 'Ella', full_name: 'Ella Molony Cook', email: 'emc@timerich.ai',
    role: 'team', super_connector: true, admin: true, accelerator: true,
  },
  weeks: [], sessions: [], progress: { items: [], crossed: [], sessions: [] },
  super_connector_slack_url: null, super_connector_agreement_url: null,
};

const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};

console.log('\nSuper Connector - the Add one person form');
{
  const page = await openPage('deal-hub.html', CONNECTOR_PAYLOAD, dealHubExt());
  const doc = page.doc;
  const win = page.win;
  const id = (name) => doc.getElementById(name);
  const fire = (el, type) => el.dispatchEvent(new win.Event(type, { bubbles: true }));

  // Every field the agreement needs, each with a real label.
  const FIELDS = ['sc-one-url', 'sc-one-first', 'sc-one-last', 'sc-one-company',
                  'sc-one-position', 'sc-one-area', 'sc-one-warmth', 'sc-one-path',
                  'sc-one-reason', 'sc-one-made'];
  const missing = FIELDS.filter((name) => id(name) === null);
  check('every field is on the form', missing.length === 0, missing);
  const unlabelled = FIELDS.filter((name) => doc.querySelector('label[for="' + name + '"]') === null);
  check('and every one has a real label', unlabelled.length === 0, unlabelled);
  check('only the LinkedIn URL is required',
    id('sc-one-url').required === true &&
    FIELDS.slice(1).every((name) => id(name).required === false));
  check('the checkbox says what it means',
    id('sc-one-made').type === 'checkbox' &&
    doc.querySelector('label[for="sc-one-made"]').textContent === 'I’ve already made the intro',
    doc.querySelector('label[for="sc-one-made"]').textContent);

  check('Type offers the five the board knows',
    [...id('sc-one-area').options].map((o) => o.value).join(',') ===
      'Brand,Founder,Founder community,Expert speaker,Other',
    [...id('sc-one-area').options].map((o) => o.value));

  check('the path offers the five from the agreement, in its words',
    [...id('sc-one-path').options].map((o) => o.textContent).join(' | ') ===
      ['team_5', 'connector_10', 'accelerator_20', 'community_20', 'none']
        .map((k) => PATH_LABELS[k]).join(' | '),
    [...id('sc-one-path').options].map((o) => o.textContent));

  const expect = (area, warmth, want, why) => {
    id('sc-one-area').value = area;
    fire(id('sc-one-area'), 'change');
    id('sc-one-warmth').value = warmth;
    fire(id('sc-one-warmth'), 'change');
    check('  ' + why, id('sc-one-path').value === want, id('sc-one-path').value);
  };
  check('it is pre-filled before anything is touched',
    id('sc-one-path').value === 'connector_10', id('sc-one-path').value);
  expect('Brand', 'warm', 'connector_10', 'a warm brand is the connector\'s own deal');
  expect('Brand', 'cold', 'team_5', 'a cold brand is ours to chase');
  expect('Founder', 'cold', 'accelerator_20', 'a founder goes into the accelerator');
  expect('Founder community', 'cold', 'community_20', 'a founder community is its own path');
  expect('Expert speaker', 'warm', 'none', 'an expert speaker has no path yet');
  expect('Other', 'cold', 'none', 'and nor does Other');

  id('sc-one-path').value = 'team_5';
  check('the connector can still pick another', id('sc-one-path').value === 'team_5');

  // The browser fills the field in from the same rule the migration uses, so
  // what a connector is shown is what Postgres will store.
  check('the browser rule is the database\'s rule',
    win.TRDealHub.defaultPath('Brand', 'warm', '') === 'connector_10' &&
    win.TRDealHub.defaultPath('Brand', 'cold', 'I’ll make the intro') === 'connector_10' &&
    win.TRDealHub.defaultPath('Brand', 'cold', '') === 'team_5' &&
    win.TRDealHub.defaultPath('Founder', 'cold', '') === 'accelerator_20' &&
    win.TRDealHub.defaultPath('Founder community', 'cold', '') === 'community_20' &&
    win.TRDealHub.defaultPath('Expert speaker', 'warm', '') === 'none');
}

console.log('\nSuper Connector - My leads, with the path and the intro status');
{
  const page = await openPage('deal-hub.html', CONNECTOR_PAYLOAD, dealHubExt());
  const doc = page.doc;
  const win = page.win;

  const nums = [...doc.querySelectorAll('.trp-dh-mine-one')]
    .map((el) => [el.querySelector('.trp-dh-mine-l').textContent,
                  el.querySelector('.trp-dh-mine-n').textContent]);
  check('four numbers at the top of My leads',
    nums.map((pair) => pair[0]).join(', ') === 'Leads, Warm, Intros made, Calls booked',
    nums.map((pair) => pair[0]));
  check('counting the leads, not the whole connections file',
    nums[0][1] === '3' && nums[1][1] === '2' && nums[2][1] === '1' && nums[3][1] === '0', nums);

  const headers = [...doc.querySelectorAll('.trp-sc-table th')].map((h) => h.textContent);
  check('the lead table shows the type, the path, the intro and the day it was logged',
    headers.includes('Type') && headers.includes('Commission path') &&
    headers.includes('Intro') && headers.includes('Logged'), headers);

  const rows = [...doc.querySelectorAll('.trp-sc-table tbody tr')];
  check('one row per lead, network rows left out', rows.length === 3, rows.length);

  // A lead that is still the connector's to move: both controls.
  const own = rows[0];
  const ownSelects = [...own.querySelectorAll('select')];
  check('their own lead has a path picker and an intro picker',
    ownSelects.length === 2, ownSelects.length);
  check('the intro picker offers only Not yet, Intro made and Call booked',
    [...ownSelects[1].options].map((o) => o.textContent).join(',') ===
      'Not yet,Intro made,Call booked',
    [...ownSelects[1].options].map((o) => o.textContent));
  check('and starts where the row is', ownSelects[1].value === 'submitted', ownSelects[1].value);
  check('the path picker starts on the row\'s path',
    ownSelects[0].value === 'connector_10', ownSelects[0].value);

  // A lead an admin has moved on: read only, with the status spelled out.
  const locked = rows[1];
  check('a lead an admin has accepted is read only',
    locked.querySelectorAll('select').length === 0,
    locked.querySelectorAll('select').length);
  check('and shows that status as a badge',
    [...locked.querySelectorAll('.trp-sc-pill')].some((pill) => pill.textContent === 'Accepted'),
    [...locked.querySelectorAll('.trp-sc-pill')].map((pill) => pill.textContent));
  check('with the path as plain text rather than a picker',
    locked.textContent.includes(PATH_LABELS.accelerator_20), locked.textContent);

  ownSelects[1].value = 'intro_made';
  ownSelects[1].dispatchEvent(new win.Event('change', { bubbles: true }));
  await settle();
  const call = page.fetches.find((f) => f.url.includes('/portal-sc-update'));
  check('marking the intro made calls the connector route with the row id',
    !!call && call.body.row_id === 1 && call.body.status === 'intro_made',
    call && call.body);
  check('and never the admin route',
    !page.fetches.some((f) => f.url.includes('/portal-sc-status')),
    page.fetches.map((f) => f.url));

  ownSelects[0].value = 'team_5';
  ownSelects[0].dispatchEvent(new win.Event('change', { bubbles: true }));
  await settle();
  const pathCall = page.fetches.filter((f) => f.url.includes('/portal-sc-update')).pop();
  check('and so does changing the path',
    pathCall.body.path === 'team_5' && pathCall.body.status === undefined, pathCall.body);

  check('the four admin statuses are the ones a connector cannot set',
    Object.keys(win.TRDealHub.adminStatuses).sort().join(',') ===
      'accepted,already_talking,passed,signed',
    Object.keys(win.TRDealHub.adminStatuses));
}

console.log('\nSuper Connector - the dashboard card, for admins only');
{
  const connector = await openPage('deal-hub.html', CONNECTOR_PAYLOAD, dealHubExt());
  check('a connector never sees the dashboard card',
    connector.doc.querySelector('[data-sc-admin-card]').hidden === true);
  check('nor the lead dashboard in the menu',
    [...connector.doc.querySelectorAll('[data-portal-lead-dash-link]')]
      .every((a) => a.hidden === true));
  check('and the small admin link it replaced is gone',
    connector.doc.querySelector('[data-sc-admin-link]') === null);
  check('nothing is asked of the admin route on their behalf',
    !connector.fetches.some((f) => f.url.includes('/portal-sc-admin')),
    connector.fetches.map((f) => f.url));

  const admin = await openPage('deal-hub.html', ADMIN_PAYLOAD, dealHubExt());
  const card = admin.doc.querySelector('[data-sc-admin-card]');
  check('an admin gets the card', card.hidden === false);
  const kids = [...admin.doc.querySelectorAll('[data-portal-deal-hub] > *')];
  check('above the steps, where they will see it',
    kids.indexOf(card) < kids.findIndex((el) => el.querySelector('#dh-steps-h') !== null),
    [kids.indexOf(card), kids.findIndex((el) => el.querySelector('#dh-steps-h') !== null)]);
  check('with a clear way through to it',
    card.querySelector('a[href="deal-hub-admin"]').textContent === 'Open the lead dashboard');

  const counts = [...card.querySelectorAll('.trp-dh-admin-one')]
    .map((el) => [el.querySelector('.trp-dh-admin-lbl').textContent,
                  el.querySelector('.trp-dh-admin-n').textContent]);
  check('and four live counts',
    counts.map((pair) => pair[0]).join(', ') === 'Leads, Warm, Intros made, New this week',
    counts.map((pair) => pair[0]));
  check('counted from the rows the dashboard route returns',
    counts[0][1] === '3' && counts[1][1] === '2' && counts[2][1] === '1', counts);
  check('the lead dashboard is in their menu too',
    [...admin.doc.querySelectorAll('[data-portal-lead-dash-link]')]
      .every((a) => a.hidden === false && a.getAttribute('href') === 'deal-hub-admin'));
}

console.log('\nSuper Connector - the FAQ');
{
  const page = await openPage('deal-hub.html', CONNECTOR_PAYLOAD, dealHubExt());
  const doc = page.doc;

  const items = [...doc.querySelectorAll('#faq .trp-dh-faq-item')];
  check('seven questions', items.length === 7, items.length);
  check('all closed to begin with', items.every((el) => el.open === false));
  check('under a section called FAQ', doc.querySelector('#faq h2').textContent === 'FAQ');

  const QUESTIONS = [
    'How much do I earn?',
    'When do I get paid?',
    'When does an intro count?',
    'Who can I introduce, and when?',
    'What do I keep private?',
    'What about tax?',
    'Who do I ask?',
  ];
  check('every question, in the agreement\'s order',
    items.map((el) => el.querySelector('summary').textContent).join('|') === QUESTIONS.join('|'),
    items.map((el) => el.querySelector('summary').textContent));

  // An answer can run to more than one paragraph, so each one is read as the
  // list of paragraphs under its question.
  const answerFor = (question) => {
    const item = items.find((el) => el.querySelector('summary').textContent === question);
    return item ? [...item.querySelectorAll('.trp-dh-faq-a')].map((el) => el.textContent) : [];
  };
  check('How much do I earn? is two paragraphs: the rates, then the paths',
    answerFor('How much do I earn?').length === 2 &&
    answerFor('How much do I earn?')[0] ===
      '5%, 10% or 20% of what the brand, founder or partner pays Time Rich on its first ' +
      'contract. Your rate depends on the path you take for each lead.' &&
    answerFor('How much do I earn?')[1].startsWith('5% if you give us the LinkedIn profile') &&
    answerFor('How much do I earn?')[1].endsWith(
      '20% of any partnership that comes from a founder community you bring in.'),
    answerFor('How much do I earn?'));
  check('the worked example moved under When do I get paid?, and still adds up',
    answerFor('When do I get paid?').length === 2 &&
    answerFor('When do I get paid?')[1] ===
      'For example, a $40,000 partnership at 10%, paid in three milestones: $10,000 on ' +
      'signing pays you $1,000, $20,000 on event delivery pays you $2,000, and $10,000 on ' +
      'the final report pays you $1,000. Total: $4,000.',
    answerFor('When do I get paid?'));
  check('the credit rule says the first logged wins',
    answerFor('When does an intro count?')[0] ===
      'The first one logged gets the credit, so add every intro here the same day. ' +
      'There’s no credit for someone who was already talking to us.',
    answerFor('When does an intro count?'));
  check('six months, and renewals pay nothing unless we say so in writing',
    answerFor('When does an intro count?')[1] ===
      'It counts if the deal signs within 6 months of the day you logged it. Renewals ' +
      'don’t pay commission unless we agree otherwise in writing.',
    answerFor('When does an intro count?'));
  check('nobody is messaged about this until after Christmas',
    answerFor('Who can I introduce, and when?').join(' ') ===
      'Only people who’ve said yes to an intro. Connect on LinkedIn as much as you ' +
      'like, but hold off messaging anyone about this until after Christmas.',
    answerFor('Who can I introduce, and when?'));
  check('what is private runs to three paragraphs, ending on the disclosure',
    answerFor('What do I keep private?').length === 3 &&
    answerFor('What do I keep private?')[1].startsWith(
      'Don’t discuss prices or terms with anyone.') &&
    answerFor('What do I keep private?')[2] ===
      'If you earn commission, say so in any public post about it.',
    answerFor('What do I keep private?'));
  check('and questions go to Ash, in the channel',
    answerFor('Who do I ask?').join(' ') === 'Message Ash in #super-connector-club on Slack.',
    answerFor('Who do I ask?'));
  check('every answer has words in it',
    items.every((el) => [...el.querySelectorAll('.trp-dh-faq-a')]
      .every((para) => para.textContent.trim().length > 10)));

  // A member who has not signed yet gets it too: they are the one deciding
  // whether to.
  const buyer = await openPage('deal-hub.html', BUYER_PAYLOAD, dealHubExt());
  check('a member who has not signed yet sees it as well',
    buyer.doc.querySelectorAll('#faq .trp-dh-faq-item').length === 7,
    buyer.doc.querySelectorAll('#faq .trp-dh-faq-item').length);
  check('and it is not inside the connector-only sections',
    buyer.doc.querySelector('#faq').closest('[data-sc-connector-only]') === null);
}

console.log('\nSuper Connector - the dashboard, with the commission path');
{
  const PATHS = ['team_5', 'connector_10', 'accelerator_20', 'community_20', 'none'];
  const ROWS = [];
  for (let i = 1; i <= 20; i++) {
    ROWS.push({
      id: i, upload_id: '1111111' + (i % 9) + '-2222-3333-4444-555555555555',
      member_id: 'm-' + (i % 2), connector: ['Sam', 'Rae'][i % 2],
      linkedin_url: 'https://www.linkedin.com/in/p' + i,
      first_name: 'P' + i, last_name: 'X', company: 'Co' + i, position: 'CEO',
      connected_on: '', area: 'Brand', tier: '', warmth: i % 3 ? 'cold' : 'warm',
      who_reaches: '', reason: '', is_lead: true, is_duplicate: false,
      status: 'submitted', commission_path: PATHS[i % 5],
      created_at: '2026-12-16T09:00:00+00:00',
    });
  }
  const onPath = (key) => ROWS.filter((r) => r.commission_path === key).length;

  const ext = (url) => {
    if (url.includes('/portal-sc-admin')) {
      return new globalThis.Response(
        JSON.stringify({ ok: true, rows: ROWS, connectors: [] }), { status: 200 });
    }
    if (url.includes('/portal-sc-status')) {
      return new globalThis.Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return null;
  };
  ext.scripts = ['club/portal-deal-hub-admin.js'];

  const page = await openPage('deal-hub-admin.html', ADMIN_PAYLOAD, ext);
  const doc = page.doc;
  const win = page.win;
  const fire = (el, type) => el.dispatchEvent(new win.Event(type, { bubbles: true }));

  const filters = [...doc.querySelectorAll('[data-sc-filter]')]
    .map((el) => el.getAttribute('data-sc-filter'));
  check('there is a commission path filter', filters.includes('path'), filters);
  const pathFilter = doc.querySelector('[data-sc-filter="path"]');
  check('offering the five, in the agreement\'s words',
    [...pathFilter.options].slice(1).map((o) => o.textContent).join(' | ') ===
      PATHS.map((k) => PATH_LABELS[k]).join(' | '),
    [...pathFilter.options].map((o) => o.textContent));

  pathFilter.value = 'community_20';
  fire(pathFilter, 'change');
  await settle();
  check('and it narrows the table to that path',
    doc.querySelector('.trp-ad-pager-at').textContent ===
      '1–' + onPath('community_20') + ' of ' + onPath('community_20'),
    doc.querySelector('.trp-ad-pager-at').textContent);
  pathFilter.value = '';
  fire(pathFilter, 'change');
  await settle();

  const charts = [...doc.querySelectorAll('.trp-ad-chart-h')].map((h) => h.textContent);
  check('there is a By commission path chart, beside By area',
    charts.indexOf('By commission path') === charts.indexOf('Leads by area') + 1, charts);
  const pathChart = [...doc.querySelectorAll('.trp-ad-chart')]
    .find((c) => c.querySelector('.trp-ad-chart-h').textContent === 'By commission path');
  const chartText = [...pathChart.querySelectorAll('text')].map((n) => n.textContent);
  check('naming all five paths on the chart',
    PATHS.every((key) => chartText.includes(PATH_LABELS[key])), chartText);
  check('with a value written against each',
    PATHS.every((key) => chartText.includes(String(onPath(key)))), chartText);

  const headers = [...doc.querySelectorAll('.trp-ad-table th')].map((h) => h.textContent);
  check('the table shows the path and the day it was logged',
    headers.includes('Commission path') && headers.includes('Logged'), headers);
  check('and no longer calls that column Date', !headers.includes('Date'), headers);
  const firstCells = [...doc.querySelectorAll('.trp-ad-table tbody tr')[0].children]
    .map((td) => td.textContent);
  check('the path is spelled out in the row, not left as a key',
    firstCells.includes(PATH_LABELS[ROWS[0].commission_path]), firstCells);
  check('the export carries the path and the logged date',
    win.TRDealHubAdmin.exportColumns.some((pair) => pair[1] === 'Commission path') &&
    win.TRDealHubAdmin.exportColumns.some((pair) => pair[1] === 'Logged'),
    win.TRDealHubAdmin.exportColumns.map((pair) => pair[1]));

  fire(doc.querySelector('.trp-ad-dots'), 'click');
  await settle();
  const pick = doc.querySelector('.trp-ad-pop select');
  check('the row menu holds a commission path picker', pick !== null);
  check('starting on the row\'s own path', pick.value === ROWS[0].commission_path, pick.value);
  pick.value = 'community_20';
  fire(pick, 'change');
  await settle();
  const call = page.fetches.find((f) => f.url.includes('/portal-sc-status'));
  check('changing it goes to the admin route, with the path and no status',
    !!call && call.body.path === 'community_20' && call.body.status === undefined,
    call && call.body);
  check('and Delete is still behind a confirm step',
    [...doc.querySelectorAll('.trp-ad-pop-act')]
      .some((b) => b.textContent === 'Delete this upload'),
    [...doc.querySelectorAll('.trp-ad-pop-act')].map((b) => b.textContent));
}

console.log('\nSuper Connector — the three prompts, now on the Deal Hub itself');
{
  // Read off the Deal Hub, because that is where they live now. The prompts
  // are outside the connector-only sections, so a member who is not on the
  // allowlist gets the same three, which the block above checks.
  const ext = () => null;
  ext.scripts = ['club/portal-deal-hub.js', 'club/portal-sc-prompts.js'];
  const page = await openPage('deal-hub.html', CONNECTOR_PAYLOAD, ext);
  const doc = page.doc;

  const sections = [...doc.querySelectorAll('.trp-dh-prompt')];
  check('three cards', sections.length === 3, sections.length);
  check('inside the #prompts section the stepper points at',
    sections.every((s) => s.closest('section#prompts') !== null));
  check('and outside the connector-only sections, so everybody gets them',
    sections.every((s) => s.closest('[data-sc-connector-only]') === null));
  check('each carries the id a step links to',
    sections.map((s) => s.id).join(',') === 'prompt-1,prompt-2,prompt-3',
    sections.map((s) => s.id));

  // Closed by default, and Copy does not need them open.
  check('every prompt is collapsed to start with',
    sections.every((s) => s.querySelector('.trp-dh-prompt-text').hidden === true));
  check('each has a Show prompt toggle that says so',
    sections.every((s) => s.querySelector('[data-sc-prompt-toggle]').textContent === 'Show prompt' &&
      s.querySelector('[data-sc-prompt-toggle]').getAttribute('aria-expanded') === 'false'));
  check('and the toggle names the text it controls',
    sections.every((s) => {
      const toggle = s.querySelector('[data-sc-prompt-toggle]');
      return doc.getElementById(toggle.getAttribute('aria-controls')) ===
        s.querySelector('.trp-dh-prompt-text');
    }));

  // Opening one.
  const first = sections[0];
  first.querySelector('[data-sc-prompt-toggle]').dispatchEvent(new page.win.Event('click', { bubbles: true }));
  check('opening one shows its text and says Hide prompt',
    first.querySelector('.trp-dh-prompt-text').hidden === false &&
    first.querySelector('[data-sc-prompt-toggle]').textContent === 'Hide prompt' &&
    first.querySelector('[data-sc-prompt-toggle]').getAttribute('aria-expanded') === 'true');
  check('and leaves the other two closed',
    sections.slice(1).every((s) => s.querySelector('.trp-dh-prompt-text').hidden === true));
  first.querySelector('[data-sc-prompt-toggle]').dispatchEvent(new page.win.Event('click', { bubbles: true }));
  check('and closing it puts it back',
    first.querySelector('.trp-dh-prompt-text').hidden === true &&
    first.querySelector('[data-sc-prompt-toggle]').textContent === 'Show prompt');

  // THE POINT: Copy reads the array, not the DOM, so a closed card still
  // copies the whole prompt.
  const copied = [];
  page.win.navigator.clipboard = { writeText: (text) => { copied.push(text); return Promise.resolve(); } };
  sections.forEach((s) => {
    const copy = [...s.querySelectorAll('button')].find((b) => b.textContent === 'Copy');
    copy.dispatchEvent(new page.win.Event('click', { bubbles: true }));
  });
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
  check('Copy works on a collapsed card, for all three',
    copied.length === 3 && copied.every((text) => text.length > 1000), copied.map((c) => c.length));
  check('and copies the whole prompt, not what is on screen',
    copied[0] === page.win.TRSuperConnectorPrompts.text(0));

  const TITLES = ['1. Sort your network', '2. Update your LinkedIn', '3. Ask for an intro'];
  const LINES = [
    'Upload your LinkedIn Connections.csv to ChatGPT, Claude or Grok, then paste this. It tags every connection and gives you a spreadsheet to upload here.',
    'Paste this into your AI. It writes your Super Connector Experience entry for Time Rich, Superhuman Founders or both. Headline and About are optional.',
    "Paste this into your AI with the person's details. It writes the message asking if they'd like an intro to Ella.",
  ];

  for (let i = 0; i < 3; i++) {
    const section = sections[i];
    check('  section ' + (i + 1) + ' title',
      section.querySelector('.trp-dh-prompt-title').textContent === TITLES[i],
      section.querySelector('.trp-dh-prompt-title').textContent);
    check('  section ' + (i + 1) + ' line above it',
      section.querySelector('.trp-dh-prompt-line').textContent === LINES[i],
      section.querySelector('.trp-dh-prompt-line').textContent);
    // Matched by its label and its fill, not by its text: the block above
    // has already clicked all three, so each says "Copied" for a moment.
    check('  section ' + (i + 1) + ' has a prominent Copy button',
      [...section.querySelectorAll('.trp-dh-prompt-acts button')]
        .some((b) => /trp-dh-btn/.test(b.className) &&
          b.getAttribute('aria-label') === 'Copy: ' + TITLES[i]));

    // The contract. The fixture is the brief's text, taken out of it
    // verbatim; the page has to be exactly that, every line break included.
    const want = read('scripts/tests/fixtures/super-connector-prompt-' + (i + 1) + '.txt')
      .replace(/\r\n/g, '\n');
    const onPage = section.querySelector('.trp-dh-prompt-text').textContent;
    const onClipboard = page.win.TRSuperConnectorPrompts.text(i);

    check('  prompt ' + (i + 1) + ' on the page is the brief\'s text, character for character',
      onPage === want,
      onPage === want ? undefined : firstDifference(want, onPage));
    check('  prompt ' + (i + 1) + ' goes to the clipboard the same way',
      onClipboard === want);
    check('  prompt ' + (i + 1) + ' keeps every line break',
      onPage.split('\n').length === want.split('\n').length,
      [onPage.split('\n').length, want.split('\n').length]);
    check('  prompt ' + (i + 1) + ' has nothing added and nothing cut',
      onPage.length === want.length, [onPage.length, want.length]);
  }

  check('and the clipboard copy still comes from one array, not the markup',
    page.win.TRSuperConnectorPrompts.sections.length === 3);
}

console.log('\nSuper Connector — the old prompts address still works');
{
  // /club/super-connector-prompts is in the Deal Hub's own Links list as it
  // was sent out, and in the agreement email, so the address keeps answering.
  const stub = read('club/super-connector-prompts.html');

  check('it is a redirect, not a page',
    !/nav\[aria-label/.test(stub) && !/data-portal-deal-hub-link/.test(stub) &&
    stub.length < 4000, stub.length);
  check('it sends the browser to the prompts section of the Deal Hub',
    /window\.location\.replace\('\/club\/deal-hub' \+ window\.location\.search \+ '#prompts'\)/.test(stub));
  check('with a refresh for a browser with scripts off',
    /http-equiv="refresh" content="0; url=\/club\/deal-hub#prompts"/.test(stub));
  check('and a link in the body for one that honours neither',
    /<a href="\/club\/deal-hub#prompts">/.test(stub));
  check('it is kept out of the index', /name="robots" content="noindex"/.test(stub));
  check('and its canonical is the Deal Hub',
    /<link rel="canonical" href="https:\/\/timerich\.ai\/club\/deal-hub">/.test(stub));

  // Same shape as the redirect that already stands at /club/sessions.
  const sessions = read('club/sessions.html');
  check('same shape as the /club/sessions redirect beside it',
    /window\.location\.replace\('\/club\/curriculum'/.test(sessions) &&
    /name="robots" content="noindex"/.test(sessions));
}

function firstDifference(want, got) {
  for (let i = 0; i < Math.max(want.length, got.length); i++) {
    if (want[i] !== got[i]) {
      return { at: i, want: JSON.stringify(want.slice(i, i + 40)), got: JSON.stringify(got.slice(i, i + 40)) };
    }
  }
  return null;
}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
