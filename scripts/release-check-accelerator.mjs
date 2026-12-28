#!/usr/bin/env node
// Go-live gate for /accelerator/.
//
// The landing page was built from Ella's draft while a lot of it was still
// unconfirmed: a price, a sponsor link, consent from the founders whose wins
// are quoted, photos that do not exist yet, and a hero sentence that stops
// mid-thought. Every one of those is marked in the page with a visible
// TO CONFIRM badge and a data-tbc description.
//
// This script reads the built page and prints every one of them, grouped by
// the section it sits in, then exits non-zero while any remain. Wire it into
// the release step: the page must not go live, and the noindex must not come
// off, while this still fails.
//
//   node scripts/release-check-accelerator.mjs
//
// Exit codes: 0 when nothing is open, 1 while placeholders remain, 2 when the
// page itself cannot be read.
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const PAGE = 'superhumanfounders-site/public/accelerator/index.html';
const pagePath = fileURLToPath(new URL('../' + PAGE, import.meta.url));

if (!existsSync(pagePath)) {
  console.error('release-check: cannot find ' + PAGE);
  process.exit(2);
}

const html = readFileSync(pagePath, 'utf8');

// Walk the sections once so every placeholder can be reported with the
// section a reviewer would open to fix it.
const sections = [...html.matchAll(/<section\b[^>]*\bid="([^"]+)"[^>]*\bdata-section="(\d+)"[^>]*>/gi)]
  .map((m) => ({ id: m[1], number: Number(m[2]), start: m.index }));

const sectionAt = (index) => {
  let found = null;
  for (const s of sections) if (s.start <= index) found = s; else break;
  return found;
};

// Every placeholder is a span carrying data-tbc plus its visible badge text.
const items = [...html.matchAll(/<span\b[^>]*\bdata-tbc="([^"]*)"[^>]*>([\s\S]*?)<\/span>/gi)]
  .map((m) => {
    const section = sectionAt(m.index);
    return {
      label: m[1],
      text: m[2].replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim(),
      section: section ? section.number : 0,
      sectionId: section ? section.id : '(outside any section)',
    };
  });

console.log('');
console.log('Superhuman Accelerator /accelerator/ — go-live check');
console.log('='.repeat(62));
console.log('page: ' + PAGE);
console.log('');

if (items.length === 0) {
  console.log('No TO CONFIRM placeholders remain.');
  console.log('');
  console.log('Before go-live, also remember by hand:');
  console.log('  - remove <meta name="robots" content="noindex"> from the head');
  console.log('');
  process.exit(0);
}

// Group by section, keeping document order.
const bySection = new Map();
for (const item of items) {
  const key = item.section + '|' + item.sectionId;
  if (!bySection.has(key)) bySection.set(key, []);
  bySection.get(key).push(item);
}

// Identical labels appear more than once on purpose (a founder named in two
// result groups, the roadmap button in the hero and the final CTA). Count
// them, but print each distinct thing once per section.
let printed = 0;
for (const [key, group] of bySection) {
  const [number, id] = key.split('|');
  console.log('Section ' + number + '  #' + id);
  const seen = new Map();
  for (const item of group) {
    seen.set(item.label, (seen.get(item.label) || 0) + 1);
  }
  for (const [label, count] of seen) {
    printed++;
    console.log('  [ ] ' + label + (count > 1 ? '  (x' + count + ')' : ''));
  }
  console.log('');
}

// Anything marked but with no visible badge text would defeat the point.
const silent = items.filter((i) => !/to confirm/i.test(i.text));
if (silent.length) {
  console.log('WARNING: these placeholders carry no visible TO CONFIRM text:');
  for (const i of silent) console.log('  !!  section ' + i.section + '  ' + i.label);
  console.log('');
}

console.log('-'.repeat(62));
console.log(printed + ' open item' + (printed === 1 ? '' : 's') + ' across '
  + bySection.size + ' section' + (bySection.size === 1 ? '' : 's')
  + '  (' + items.length + ' badges on the page)');
console.log('');
console.log('The page is NOT ready to go live. Each line above needs a');
console.log('decision from Ella or Kunal, then the badge comes out of the');
console.log('page. The noindex comes off last, once this exits clean.');
console.log('');

process.exit(1);
