// The portal top nav: four places, and the one you are on is a filled green
// pill.
//
// This suite used to pin the opposite — a tab was text with a 2px line under
// it, and the assertions here said in so many words that it was "never a
// filled pill". The redesign puts the fill back, because a line read as a
// link rather than as a place. What is left of the old shape is the part
// that was right either way: the effect costs no layout, hover and keyboard
// focus behave the same, and the mobile slide-out menu keeps its own classes.
//
// The menu is four places now. Live Sessions and Prompts are not in it —
// both pages are still served, they are just reached from the course rather
// than steered to — and Club, Accelerator and Resources are. The fourth is
// Deal Hub, for the Super Connector Club: it ships hidden on every page and
// portal-access.js shows it only to a Super Connector or an admin. Members
// (Soon) is gone from the menu entirely; club/members.html is still served
// and is simply no longer steered to, the same as Prompts and Sessions.
//
// jsdom does no layout and no painting, so what is checked here is the shape
// the look depends on, not the look.
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL('../../' + p, import.meta.url), 'utf8');

// club/index.html is the Club home. Prompts is still here, still carrying
// the menu, just no longer in it. Sessions is not: Live Sessions is gone
// and club/sessions.html is a redirect to the Curriculum.
const PAGES = ['index', 'dashboard', 'curriculum', 'resources', 'prompts', 'members'];

// What the menu is, in order, on every page.
const MENU = [
  // Club is the one absolute link: /club is the Club home itself now, which
  // is club/index.html. The public application form moved to /clubform and
  // is not in here at all -- the portal menu never points a member at it.
  //
  // The rest are extensionless. The .html files are all still served, so an
  // old bookmark still works, but nothing in the portal links to one.
  { href: '/club', label: 'Club' },
  { href: 'curriculum', label: 'Accelerator' },
  { href: 'resources', label: 'Resources' },
  // Hidden in the markup on every page. Only a Super Connector or an admin
  // is ever shown it, and that is decided from the payload, not here.
  { href: 'deal-hub', label: 'Deal Hub', hidden: true },
  // The admin lead dashboard, beside it. Shown only to an admin, and again
  // that is decided from the payload.
  { href: 'deal-hub-admin', label: 'Lead dashboard', hidden: true },
];

// Which menu entry is lit on each page. Live Sessions and Prompts sit under
// the Accelerator, whose link points at the curriculum. The dashboard page
// is no longer a destination, so its own menu points there too. Resources
// has its own entry now, so it lights that rather than the Accelerator.
//
// The Club home's file is club/index.html and the address it is lit by is
// /club, which is the same page.
//
// members is deliberately absent. Its own entry is gone from the menu, and
// nothing else on that page is the page you are on, so nothing is lit.
const LIT = {
  index: '/club',
  dashboard: 'curriculum',
  curriculum: 'curriculum',
  prompts: 'curriculum',
  resources: 'resources',
};

const SRC = read('club/portal-tailwind-src.css');
const BUILT = read('club/portal.css');

// Whitespace between declarations differs between the source and the build,
// so both are squashed before anything is matched against them.
const tight = (css) => css.replace(/\s+/g, '');
const SRC_T = tight(SRC);
const BUILT_T = tight(BUILT);

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra !== undefined ? '  -> ' + JSON.stringify(extra) : '')); }
}

const docs = {};
for (const name of PAGES) docs[name] = new JSDOM(read('club/' + name + '.html')).window.document;

const navOf = (d) => d.querySelector('nav[aria-label="Portal"]');
const menuOf = (d) => d.getElementById('mobile-menu');

console.log('\nThe menu is the same five places on every page');
{
  for (const name of PAGES) {
    const links = [...navOf(docs[name]).querySelectorAll('a')];
    const label = (a) => a.textContent.trim().replace(/\s+/g, ' ');
    check(name + ': all five links, in order',
      JSON.stringify(links.map((a) => [a.getAttribute('href'), label(a)])) ===
      JSON.stringify(MENU.map((m) => [m.href, m.label])),
      links.map((a) => [a.getAttribute('href'), label(a)]));

    // Every entry the menu only shows some members ships hidden, in both
    // menus, so nobody sees it before the payload has been read.
    for (const entry of MENU.filter((m) => m.hidden)) {
      const both = [...docs[name].querySelectorAll('a[href="' + entry.href + '"]')];
      check(name + ': ' + entry.label + ' ships hidden in both menus',
        both.length === 2 && both.every((a) => a.hasAttribute('hidden')),
        both.map((a) => a.hasAttribute('hidden')));
    }

    // The two that came out. Checked by href so a stray "Prompts" in body
    // copy somewhere cannot fail this.
    const hrefs = links.map((a) => a.getAttribute('href'));
    check(name + ': Live Sessions and Prompts are not in it',
      ['sessions', 'prompts', 'sessions.html', 'prompts.html']
        .every((h) => !hrefs.includes(h)), hrefs);

    const mhrefs = [...menuOf(docs[name]).querySelectorAll('nav a')].map((a) => a.getAttribute('href'));
    check(name + ': nor in the phone menu',
      JSON.stringify(mhrefs) === JSON.stringify(MENU.map((m) => m.href)), mhrefs);
  }

  // Prompts is still served; only the way in changed. Sessions is a
  // redirect now, and it still answers at its old address.
  check('prompts.html is still here', docs.prompts.querySelector('title') !== null);
  check('and sessions.html still answers, as a redirect',
    /url=\/club\/curriculum/.test(read('club/sessions.html')));
}

console.log('\nNo portal page links to a .html address');
{
  /* Every .html file is still there and still served -- renaming them would
     break every bookmark and every link already emailed out. What changed is
     that nothing in the portal POINTS at one any more, so a member moving
     through the site only ever sees the clean address. A link that goes back
     to the .html form is this regressing.

     Off-site links are skipped: what a partner serves is their business. */
  const dotHtml = /^(?!https?:|mailto:)[^:]*\.html(?:[?#]|$)/;
  for (const name of PAGES.concat(['signin'])) {
    const d = name === 'signin'
      ? new JSDOM(read('club/signin.html')).window.document
      : docs[name];
    const bad = [...d.querySelectorAll('a[href]')]
      .map((a) => a.getAttribute('href'))
      .filter((h) => dotHtml.test(h));
    check(name + ': no link on the page ends in .html', bad.length === 0, bad);
  }
}

console.log('\nThe page you are on is marked, in both menus');
{
  for (const name of PAGES) {
    for (const [what, root] of [['top nav', navOf(docs[name])], ['phone menu', menuOf(docs[name])]]) {
      const marked = [...root.querySelectorAll('[aria-current]')];

      // The Members page has no entry of its own in the menu any more, and
      // nothing else on it is the page you are on, so nothing is lit.
      if (!LIT[name]) {
        check(name + ': nothing in the ' + what + ' is marked current',
          marked.length === 0, marked.map((a) => a.getAttribute('href')));
        continue;
      }

      check(name + ': exactly one entry in the ' + what + ' is current',
        marked.length === 1, marked.map((a) => a.getAttribute('href')));
      check(name + ': and it is the right one',
        marked.length === 1 && marked[0].getAttribute('href') === LIT[name],
        marked.map((a) => a.getAttribute('href')));

      // "page" is a claim about this document, so it is only used where the
      // link really is this page. Live Sessions and Prompts sit in the
      // Accelerator without being the curriculum, so they get the generic
      // "current item in this set" instead. The Club home is its own page
      // even though its link is /club rather than /index.
      const want = (LIT[name] === name || LIT[name] === '/' + name || name === 'index') ? 'page' : 'true';
      check(name + ': marked aria-current="' + want + '" in the ' + what,
        marked.length === 1 && marked[0].getAttribute('aria-current') === want,
        marked.map((a) => a.getAttribute('aria-current')));
    }
  }
}

console.log('\nThe active tab is a filled pill, and the quiet ones are not');
{
  for (const name of PAGES) {
    const nav = navOf(docs[name]);
    const active = nav.querySelector('.trp-nav-link[aria-current]');

    // Members lights nothing now, so there is no pill on it to look at.
    if (!LIT[name]) {
      check(name + ': no tab is filled, because none of them is this page',
        active === null && [...nav.querySelectorAll('.trp-nav-link')].every((a) => !/\bbg-/.test(a.className)));
      continue;
    }

    // Medium, not semibold. The second pass took the weight down across the
    // portal, and the weight is set by a utility in the markup, which beats
    // the stylesheet's own font-weight — so the markup is where it is
    // really decided and the only place worth checking.
    check(name + ': it is medium weight, not bold',
      /\bfont-medium\b/.test(active.className) && !/\bfont-semibold\b/.test(active.className),
      active.className);
    // The fill is the stylesheet's, not a utility: one rule to change, and
    // it cannot drift from page to page.
    check(name + ': the fill is not written into the markup',
      !/\bbg-/.test(active.className), active.className);

    const idle = [...nav.querySelectorAll('.trp-nav-link')].filter((a) => a !== active);
    check(name + ': no quiet tab carries a fill of its own',
      idle.every((a) => !/\bbg-/.test(a.className)),
      idle.map((a) => a.className).filter((c) => /bg-/.test(c)));
    check(name + ': the quiet tabs go to full ink on hover',
      idle.every((a) => /\btext-brand-ink\/70\b/.test(a.className) &&
        /\bhover:text-brand-ink\b/.test(a.className)));
  }
}

console.log('\nThe pill, in the stylesheet');
{
  check('a tab is a pill-shaped box with a 44px tap target',
    SRC_T.includes('.trp-nav-link{position:relative;display:inline-flex;align-items:center;min-height:44px;border-radius:999px;'),
    (SRC.match(/\.trp-nav-link \{[\s\S]*?\}/) || [])[0]);

  // The brand green and the paper, both by token, which is what makes the
  // pill invert on the dark theme without a rule of its own.
  check('the page you are on is filled with the brand green',
    SRC_T.includes('background:rgb(var(--c-green));color:rgb(var(--c-bg));font-weight:500;'),
    (SRC.match(/\.trp-nav-link\[aria-current='page'\],[\s\S]*?\}/) || [])[0]);
  check('and the fill covers hover and focus too, so it cannot be lifted off it',
    SRC_T.includes(".trp-nav-link[aria-current='page'],.trp-nav-link[aria-current='page']:hover,.trp-nav-link[aria-current='page']:focus-visible{"));

  // A quiet tab lifts on a tint. Hover and focus are one rule so they can
  // never drift apart, which is the one thing the old suite got right.
  check('a quiet tab lifts on a tint, on hover and on keyboard focus alike',
    SRC_T.includes('.trp-nav-link:hover,.trp-nav-link:focus-visible{background:rgb(var(--c-rule)/.06);}'),
    (SRC.match(/\.trp-nav-link:hover,[\s\S]*?\}/) || [])[0]);

  check('the transition is colour only, so nothing moves',
    SRC_T.includes('transition:color200msease,background-color200msease;'));
  check('the focus ring the page already had is left alone',
    !/\.trp-nav-link[^{]*\{[^}]*outline/.test(SRC));

  // The shape that was replaced. If this ever comes back, the two will
  // fight: a line under a filled pill.
  check('the old underline is gone from the source',
    !SRC.includes('--trp-nav-line') && !/\.trp-nav-link::after/.test(SRC));
  check('and from the build',
    !BUILT.includes('--trp-nav-line') && !BUILT_T.includes('.trp-nav-link:after{'));
}

console.log('\nThe build matches the source');
{
  check('the built stylesheet carries the pill radius',
    BUILT_T.includes('.trp-nav-link{') && /\.trp-nav-link\{[^}]*border-radius:999px/.test(BUILT_T),
    (BUILT.match(/\.trp-nav-link\{[^}]*\}/) || [])[0]);
  check('and the green fill on the active tab',
    /\.trp-nav-link\[aria-current=page\][^{]*\{[^}]*background:rgb\(var\(--c-green\)\)/.test(BUILT_T),
    (BUILT.match(/\.trp-nav-link\[aria-current=page\][^{]*\{[^}]*\}/) || [])[0]);
  check('and the quiet tab’s hover tint',
    /\.trp-nav-link:focus-visible,\.trp-nav-link:hover\{background:rgb\(var\(--c-rule\)\/\.06\)\}/.test(BUILT_T) ||
    /\.trp-nav-link:hover,\.trp-nav-link:focus-visible\{background:rgb\(var\(--c-rule\)\/\.06\)\}/.test(BUILT_T),
    (BUILT.match(/\.trp-nav-link:[a-z-]*(,\.trp-nav-link:[a-z-]*)?\{[^}]*\}/) || [])[0]);
}

console.log('\nMembers is out of the menu, Deal Hub is in it');
{
  for (const name of PAGES) {
    for (const [what, root] of [['top nav', navOf(docs[name])], ['phone menu', menuOf(docs[name])]]) {
      // Gone, with the purple Soon pill that went with it. club/members.html
      // is still served and still answers; it is simply not steered to.
      check(name + ': no Members link in the ' + what,
        root.querySelector('[data-portal-members-link]') === null &&
        root.querySelector('a[href="members"]') === null);
      check(name + ': and no Soon pill left in the ' + what,
        root.querySelector('.trp-soon') === null);

      // Deal Hub takes its place, hidden until portal-access.js reads the
      // payload and finds a Super Connector or an admin.
      const hub = root.querySelector('[data-portal-deal-hub-link]');
      check(name + ': the ' + what + ' carries the Deal Hub link',
        hub !== null && hub.getAttribute('href') === 'deal-hub' &&
        hub.textContent.trim().replace(/\s+/g, ' ') === 'Deal Hub');
      check(name + ': and it ships hidden (' + what + ')',
        hub !== null && hub.hasAttribute('hidden'));
    }
  }

  // [hidden] does not win on its own here: Tailwind's .flex on the phone-menu
  // link and .trp-nav-link's own display both beat it. These rules are what
  // actually keep the link out of the menu.
  const CONTENT = read('club/portal-content.css');
  check('the stylesheet makes [hidden] beat the nav link’s own display',
    /\[data-portal-deal-hub-link\]\[hidden\][\s\S]{0,140}display:\s*none\s*!important/.test(CONTENT),
    (CONTENT.match(/\[data-portal-deal-hub-link\]\[hidden\][^}]*\}/) || [])[0]);
  check('and the same for the accelerator links, which come out of a connector’s menu',
    /\[data-portal-accelerator-link\]\[hidden\]/.test(CONTENT));
  check('nothing hides the old Members link any more',
    !/\[data-portal-members-link\]\[hidden\]\s*\{\s*display:\s*none/.test(CONTENT),
    (CONTENT.match(/\[data-portal-members-link\]\[hidden\][^}]*\}/) || [])[0]);

  // Club, Accelerator and Resources are all marked, so a Super Connector who
  // has not bought a seat is not left with three links that bounce them.
  // Scoped to the two menus: the footer's "Give feedback" carries the same
  // attribute for the same reason, and portal-footer.test.mjs pins that end.
  for (const name of PAGES) {
    for (const [what, root] of [['top nav', navOf(docs[name])], ['phone menu', menuOf(docs[name])]]) {
      const marked = [...root.querySelectorAll('[data-portal-accelerator-link]')]
        .map((a) => a.getAttribute('href'));
      check(name + ': the three accelerator links are marked in the ' + what,
        JSON.stringify(marked) === JSON.stringify(['/club', 'curriculum', 'resources']),
        marked);
    }
  }
}

console.log('\nThe wordmark goes to the Club home');
{
  for (const name of PAGES) {
    const marks = [...docs[name].querySelectorAll('a.trp-wordmark')];
    check(name + ': both wordmarks point at /club',
      marks.length === 2 && marks.every((a) => a.getAttribute('href') === '/club'),
      marks.map((a) => a.getAttribute('href')));
  }
}

console.log('\nThe Accelerator has no Dashboard option');
{
  for (const name of PAGES) {
    const row = docs[name].querySelector('nav.trp-subnav');
    check(name + ': carries no second row', row === null);
    const labels = [...docs[name].querySelectorAll('a')].map((a) => a.textContent.trim());
    check(name + ': no link is labelled Dashboard',
      !labels.some((label) => label === 'Dashboard' || label.startsWith('Dashboard ')),
      labels.filter((label) => /Dashboard/i.test(label)));
  }
}

console.log('\nThe phone menu keeps its own classes');
{
  for (const name of PAGES) {
    const menu = menuOf(docs[name]);
    check(name + ': the slide-out menu uses none of the nav-link styling',
      menu !== null && menu.querySelectorAll('.trp-nav-link').length === 0,
      menu && menu.querySelectorAll('.trp-nav-link').length);
    // Its own filled row is the brand green too, so the two menus agree.
    // Members lights nothing now, so there is no filled row on it.
    const current = menu.querySelector('[aria-current]');
    if (!LIT[name]) {
      check(name + ': and nothing in it is filled, because none of it is this page',
        current === null);
      continue;
    }
    check(name + ': and marks the current page with the same green',
      /\bbg-brand-green\b/.test(current.className) && /\btext-brand-bg\b/.test(current.className),
      current.className);
  }
}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
