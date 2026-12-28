// The Superhuman Accelerator Cohort 2 landing page: /accelerator/.
//
// The page is one self-contained static file with no JavaScript, so there is
// no Worker route to exercise here and nothing to stub. What matters instead
// is that the thing stays safe to hand to Kunal and safe to ship:
//
//   - the sixteen sections keep their order and their data-section numbers,
//     because the whole point of the build is that his final copy can be
//     dropped in one section at a time without touching the layout;
//   - every Apply / Join button goes to the real checkout and nowhere else;
//   - no Time Rich branding and none of the old purple palette leaked in;
//   - nothing unconfirmed is hidden. Every data-tbc carries visible text, so
//     a reviewer cannot mistake a placeholder for finished copy, and
//     release-check-accelerator.mjs can still see them all at go-live.
//
// Deliberately dependency-free. sf-fellowship.test.mjs reaches for jsdom, but
// jsdom is not declared in package.json and is not installed, so that suite
// cannot run in a clean checkout. This one parses the markup directly and
// runs anywhere `node` does, which is what "no new dependencies" has to mean.
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const site = (rel) => fileURLToPath(new URL('../../' + rel, import.meta.url));
const read = (rel) => readFileSync(site(rel), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra !== undefined ? '  -> ' + JSON.stringify(extra) : '')); }
}

const SITE = 'superhumanfounders-site/public';
const PAGE = SITE + '/accelerator/index.html';
const CHECKOUT = 'https://checkout.superhumanfounders.com/accelerator/';

// The sixteen sections of Ella's copy doc, in the order she wrote them.
// Section 17 is headline options, not page copy, and is deliberately absent.
const SECTIONS = [
  'hero',
  'results',
  'problem',
  'what-a-superhuman-founder-is',
  'who-its-for',
  'the-five-weeks',
  'how-it-works',
  'meet-sage',
  'why-superhumans-talk-to-delegate',
  'the-community',
  'in-their-own-words',
  'your-superheroes',
  'accelerator-and-vip',
  'questions',
  'from-ella',
  'final-cta',
];

/* =====================================================================
 * 1. The page is there at all.
 * ===================================================================== */

console.log('\nThe page exists, where the Worker will serve it from');
check('superhumanfounders-site/public/accelerator/index.html exists',
  existsSync(site(PAGE)));

const html = read(PAGE);

check('and it is a real document, not a stub', html.length > 5000, html.length);

/* =====================================================================
 * 2. Document shape: one h1, sixteen sections, in order.
 * ===================================================================== */

console.log('\nOne h1, and the sixteen sections in Ella\'s order');

const h1s = html.match(/<h1\b/gi) || [];
check('there is exactly one h1', h1s.length === 1, h1s.length);

check('the h1 is the hero question',
  /<h1[^>]*>\s*If you disappeared for 48 hours, what would break first\?\s*<\/h1>/i.test(html));

// Section numbers in document order.
const sectionNums = [...html.matchAll(/<section\b[^>]*\bdata-section="(\d+)"/gi)].map((m) => Number(m[1]));
check('sixteen sections carry a data-section number',
  sectionNums.length === 16, sectionNums.length);
check('and they run 1 to 16 in document order',
  sectionNums.join(',') === Array.from({ length: 16 }, (_, i) => i + 1).join(','),
  sectionNums);

// Ids in document order, so copy can be swapped section by section.
const sectionIds = [...html.matchAll(/<section\b[^>]*\bid="([^"]+)"/gi)].map((m) => m[1]);
check('every section has an id, in the same order',
  sectionIds.join(',') === SECTIONS.join(','), sectionIds);

check('section 17 (headline options) is not on the page',
  !/headline options/i.test(html) && !/Hero B:/i.test(html));

// Section titles are h2, never a second h1. The hero's title is the h1, so
// the other fifteen sections carry one h2 each.
const h2s = html.match(/<h2\b/gi) || [];
check('fifteen section titles are h2s, the hero title being the h1',
  h2s.length === 15, h2s.length);

const sectionBlocks = [...html.matchAll(/<section\b[^>]*\bid="([^"]+)"[\s\S]*?(?=<section\b|<\/main>)/gi)]
  .map((m) => ({ id: m[1], body: m[0] }));
check('every section after the hero has exactly one h2',
  sectionBlocks.filter((s) => s.id !== 'hero').every((s) => (s.body.match(/<h2\b/gi) || []).length === 1),
  sectionBlocks.filter((s) => s.id !== 'hero' && (s.body.match(/<h2\b/gi) || []).length !== 1).map((s) => s.id));

/* =====================================================================
 * 3. Every Apply / Join button goes to checkout.
 * ===================================================================== */

console.log('\nEvery Apply / Join button points at the real checkout');

const anchors = [...html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)].map((m) => {
  const attrs = m[1];
  const hrefMatch = attrs.match(/href="([^"]*)"/i);
  // Strip nested tags (the TO CONFIRM badge) to get the human label.
  const text = m[2].replace(/<[^>]*>/g, ' ').replace(/&[a-z]+;/gi, ' ').replace(/\s+/g, ' ').trim();
  return { href: hrefMatch ? hrefMatch[1] : null, text };
});

const ctas = anchors.filter((a) => /\b(apply|join)\b/i.test(a.text));
check('the page has Apply / Join buttons at all', ctas.length >= 4, ctas.length);
check('and every one of them points to the exact checkout URL',
  ctas.every((a) => a.href === CHECKOUT),
  ctas.filter((a) => a.href !== CHECKOUT));

// No near-miss variants of the checkout URL anywhere on the page.
const checkoutHrefs = [...html.matchAll(/href="(https:\/\/checkout\.superhumanfounders\.com[^"]*)"/gi)].map((m) => m[1]);
check('no variant spellings of the checkout URL',
  checkoutHrefs.every((h) => h === CHECKOUT), [...new Set(checkoutHrefs)]);

/* =====================================================================
 * 4. No Time Rich branding, none of the old purple palette.
 * ===================================================================== */

console.log('\nSuperhuman branding only');

check('no "timerich" anywhere', !/timerich/i.test(html),
  (html.match(/.{0,40}timerich.{0,40}/i) || [])[0]);
check('no "Time Rich" anywhere', !/time\s+rich/i.test(html),
  (html.match(/.{0,40}time\s+rich.{0,40}/i) || [])[0]);

for (const hex of ['#6E64FA', '#E4E2F8', '#F3F1FC']) {
  check('the old purple ' + hex + ' is gone',
    !new RegExp(hex.replace('#', '#?'), 'i').test(html));
}
check('no sf-logo reference', !/sf-logo/i.test(html));

// The brand kit actually in use.
console.log('\nElla\'s official Superhuman colour kit');
for (const [name, hex] of [
  ['cream / page background', '#FFFEF6'],
  ['deep green', '#2C3422'],
  ['sage', '#DCDEBF'],
  ['light sage panel', '#E8EAD7'],
  ['muted text', '#5B6449'],
  ['body text', '#1A1A22'],
]) {
  check(name + ' ' + hex + ' is declared', html.includes(hex));
}
check('the S mark is referenced at ../fellowship/s-mark-dark.png',
  html.includes('../fellowship/s-mark-dark.png'));

/* =====================================================================
 * 5. No external JavaScript, no third-party requests.
 * ===================================================================== */

console.log('\nNothing external loads');

const scripts = [...html.matchAll(/<script\b([^>]*)>/gi)].map((m) => m[1]);
check('there are no external script tags',
  !scripts.some((a) => /\bsrc=/i.test(a)), scripts);
check('in fact there is no script tag at all, the expanders are native details',
  scripts.length === 0, scripts.length);

// Every external-looking URL must be same-origin or a meta/canonical value.
const externalRefs = [...html.matchAll(/(?:src|href)="(https?:\/\/[^"]+)"/gi)]
  .map((m) => m[1])
  .filter((u) => !u.startsWith('https://superhumanfounders.com')
    && !u.startsWith('https://checkout.superhumanfounders.com'));
check('no third-party asset or font requests', externalRefs.length === 0, externalRefs);

// Relative, not /fonts.css: that way it resolves both on superhumanfounders.com
// (/accelerator/ -> /fonts.css) and on a branch preview served from the repo
// root, where an absolute path would 404.
check('the shared brand font file is the first-party one, by relative path',
  /<link rel="stylesheet" href="\.\.\/fonts\.css"/.test(html));

/* =====================================================================
 * 6. Head: canonical, noindex, social, favicon.
 * ===================================================================== */

console.log('\nThe head is complete, and still noindex');

check('lang is en', /<html lang="en">/.test(html));
check('there is a title', /<title>[^<]{10,}<\/title>/.test(html));
check('the meta description comes from the hero copy',
  /<meta name="description" content="If you disappeared for 48 hours, what would break first\?/.test(html));
check('canonical is https://superhumanfounders.com/accelerator/',
  /<link rel="canonical" href="https:\/\/superhumanfounders\.com\/accelerator\/"/.test(html));
check('robots is noindex, until go-live',
  /<meta name="robots" content="noindex"/.test(html));
check('Open Graph title, description, url and image are set',
  /property="og:title"/.test(html) && /property="og:description"/.test(html)
  && /property="og:url"/.test(html) && /property="og:image"/.test(html));
check('Twitter card, title, description and image are set',
  /name="twitter:card"/.test(html) && /name="twitter:title"/.test(html)
  && /name="twitter:description"/.test(html) && /name="twitter:image"/.test(html));
check('the favicon is the S mark',
  /<link rel="icon"[^>]*href="\.\.\/fellowship\/s-mark-dark\.png"/.test(html));

/* =====================================================================
 * 7. Images: alt, width and height on every one.
 * ===================================================================== */

console.log('\nEvery image is described and reserves its space');

const imgs = [...html.matchAll(/<img\b([^>]*)>/gi)].map((m) => m[1]);
check('the page has images', imgs.length > 0, imgs.length);
check('every img has a non-empty alt',
  imgs.every((a) => /\balt="[^"]+"/i.test(a)), imgs.filter((a) => !/\balt="[^"]+"/i.test(a)));
check('every img sets width',
  imgs.every((a) => /\bwidth="\d+"/i.test(a)), imgs.filter((a) => !/\bwidth="\d+"/i.test(a)));
check('every img sets height',
  imgs.every((a) => /\bheight="\d+"/i.test(a)), imgs.filter((a) => !/\bheight="\d+"/i.test(a)));
check('the S mark keeps its real pixel size, scaled by CSS',
  imgs.every((a) => /width="1219"/.test(a) && /height="1340"/.test(a)), imgs);
check('images below the fold are lazy-loaded',
  imgs.filter((a) => /loading="lazy"/i.test(a)).length >= 1, imgs);

// Every local asset the page points at must actually be on disk at the path
// the browser will resolve, or the preview shows a broken image. Paths are
// resolved against the page's own directory, exactly as a browser would.
const pageUrl = new URL('../../' + PAGE, import.meta.url);
const localRefs = [
  // <img src="...">
  ...[...html.matchAll(/<img\b[^>]*\bsrc="([^"]+)"/gi)].map((m) => ({ kind: 'img', ref: m[1] })),
  // favicon and apple-touch-icon
  ...[...html.matchAll(/<link\b[^>]*\brel="(?:icon|apple-touch-icon)"[^>]*\bhref="([^"]+)"/gi)]
    .map((m) => ({ kind: 'icon', ref: m[1] })),
  // anything referenced from the inline CSS with url(...)
  ...[...html.matchAll(/url\((['"]?)([^'")]+)\1\)/gi)].map((m) => ({ kind: 'css url()', ref: m[2] })),
].filter(({ ref }) => !/^(https?:|data:|#|mailto:)/i.test(ref));

check('the page references local assets at all', localRefs.length >= 3, localRefs.length);

const missing = localRefs.filter(({ ref }) => !existsSync(fileURLToPath(new URL(ref, pageUrl))));
check('every local image the page references exists on disk',
  missing.length === 0,
  missing.map(({ kind, ref }) => kind + ' ' + ref + ' -> ' + fileURLToPath(new URL(ref, pageUrl))));

// The S mark is the one real image, and its intrinsic size must match the
// width/height attributes or the reserved space is wrong.
const sMark = fileURLToPath(new URL('../fellowship/s-mark-dark.png', pageUrl));
check('the S mark is on disk', existsSync(sMark));
if (existsSync(sMark)) {
  const png = readFileSync(sMark);
  check('the S mark is a real PNG',
    png.subarray(0, 8).toString('hex') === '89504e470d0a1a0a');
  check('and it is 1219x1340, matching the width/height attributes',
    png.readUInt32BE(16) === 1219 && png.readUInt32BE(20) === 1340,
    { width: png.readUInt32BE(16), height: png.readUInt32BE(20) });
}

/* =====================================================================
 * 8. Accessibility basics that can be read off the markup.
 * ===================================================================== */

console.log('\nAccessibility basics');

check('bullet groups are semantic lists',
  (html.match(/<ul\b/gi) || []).length >= 8 && (html.match(/<ol\b/gi) || []).length >= 1);
check('the FAQ uses details / summary',
  /<section[^>]*id="questions"[\s\S]*?<\/section>/i.test(html)
  && (html.match(/<section[^>]*id="questions"[\s\S]*?<\/section>/i)[0].match(/<details/gi) || []).length === 7);
check('the results expanders are native details, so they work without JS',
  (html.match(/<section[^>]*id="results"[\s\S]*?<\/section>/i)[0].match(/<details/gi) || []).length === 4);
check('focus styles are defined and never removed',
  /:focus-visible\{outline:/.test(html) && !/outline:\s*(none|0)\b/i.test(html.replace(/\.q-title[^}]*\}/g, '')));
check('prefers-reduced-motion is respected',
  /@media \(prefers-reduced-motion:reduce\)/.test(html));
check('there is a skip link to the main content',
  /class="skip" href="#main"/.test(html) && /<main id="main">/.test(html));
check('tap targets are at least 44px',
  /min-height:52px/.test(html) && /min-height:44px/.test(html));
check('the page cannot scroll sideways',
  /overflow-x:clip/.test(html));

/* =====================================================================
 * 9. The placeholders. Nothing unconfirmed may look final.
 * ===================================================================== */

console.log('\nEvery TO CONFIRM placeholder is visible, not hidden');

const tbcEls = [...html.matchAll(/<span\b([^>]*\bdata-tbc="([^"]*)"[^>]*)>([\s\S]*?)<\/span>/gi)]
  .map((m) => ({ attrs: m[1], label: m[2], text: m[3].replace(/<[^>]*>/g, '').trim() }));

check('the page carries TO CONFIRM placeholders', tbcEls.length >= 20, tbcEls.length);

check('every data-tbc element has visible text',
  tbcEls.every((el) => el.text.length > 0), tbcEls.filter((el) => !el.text.length).map((el) => el.label));
check('and that text reads TO CONFIRM',
  tbcEls.every((el) => /to confirm/i.test(el.text)),
  tbcEls.filter((el) => !/to confirm/i.test(el.text)).map((el) => el.text));
check('none of them is hidden with the hidden attribute',
  tbcEls.every((el) => !/\bhidden\b/i.test(el.attrs)), tbcEls.filter((el) => /\bhidden\b/i.test(el.attrs)).map((el) => el.label));
check('none of them is a screen-reader-only span',
  tbcEls.every((el) => !/sr-only/i.test(el.attrs)), tbcEls.filter((el) => /sr-only/i.test(el.attrs)).map((el) => el.label));
check('every data-tbc carries a description of what is open',
  tbcEls.every((el) => el.label.trim().length > 3), tbcEls.filter((el) => el.label.trim().length <= 3));
check('the .tbc class is never display:none or visibility:hidden',
  !/\.tbc[^{]*\{[^}]*(display:\s*none|visibility:\s*hidden)/i.test(html));

// The specific things the brief says must not look final.
console.log('\nThe named placeholders are all accounted for');
const labels = tbcEls.map((el) => el.label).join(' | ');
const mustHave = [
  ['the unfinished hero sentence', /hero sentence is unfinished/i],
  ['the price in section 13', /price/i],
  ['the JOIN VIP destination', /JOIN VIP/i],
  ['the free roadmap destination', /ROADMAP/i],
  ['the talk-to-Ella destination', /talk to Ella/i],
  ['the Wispr Flow offer line', /Wispr Flow offer/i],
  ['the Wispr Flow tracking link', /Wispr Flow sponsor tracking/i],
  ['the video wall', /VIDEO WALL/i],
  ['the consumer founder slot', /SLOT: consumer founder/i],
  ['founder photos in section 2', /Founder photos/i],
  ['founder companies in section 2', /Founder companies/i],
  ['Ella\'s Anthropic paragraph', /Ella to confirm Anthropic paragraph/i],
  ['Ella\'s photo', /Ella photo/i],
];
for (const [name, re] of mustHave) {
  check(name + ' is marked', re.test(labels));
}

const speakerSlots = tbcEls.filter((el) => /Guest speaker photo/i.test(el.label));
check('all five guest speaker photo slots are marked', speakerSlots.length === 5, speakerSlots.length);
check('"Identities revealed soon" stays as copy',
  /Identities revealed soon/.test(html));

// Consent. Every founder named in sections 2, 9 and 11 who is not on one of
// the doc's "said yes to being featured" lists.
console.log('\nConsent is marked for every founder who has not said yes');
const consented = ['Julia Vorik', 'Maria Kreutzer', 'Jess Kemp', 'Emilia Ronchetti', 'Seung-Eun Lee', 'Izabella Soko'];
const needConsent = [
  // section 2
  'Amanda Lien', 'Lauren Spalding', 'June Nardiello', 'Katherine Naylor Pullman',
  'Imani Bradford', 'Trish Nelson', 'Jessica Wadsworth', 'Mercedes Llados Vila',
  'Lauren Boyer', 'Christine Ledezma', 'Charde Smith Anglin', 'Indra Klavins',
  // section 9
  'Andy Steel', 'David Paterson', 'Ellyn Ito', 'Dayhana Correa',
  // section 11
  'Claudi de Oliveira',
];
const consentLabels = tbcEls.filter((el) => /^consent:/i.test(el.label)).map((el) => el.label.replace(/^consent:\s*/i, ''));
for (const who of needConsent) {
  check(who + ' is marked for consent', consentLabels.includes(who), consentLabels);
}
for (const who of consented) {
  check(who + ' said yes, so is not marked', !consentLabels.includes(who));
}

/* =====================================================================
 * 10. The copy is Ella's, word for word, and the build notes are not on it.
 * ===================================================================== */

console.log('\nElla\'s words, and none of her build notes');

check('the unfinished hero sentence is shown as written, not completed',
  html.includes('Five weeks from now, you&rsquo;ll have the conviction, your agents')
  && !/your agents\s*(will|are|,\s*and)/i.test(html));

for (const line of [
  '312 founders went through Cohort 1.',
  'A better business, run by a better leader.',
  'Built for three kinds of founder',
  'Five moves that grow your business, one a week.',
  'You build it live, inside your own business.',
  'Your AI guide, any hour of the day.',
  'Explain the job once, out loud, and hand it over.',
  'Who you surround yourself with shapes how far you go.',
  'Hear it from Cohort 1.',
  'The same five weeks, with more one-on-one help in VIP.',
  'Come and build the company you keep telling people about.',
]) {
  check('copy is intact: ' + line.slice(0, 44), html.includes(line));
}

// Italic build notes from the doc must not have been pasted in as copy.
for (const note of [
  'Every result comes from the founder',
  'Ask everyone else before this goes live',
  'said yes to being featured',
  'Seven more videos are waiting to be transcribed',
  'Notes in italics are for the build team',
  'Leave out share prices',
]) {
  check('build note is not on the page: ' + note.slice(0, 40), !html.includes(note));
}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
if (fail) process.exit(1);
