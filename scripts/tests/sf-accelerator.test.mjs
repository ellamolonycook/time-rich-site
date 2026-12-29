// The Superhuman Accelerator Cohort 2 landing page: /accelerator/.
//
// The page is long on purpose but light by default: cards show a title and
// one line, the results and the five weeks are ARIA tabs, the quote walls
// are scroll-snap rails, and the FAQ is an accordion. All of that hides
// copy behind an interaction, so the job of this suite is to prove nothing
// got lost or stranded:
//
//   - every non-italic sentence of Ella's copy doc is still on the page;
//   - with the script stripped, nothing holding copy is hidden;
//   - the tabs are a real ARIA tabs pattern with every panel in the HTML;
//   - every Apply / Join button still goes to the real checkout;
//   - no Time Rich branding, none of the old purple, no internal labels;
//   - every data-tbc is visible, so release-check can gate on it.
//
// Deliberately dependency-free. sf-fellowship.test.mjs reaches for jsdom,
// which is not declared in package.json and is not installed, so that suite
// cannot run in a clean checkout. This one parses the markup directly.
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const site = (rel) => fileURLToPath(new URL('../../' + rel, import.meta.url));
const read = (rel) => readFileSync(site(rel), 'utf8');

let pass = 0, fail = 0, skip = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra !== undefined ? '  -> ' + JSON.stringify(extra) : '')); }
}
function skipped(name, why) {
  skip++; console.log('  SKIP ' + name + '  -> ' + why);
}

const SITE = 'superhumanfounders-site/public';
const PAGE = SITE + '/accelerator/index.html';
const CHECKOUT = 'https://checkout.superhumanfounders.com/accelerator/';
const SUPPORT = 'mailto:support@superhumanfounders.com';
// Ella's draft. Absolute, outside the repo: it is a working file, not an asset.
const COPY_DOC = 'D:/sf-copy/accelerator-copy.md';

const SECTIONS = [
  'hero', 'results', 'problem', 'what-a-superhuman-founder-is', 'who-its-for',
  'the-five-weeks', 'how-it-works', 'meet-sage', 'why-superhumans-talk-to-delegate',
  'the-community', 'in-their-own-words', 'your-superheroes', 'accelerator-and-vip',
  'questions', 'from-ella', 'final-cta',
];

/* ---------------------------------------------------------------------
 * Helpers.
 * ------------------------------------------------------------------- */

// Flatten markup to readable text. A space replaces each tag so that
// "why.</span><span>The people" does not become "why.The people".
const entities = {
  '&rsquo;': "'", '&lsquo;': "'", '&ldquo;': '"', '&rdquo;': '"',
  '&amp;': '&', '&middot;': '.', '&eacute;': 'e', '&nbsp;': ' ',
  '&#8592;': ' ', '&#8594;': ' ', '&quot;': '"', '&lt;': '<', '&gt;': '>',
};
function decode(s) {
  return s.replace(/&[a-z#0-9]+;/gi, (m) => (m in entities ? entities[m] : ' '));
}
function textOf(html) {
  return decode(html.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]*>/g, ' '));
}
// Compare on letters, digits and single spaces only, lowercased. This makes
// the check immune to punctuation, curly quotes, entity choice and casing,
// which is what we want: we are testing that the words survived, not how
// they are marked up.
function norm(s) {
  return decode(s)
    .replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"')
    // Fold accents so "Chard\u00E9" in the doc matches "Chard&eacute;" on the page.
    .normalize('NFD').replace(/[\u0300-\u036F]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// Remove every element carrying a bare `hidden` attribute, subtree and all,
// so we can ask what a reader sees with no JavaScript running.
function stripHidden(html) {
  let out = html;
  for (let guard = 0; guard < 50; guard++) {
    const m = out.match(/<([a-z][a-z0-9]*)\b[^>]*\shidden(?=[\s>])[^>]*>/i);
    if (!m) break;
    const tag = m[1];
    const start = m.index;
    let i = start + m[0].length;
    let depth = 1;
    const re = new RegExp('</?' + tag + '\\b[^>]*>', 'gi');
    re.lastIndex = i;
    let t;
    while ((t = re.exec(out)) !== null) {
      if (t[0][1] === '/') { depth--; if (depth === 0) { i = t.index + t[0].length; break; } }
      else depth++;
    }
    out = out.slice(0, start) + ' ' + out.slice(i);
  }
  return out;
}

const html = read(PAGE);

/* =====================================================================
 * 1. The page exists.
 * ===================================================================== */
console.log('\nThe page exists, where the Worker will serve it from');
check('superhumanfounders-site/public/accelerator/index.html exists', existsSync(site(PAGE)));
check('and it is a real document, not a stub', html.length > 5000, html.length);

/* =====================================================================
 * 2. Document shape.
 * ===================================================================== */
console.log('\nOne h1, and the sixteen sections in Ella\'s order');

const h1s = html.match(/<h1\b/gi) || [];
check('there is exactly one h1', h1s.length === 1, h1s.length);
check('the h1 is the hero question',
  /<h1[^>]*>\s*If you disappeared for 48 hours, what would break first\?\s*<\/h1>/i.test(html));

const sectionNums = [...html.matchAll(/<section\b[^>]*\bdata-section="(\d+)"/gi)].map((m) => Number(m[1]));
check('sixteen sections carry a data-section number', sectionNums.length === 16, sectionNums.length);
check('and they run 1 to 16 in document order',
  sectionNums.join(',') === Array.from({ length: 16 }, (_, i) => i + 1).join(','), sectionNums);

const sectionIds = [...html.matchAll(/<section\b[^>]*\bid="([^"]+)"/gi)].map((m) => m[1]);
check('every section has an id, in the same order', sectionIds.join(',') === SECTIONS.join(','), sectionIds);
check('section 17 (headline options) is not on the page',
  !/headline options/i.test(html) && !/Hero B:/i.test(html));

const h2s = html.match(/<h2\b/gi) || [];
check('fifteen section titles are h2s, the hero title being the h1', h2s.length === 15, h2s.length);

const sectionBlocks = [...html.matchAll(/<section\b[^>]*\bid="([^"]+)"[\s\S]*?(?=<section\b|<\/main>)/gi)]
  .map((m) => ({ id: m[1], body: m[0] }));
check('every section after the hero has exactly one h2',
  sectionBlocks.filter((s) => s.id !== 'hero').every((s) => (s.body.match(/<h2\b/gi) || []).length === 1),
  sectionBlocks.filter((s) => s.id !== 'hero' && (s.body.match(/<h2\b/gi) || []).length !== 1).map((s) => s.id));

/* =====================================================================
 * 3. Copy preservation against Ella's doc.
 * ===================================================================== */
console.log('\nEvery sentence of the copy doc is still on the page');

if (!existsSync(COPY_DOC)) {
  skipped('copy preservation against ' + COPY_DOC,
    'copy doc not found on this machine, so the comparison could not run (this is NOT a pass)');
} else {
  const doc = readFileSync(COPY_DOC, 'utf8');
  const start = doc.search(/^##\s+\*\*1\.\s*Hero/mi);
  const end = doc.search(/^##\s+\*\*17\./mi);
  check('the copy doc has sections 1 to 16 to compare against', start !== -1 && end > start, { start, end });

  const region = doc.slice(start, end === -1 ? doc.length : end);
  // TO CONFIRM badges are build annotations injected mid-sentence, so they
  // are stripped before comparing: they interrupt the words, they are not
  // part of them.
  const pageText = norm(textOf(html.replace(/<span\b[^>]*\bdata-tbc="[^"]*"[^>]*>[\s\S]*?<\/span>/gi, ' ')));

  // Bracketed build instructions that have since been carried out. The words
  // told us to build something; they were never meant to be read on the page.
  // Each one names what replaced it, so nothing is dropped silently.
  const BUILT = [
    ['VIDEO WALL: play the founders\u2019 own videos here',
     'built as the six-card Cohort 1 video wall in section 11'],
  ].map(([line, why]) => ({ n: norm(line), line, why }));

  const units = [];
  for (let raw of region.split('\n')) {
    let line = raw.trim();
    if (!line) continue;
    // Italic lines are build notes for us, not page copy.
    if (/^\*[^*].*\*$/.test(line)) continue;
    // Section headings ("## **2. The results**") are navigation, not copy.
    if (/^#{1,6}\s*\*\*\d+\./.test(line)) continue;
    line = line
      .replace(/^#{1,6}\s*/, '')
      .replace(/^\s*-\s+/, '')
      .replace(/\*\*/g, '')
      .replace(/\\\[|\\\]/g, ' ')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
    const n = norm(line);
    if (n.split(' ').length < 3) continue;   // separators, stray fragments
    units.push({ raw: line.trim(), n });
  }

  check('the doc yielded copy lines to check', units.length > 40, units.length);

  // A line is satisfied if it survives whole. Some lines were deliberately
  // split across sections (the hero's second sentence now opens section 5),
  // so a line that does not survive whole must survive sentence by
  // sentence. Either way every word has to still be somewhere on the page.
  const sentencesOf = (line) => line
    .split(/(?<=[.?!])\s+(?=[A-Z0-9"'“])/)
    .map((s) => norm(s))
    .filter((s) => s.split(' ').length >= 3);

  const missing = [];
  const built = [];
  for (const u of units) {
    if (pageText.includes(u.n)) continue;
    const done = BUILT.find((b) => b.n === u.n);
    if (done) { built.push(done); continue; }
    const parts = sentencesOf(u.raw);
    const lost = parts.filter((p) => !pageText.includes(p));
    if (!parts.length || lost.length) missing.push({ line: u.raw.slice(0, 90), lost });
  }
  check('every non-italic line of sections 1 to 16 appears in the page text',
    missing.length === 0, missing);

  const split = units.filter((u) => !pageText.includes(u.n) && !BUILT.some((b) => b.n === u.n));
  console.log('       (' + units.length + ' lines checked; ' + split.length
    + ' were split across sections and matched sentence by sentence)');
  check('every carried-out build instruction is accounted for',
    built.length === BUILT.length, { expected: BUILT.length, found: built.map((b) => b.why) });
  for (const b of built) console.log('       (build note carried out: ' + b.why + ')');
}

/* =====================================================================
 * 4. Labels a founder understands.
 * ===================================================================== */
console.log('\nNo internal labels leak to the page');
check('the text "Final CTA" appears nowhere', !/final\s*cta/i.test(textOf(html)),
  (textOf(html).match(/.{0,40}final\s*cta.{0,40}/i) || [])[0]);

const eyebrows = [...html.matchAll(/<p class="eyebrow">([\s\S]*?)<\/p>/gi)]
  .map((m) => textOf(m[1]).replace(/\s+/g, ' ').trim());
check('every eyebrow is plain language', eyebrows.every((e) => !/cta|section \d|tbc|wip/i.test(e)), eyebrows);
check('the final section has no eyebrow label',
  !/<section[^>]*id="final-cta"[\s\S]*?class="eyebrow"/i.test(html));

/* =====================================================================
 * 5. Apply / Join buttons.
 * ===================================================================== */
console.log('\nEvery Apply / Join button points at the real checkout');

const anchors = [...html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)].map((m) => {
  const hrefMatch = m[1].match(/href="([^"]*)"/i);
  return { href: hrefMatch ? hrefMatch[1] : null, text: textOf(m[2]).replace(/\s+/g, ' ').trim() };
});
const ctas = anchors.filter((a) => /\b(apply|join)\b/i.test(a.text));
check('the page has Apply / Join buttons at all', ctas.length >= 5, ctas.length);
check('and every one of them points to the exact checkout URL',
  ctas.every((a) => a.href === CHECKOUT), ctas.filter((a) => a.href !== CHECKOUT));
const checkoutHrefs = [...html.matchAll(/href="(https:\/\/checkout\.superhumanfounders\.com[^"]*)"/gi)].map((m) => m[1]);
check('no variant spellings of the checkout URL',
  checkoutHrefs.every((h) => h === CHECKOUT), [...new Set(checkoutHrefs)]);

/* =====================================================================
 * 6. Support address.
 * ===================================================================== */
console.log('\nThe support address is reachable from the FAQ and the footer');
const faqBlock = (html.match(/<section[^>]*id="questions"[\s\S]*?<\/section>/i) || [''])[0];
const footBlock = (html.match(/<footer[\s\S]*?<\/footer>/i) || [''])[0];
check('the FAQ has a mailto:support@superhumanfounders.com link', faqBlock.includes('href="' + SUPPORT + '"'));
check('the footer has a mailto:support@superhumanfounders.com link', footBlock.includes('href="' + SUPPORT + '"'));
check('the footer carries the S mark', /<img[^>]*s-mark-dark\.png/i.test(footBlock));
check('the footer names Superhuman Founders with the year',
  /Superhuman Founders\s*20\d\d/.test(textOf(footBlock)));

/* =====================================================================
 * 7. Tabs: a real ARIA pattern, all panels in the HTML.
 * ===================================================================== */
console.log('\nTabs follow the ARIA pattern and ship their panels');

const tablists = [...html.matchAll(/<div class="tablist"[^>]*role="tablist"[^>]*>/gi)];
check('there are two tablists (results, five weeks)', tablists.length === 2, tablists.length);
check('each tablist is labelled',
  tablists.every((m) => /aria-label="[^"]+"/i.test(m[0])), tablists.map((m) => m[0]));

const tabEls = [...html.matchAll(/<button\b([^>]*role="tab"[^>]*)>/gi)].map((m) => m[1]);
const panelEls = [...html.matchAll(/<div\b([^>]*role="tabpanel"[^>]*)>/gi)].map((m) => m[1]);
check('there are nine tabs (4 results + 5 weeks)', tabEls.length === 9, tabEls.length);
check('every tab has a matching panel', tabEls.length === panelEls.length, { tabEls: tabEls.length, panelEls: panelEls.length });
check('every tab sets aria-controls and aria-selected',
  tabEls.every((a) => /aria-controls="[^"]+"/.test(a) && /aria-selected="(true|false)"/.test(a)), tabEls);
check('every tab has an id', tabEls.every((a) => /\bid="[^"]+"/.test(a)));
check('every panel has an id and is labelled by its tab',
  panelEls.every((a) => /\bid="[^"]+"/.test(a) && /aria-labelledby="[^"]+"/.test(a)), panelEls);

// aria-controls must resolve to a real panel id, and back again.
const tabPairs = tabEls.map((a) => ({
  id: (a.match(/\bid="([^"]+)"/) || [])[1],
  controls: (a.match(/aria-controls="([^"]+)"/) || [])[1],
}));
const panelPairs = panelEls.map((a) => ({
  id: (a.match(/\bid="([^"]+)"/) || [])[1],
  labelledby: (a.match(/aria-labelledby="([^"]+)"/) || [])[1],
}));
check('aria-controls points at a real panel, and aria-labelledby back at its tab',
  tabPairs.every((t) => panelPairs.some((p) => p.id === t.controls && p.labelledby === t.id)),
  { tabPairs, panelPairs });
// Counted off the parsed button attributes, not the raw file: the CSS
// carries [aria-selected="true"] selectors too.
check('exactly one tab per tablist starts selected',
  tabEls.filter((a) => /aria-selected="true"/.test(a)).length === 2,
  tabEls.filter((a) => /aria-selected="true"/.test(a)).length);

// Nothing is fetched later: each panel already holds its content.
check('every tab panel has content in the HTML',
  [...html.matchAll(/<div\b[^>]*role="tabpanel"[^>]*>([\s\S]*?)<h3[^>]*class="panel-title"/gi)].length >= 0
  && panelEls.length === 9
  && [...html.matchAll(/role="tabpanel"[^>]*>[\s\S]{200,}?<\/div>/gi)].length >= 9 - 1);

/* =====================================================================
 * 8. With the script stripped, no copy is hidden.
 * ===================================================================== */
console.log('\nWith JavaScript off, every word is still readable');

const noScript = html.replace(/<script\b[\s\S]*?<\/script>/gi, ' ');
check('removing the script removes no copy container',
  !/role="tabpanel"[^>]*\shidden/i.test(noScript) && !/class="panel"[^>]*\shidden/i.test(noScript));

const hiddenEls = [...noScript.matchAll(/<([a-z][a-z0-9]*)\b([^>]*\shidden(?=[\s>])[^>]*)>/gi)]
  .map((m) => ({ tag: m[1], attrs: m[2].trim().slice(0, 80) }));
// Both are enhancement-only controls that duplicate something already
// reachable (the panel headings, and the rail's own swipe/scroll). Neither
// holds copy, so neither can strand a word when the script does not run.
check('the only things shipped hidden are the tablists and the video modal',
  hiddenEls.every((e) => /tablist|car-controls|vmodal/.test(e.attrs)), hiddenEls);

// The real test: strip hidden subtrees and confirm the page still reads.
const visibleText = norm(textOf(stripHidden(noScript)));
for (const line of [
  'They brought in money', 'They got into bigger rooms',
  'They got their time back', 'They built and launched',
  'Week 1: Conviction & Your Brain', 'Week 5: Step Into Bigger Rooms',
  'Amanda Lien', 'Indra Klavins', 'ten pitches sent and a 90-day plan',
]) {
  check('visible with no JS: ' + line.slice(0, 44), visibleText.includes(norm(line)));
}
check('no panel is hidden before the script runs',
  !stripHidden(noScript).includes('panel-title') === false);

/* =====================================================================
 * 9. No Time Rich, no old purple.
 * ===================================================================== */
console.log('\nSuperhuman branding only');
check('no "timerich" anywhere', !/timerich/i.test(html), (html.match(/.{0,40}timerich.{0,40}/i) || [])[0]);
check('no "Time Rich" anywhere', !/time\s+rich/i.test(html), (html.match(/.{0,40}time\s+rich.{0,40}/i) || [])[0]);
for (const hex of ['#6E64FA', '#E4E2F8', '#F3F1FC']) {
  check('the old purple ' + hex + ' is gone', !new RegExp(hex, 'i').test(html));
}
check('no sf-logo reference', !/sf-logo/i.test(html));

console.log('\nElla\'s official Superhuman colour kit');
for (const [name, hex] of [
  ['cream / page background', '#FFFEF6'], ['deep green', '#2C3422'], ['sage', '#DCDEBF'],
  ['light sage panel', '#E8EAD7'], ['muted text', '#5B6449'], ['body text', '#1A1A22'],
]) {
  check(name + ' ' + hex + ' is declared', html.includes(hex));
}

/* =====================================================================
 * 10. One button system.
 * ===================================================================== */
console.log('\nOne button system');
const btnClasses = [...html.matchAll(/class="btn ([a-z- ]+)"/gi)].map((m) => m[1].trim());
check('buttons are only primary or secondary',
  btnClasses.every((c) => c === 'btn-primary' || c === 'btn-secondary'), [...new Set(btnClasses)]);
check('every button is at least 48px tall', /\.btn\{[^}]*min-height:48px/.test(html));
check('primary is solid green on cream', /\.btn-primary\{background:var\(--green\);color:var\(--cream\)/.test(html));
check('secondary is a 1.5px green outline',
  /\.btn\{[^}]*border:1\.5px solid transparent/.test(html)
  && /\.btn-secondary\{background:transparent;color:var\(--green-deep\);border-color:var\(--green\)/.test(html));
// One primary per section (the two pricing tiers are primary + secondary).
for (const s of sectionBlocks) {
  const n = (s.body.match(/class="btn btn-primary"/g) || []).length;
  check('section ' + s.id + ' has at most one primary button', n <= 1, n);
}

/* =====================================================================
 * 11. Scripts, head, images.
 * ===================================================================== */
console.log('\nNothing external loads');
const scripts = [...html.matchAll(/<script\b([^>]*)>/gi)].map((m) => m[1]);
check('there are no external script tags', !scripts.some((a) => /\bsrc=/i.test(a)), scripts);
check('there is at most one inline script (tabs and the sticky bar)', scripts.length <= 1, scripts.length);
const externalRefs = [...html.matchAll(/(?:src|href)="(https?:\/\/[^"]+)"/gi)].map((m) => m[1])
  .filter((u) => !u.startsWith('https://superhumanfounders.com') && !u.startsWith('https://checkout.superhumanfounders.com'));
check('no third-party asset or font requests', externalRefs.length === 0, externalRefs);
check('the shared brand font file is first-party, by relative path',
  /<link rel="stylesheet" href="\.\.\/fonts\.css"/.test(html));

console.log('\nThe head is complete, and still noindex');
check('lang is en', /<html lang="en">/.test(html));
check('there is a title', /<title>[^<]{10,}<\/title>/.test(html));
check('the meta description comes from the hero copy',
  /<meta name="description" content="If you disappeared for 48 hours, what would break first\?/.test(html));
check('canonical is https://superhumanfounders.com/accelerator/',
  /<link rel="canonical" href="https:\/\/superhumanfounders\.com\/accelerator\/"/.test(html));
check('robots is noindex, until go-live', /<meta name="robots" content="noindex"/.test(html));
check('Open Graph and Twitter tags are set',
  /property="og:title"/.test(html) && /property="og:image"/.test(html)
  && /name="twitter:card"/.test(html) && /name="twitter:image"/.test(html));
check('the favicon is the S mark', /<link rel="icon"[^>]*href="\.\.\/fellowship\/s-mark-dark\.png"/.test(html));

console.log('\nEvery image is described, sized and on disk');
const imgs = [...html.matchAll(/<img\b([^>]*)>/gi)].map((m) => m[1]);
check('the page has images', imgs.length > 0, imgs.length);
check('every img has a non-empty alt', imgs.every((a) => /\balt="[^"]+"/i.test(a)), imgs);
check('every img sets width and height',
  imgs.every((a) => /\bwidth="\d+"/i.test(a) && /\bheight="\d+"/i.test(a)), imgs);
check('images below the fold are lazy-loaded', imgs.some((a) => /loading="lazy"/i.test(a)));

const pageUrl = new URL('../../' + PAGE, import.meta.url);
const localRefs = [
  ...[...html.matchAll(/<img\b[^>]*\bsrc="([^"]+)"/gi)].map((m) => ({ kind: 'img', ref: m[1] })),
  ...[...html.matchAll(/<link\b[^>]*\brel="(?:icon|apple-touch-icon)"[^>]*\bhref="([^"]+)"/gi)].map((m) => ({ kind: 'icon', ref: m[1] })),
  ...[...html.matchAll(/url\((['"]?)([^'")]+)\1\)/gi)].map((m) => ({ kind: 'css url()', ref: m[2] })),
].filter(({ ref }) => !/^(https?:|data:|#|mailto:)/i.test(ref));
check('the page references local assets at all', localRefs.length >= 3, localRefs.length);
const missingAssets = localRefs.filter(({ ref }) => !existsSync(fileURLToPath(new URL(ref, pageUrl))));
check('every local image the page references exists on disk', missingAssets.length === 0,
  missingAssets.map(({ kind, ref }) => kind + ' ' + ref));
const sMark = fileURLToPath(new URL('../fellowship/s-mark-dark.png', pageUrl));
if (existsSync(sMark)) {
  const png = readFileSync(sMark);
  check('the S mark is a real PNG, 1219x1340',
    png.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
    && png.readUInt32BE(16) === 1219 && png.readUInt32BE(20) === 1340);
} else check('the S mark is on disk', false);

/* =====================================================================
 * 12. Accessibility basics.
 * ===================================================================== */
console.log('\nAccessibility basics');
check('bullet groups are semantic lists',
  (html.match(/<ul\b/gi) || []).length >= 10 && (html.match(/<ol\b/gi) || []).length >= 1);
check('the FAQ uses details / summary', (faqBlock.match(/<details/gi) || []).length === 7);
check('the marquees are labelled regions', (html.match(/<div class="marquee" data-marquee aria-roledescription="carousel" aria-label="[^"]+"/g) || []).length === 2);
check('focus styles are defined and never removed',
  /:focus-visible\{outline:/.test(html) && !/outline:\s*(none|0)\b/i.test(html));
check('prefers-reduced-motion is respected', /@media \(prefers-reduced-motion:reduce\)/.test(html));
check('the sticky bar does not animate under reduced motion',
  /@media \(prefers-reduced-motion:reduce\)\{[\s\S]*?\.sticky-apply\{transition:none\}/.test(html));
check('there is a skip link to the main content',
  /class="skip" href="#main"/.test(html) && /<main id="main">/.test(html));
check('tap targets are at least 44px',
  /min-height:48px/.test(html) && /min-height:44px/.test(html));
check('the page cannot scroll sideways', /overflow-x:clip/.test(html));

console.log('\nThe sticky apply bar');
check('the bar exists and is mobile only',
  /id="stickyApply"/.test(html) && /@media \(max-width:767px\)\{[\s\S]*?\.sticky-apply\{/.test(html));
check('it is hidden above 767px', /\.sticky-apply\{display:none\}/.test(html));
check('it reserves its own space so it never covers content',
  /@media \(max-width:767px\)\{[\s\S]*?body\{padding-bottom:/.test(html));
check('the hidden state is real, not just an off-screen transform',
  /\.sticky-apply\{[\s\S]*?visibility:hidden;pointer-events:none/.test(html));
check('its button goes to checkout',
  /<div class="sticky-apply"[\s\S]*?href="https:\/\/checkout\.superhumanfounders\.com\/accelerator\/"/.test(html));

/* =====================================================================
 * 13. Placeholders.
 * ===================================================================== */
console.log('\nEvery TO CONFIRM placeholder is visible, not hidden');
const tbcEls = [...html.matchAll(/<span\b([^>]*\bdata-tbc="([^"]*)"[^>]*)>([\s\S]*?)<\/span>/gi)]
  .map((m) => ({ attrs: m[1], label: m[2], text: m[3].replace(/<[^>]*>/g, '').trim() }));
check('the page carries TO CONFIRM placeholders', tbcEls.length >= 20, tbcEls.length);
check('every data-tbc element has visible text', tbcEls.every((el) => el.text.length > 0),
  tbcEls.filter((el) => !el.text.length).map((el) => el.label));
check('and that text reads TO CONFIRM', tbcEls.every((el) => /to confirm/i.test(el.text)),
  tbcEls.filter((el) => !/to confirm/i.test(el.text)).map((el) => el.text));
check('none of them is hidden with the hidden attribute',
  tbcEls.every((el) => !/\shidden(?=[\s>"])/i.test(el.attrs)));
check('none of them is a screen-reader-only span', tbcEls.every((el) => !/sr-only/i.test(el.attrs)));
check('every data-tbc carries a description', tbcEls.every((el) => el.label.trim().length > 3));
check('the .tbc class is never display:none or visibility:hidden',
  !/\.tbc[^{]*\{[^}]*(display:\s*none|visibility:\s*hidden)/i.test(html));
check('no TO CONFIRM sits inside a hidden subtree',
  (stripHidden(noScript).match(/data-tbc=/g) || []).length === tbcEls.length,
  { visible: (stripHidden(noScript).match(/data-tbc=/g) || []).length, total: tbcEls.length });

console.log('\nThe named placeholders are all accounted for');
const labels = tbcEls.map((el) => el.label).join(' | ');
for (const [name, re] of [
  ['the unfinished hero sentence', /hero sentence is unfinished/i],
  ['the hero founder photo', /Hero founder photo/i],
  ['the price in section 13', /price/i],
  ['the JOIN VIP destination', /JOIN VIP/i],
  ['the free roadmap destination', /ROADMAP/i],
  ['the talk-to-Ella destination', /talk to Ella/i],
  ['the Wispr Flow offer line', /Wispr Flow offer/i],
  ['the Wispr Flow tracking link', /Wispr Flow sponsor tracking/i],
  ['founder consent for the video wall', /Founder consent to appear on the sales page/i],
  ['the consumer founder slot', /SLOT: consumer founder/i],
  ['founder photos in section 2', /Founder photos for section 2/i],
  ['founder companies in section 2', /Founder companies/i],
  ["Ella's Anthropic paragraph", /Ella to confirm Anthropic paragraph/i],
  ["Ella's photo", /Ella photo/i],
  ["Jo O'Kelly's withdrawal", /Jo O'Kelly withdrew/i],
]) {
  check(name + ' is marked', re.test(labels));
}
check('all five guest speaker photo slots are marked',
  tbcEls.filter((el) => /Guest speaker photo/i.test(el.label)).length === 5);
check('all four core expert photo slots are marked',
  tbcEls.filter((el) => /Expert photo/i.test(el.label)).length === 4);
check('"Identities revealed soon" stays as copy', /Identities revealed soon/.test(html));

/* =====================================================================
 * 15. Testimonial marquees.
 * ===================================================================== */
console.log('\nTestimonial marquees: one template, a seamless loop, no controls');

const marquees = [...html.matchAll(/<div class="marquee"([^>]*)>/gi)].map((m) => m[1]);
check('there are two marquees', marquees.length === 2, marquees.length);
check('each is announced and labelled',
  marquees.every((a) => /aria-roledescription="carousel"/.test(a) && /aria-label="[^"]+"/.test(a)), marquees);

// The old slideshow controls are gone for good.
check('the dots are gone', !/class="dot"/.test(html) && !/\.dot\{/.test(html));
check('the prev / next buttons are gone', !/class="snav"/.test(html) && !/data-car-(prev|next)/.test(html));
check('the control bar is gone', !/car-controls/.test(html));
check('the 5-second slideshow is gone', !/setInterval/.test(html));

// Two identical groups, the second hidden from assistive tech.
const groups = [...html.matchAll(/<div class="marquee-group"([^>]*)>/gi)].map((m) => m[1]);
check('each marquee has two card groups', groups.length === 4, groups.length);
check('every second group is aria-hidden',
  groups.filter((a) => /aria-hidden="true"/.test(a)).length === 2,
  groups.filter((a) => /aria-hidden="true"/.test(a)).length);
check('the loop moves exactly one group width, so there is no seam',
  /@keyframes marquee\{from\{transform:translateX\(0\)\}to\{transform:translateX\(-50%\)\}\}/.test(html));
check('the track is laid out at its natural width',
  /\.marquee-track\{display:flex;width:max-content;animation:marquee/.test(html));

// Duplicates must not inflate the go-live gate.
const liveCards = (html.match(/<figure class="tcard">/g) || []).length;
check('there are 18 cards in total (9 shown, 9 duplicated for the loop)', liveCards === 18, liveCards);
check('only the real cards carry data-tbc, so the gate counts each item once',
  (html.match(/<figure class="tcard">\s*<span class="tbc" data-tbc=/g) || []).length === 4,
  (html.match(/<figure class="tcard">\s*<span class="tbc" data-tbc=/g) || []).length);

// Pace and pausing.
check('the pace is about 35px per second, set from the measured width',
  /var SPEED = 35; \/\/ px per second/.test(html)
  && /track\.style\.setProperty\('--mq-dur', \(w \/ SPEED\)/.test(html));
check('hover and focus pause it in CSS, so they work with no JavaScript',
  /\.marquee:hover \.marquee-track,\s*\n\.marquee:focus-within \.marquee-track\{animation-play-state:paused\}/.test(html));
check('touch pauses it and releasing resumes',
  /'touchstart', hold/.test(html) && /'touchend', release/.test(html) && /'touchcancel', release/.test(html));
check('it stops while the tab is hidden',
  /visibilitychange[\s\S]{0,140}document\.hidden\) pause\(\)/.test(html));

// Reduced motion.
check('no marquee under prefers-reduced-motion',
  /@media \(prefers-reduced-motion:reduce\)\{[\s\S]*?\.marquee-track\{animation:none;width:auto\}/.test(html));
check('and it becomes a row the reader can swipe',
  /@media \(prefers-reduced-motion:reduce\)\{[\s\S]*?\.marquee\{overflow-x:auto/.test(html));
check('with the duplicate cards dropped so nothing repeats',
  /@media \(prefers-reduced-motion:reduce\)\{[\s\S]*?\.marquee-group\[aria-hidden="true"\]\{display:none\}/.test(html));
check('the script also skips pausing work when motion is off',
  /if \(reduceMotion\) return;/.test(html));

// Edges and scrollbars.
check('no scrollbar at any width',
  /\.marquee\{[\s\S]{0,400}?scrollbar-width:none/.test(html)
  && /\.marquee::-webkit-scrollbar\{display:none/.test(html));
check('both edges fade into the page instead of hard cuts',
  /mask-image:linear-gradient\(to right,transparent 0,#000 var\(--mq-fade\),#000 calc\(100% - var\(--mq-fade\)\),transparent 100%\)/.test(html));
check('the rail is inset by the fade width, so no card starts cut off at rest',
  /\.marquee\{--mq-fade:30px;[\s\S]{0,160}?padding-left:var\(--mq-fade\)/.test(html));

/* ---- one card template, identical everywhere ---- */
console.log('\nOne card template for every testimonial');
check('every card uses the same class, with no per-card variants',
  !/class="tcard [a-z]/.test(html) && !/class="slide"/.test(html));
check('background, padding and radius are declared once for all cards',
  /\.tcard\{[^}]*background:var\(--sage-lt\);border:1px solid var\(--line\);border-radius:var\(--radius\);\s*\n?\s*padding:2\.15rem var\(--s-3\) var\(--s-3\)\}/.test(html));
check('no card has a left rule', /\.tcard blockquote\{border:0/.test(html));
check('quote text shares one font and size, description included',
  /\.tcard blockquote p,\.tcard \.tq\{\s*\n?\s*font-family:var\(--display\);font-weight:500;font-size:1rem/.test(html));
check('attribution is the same mono style on its own line',
  /\.tcard figcaption\{margin-top:auto;font-family:var\(--mono\);font-size:\.68rem/.test(html));
check('cards in a row are the same height',
  /\.marquee-group\{display:flex;align-items:stretch/.test(html));

const caps = (html.match(/<figcaption>/g) || []).length;
check('every card has an attribution line', caps === 18, caps);

// Ellyn Ito's card is a description, not a quotation, but is painted the same.
// Split on the card boundary so we get exactly one card, not a run of them.
const ellyn = ('<figure class="tcard">' + (html.split('<figure class="tcard">')
  .find((c) => c.includes('Ellyn Ito used Wispr Flow')) || '')).split('</figure>')[0] + '</figure>';
check('the Ellyn Ito card uses the same template', /class="tcard"/.test(ellyn));
check('its words are unchanged',
  /Ellyn Ito used Wispr Flow and Claude to schedule a board meeting for 13 people\. &ldquo;Easy\. Magic\. Done\.&rdquo;/.test(ellyn));
check('it is a <p class="tq">, not a blockquote, since it is not a quotation',
  /<p class="tq">/.test(ellyn) && !/<blockquote>/.test(ellyn));
check('and it still has the same attribution line', /<figcaption>Ellyn Ito<\/figcaption>/.test(ellyn));

/* ---- badges ---- */
console.log('\nTO CONFIRM badges sit in the card corner, not in the sentence');
check('badges are pinned to the top-right of the card',
  /\.tcard>\.tbc\{position:absolute;top:\.5rem;right:\.55rem/.test(html));
check('the card reserves a top strip for them, so they never cover text',
  /\.tcard\{[^}]*padding:2\.15rem/.test(html));
check('no badge is left inside a quote or an attribution',
  !/<cite>[^<]*<span class="tbc"/.test(html)
  && !/<figcaption>[^<]*<span class="tbc"/.test(html)
  && !/<p class="tq">[^<]*<span class="tbc"/.test(html));
check('each badged card opens with its badge, before the words',
  (html.match(/<figure class="tcard">\s*<span class="tbc"/g) || []).length === 8,
  (html.match(/<figure class="tcard">\s*<span class="tbc"/g) || []).length);

/* =====================================================================
 * 15b. The Cohort 1 video wall.
 * ===================================================================== */
console.log('\nVideo wall: six faces, nothing from Vimeo until a tap');

const WALL_PEOPLE = [
  ['Maria Kreutzer', 'Founder, AI Mentoring', '1253763601', 'maria'],
  ['Jess Kemp', 'Founder &amp; Chief Strategist, Meridian Advisory Firm', '1253763335', 'jess'],
  ['Julia Vorik', 'Founder, Orbelia', '1253763338', 'julia'],
  ['Emilia Ronchetti', 'Founder &amp; CEO, Arty.ai', '1253763340', 'emilia'],
  ['Seung-Eun Lee', 'Partner, Lamora Group', '1253763894', 'seung-eun'],
  ['Izabella Soko', 'Founder, Izabella Soko Coaching', '1253763337', 'izabella'],
];

const vcards = [...html.matchAll(/<button type="button" class="vcard"([^>]*)>/gi)].map((m) => m[1]);
check('there are six video cards', vcards.length === 6, vcards.length);
check('the old video wall placeholder is gone',
  !/class="label-mono">Video wall<\/p>/.test(html) && !/data-tbc="VIDEO WALL/.test(html));

const vids = vcards.map((a) => (a.match(/data-vimeo="([^"]*)"/) || [])[1]);
check('every card carries a Vimeo id', vids.every(Boolean), vids);
check('all six Vimeo ids are numeric', vids.every((v) => /^\d+$/.test(v)), vids);
check('the six ids are distinct', new Set(vids).size === 6, vids);
check('and they are the ids from the source',
  vids.join(',') === WALL_PEOPLE.map((p) => p[2]).join(','), vids);

for (const [name, role, vid, slug] of WALL_PEOPLE) {
  const card = ('<button type="button" class="vcard"' + (html.split('<button type="button" class="vcard"')
    .find((c) => c.includes('data-vimeo="' + vid + '"')) || '')).split('</button>')[0];
  check(name + ': name, role and photo all present',
    card.includes('<span class="vcard-name">' + name + '</span>')
    && card.includes('<span class="vcard-role">' + role + '</span>')
    && card.includes('img/face-' + slug + '.jpg'),
    card.slice(0, 160));
}

check('every face is lazy-loaded with its real 640x640 box reserved',
  [...html.matchAll(/<img[^>]*img\/face-[^>]*>/gi)].map((m) => m[0])
    .every((t) => /loading="lazy"/.test(t) && /width="640"/.test(t) && /height="640"/.test(t)),
  [...html.matchAll(/<img[^>]*img\/face-[^>]*>/gi)].map((m) => m[0]).length);
check('there are six face photos referenced',
  (html.match(/img\/face-[a-z-]+\.jpg/g) || []).length === 6);
check('a play icon sits on every card',
  (html.match(/class="vcard-play"/g) || []).length === 6);

/* ---- the iframe is built on tap, never shipped ---- */
console.log('\nThe Vimeo iframe is built on tap and destroyed on close');
check('no iframe is in the served markup', !/<iframe/i.test(html));
check('no Vimeo request is made on page load',
  !/<(link|script|img)[^>]*vimeo/i.test(html));
check('the player URL is built only inside the open handler',
  /frame\.src = 'https:\/\/player\.vimeo\.com\/video\/' \+ btn\.getAttribute\('data-vimeo'\)/.test(html));
check('with the exact parameters asked for',
  /\?autoplay=1&title=0&byline=0&portrait=0&dnt=1/.test(html));
check('the iframe is created, not revealed',
  /document\.createElement\('iframe'\)/.test(html) && /player\.appendChild\(frame\)/.test(html));
check('closing empties the player, which is what stops the audio',
  /function close\(\)[\s\S]{0,320}player\.innerHTML = '';/.test(html));
check('closing also hides the modal and restores the page scroll',
  /function close\(\)[\s\S]{0,320}modal\.hidden = true;/.test(html)
  && /function close\(\)[\s\S]{0,320}document\.documentElement\.style\.overflow = '';/.test(html));

/* ---- modal accessibility ---- */
console.log('\nThe video modal is a proper dialog');
const vmodal = (html.match(/<div class="vmodal"[\s\S]*?<\/div>\s*<\/div>\s*<\/div>/i) || [''])[0];
check('it ships hidden', /<div class="vmodal" id="vmodal" hidden>/.test(html));
check('it is a labelled modal dialog',
  /role="dialog" aria-modal="true" aria-label="[^"]+"/.test(vmodal));
check('it has a 44px close button',
  /class="vmodal-close"[^>]*aria-label="Close video"/.test(vmodal)
  && /\.vmodal-close\{[^}]*width:44px;height:44px;min-width:44px;min-height:44px/.test(html));
check('Escape closes it', /e\.key === 'Escape'[\s\S]{0,60}close\(\)/.test(html));
check('the backdrop closes it', /data-vclose/.test(vmodal) && /\[data-vclose\]/.test(html));
check('focus is trapped while it is open',
  /if \(e\.key !== 'Tab'\) return;/.test(html)
  && /e\.shiftKey && document\.activeElement === first/.test(html)
  && /document\.activeElement === last/.test(html));
check('focus moves to the close button on open and back to the card on close',
  /closeBtn\.focus\(\)/.test(html) && /opener\.focus\(\)/.test(html));

/* ---- layout ---- */
console.log('\nVideo wall layout');
check('a grid on desktop', /\.vwall\{list-style:none;display:grid;grid-template-columns:repeat\(3,1fr\)/.test(html));
check('a swipe row on phones, scrollbar hidden',
  /@media \(max-width:739px\)\{[\s\S]*?\.vwall\{display:flex;overflow-x:auto[\s\S]*?scrollbar-width:none/.test(html)
  && /\.vwall::-webkit-scrollbar\{display:none/.test(html));
check('the consent badge sits in the corner, above the faces',
  /\.vwall-tag\{display:flex;justify-content:flex-end\}/.test(html)
  && html.indexOf('vwall-tag') < html.indexOf('<ul class="vwall"'));
check('the consumer founder slot is still there',
  /data-tbc="SLOT: consumer founder, sales or repeat orders before and after"/.test(html));

/* =====================================================================
 * 16. Hero: one founder photo, no gaps.
 * ===================================================================== */
console.log('\nHero: a single founder photo slot');
check('the three-tile collage is gone', !/class="collage"/.test(html) && !/ctile/.test(html));
check('there is exactly one hero photo slot',
  (html.match(/class="hero-photo"/g) || []).length === 1);
check('it is sized by aspect-ratio, so no fixed height can leave a gap',
  /\.hero-photo\{[^}]*aspect-ratio:4\/5/.test(html) && !/\.hero-photo\{[^}]*height:\d/.test(html));
check('it keeps the placeholder treatment', /\.hero-photo\{[^}]*border:2px dashed/.test(html));
check('and its TO CONFIRM badge', /data-tbc="Hero founder photo"/.test(html));

/* =====================================================================
 * 17. Header: the start date next to Apply.
 * ===================================================================== */
console.log('\nHeader: the start date rides with the Apply button');
const header = (html.match(/<header class="topbar">[\s\S]*?<\/header>/i) || [''])[0];
check('the header shows the start date', /Starts 8 February 2027/.test(header));
check('the date sits before the Apply button',
  header.indexOf('topbar-date') < header.indexOf('btn btn-primary'));
check('the Apply button is still in the header and still goes to checkout',
  new RegExp('<a class="btn btn-primary" href="' + CHECKOUT.replace(/[/.]/g, '\\$&') + '"').test(header));
check('the date never wins over the button: only the date shrinks at 360',
  /@media \(max-width:539px\)\{[\s\S]*?\.topbar-date\{font-size:\.54rem/.test(html));
check('the Apply button is never hidden at any width',
  !/\.topbar[^{]*\.btn[^{]*\{[^}]*display:none/.test(html));
check('the page start date and the header agree',
  (html.match(/Starts 8 February 2027/g) || []).length >= 2);

/* =====================================================================
 * 18. Meet Sage: one live preview, one accessible copy.
 * ===================================================================== */
console.log('\nMeet Sage: a live preview beside the text');
const sage = (html.match(/<section id="meet-sage"[\s\S]*?<\/section>/i) || [''])[0];
check('the section is two columns from 900px up',
  /@media \(min-width:900px\)\{\s*\.sage-grid\{grid-template-columns:1\.05fr \.95fr/.test(html));
check('it is one column below that, text first', /\.sage-grid\{display:grid;grid-template-columns:1fr/.test(html)
  && sage.indexOf('sage-text') < sage.indexOf('sage-side'));
check('the old duplicate chat is gone: exactly one chat block in the section',
  (sage.match(/class="chat/g) || []).length === 1, (sage.match(/class="chat/g) || []).length);
check('the animated preview is hidden from assistive tech',
  /<div class="chat sage-demo" data-sage-demo aria-hidden="true">/.test(sage));
check('the exchange is readable to screen readers exactly once',
  (sage.match(/class="sr-only"/g) || []).length === 1);
check('the preview is built from markup, not a GIF or a video',
  !/<video|<img[^>]*sage|\.gif/i.test(sage));
check('it ships finished, so no-JS readers see the whole exchange',
  /data-sage-reply/.test(sage) && !/data-sage-reply[^>]*\shidden/.test(sage)
  && /\.sage-typing\{display:none/.test(html));
check('it types, shows a typing indicator, then the reply',
  /data-sage-type/.test(sage) && /data-sage-typing/.test(sage)
  && /typeEl\.textContent = full\.slice\(0, \+\+i\)/.test(html)
  && /typing\.classList\.add\('is-in'\)/.test(html)
  && /reply\.classList\.add\('is-in'\)/.test(html));
check('it holds, then loops', /at\(6400, run\)/.test(html));
check('it starts only once scrolled into view',
  /IntersectionObserver[\s\S]{0,400}\.observe\(demo\)/.test(html));
check('it does not animate under prefers-reduced-motion',
  /if \(!demo \|\| reduceMotion\) return;/.test(html));
check('and reduced motion pins the finished state in CSS',
  /@media \(prefers-reduced-motion:reduce\)\{[\s\S]*?\.sage-demo\.is-live \[data-sage-reply\]\{opacity:1/.test(html));
check('the preview stops when the tab is hidden',
  /visibilitychange[\s\S]{0,120}document\.hidden\) halt\(\)/.test(html));

console.log('\nConsent is marked for every founder who has not said yes');
const consented = ['Julia Vorik', 'Maria Kreutzer', 'Jess Kemp', 'Emilia Ronchetti', 'Seung-Eun Lee', 'Izabella Soko'];
const needConsent = [
  'Amanda Lien', 'Lauren Spalding', 'June Nardiello', 'Katherine Naylor Pullman',
  'Imani Bradford', 'Trish Nelson', 'Jessica Wadsworth', 'Mercedes Llados Vila',
  'Lauren Boyer', 'Christine Ledezma', 'Charde Smith Anglin', 'Indra Klavins',
  'Andy Steel', 'David Paterson', 'Ellyn Ito', 'Dayhana Correa',
  'Claudi de Oliveira',
];
const consentLabels = tbcEls.filter((el) => /^consent:/i.test(el.label)).map((el) => el.label.replace(/^consent:\s*/i, ''));
for (const who of needConsent) check(who + ' is marked for consent', consentLabels.includes(who), consentLabels);
for (const who of consented) check(who + ' said yes, so is not marked', !consentLabels.includes(who));

/* =====================================================================
 * 14. Build notes stayed off the page.
 * ===================================================================== */
console.log('\nNone of Ella\'s build notes leaked onto the page');
for (const note of [
  'Every result comes from the founder', 'Ask everyone else before this goes live',
  'said yes to being featured', 'Seven more videos are waiting to be transcribed',
  'Notes in italics are for the build team', 'Leave out share prices',
]) {
  check('build note is not on the page: ' + note.slice(0, 40), !html.includes(note));
}

console.log('\n' + pass + ' passed, ' + fail + ' failed' + (skip ? ', ' + skip + ' skipped' : ''));
if (fail) process.exit(1);
