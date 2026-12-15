// Super Connector Club tests: the SQL, the Worker routes, the Deal Hub page
// and the three prompts.
//
// The rules these exist to pin, in the order the brief sets them:
//   - one canonical LinkedIn URL, and the same one in all three places it is
//     worked out (Postgres, the Worker, the browser)
//   - a row is a Lead only when "Submit as lead" says yes or it was added one
//     at a time; everything else is Network and admins only
//   - a duplicate is saved, flagged, and NEVER says who shared the person
//     first
//   - a connector sees their own rows and nobody else's
//   - a connector who has not bought a seat gets NO accelerator content, and
//     that is withheld by the payload rather than by hiding a link
//   - only an admin can set a status
//   - a failed Slack post never fails an upload
//   - each prompt on the Prompts page is the brief's text, character for
//     character
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { JSDOM, VirtualConsole } from 'jsdom';
import { readFileSync, readdirSync } from 'node:fs';
import worker, { scNormalizeLinkedIn } from '../../worker/src/index.js';

const repoRoot = new URL('../../', import.meta.url);
const read = (p) => readFileSync(new URL(p, repoRoot), 'utf8');
const sqlRoot = new URL('supabase/', repoRoot);
const sql = (p) => readFileSync(new URL(p, sqlRoot), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra !== undefined ? '  -> ' + JSON.stringify(extra) : '')); }
}

/* ---------------------------------------------------------------------
 * The database, schema first and then every migration in filename order,
 * which is the order they are meant to be applied.
 * ------------------------------------------------------------------- */
const db = new PGlite({ extensions: { pgcrypto } });
await db.exec(`do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated; end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role; end if;
end $$;`);
await db.exec(sql('portal_schema.sql'));
const MIGRATIONS = readdirSync(new URL('migrations/', sqlRoot)).filter((f) => f.endsWith('.sql')).sort();
for (const file of MIGRATIONS) await db.exec(sql('migrations/' + file));

const one = async (text, params) => (await db.query(text, params)).rows[0];
const all = async (text, params) => (await db.query(text, params)).rows;
const payloadOf = async (email) => (await one(`select public.portal_login($1) as p`, [email])).p;

/* The newest definition of portal_payload BEFORE this migration. It is the
 * reference for what the payload used to contain, so "this migration takes
 * nothing away" is checked against the real previous function rather than
 * against a list somebody typed out.
 *
 * This exists because an earlier draft of the migration rebuilt
 * portal_payload from the 10 Oct version by mistake and silently dropped
 * member.setup, the whole progress object and the id on every session.
 *
 * Both definitions are `create or replace`, so the comparison swaps the
 * function in ONE database rather than standing a second PGlite up beside
 * it: two wasm instances in one process is enough to run Node out of memory
 * on a laptop, and the suite has to run without a heap flag. */
const PAYLOAD_BASELINE = '20261026150000_portal_progress_crossed.sql';

/* The Super Connector work redefines portal_payload TWICE, in two files that
 * have to be applied in this order: the Deal Hub migration first, then the
 * agreement link on top of it. 20261215090000 is already applied to the live
 * database, so it is never edited again; the second file carries that body
 * forward with one key added.
 *
 * Anything that puts an older definition back has to re-apply BOTH, in order,
 * or the payload is left one key short. */
const SC_MIGRATIONS = [
  '20261215090000_super_connector_club.sql',
  '20261215140000_super_connector_agreement_url.sql',
];
const baselineIndex = MIGRATIONS.indexOf(PAYLOAD_BASELINE);

// The shape of a JSON value: every key path, and for an array the shape of
// its first element. Values are ignored; this is about what is THERE.
function shapeOf(value, prefix = '') {
  if (Array.isArray(value)) {
    return value.length ? shapeOf(value[0], prefix + '[]') : [prefix + '[]'];
  }
  if (value && typeof value === 'object') {
    return Object.keys(value).sort().flatMap((k) => shapeOf(value[k], prefix ? prefix + '.' + k : k));
  }
  return [prefix];
}

/* =====================================================================
 * 1. One canonical LinkedIn URL, in all three places.
 * ===================================================================== */

// The browser's copy, pulled out of the page script the same way the page
// gets it, so the test is looking at what actually ships.
const DEAL_HUB_JS = read('club/portal-deal-hub.js');
const browserNormalize = await (async () => {
  const dom = new JSDOM('<!doctype html><div data-sc-prompts></div>', {
    runScripts: 'outside-only', virtualConsole: new VirtualConsole(),
  });
  dom.window.eval(read('club/portal-live.js'));
  // portal-deal-hub.js returns early without TRPortal, so it gets the two
  // things it actually reaches for and nothing else.
  dom.window.eval('window.TRPortal = { endpoint: function () { return null; }, token: function () { return null; }, post: function () { return Promise.resolve({ status: 0 }); }, messages: { unavailable: "x" } };');
  dom.window.eval(DEAL_HUB_JS);
  return dom.window.TRDealHub.normalizeLinkedIn;
})();

// input -> what every one of the three must answer. null means "refuse it".
const URL_CASES = [
  ['https://www.linkedin.com/in/jane-doe', 'https://www.linkedin.com/in/jane-doe'],
  ['https://www.linkedin.com/in/Jane-Doe/', 'https://www.linkedin.com/in/jane-doe'],
  ['http://linkedin.com/in/jane-doe', 'https://www.linkedin.com/in/jane-doe'],
  ['linkedin.com/in/jane-doe', 'https://www.linkedin.com/in/jane-doe'],
  ['https://www.linkedin.com/in/jane-doe?utm_source=share&foo=1', 'https://www.linkedin.com/in/jane-doe'],
  ['https://www.linkedin.com/in/jane-doe#experience', 'https://www.linkedin.com/in/jane-doe'],
  ['https://www.linkedin.com/in/jane-doe/detail/recent-activity/', 'https://www.linkedin.com/in/jane-doe'],
  ['HTTPS://UK.LINKEDIN.COM/IN/Jane-Doe', 'https://www.linkedin.com/in/jane-doe'],
  ['https://m.linkedin.com/in/jane-doe', 'https://www.linkedin.com/in/jane-doe'],
  ['  https://www.linkedin.com/in/jane-doe  ', 'https://www.linkedin.com/in/jane-doe'],
  ['@https://www.linkedin.com/in/jane-doe', 'https://www.linkedin.com/in/jane-doe'],
  // /company/ is accepted the same way.
  ['https://www.linkedin.com/company/acme-co/about/', 'https://www.linkedin.com/company/acme-co'],
  ['linkedin.com/company/acme-co?trk=x', 'https://www.linkedin.com/company/acme-co'],
  // Everything that is not a LinkedIn person or company.
  ['https://example.com/in/jane-doe', null],
  ['https://linkedin.com.evil.test/in/jane-doe', null],
  ['https://www.linkedin.com/feed/', null],
  ['https://www.linkedin.com/in/', null],
  ['https://www.linkedin.com/', null],
  ['jane doe', null],
  ['', null],
  ['https://www.linkedin.com/in/jane doe', null],
];

console.log('\nSuper Connector — one canonical LinkedIn URL');
{
  const bad = [];
  for (const [input, want] of URL_CASES) {
    const fromSql = (await one(`select public.portal_sc_normalize_linkedin($1) as u`, [input])).u;
    const fromWorker = scNormalizeLinkedIn(input);
    const fromBrowser = browserNormalize(input);
    if (fromSql !== want || fromWorker !== want || fromBrowser !== want) {
      bad.push({ input, want, fromSql, fromWorker, fromBrowser });
    }
  }
  check('Postgres, the Worker and the browser all agree on every case',
    bad.length === 0, bad);
  check('and the case table is actually being read', URL_CASES.length >= 20, URL_CASES.length);

  // The index that makes a re-upload an update rather than a duplicate only
  // exists because the function is immutable.
  check('the normaliser is immutable, so it can carry the unique index',
    (await one(`select provolatile as v from pg_proc
                 where proname = 'portal_sc_normalize_linkedin'`)).v === 'i');
}

/* =====================================================================
 * 2. Access: the allowlist, and what a connector-only member is given.
 * ===================================================================== */

console.log('\nSuper Connector — who gets in, and what they are given');
{
  check('super_connector is a role the table accepts',
    !!(await one(`select 1 as ok from pg_constraint
                   where conname = 'portal_members_role_check'
                     and pg_get_constraintdef(oid) like '%super_connector%'`)));
  check('the allowlist has row level security on with no policies',
    (await one(`select relrowsecurity as on from pg_class where relname = 'portal_super_connectors'`)).on === true &&
    (await all(`select 1 from pg_policies where tablename = 'portal_super_connectors'`)).length === 0);
  check('so do the two row tables',
    (await one(`select relrowsecurity as on from pg_class where relname = 'portal_sc_rows'`)).on === true &&
    (await one(`select relrowsecurity as on from pg_class where relname = 'portal_sc_uploads'`)).on === true);
  check('the rows table has no column for an email or a phone number',
    (await all(`select column_name from information_schema.columns
                 where table_name = 'portal_sc_rows'
                   and (column_name ilike '%email%' or column_name ilike '%phone%')`)).length === 0);

  check('the three admins are seeded',
    (await all(`select email from public.portal_admins order by email`)).map((r) => r.email).join(',') ===
      'ashtonereed@gmail.com,emc@timerich.ai,emc@timerichclub.com');

  // Filling in a form can never be what grants access: the allowlist is.
  check('an address nobody approved is not a Super Connector',
    (await one(`select public.portal_super_connector_allowed('chancer@example.com') as ok`)).ok === false);

  await db.query(`select public.add_super_connector('sam@example.com', 'Sam Connector')`);
  check('an approved address is',
    (await one(`select public.portal_super_connector_allowed('sam@example.com') as ok`)).ok === true);
  check('case and padding do not matter',
    (await one(`select public.portal_super_connector_allowed('  SAM@Example.COM ') as ok`)).ok === true);
  check('add_super_connector creates the member row too',
    (await one(`select role, active from public.portal_members where email = 'sam@example.com'`)).role === 'super_connector');
  await db.query(`select public.add_super_connector('sam@example.com', 'Sam Connector')`);
  check('running it twice leaves one member row',
    (await all(`select 1 from public.portal_members where email = 'sam@example.com'`)).length === 1);
}

console.log('\nSuper Connector — portal_payload still returns everything it used to');
{
  // Both databases get the same member, with a tick, a cross and a session
  // ticked off, so neither payload is empty where the other is full.
  await db.query(`select public.portal_upsert_member('shape@example.com', 'Shape Tester', 'buyer', 'TC-SHAPE')`);
  await db.exec(`update public.portal_members
                    set setup = '{"calendar": true, "notion": false}'::jsonb
                  where email = 'shape@example.com'`);
  const shapeItems = await all(`select i.id from public.portal_items i
                                  join public.portal_weeks w on w.id = i.week_id
                                 where i.published and w.release_at <= now()
                                 order by i.id limit 2`);
  const shapeSession = await one(`select id from public.portal_sessions order by id limit 1`);
  const shapeMember = await one(`select id from public.portal_members where email = 'shape@example.com'`);
  await db.query(`insert into public.portal_member_progress (member_id, item_id, crossed)
                  values ($1, $2, false), ($1, $3, true)`,
    [shapeMember.id, shapeItems[0].id, shapeItems[1].id]);
  await db.query(`insert into public.portal_member_progress (member_id, session_id)
                  values ($1, $2)`, [shapeMember.id, shapeSession.id]);

  const after = await payloadOf('shape@example.com');

  // Put the 26 Oct function back, read the payload it gives for the same
  // member, then re-apply this migration. Re-applying is safe by design --
  // the file says so at the top, and the ambassador suite leans on the same
  // property -- so the database is exactly as it was afterwards.
  await db.exec(sql('migrations/' + PAYLOAD_BASELINE));
  const before = await payloadOf('shape@example.com');

  // Applied in order, one at a time, because the order is the point: the
  // Deal Hub migration first and the agreement on top of it. Stopping after
  // the first leaves the payload one key short, which is what proves the
  // second is not optional and not interchangeable with it.
  await db.exec(sql('migrations/' + SC_MIGRATIONS[0]));
  const halfway = await payloadOf('shape@example.com');
  await db.exec(sql('migrations/' + SC_MIGRATIONS[1]));
  const restored = await payloadOf('shape@example.com');

  // Safe to run more than once: both are create-or-replace plus an insert
  // that does nothing on conflict.
  for (const file of SC_MIGRATIONS) await db.exec(sql('migrations/' + file));
  const twice = await payloadOf('shape@example.com');

  // Every file that defines portal_payload, in the order they are applied.
  // The last one wins, so the suite has to know which that is.
  const definitions = MIGRATIONS
    .filter((f) => /create or replace function public\.portal_payload/.test(sql('migrations/' + f)));

  check('the baseline is the newest definition before the Super Connector work',
    baselineIndex >= 0 &&
    definitions[definitions.indexOf(PAYLOAD_BASELINE) + 1] === SC_MIGRATIONS[0],
    definitions);
  check('and the Super Connector work redefines it exactly twice, in order',
    definitions.slice(-2).join(',') === SC_MIGRATIONS.join(','), definitions.slice(-3));
  check('the applied migration is never the one carrying the newest body',
    definitions[definitions.length - 1] === SC_MIGRATIONS[1], definitions);
  check('and the baseline payload is not empty, or this proves nothing',
    before && before.ok === true && before.weeks.length > 0 && before.sessions.length > 0);
  check('the Deal Hub migration alone leaves the payload without the agreement key',
    !Object.prototype.hasOwnProperty.call(halfway, 'super_connector_agreement_url'),
    Object.keys(halfway));
  check('and the second one puts it there',
    Object.prototype.hasOwnProperty.call(restored, 'super_connector_agreement_url'));
  check('re-applying both restores the payload exactly',
    JSON.stringify(shapeOf(restored)) === JSON.stringify(shapeOf(after)));
  check('and running them a second time changes nothing',
    JSON.stringify(shapeOf(twice)) === JSON.stringify(shapeOf(after)));
  check('with one settings row each, not two',
    (await all(`select key from public.portal_settings
                 where key = 'super_connector_agreement_url'`)).length === 1);

  // The real assertion: every key path the 26 Oct version returned is still
  // returned. Anything new is fine; anything missing is not.
  const had = shapeOf(before);
  const has = new Set(shapeOf(after));
  const lost = had.filter((k) => !has.has(k));
  check('no key the 26 Oct payload returned has been lost', lost.length === 0, lost);

  // And the four that were actually dropped once, named one by one, so a
  // failure says which.
  check('member.setup is still there',
    after.member && Object.prototype.hasOwnProperty.call(after.member, 'setup'),
    after.member);
  check('and carries the saved value', after.member.setup && after.member.setup.calendar === true,
    after.member.setup);
  check('progress.items is still there',
    Array.isArray(after.progress && after.progress.items) && after.progress.items.length === 2,
    after.progress);
  check('progress.crossed is still there, with the crossed item in it',
    Array.isArray(after.progress.crossed) && after.progress.crossed.length === 1,
    after.progress.crossed);
  check('progress.sessions is still there',
    Array.isArray(after.progress.sessions) && after.progress.sessions.length === 1,
    after.progress.sessions);
  check('every session still carries its id',
    after.sessions.length > 0 && after.sessions.every((s) => Number.isFinite(s.id)),
    after.sessions[0]);
  check('and every week still carries its items',
    after.weeks.some((w) => w.unlocked && w.items.length > 0));

  // The keys this migration adds, so the superset is the right way round.
  check('and the new keys are there alongside',
    ['super_connector', 'admin', 'accelerator', 'full_name', 'email']
      .every((k) => Object.prototype.hasOwnProperty.call(after.member, k)) &&
    Object.prototype.hasOwnProperty.call(after, 'super_connector_slack_url'),
    Object.keys(after.member));

  // A connector-only member loses the weeks and the sessions, and NOTHING
  // else: progress is still the same shape, just empty.
  await db.query(`select public.add_super_connector('shapesc@example.com', 'Shape Connector')`);
  const connector = await payloadOf('shapesc@example.com');
  check('a connector-only member still gets the progress object',
    connector.progress && Array.isArray(connector.progress.items) &&
    Array.isArray(connector.progress.crossed) && Array.isArray(connector.progress.sessions),
    connector.progress);
  check('and still gets member.setup', Object.prototype.hasOwnProperty.call(connector.member, 'setup'));
  const stillMissing = shapeOf(before)
    .filter((k) => !k.startsWith('weeks') && !k.startsWith('sessions'))
    .filter((k) => !new Set(shapeOf(connector)).has(k));
  check('so weeks and sessions are the only things withheld from them',
    stillMissing.length === 0, stillMissing);
}

console.log('\nSuper Connector — a connector-only member gets no accelerator content');
{
  const sam = await payloadOf('sam@example.com');
  check('they can sign in', sam && sam.ok === true);
  check('the payload names them a Super Connector', sam.member.super_connector === true);
  check('and says they are NOT in the accelerator', sam.member.accelerator === false);
  check('no weeks at all', Array.isArray(sam.weeks) && sam.weeks.length === 0, sam.weeks.length);
  check('no sessions at all', Array.isArray(sam.sessions) && sam.sessions.length === 0, sam.sessions.length);
  // Which is the point: there is no curriculum item, replay or resource in
  // the payload to render, whatever address is typed into the bar.
  check('so nothing in the payload could render a lesson, a replay or a resource',
    JSON.stringify(sam.weeks) === '[]' && JSON.stringify(sam.sessions) === '[]');
  check('their name and email come back for the Deal Hub prefill',
    sam.member.full_name === 'Sam Connector' && sam.member.email === 'sam@example.com');

  // The two links Ella fills in herself. Both are portal_settings rows, both
  // start empty, and the page reads them off the payload. The Slack one comes
  // from the Deal Hub migration and the agreement from the one after it.
  check('both Deal Hub settings are seeded, empty',
    (await all(`select key, value from public.portal_settings
                 where key in ('super_connector_slack_url', 'super_connector_agreement_url')
                 order by key`)).length === 2);
  check('and the agreement setting comes from its own migration',
    /super_connector_agreement_url/.test(sql('migrations/' + SC_MIGRATIONS[1])) &&
    !/super_connector_agreement_url/.test(sql('migrations/' + SC_MIGRATIONS[0])));
  check('so the payload carries the agreement URL as null until one is set',
    sam.super_connector_agreement_url === null, sam.super_connector_agreement_url);

  await db.exec(`update public.portal_settings
                    set value = to_jsonb('https://docs.example.com/agreement'::text)
                  where key = 'super_connector_agreement_url'`);
  const signed = await payloadOf('sam@example.com');
  check('and carries it once Ella pastes one in',
    signed.super_connector_agreement_url === 'https://docs.example.com/agreement',
    signed.super_connector_agreement_url);

  // Step 1 is "sign the agreement", so the member who has NOT signed one is
  // exactly who needs the link: it is not gated on the allowlist.
  await db.query(`select public.portal_upsert_member('notyet@example.com', 'Not Yet', 'buyer', 'TC-NY')`);
  const notYet = await payloadOf('notyet@example.com');
  check('a member who is not a Super Connector gets the agreement link too',
    notYet.member.super_connector === false &&
    notYet.super_connector_agreement_url === 'https://docs.example.com/agreement',
    [notYet.member.super_connector, notYet.super_connector_agreement_url]);
  check('but still not the Slack channel, which is for members only',
    notYet.super_connector_slack_url === null);
  await db.exec(`update public.portal_settings set value = '""'::jsonb
                  where key = 'super_connector_agreement_url'`);

  // A buyer is untouched, which is the whole "additive" promise.
  await db.query(`select public.portal_upsert_member('buyer@example.com', 'Paid Buyer', 'buyer', 'TC-1')`);
  const buyer = await payloadOf('buyer@example.com');
  check('a buyer still gets every week', buyer.weeks.length === 5, buyer.weeks.length);
  check('and every session', buyer.sessions.length === 10, buyer.sessions.length);
  check('and is marked as in the accelerator', buyer.member.accelerator === true);
  check('and is not a Super Connector until somebody says so',
    buyer.member.super_connector === false);

  // Somebody who is both. This is the Cohort 1 case in the brief.
  await db.query(`select public.add_super_connector('buyer@example.com', 'Paid Buyer')`);
  const both = await payloadOf('buyer@example.com');
  check('a buyer who joins the Club is NOT demoted',
    (await one(`select role, order_id from public.portal_members where email = 'buyer@example.com'`)).role === 'buyer');
  check('keeps the whole accelerator', both.weeks.length === 5 && both.member.accelerator === true);
  check('and gains the Deal Hub on top', both.member.super_connector === true);

  // And the other direction still works.
  await db.query(`select public.portal_upsert_member('sam@example.com', 'Sam Connector', 'buyer', 'TC-7')`);
  check('a connector who later buys is upgraded to buyer',
    (await one(`select role from public.portal_members where email = 'sam@example.com'`)).role === 'buyer');
  await db.exec(`update public.portal_members set role = 'super_connector', order_id = null where email = 'sam@example.com'`);

  /* ---- order_id ------------------------------------------------------
   * The rank test for the ROLE is "at least as strong", so a same-rank
   * upsert never changes it. The test for order_id has to be STRICTLY
   * stronger, or a buyer who buys again keeps their first order id --
   * which is what the function did before this migration, and what an
   * earlier draft of it broke.
   */
  await db.query(`select public.portal_upsert_member('reorder@example.com', 'Re Order', 'buyer', 'TC-FIRST')`);
  check('a new buyer gets their order id',
    (await one(`select order_id from public.portal_members where email = 'reorder@example.com'`)).order_id === 'TC-FIRST');

  await db.query(`select public.portal_upsert_member('reorder@example.com', 'Re Order', 'buyer', 'TC-SECOND')`);
  const reordered = await one(`select role, order_id from public.portal_members where email = 'reorder@example.com'`);
  check('a buyer who buys again gets the NEW order id',
    reordered.order_id === 'TC-SECOND', reordered);
  check('and is still a buyer', reordered.role === 'buyer', reordered.role);

  // A second seat buying a second seat again, same rank, same rule.
  await db.query(`select public.portal_upsert_member('seat2@example.com', 'Seat Two', 'second_seat', 'TC-S1')`);
  await db.query(`select public.portal_upsert_member('seat2@example.com', 'Seat Two', 'second_seat', 'TC-S2')`);
  check('a second seat that comes again gets the new order id too',
    (await one(`select order_id from public.portal_members where email = 'seat2@example.com'`)).order_id === 'TC-S2');

  // A buyer upsert on a second-seat row is an upgrade, so the new id wins.
  await db.query(`select public.portal_upsert_member('seat2@example.com', 'Seat Two', 'buyer', 'TC-S3')`);
  check('and an upgrade from second seat to buyer takes the new id',
    (await one(`select role, order_id from public.portal_members where email = 'seat2@example.com'`)).order_id === 'TC-S3');

  // The other side of it: a strictly stronger existing row keeps its id.
  await db.exec(`insert into public.portal_members (full_name, email, role, order_id)
                 values ('Staff Order', 'teamorder@example.com', 'team', 'TC-TEAM')`);
  await db.query(`select public.portal_upsert_member('teamorder@example.com', 'Staff Order', 'buyer', 'TC-NOPE')`);
  check('a team row keeps its order id when a purchase lands',
    (await one(`select role, order_id from public.portal_members where email = 'teamorder@example.com'`)).order_id === 'TC-TEAM');

  await db.query(`select public.portal_upsert_member('keep@example.com', 'Keep Order', 'buyer', 'TC-KEEP')`);
  await db.query(`select public.add_super_connector('keep@example.com', 'Keep Order')`);
  const kept = await one(`select role, order_id from public.portal_members where email = 'keep@example.com'`);
  check('and a buyer keeps theirs when add_super_connector runs',
    kept.role === 'buyer' && kept.order_id === 'TC-KEEP', kept);

  await db.query(`select public.portal_upsert_member('keep@example.com', 'Keep Order', 'ambassador', null)`);
  check('an ambassador upsert with no order id never blanks one',
    (await one(`select order_id from public.portal_members where email = 'keep@example.com'`)).order_id === 'TC-KEEP');

  // An ambassador is still an ambassador.
  await db.query(`select public.add_ambassador('amb@example.com', 'Amba Sador')`);
  const amb = await payloadOf('amb@example.com');
  check('an ambassador still sees what a buyer sees',
    amb.weeks.length === 5 && amb.sessions.length === 10 && amb.member.accelerator === true);
}

/* =====================================================================
 * 3. Lead vs Network, and the duplicate rule.
 * ===================================================================== */

const tokens = {};
async function tokenFor(email) {
  if (!tokens[email]) tokens[email] = (await payloadOf(email)).token;
  return tokens[email];
}

const saveRows = async (email, rows, source = 'file', linkedin = 'https://linkedin.com/in/sam') =>
  (await one(`select public.portal_sc_save_rows($1, $2, $3, $4, $5) as r`,
    [await tokenFor(email), linkedin, source, 'list.xlsx', JSON.stringify(rows)])).r;

console.log('\nSuper Connector — Lead or Network');
{
  const saved = await saveRows('sam@example.com', [
    { linkedin_url: 'https://www.linkedin.com/in/lead-one', first_name: 'Lead', is_lead: 'Yes', warmth: 'Warm' },
    { linkedin_url: 'https://www.linkedin.com/in/lead-two', first_name: 'Two', is_lead: 'yes', warmth: 'Cold' },
    { linkedin_url: 'https://www.linkedin.com/in/net-one', first_name: 'Net', is_lead: 'No', warmth: 'Cold' },
    { linkedin_url: 'https://www.linkedin.com/in/net-two', first_name: 'Also', warmth: 'warm' },
    { linkedin_url: 'definitely not a url', first_name: 'Skipped' },
  ]);
  check('the file went in', saved.ok === true, saved);
  check('four rows saved and one skipped', saved.saved === 4 && saved.skipped === 1, saved);
  check('only the two marked Yes are leads', saved.leads === 2, saved.leads);
  check('the rest are Network', saved.network === 2, saved.network);
  check('warm and cold are counted', saved.warm === 2 && saved.cold === 2, saved);
  check('a row with no Submit as lead column at all defaults to Network',
    (await one(`select is_lead from public.portal_sc_rows where linkedin_url like '%net-two'`)).is_lead === false);

  // Added one at a time: a lead by definition, with nothing else required.
  const single = await saveRows('sam@example.com',
    [{ linkedin_url: 'https://www.linkedin.com/in/single-add', warmth: 'warm' }], 'single', null);
  check('one person added on their own is a lead', single.leads === 1, single);
  check('with nothing else required',
    (await one(`select first_name, company, reason from public.portal_sc_rows
                 where linkedin_url like '%single-add'`)).first_name === null);

  check('every row is stamped the moment it is uploaded',
    (await all(`select 1 from public.portal_sc_rows where created_at is null`)).length === 0);

  // Re-uploading the same person updates rather than duplicating.
  const again = await saveRows('sam@example.com', [
    { linkedin_url: 'https://www.linkedin.com/in/LEAD-ONE/', first_name: 'Lead', company: 'Acme', is_lead: 'Yes', warmth: 'Warm' },
  ]);
  check('a re-upload of the same person saves without a second row',
    again.ok === true &&
    (await all(`select 1 from public.portal_sc_rows
                 where linkedin_url = 'https://www.linkedin.com/in/lead-one'`)).length === 1);
  check('and the new detail is kept',
    (await one(`select company from public.portal_sc_rows
                 where linkedin_url = 'https://www.linkedin.com/in/lead-one'`)).company === 'Acme');
  check('while it is still not a duplicate of itself',
    (await one(`select is_duplicate from public.portal_sc_rows
                 where linkedin_url = 'https://www.linkedin.com/in/lead-one'`)).is_duplicate === false);
}

console.log('\nSuper Connector — a duplicate never says who');
{
  await db.query(`select public.add_super_connector('rae@example.com', 'Rae Second')`);
  const second = await saveRows('rae@example.com', [
    { linkedin_url: 'https://www.linkedin.com/in/lead-one', first_name: 'Lead', is_lead: 'Yes', warmth: 'Cold' },
    { linkedin_url: 'https://www.linkedin.com/in/rae-only', first_name: 'Rae', is_lead: 'Yes', warmth: 'Warm' },
  ]);

  check('the second connector\'s row is still saved', second.saved === 2, second);
  check('and one of them is flagged as a duplicate', second.duplicates === 1, second.duplicates);

  const theirs = await one(`select r.is_duplicate, r.status from public.portal_sc_rows r
                              join public.portal_members m on m.id = r.member_id
                             where m.email = 'rae@example.com'
                               and r.linkedin_url = 'https://www.linkedin.com/in/lead-one'`);
  check('the row itself carries the flag', theirs.is_duplicate === true);

  // The whole point. Nothing in the answer, at any level, names the person
  // who got there first.
  const asText = JSON.stringify(second);
  check('the answer never mentions the earlier connector by name',
    !/sam/i.test(asText) && !/Sam Connector/.test(asText), asText);
  check('and never mentions their email', !/sam@example\.com/.test(asText));
  check('the only thing it says is how many', typeof second.duplicates === 'number');

  const mine = (await one(`select public.portal_sc_my_rows($1) as r`, [await tokenFor('rae@example.com')])).r;
  check('and the connector\'s own rows carry the flag and nothing else',
    JSON.stringify(mine).indexOf('sam@example.com') === -1 &&
    mine.rows.some((r) => r.is_duplicate === true));

  // The earlier claim keeps the credit.
  check('the first connector\'s row is still not a duplicate',
    (await one(`select r.is_duplicate from public.portal_sc_rows r
                  join public.portal_members m on m.id = r.member_id
                 where m.email = 'sam@example.com'
                   and r.linkedin_url = 'https://www.linkedin.com/in/lead-one'`)).is_duplicate === false);
  check('and it is the earlier lead_at of the two',
    (await one(`select min(lead_at) = (select lead_at from public.portal_sc_rows r
                                         join public.portal_members m on m.id = r.member_id
                                        where m.email = 'sam@example.com'
                                          and r.linkedin_url = 'https://www.linkedin.com/in/lead-one') as ok
                  from public.portal_sc_rows
                 where linkedin_url = 'https://www.linkedin.com/in/lead-one'`)).ok === true);

  // A Network row is not a claim, so it does not make the next lead a dupe.
  await saveRows('sam@example.com',
    [{ linkedin_url: 'https://www.linkedin.com/in/network-only', is_lead: 'No' }]);
  const notDupe = await saveRows('rae@example.com',
    [{ linkedin_url: 'https://www.linkedin.com/in/network-only', is_lead: 'Yes' }]);
  check('somebody else having them only as Network is not a duplicate',
    notDupe.duplicates === 0, notDupe);
}

console.log('\nSuper Connector — a connector sees their own rows and nobody else\'s');
{
  const samRows = (await one(`select public.portal_sc_my_rows($1) as r`, [await tokenFor('sam@example.com')])).r;
  const raeRows = (await one(`select public.portal_sc_my_rows($1) as r`, [await tokenFor('rae@example.com')])).r;

  const samUrls = samRows.rows.map((r) => r.linkedin_url);
  const raeUrls = raeRows.rows.map((r) => r.linkedin_url);
  check('Rae never sees a row of Sam\'s',
    !raeUrls.includes('https://www.linkedin.com/in/lead-two') &&
    !raeUrls.includes('https://www.linkedin.com/in/single-add'), raeUrls);
  check('Sam never sees a row of Rae\'s',
    !samUrls.includes('https://www.linkedin.com/in/rae-only'), samUrls);
  check('neither answer carries a member id or an email',
    !/member_id|@example\.com/.test(JSON.stringify(raeRows)));
  check('and uploads come back per connector too',
    raeRows.uploads.length === 2 && samRows.uploads.length >= 3,
    [raeRows.uploads.length, samRows.uploads.length]);

  // Their own upload, and only their own.
  const raeUpload = raeRows.uploads[0].id;
  const refused = (await one(`select public.portal_sc_delete_upload($1, $2) as r`,
    [await tokenFor('sam@example.com'), raeUpload])).r;
  check('one connector cannot delete another\'s upload', refused.ok === false, refused);
  const allowed = (await one(`select public.portal_sc_delete_upload($1, $2) as r`,
    [await tokenFor('rae@example.com'), raeUpload])).r;
  check('but can delete their own', allowed.ok === true, allowed);
  check('and its rows go with it',
    (await all(`select 1 from public.portal_sc_rows where upload_id = $1`, [raeUpload])).length === 0);

  // Somebody who is not on the allowlist at all gets nothing.
  await db.query(`select public.portal_upsert_member('plain@example.com', 'Plain Buyer', 'buyer', 'TC-9')`);
  const plain = await payloadOf('plain@example.com');
  let threw = false;
  try { await db.query(`select public.portal_sc_my_rows($1)`, [plain.token]); } catch (e) { threw = true; }
  check('a buyer who is not a Super Connector cannot read the Deal Hub at all', threw);
}

/* =====================================================================
 * 4. Statuses, and the admin table.
 * ===================================================================== */

console.log('\nSuper Connector — only an admin sets a status');
{
  const samToken = await tokenFor('sam@example.com');
  const rowId = (await one(`select r.id from public.portal_sc_rows r
                              join public.portal_members m on m.id = r.member_id
                             where m.email = 'sam@example.com' and r.is_lead
                             order by r.id limit 1`)).id;

  check('a lead starts at Submitted',
    (await one(`select status from public.portal_sc_rows where id = $1`, [rowId])).status === 'submitted');

  let threw = false;
  try {
    await db.query(`select public.portal_sc_set_status($1, $2, 'signed')`, [samToken, rowId]);
  } catch (e) { threw = /admins only/.test(String(e.message)); }
  check('the connector who shared the lead cannot set its status', threw);
  check('and the status did not move',
    (await one(`select status from public.portal_sc_rows where id = $1`, [rowId])).status === 'submitted');

  threw = false;
  try { await db.query(`select public.portal_sc_admin_rows($1)`, [samToken]); }
  catch (e) { threw = /admins only/.test(String(e.message)); }
  check('and cannot open the admin table', threw);

  // Ella, who is on the admin list the migration seeded.
  await db.exec(`insert into public.portal_members (full_name, email, role)
                 values ('Ella Molony Cook', 'emc@timerich.ai', 'team')`);
  const ella = await payloadOf('emc@timerich.ai');
  check('an admin is named as one in their payload', ella.member.admin === true);

  const set = (await one(`select public.portal_sc_set_status($1, $2, 'intro_made') as r`,
    [ella.token, rowId])).r;
  check('an admin can set a status', set.ok === true, set);
  check('and it saved',
    (await one(`select status from public.portal_sc_rows where id = $1`, [rowId])).status === 'intro_made');

  threw = false;
  try { await db.query(`select public.portal_sc_set_status($1, $2, 'thinking about it')`, [ella.token, rowId]); }
  catch (e) { threw = /unknown status/.test(String(e.message)); }
  check('a status nobody defined is refused even from an admin', threw);

  // The seven the brief lists, and only those seven.
  const def = (await one(`select pg_get_constraintdef(oid) as d from pg_constraint
                           where conrelid = 'public.portal_sc_rows'::regclass
                             and pg_get_constraintdef(oid) like '%submitted%'`)).d;
  for (const status of ['submitted', 'accepted', 'already_talking', 'passed',
                        'intro_made', 'call_booked', 'signed']) {
    check('  status allowed: ' + status, def.includes("'" + status + "'"));
  }

  const admin = (await one(`select public.portal_sc_admin_rows($1) as r`, [ella.token])).r;
  check('the admin table has every connector\'s rows',
    admin.rows.some((r) => r.connector === 'Sam Connector') &&
    admin.rows.some((r) => r.connector === 'Rae Second'), admin.rows.length);
  check('newest first',
    admin.rows.every((row, i) => i === 0 || row.created_at <= admin.rows[i - 1].created_at));
  check('with the connector filter\'s options alongside',
    Array.isArray(admin.connectors) && admin.connectors.length >= 2);

  const leadsOnly = (await one(`select public.portal_sc_admin_rows($1, 'lead') as r`, [ella.token])).r;
  check('filtering by Lead gives only leads',
    leadsOnly.rows.length > 0 && leadsOnly.rows.every((r) => r.is_lead === true));
  const networkOnly = (await one(`select public.portal_sc_admin_rows($1, 'network') as r`, [ella.token])).r;
  check('and by Network only Network',
    networkOnly.rows.length > 0 && networkOnly.rows.every((r) => r.is_lead === false));
  const warmOnly = (await one(`select public.portal_sc_admin_rows($1, null, null, 'warm') as r`, [ella.token])).r;
  check('and by Warm only warm rows',
    warmOnly.rows.length > 0 && warmOnly.rows.every((r) => r.warmth === 'warm'));
  const dupesOnly = (await one(`select public.portal_sc_admin_rows($1, null, null, null, null, true) as r`, [ella.token])).r;
  check('and by duplicates only duplicates',
    dupesOnly.rows.length > 0 && dupesOnly.rows.every((r) => r.is_duplicate === true));

  // An admin can take any upload away, because a connections file is other
  // people's details.
  const anyUpload = (await one(`select u.id from public.portal_sc_uploads u
                                  join public.portal_members m on m.id = u.member_id
                                 where m.email = 'sam@example.com' limit 1`)).id;
  check('an admin can delete any upload',
    (await one(`select public.portal_sc_delete_upload($1, $2) as r`, [ella.token, anyUpload])).r.ok === true);
}

/* =====================================================================
 * 5. The Worker routes. Supabase is mocked; Slack is made to fail.
 * ===================================================================== */

const ORIGIN = 'https://timerich.ai';
const SC_WEBHOOK = 'https://hooks.slack.com/services/T0SC/B0SC/abc123';
const workerEnv = {
  SUPABASE_URL: 'https://db.test',
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
  ALLOWED_ORIGIN: ORIGIN,
  // The Deal Hub posts through an incoming webhook, because SLACK_BOT_TOKEN
  // belongs to a different Slack workspace and could never reach #sc-leads.
  SLACK_SC_LEADS_WEBHOOK_URL: SC_WEBHOOK,
  // Both set, so the test can prove neither is used: a bot post would land in
  // the wrong workspace, and the booking channel is not where leads go.
  SLACK_BOT_TOKEN: 'xoxb-wrong-workspace',
  SLACK_CHANNEL_ID: 'C0BOOKINGS',
};

let rpcCalls = [];
let slackCalls = [];
let botCalls = [];
let slackMode = 'ok';
const realFetch = globalThis.fetch;

globalThis.fetch = async (url, init = {}) => {
  url = String(url);
  const body = init.body ? JSON.parse(init.body) : null;

  // The bot API. Nothing in the Deal Hub may ever come through here.
  if (url.includes('slack.com/api/chat.postMessage')) {
    botCalls.push({ url, body });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }

  if (url.startsWith('https://hooks.slack.com/')) {
    slackCalls.push({ url, body });
    if (slackMode === 'throw') throw new Error('socket hang up');
    if (slackMode === 'error') return new Response('invalid_payload', { status: 400 });
    return new Response('ok', { status: 200 });
  }

  if (url.includes('/rpc/')) {
    const fn = url.split('/rpc/')[1];
    rpcCalls.push({ fn, body });
    if (body && body.p_token === 'not-a-connector') {
      return new Response(JSON.stringify({ code: '42501', message: 'portal_sc: not a super connector' }), { status: 403 });
    }
    if (fn === 'portal_sc_save_rows') {
      return new Response(JSON.stringify({
        ok: true, upload_id: '11111111-2222-3333-4444-555555555555',
        saved: body.p_rows.length, skipped: 0, leads: 1, network: 0,
        warm: 1, cold: 0, duplicates: 1, connector_name: 'Sam Connector',
      }), { status: 200 });
    }
    if (fn === 'portal_sc_my_rows') {
      return new Response(JSON.stringify({ ok: true, rows: [], uploads: [] }), { status: 200 });
    }
    if (fn === 'portal_sc_set_status') {
      return new Response(JSON.stringify({ ok: true, id: 1, status: body.p_status }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }

  return new Response('{}', { status: 200 });
};

const ctx = { waits: [], waitUntil(p) { this.waits.push(p); } };
const hit = (path, body, origin = ORIGIN) => worker.fetch(new Request('https://worker.test' + path, {
  method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin },
  body: JSON.stringify(body),
}), workerEnv, ctx);

console.log('\nSuper Connector — the Worker routes');
{
  rpcCalls = []; slackCalls = []; botCalls = []; slackMode = 'ok';

  const res = await hit('/portal-sc-upload', {
    token: 'tok-1', name: 'Sam Connector', linkedin: 'https://linkedin.com/in/sam',
    source: 'file', filename: 'list.xlsx',
    rows: [
      // The two columns that must never reach the database, sent on purpose.
      { linkedin_url: 'https://www.linkedin.com/in/jane-doe', first_name: 'Jane',
        email: 'jane@example.com', 'Email Address': 'jane@example.com',
        phone: '+61 400 000 000', is_lead: 'Yes', warmth: 'Warm' },
      { linkedin_url: 'not a url', first_name: 'Dropped' },
    ],
  });
  const data = await res.json();
  check('an upload answers 200', res.status === 200, res.status);
  check('and echoes the counts back', data.ok === true && data.saved === 1, data);
  check('the portal CORS header is echoed to the portal origin',
    res.headers.get('Access-Control-Allow-Origin') === ORIGIN);

  const sent = rpcCalls.find((c) => c.fn === 'portal_sc_save_rows');
  check('one row reached Postgres, the unusable URL did not', sent.body.p_rows.length === 1);
  const asText = JSON.stringify(sent.body);
  check('NO email address reached Postgres', !/jane@example\.com/.test(asText), asText);
  check('and no phone number either', !/400 000 000/.test(asText), asText);
  check('the URL arrived normalised',
    sent.body.p_rows[0].linkedin_url === 'https://www.linkedin.com/in/jane-doe');
  check('the row kept the fields that are allowed',
    sent.body.p_rows[0].first_name === 'Jane' && sent.body.p_rows[0].is_lead === 'Yes');

  check('Slack was posted to once', slackCalls.length === 1, slackCalls.length);
  const slack = slackCalls[0];
  check('through the #sc-leads incoming webhook', slack.url === SC_WEBHOOK, slack.url);
  // The bot token is in another workspace, so a chat.postMessage here would
  // post into the wrong Slack entirely -- or nowhere at all.
  check('and never through the bot API, which is a different workspace',
    botCalls.length === 0, botCalls);
  const slackText = JSON.stringify(slack.body);
  check('the post carries the connector, the counts and a link to the admin table',
    /Sam Connector/.test(slackText) && /Rows uploaded/.test(slackText) &&
    /Warm/.test(slackText) && /Cold/.test(slackText) && /deal-hub-admin/.test(slackText));
  check('and NOT one lead\'s name', !/Jane/.test(slackText), slackText);
  check('nor any LinkedIn URL', !/linkedin\.com/.test(slackText), slackText);
}

console.log('\nSuper Connector — a failed Slack post never fails an upload');
{
  for (const mode of ['error', 'throw']) {
    rpcCalls = []; slackCalls = []; botCalls = []; slackMode = mode;
    ctx.waits = [];

    const res = await hit('/portal-sc-upload', {
      token: 'tok-1', source: 'single',
      rows: [{ linkedin_url: 'https://www.linkedin.com/in/someone', warmth: 'warm' }],
    });
    const data = await res.json();
    check('Slack ' + mode + ': the upload still answers 200', res.status === 200, res.status);
    check('Slack ' + mode + ': and the rows were still saved', data.ok === true, data);
    check('Slack ' + mode + ': Slack really was tried', slackCalls.length === 1);

    // waitUntil must settle rather than reject: an unhandled rejection in a
    // Worker is a 1101 and would take the request down with it.
    let rejected = false;
    await Promise.all(ctx.waits.map((p) => Promise.resolve(p).catch(() => { rejected = true; })));
    check('Slack ' + mode + ': the failure is swallowed, not rethrown', rejected === false);
  }

  // With no webhook secret set, nothing is posted at all and the upload is
  // unaffected. The bot token is still in env, so this also proves there is
  // no fallback onto it.
  slackMode = 'ok'; slackCalls = []; botCalls = [];
  const noWebhook = { ...workerEnv, SLACK_SC_LEADS_WEBHOOK_URL: '' };
  const res = await worker.fetch(new Request('https://worker.test/portal-sc-upload', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
    body: JSON.stringify({ token: 'tok-1', source: 'single',
      rows: [{ linkedin_url: 'https://www.linkedin.com/in/someone', warmth: 'warm' }] }),
  }), noWebhook, ctx);
  check('with no webhook secret the upload still works', res.status === 200);
  check('and nothing is posted anywhere at all',
    slackCalls.length === 0 && botCalls.length === 0, [slackCalls.length, botCalls.length]);
}

console.log('\nSuper Connector — the Worker refuses the people Postgres refuses');
{
  slackMode = 'ok';
  const forbidden = await hit('/portal-sc-admin', { token: 'not-a-connector' });
  check('a 42501 from Postgres becomes a 403', forbidden.status === 403, forbidden.status);
  check('and says nothing about what is behind it',
    JSON.stringify(await forbidden.json()) === '{"ok":false,"error":"forbidden"}');

  const noToken = await hit('/portal-sc-rows', {});
  check('no token is a 401', noToken.status === 401, noToken.status);

  const badStatus = await hit('/portal-sc-status', { token: 'tok-1', row_id: 1, status: 'invented' });
  check('a status the Worker does not know never reaches Postgres',
    badStatus.status === 400 && !rpcCalls.some((c) => c.fn === 'portal_sc_set_status' && c.body.p_status === 'invented'));

  const tooMany = await hit('/portal-sc-upload', {
    token: 'tok-1', source: 'file',
    rows: new Array(20001).fill({ linkedin_url: 'https://www.linkedin.com/in/x' }),
  });
  check('an oversized file is refused with a message a member can act on',
    tooMany.status === 413 && /split it in two/i.test((await tooMany.json()).message));

  const badUrl = await hit('/portal-sc-upload', {
    token: 'tok-1', source: 'single', rows: [{ linkedin_url: 'https://example.com/jane' }],
  });
  const badUrlBody = await badUrl.json();
  check('a URL that is not LinkedIn is refused with a clear message',
    badUrl.status === 400 && /linkedin\.com\/in\//.test(badUrlBody.message), badUrlBody);

  // The preflight has to pass for the browser to get this far at all.
  const preflight = await worker.fetch(new Request('https://worker.test/portal-sc-upload', {
    method: 'OPTIONS', headers: { Origin: ORIGIN },
  }), workerEnv, ctx);
  check('the preflight answers 204 for the portal origin', preflight.status === 204);
  check('with the portal origin echoed back',
    preflight.headers.get('Access-Control-Allow-Origin') === ORIGIN);
  const previewPreflight = await worker.fetch(new Request('https://worker.test/portal-sc-upload', {
    method: 'OPTIONS', headers: { Origin: 'https://super-connector-portal.time-rich-site.pages.dev' },
  }), workerEnv, ctx);
  check('and for a Pages preview of this repo',
    previewPreflight.headers.get('Access-Control-Allow-Origin') ===
      'https://super-connector-portal.time-rich-site.pages.dev');
}

globalThis.fetch = realFetch;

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
    /<title>Members \| Time Rich Club<\/title>/.test(read('club/members.html')) ||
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

async function openPage(file, payload, extra) {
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
  // cascade injects the file it cares about.
  for (const sheet of (extra && extra.css) || []) {
    const style = dom.window.document.createElement('style');
    style.textContent = read(sheet);
    dom.window.document.head.appendChild(style);
  }

  dom.window.eval(read('club/portal-live.js'));
  dom.window.eval(read('club/portal-access.js'));
  for (const script of (extra && extra.scripts) || []) dom.window.eval(read(script));
  dom.window.document.dispatchEvent(new dom.window.CustomEvent('trportal:data', { detail: payload }));
  for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0));
  return { dom, doc: dom.window.document, win: dom.window, fetches, left };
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
  check('head, stepper, call, Prompts, Add leads, My leads',
    sectionOrder.join(' > ') === 'head > dh-steps-h > call > prompts > join > add-leads > dh-leads-h',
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
  check('and those three are the only required fields',
    [...doc.querySelectorAll('[required]')].map((el) => el.id).sort().join(',') ===
      'sc-email,sc-linkedin,sc-name');

  check('there is an Add one person box with nothing but a URL and warm or cold',
    !!doc.getElementById('sc-one-url') && !!doc.getElementById('sc-one-warmth') &&
    !doc.getElementById('sc-one-url').required);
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
      'trp-dh-title,trp-dh-intro,trp-dh-jump');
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
      .filter(Boolean).join(' > ') === 'call > prompts > add-leads');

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

console.log('\nSuper Connector — the admin table');
{
  const ADMIN_PAYLOAD = {
    ok: true,
    member: {
      first_name: 'Ella', full_name: 'Ella Molony Cook', email: 'emc@timerich.ai',
      role: 'team', super_connector: false, admin: true, accelerator: true,
    },
    weeks: [], sessions: [], super_connector_slack_url: null,
  };

  const ROWS = [
    { id: 7, upload_id: '11111111-2222-3333-4444-555555555555', member_id: 'm-1',
      connector: 'Sam Connector', linkedin_url: 'https://www.linkedin.com/in/jane-doe',
      first_name: 'Jane', last_name: 'Doe', company: 'Acme', position: 'Head of Growth',
      connected_on: '14 Mar 2024', area: 'Brand', tier: 'A', warmth: 'warm',
      who_reaches: "I'll make the intro", reason: 'Fits the accelerator partner tier',
      is_lead: true, is_duplicate: true, status: 'submitted',
      created_at: '2026-12-14T10:00:00+00:00' },
    { id: 8, upload_id: '66666666-7777-8888-9999-000000000000', member_id: 'm-2',
      connector: 'Rae Second', linkedin_url: 'https://www.linkedin.com/in/raj-patel',
      first_name: 'Raj', last_name: 'Patel', company: 'Globex', position: 'CEO',
      connected_on: '', area: 'Founder', tier: '', warmth: 'cold',
      who_reaches: 'Our team handles the outreach', reason: '', is_lead: false,
      is_duplicate: false, status: 'accepted', created_at: '2026-12-13T10:00:00+00:00' },
  ];

  const ext = (url) => {
    if (url.includes('/portal-sc-admin')) {
      return new globalThis.Response(JSON.stringify({
        ok: true, rows: ROWS,
        connectors: [{ id: 'm-1', name: 'Sam Connector' }, { id: 'm-2', name: 'Rae Second' }],
      }), { status: 200 });
    }
    if (url.includes('/portal-sc-status')) {
      return new globalThis.Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return null;
  };
  ext.scripts = ['club/portal-deal-hub-admin.js'];

  const page = await openPage('deal-hub-admin.html', ADMIN_PAYLOAD, ext);
  const doc = page.doc;

  const bodyRows = [...doc.querySelectorAll('.trp-sc-table tbody tr')];
  check('both rows are in the table', bodyRows.length === 2, bodyRows.length);
  check('newest first', bodyRows[0].textContent.includes('Jane'));
  check('the connector is named on each row',
    bodyRows[0].textContent.includes('Sam Connector') &&
    bodyRows[1].textContent.includes('Rae Second'));
  check('a duplicate is marked as one',
    !!bodyRows[0].querySelector('.trp-sc-pill.is-dupe') &&
    !bodyRows[1].querySelector('.trp-sc-pill.is-dupe'));
  check('Lead and Network are both shown',
    bodyRows[0].textContent.includes('Lead') && bodyRows[1].textContent.includes('Network'));

  const filters = [...doc.querySelectorAll('[data-sc-filter]')].map((el) => el.getAttribute('data-sc-filter'));
  check('all five filters are there',
    ['kind', 'connector', 'warmth', 'status', 'duplicates'].every((k) => filters.includes(k)), filters);
  check('the connector filter was filled from the answer',
    [...doc.querySelector('[data-sc-filter="connector"]').options].map((o) => o.textContent)
      .join(',') === 'All,Sam Connector,Rae Second');
  check('the status filter offers the seven statuses',
    [...doc.querySelector('[data-sc-filter="status"]').options].length === 8);

  // Setting a status goes to the admin-only route with the row's own id.
  const picker = bodyRows[0].querySelector('select.trp-sc-input');
  check('every row has a status picker', !!picker && picker.value === 'submitted');
  picker.value = 'signed';
  picker.dispatchEvent(new page.win.Event('change'));
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
  const statusCall = page.fetches.find((f) => f.url.includes('/portal-sc-status'));
  check('changing it calls the admin-only route',
    !!statusCall && statusCall.body.row_id === 7 && statusCall.body.status === 'signed', statusCall);

  check('there is an Export to CSV button', !!doc.querySelector('[data-sc-export]'));
  check('and a Delete on every row',
    bodyRows.every((tr) => [...tr.querySelectorAll('button')].some((b) => b.textContent === 'Delete')));

  // The CSV is defused against formula injection, because Reason is free
  // text a connector's AI wrote.
  const csvCell = page.win.TRDealHubAdmin.csvCell;
  check('a cell that starts with = cannot become a spreadsheet formula',
    csvCell('=1+1') === '"\'=1+1"', csvCell('=1+1'));
  check('and a quote inside a cell is doubled',
    csvCell('He said "yes"') === '"He said ""yes"""');
}

/* =====================================================================
 * 8. The three prompts, character for character.
 * ===================================================================== */

console.log('\nSuper Connector — the layout holds up, including at 375px');
{
  const css = read('club/portal-content.css');
  const html = read('club/deal-hub.html');

  check('the page is 960px at most', /\.trp-dh \{[\s\S]*?max-width: 960px/.test(css));
  check('sections are 48 to 64px apart on a laptop',
    /--dh-gap:\s*(4[89]|5\d|6[0-4])px/.test(css), (css.match(/--dh-gap:[^;]*/) || [])[0]);
  check('and a card is 24 to 32px of padding',
    /--dh-pad:\s*24px/.test(css) && /--dh-pad-wide:\s*32px/.test(css));

  // Everything that sets a gap, a pad or a radius on this page is a multiple
  // of 4, and the gaps themselves multiples of 8. One rhythm, not three.
  const dhBlock = css.slice(css.indexOf('.trp-dh {'));
  const offGrid = [...dhBlock.matchAll(/(?:gap|padding|margin-top|margin-bottom):\s*([0-9]+)px/g)]
    .map((m) => Number(m[1]))
    .filter((n) => n % 4 !== 0);
  check('every gap and pad is on the 4px grid, gaps on 8', offGrid.length === 0, offGrid);

  // Narrow first: each of the five things that could overflow a 375px phone
  // has a rule that stops it.
  // Top to bottom on a phone, left to right from 900px, and the joining
  // line turns with it. There is no half-way two-column state: five steps
  // across two columns reads as a grid, not a sequence.
  check('the stepper is one column until it is five across',
    /\.trp-dh-steps \{[\s\S]*?grid-template-columns: 1fr/.test(css) &&
    /@media \(min-width: 900px\)[\s\S]{0,200}repeat\(5/.test(css) &&
    !/@media \(min-width: 560px\)[\s\S]{0,200}\.trp-dh-steps/.test(css));
  // The vertical line stays a pseudo on the circle; the horizontal one is
  // the element, stretched across the circle's own grid cell. The cell is
  // the full column and the columns touch, so it runs the whole way from
  // one circle's edge to the next circle's edge.
  check('the vertical line is still drawn down from the circle',
    /\.trp-dh-step-n::after \{[\s\S]{0,260}width: 1px/.test(css));
  check('and is switched off once the stepper goes across',
    /@media \(min-width: 900px\)[\s\S]{0,400}\.trp-dh-step-n::after \{ content: none/.test(css));
  // It starts 32px in -- the circle's width -- and is given no width of its
  // own, so the grid stretches it to the end of the cell. The cell is the
  // whole column and the columns touch, so that end is the next circle's
  // edge: the full distance, not halfway.
  const lineRule = (css.match(/\.trp-dh-step-line \{[^}]*\}\s*\}/) || [])[0] || '';
  check('the horizontal line starts at the circle edge and stretches to the column edge',
    /margin-left: 32px/.test(lineRule) && /height: 1px/.test(lineRule) &&
    !/width:/.test(lineRule) && !/right:/.test(lineRule), lineRule);
  check('and the columns touch, so there is no gap for it to fall short of',
    /\.trp-dh-steps \{[\s\S]{0,200}gap: 0;/.test(css));
  check('every step names its own column, so nothing is auto-placed',
    (css.match(/\.trp-dh-step:nth-child\([1-5]\) > \* \{ grid-column: [1-5]; \}/g) || []).length === 5);
  check('every step is the same height, because the grid rows are shared',
    /@media \(min-width: 900px\)[\s\S]{0,400}grid-template-rows: 32px auto 1fr/.test(css));
  check('the next-call strip is a column until 720px',
    /\.trp-dh-call \{[\s\S]*?flex-direction: column/.test(css) &&
    /@media \(min-width: 720px\)[\s\S]{0,200}\.trp-dh-call \{[\s\S]{0,80}flex-direction: row/.test(css));
  check('its buttons go full width on a phone',
    /\.trp-dh-call-acts > \* \{ flex: 1 1 auto; \}/.test(css));
  check('the field grid is one column until 640px',
    /\.trp-dh-fields \{[\s\S]*?grid-template-columns: 1fr/.test(css) &&
    /@media \(min-width: 640px\)[\s\S]{0,200}\.trp-dh-fields \{[\s\S]{0,80}repeat\(2/.test(css));
  check('the identity line breaks to one part per line under 480px',
    /@media \(max-width: 479px\)[\s\S]{0,200}\.trp-dh-who-bits \{[\s\S]{0,60}flex-direction: column/.test(css));
  check('the prompt buttons stack until 400px',
    /\.trp-dh-prompt-acts > \* \{ flex: 1 1 100%; \}/.test(css) &&
    /@media \(min-width: 400px\)[\s\S]{0,160}\.trp-dh-prompt-acts > \* \{ flex: 0 0 auto/.test(css));
  check('a long URL cannot push a card wider than the screen',
    /\.trp-sc-join \{[\s\S]*?overflow-wrap: anywhere/.test(css) &&
    /\.trp-dh-prompt-text \{[\s\S]*?overflow-wrap: anywhere/.test(css));
  check('and the admin table still turns into cards under 760px',
    /@media \(max-width: 759px\)[\s\S]{0,400}\.trp-sc-table td \{/.test(css));

  // Nothing on the page sets a colour of its own: the tokens at the top of
  // the stylesheet are the whole palette, which is what keeps the two themes
  // in step without a second set of rules.
  const hard = [...dhBlock.matchAll(/(?:color|background):\s*(#[0-9a-fA-F]{3,8})/g)].map((m) => m[1]);
  check('no colour is hard-coded on this page', hard.length === 0, hard);

  // NO CREAM AND NO NEAR-YELLOW. --trp-cream is #FFFCEB and --trp-lime is
  // #CCEEA0; neither appears on this page. Surfaces are the off-white, soft
  // accents are the two sages, and the primary action is the deep green.
  const yellow = [...dhBlock.matchAll(/var\(--trp-(cream|lime)\)/g)].map((m) => m[1]);
  check('no cream and no lime in the Deal Hub stylesheet', yellow.length === 0, yellow);
  check('nor the pastel button, which is the lime one',
    !/trp-btn-pastel/.test(html) &&
    !/trp-btn-pastel/.test(read('club/portal-deal-hub.js')) &&
    !/trp-btn-pastel/.test(read('club/portal-sc-prompts.js')));
  check('the primary button is the deep green',
    /\.trp-dh-btn \{[^}]*background: var\(--trp-green\)/.test(css));
  check('the active tab is too',
    /\.trp-dh-tab\[aria-selected="true"\] \{[^}]*background: var\(--trp-green\)/.test(css));
  check('and the inputs, tabs and upload area are the off-white',
    (css.match(/background: var\(--trp-offwhite\)/g) || []).length >= 4);
  check('every field on the page is repainted, focus and autofill included',
    /\.trp-dh input,\s*\.trp-dh select,\s*\.trp-dh textarea \{[^}]*background: var\(--trp-offwhite\)/.test(css) &&
    /\.trp-dh input:focus,[\s\S]{0,120}background: var\(--trp-offwhite\)/.test(css) &&
    /\.trp-dh input:-webkit-autofill[\s\S]{0,400}var\(--trp-offwhite\) inset/.test(css));
  check('and the admin table keeps the shared field style it had',
    /\.trp-sc-input \{[^}]*background: var\(--trp-cream\)/.test(css));

  // The type hierarchy: a page title, one line under it, then section
  // titles, and nothing competing with them.
  check('the page has one h1 and one intro line',
    (html.match(/<h1/g) || []).length === 1 &&
    (html.match(/class="trp-dh-intro"/g) || []).length === 1);
  // Scoped to each rule's own braces: a lazy [\s\S]*? would run on into the
  // next rule and find a font-family that is not this one's.
  const ruleBody = (name) => (css.match(new RegExp('\.' + name + ' \{([^}]*)\}')) || [, ''])[1];
  check('the title is the display face, the intro is not',
    /font-family: var\(--trp-display\)/.test(ruleBody('trp-dh-title')) &&
    !/font-family/.test(ruleBody('trp-dh-intro')));
  check('and the section titles are the display face a size down',
    /font-family: var\(--trp-display\)/.test(ruleBody('trp-dh-sec > h2')) ||
    /\.trp-dh-sec > h2 \{[^}]*font-family: var\(--trp-display\)/.test(css));
  check('every section is introduced by an h2',
    [...html.matchAll(/<section class="trp-dh-sec"[^>]*aria-labelledby="([^"]+)"/g)]
      .every((m) => new RegExp('<h2 id="' + m[1] + '"').test(html)));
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
  const admin = await openPage('deal-hub-admin.html', {
    ok: true,
    member: { first_name: 'Ella', full_name: 'Ella', email: 'emc@timerich.ai',
              role: 'team', super_connector: false, admin: true, accelerator: true },
    weeks: [], sessions: [], super_connector_slack_url: null,
  }, adminExt);
  const adminField = admin.win.getComputedStyle(admin.doc.getElementById('sc-f-kind')).background;
  check('while the admin table keeps the shared field it had',
    /var\(--trp-cream\)/.test(adminField), adminField);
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
