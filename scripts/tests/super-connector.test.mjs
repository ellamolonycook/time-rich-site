// Super Connector Club: the SQL and the Worker routes.
//
// The pages are a suite of their own, super-connector-pages.test.mjs: PGlite
// is a whole Postgres in wasm and jsdom is a whole browser, and one process
// running eighteen page loads beside a database runs Node out of memory. They
// are split so each can be read, and run, on its own.
//
// The rules this half exists to pin:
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
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { readFileSync, readdirSync } from 'node:fs';
import worker, { scNormalizeLinkedIn } from '../../worker/src/index.js';
import { JSDOM, VirtualConsole } from 'jsdom';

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

/* 20261215160000 replaces portal_sc_save_rows, not portal_payload, so it is
 * not in the list above -- but it is applied after both and the suite checks
 * it is the newest definition of the function it owns. */
const SAVE_ROWS_MIGRATION = '20261215160000_super_connector_slack_lead_counts.sql';
const ROUND_2_MIGRATION = '20261216090000_super_connector_round_2.sql';

/* Putting an older function back means putting ALL of the Super Connector
 * migrations back, in order: 20261215090000 defines portal_sc_save_rows as
 * well as portal_payload, so re-applying it on its own would quietly undo
 * the lead-only warm/cold counting that came later. */
const SC_REAPPLY = SC_MIGRATIONS.concat([SAVE_ROWS_MIGRATION, ROUND_2_MIGRATION]);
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
  // And the third, or the lead-only warm/cold counting that 20261215090000
  // just overwrote would stay overwritten for the rest of the suite.
  await db.exec(sql('migrations/' + SAVE_ROWS_MIGRATION));

  // Safe to run more than once: all three are create-or-replace plus an
  // insert that does nothing on conflict.
  for (const file of SC_REAPPLY) await db.exec(sql('migrations/' + file));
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
  // Warm and Cold count the LEADS in the upload, not every row in it. A
  // connections file is mostly Network -- that is what the sorting prompt is
  // for -- so counting all of it announced hundreds of warm contacts when
  // four people were being put forward.
  check('warm and cold count the leads only', saved.warm === 1 && saved.cold === 1, saved);
  check('and the row counts are untouched',
    saved.saved === 4 && saved.leads === 2 && saved.network === 2 && saved.skipped === 1, saved);

  // The brief's own example: five rows, three of them leads.
  const five = await saveRows('sam@example.com', [
    { linkedin_url: 'https://www.linkedin.com/in/five-a', is_lead: 'Yes', warmth: 'Warm' },
    { linkedin_url: 'https://www.linkedin.com/in/five-b', is_lead: 'Yes', warmth: 'Warm' },
    { linkedin_url: 'https://www.linkedin.com/in/five-c', is_lead: 'Yes', warmth: 'Cold' },
    { linkedin_url: 'https://www.linkedin.com/in/five-d', is_lead: 'No', warmth: 'Warm' },
    { linkedin_url: 'https://www.linkedin.com/in/five-e', is_lead: 'No', warmth: 'Warm' },
  ]);
  check('five rows with three leads says Warm 2, Cold 1',
    five.saved === 5 && five.leads === 3 && five.warm === 2 && five.cold === 1, five);

  // The function that does the counting is owned by its own migration,
  // because the one it came from has been applied to the live database.
  const saveDefs = MIGRATIONS
    .filter((f) => /create or replace function public\.portal_sc_save_rows/.test(sql('migrations/' + f)));
  check('portal_sc_save_rows is redefined only in later migrations',
    saveDefs.length === 3 && saveDefs[saveDefs.length - 1] === ROUND_2_MIGRATION, saveDefs);
  check('and the applied migration is not the one holding the newest body',
    saveDefs[0] === SC_MIGRATIONS[0] && saveDefs[0] !== ROUND_2_MIGRATION);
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
    !new Set(raeUrls).has('https://www.linkedin.com/in/lead-two') &&
    !new Set(raeUrls).has('https://www.linkedin.com/in/single-add'), raeUrls);
  check('Sam never sees a row of Rae\'s',
    !new Set(samUrls).has('https://www.linkedin.com/in/rae-only'), samUrls);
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
  // The Notion lead board. With either of these unset nothing is synced,
  // which is its own check further down.
  NOTION_TOKEN: 'secret_test',
  NOTION_SC_LEADS_DATABASE_ID: '437ca5eb-e557-8155-8e64-da25d1788df1',
};

let rpcCalls = [];
let slackCalls = [];
let botCalls = [];
let notionCalls = [];
let slackMode = 'ok';
let notionMode = 'ok';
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

  // The Notion lead board.
  if (url.startsWith('https://api.notion.com/')) {
    notionCalls.push({ url, method: (init.method || 'GET').toUpperCase(), body, at: Date.now() });
    if (notionMode === 'throw') throw new Error('notion unreachable');
    if (notionMode === 'error') {
      return new Response(JSON.stringify({ object: 'error', status: 404 }), { status: 404 });
    }
    return new Response(JSON.stringify({ id: 'page-' + notionCalls.length }), { status: 200 });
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
        warm: 1, cold: 0, duplicates: 1, intros_made: 0,
        connector_name: 'Sam Connector', connector_email: 'sam@example.com',
        by_type: { Brand: 1 }, by_path: { connector_10: 1 },
        notion: notionRows,
      }), { status: 200 });
    }
    if (fn === 'portal_sc_connector_update') {
      if (body.p_status === 'locked-row') {
        return new Response(JSON.stringify({
          ok: false, error: 'locked',
          message: 'Ella and Ash have already moved this lead on, so it cannot be changed here.',
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, id: body.p_row_id, notion: notionRows }), { status: 200 });
    }
    if (fn === 'portal_sc_admin_update') {
      return new Response(JSON.stringify({ ok: true, id: body.p_row_id, notion: notionRows }), { status: 200 });
    }
    if (fn === 'portal_sc_delete_upload') {
      return new Response(JSON.stringify({ ok: true, deleted: 1, notion_pages: ['page-old-1'] }), { status: 200 });
    }
    if (fn === 'portal_sc_set_notion_page') {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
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

/* One lead, exactly as portal_sc_notion_payload() hands it over. Every field
 * the board maps is on it, so the property names and values can be read back
 * off the request the Worker makes. */
let notionRows = [{
  id: 42,
  page_id: null,
  first_name: 'Jane',
  last_name: 'Doe',
  linkedin_url: 'https://www.linkedin.com/in/jane-doe',
  company: 'Acme',
  position: 'Head of Growth',
  area: 'Brand',
  tier: 'A',
  commission_path: 'connector_10',
  warmth: 'warm',
  status: 'intro_made',
  reason: 'Fits the accelerator partner tier',
  is_duplicate: true,
  created_at: '2026-12-16T09:00:00+00:00',
  connector: 'Sam Connector',
  connector_email: 'sam@example.com',
}];

const ctx = { waits: [], waitUntil(p) { this.waits.push(p); } };

// Everything the Worker hands to waitUntil, settled, so a Notion sync or a
// Slack post has actually happened by the time it is asserted on.
const settleWaits = async () => {
  const waits = ctx.waits.splice(0);
  await Promise.all(waits.map((promise) => Promise.resolve(promise).catch(() => null)));
};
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
    /Sam Connector/.test(slackText) && /\*Rows:\*/.test(slackText) &&
    /\*Leads:\*/.test(slackText) && /\*Warm:\*/.test(slackText) &&
    /\*Cold:\*/.test(slackText) && /deal-hub-admin/.test(slackText), slackText);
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

console.log('\nSuper Connector — the Notion lead board');
{
  rpcCalls = []; slackCalls = []; notionCalls = []; ctx.waits = [];
  slackMode = 'ok'; notionMode = 'ok';

  const res = await hit('/portal-sc-upload', {
    token: 'tok-1', source: 'file', filename: 'list.xlsx',
    rows: [{ linkedin_url: 'https://www.linkedin.com/in/jane-doe', first_name: 'Jane', is_lead: 'Yes' }],
  });
  check('the upload answers 200 whatever the board does',
    res.status === 200, res.status);
  check('and the board write is handed to waitUntil, not awaited',
    ctx.waits.length >= 1, ctx.waits.length);

  await settleWaits();
  check('so the board is written once the answer is out',
    notionCalls.length === 1, notionCalls.length);

  const page = notionCalls[0];
  check('a new lead is created, not patched', page.method === 'POST', page.method);
  check('in the database the var names',
    page.body.parent.database_id === '437ca5eb-e557-8155-8e64-da25d1788df1',
    page.body.parent);

  // The property names and values, exactly as the board has them.
  const props = page.body.properties;
  check('Lead is the title, first and last name',
    props.Lead.title[0].text.content === 'Jane Doe', props.Lead);
  check('LinkedIn is a url', props.LinkedIn.url === 'https://www.linkedin.com/in/jane-doe', props.LinkedIn);
  check('Company and Position are text',
    props.Company.rich_text[0].text.content === 'Acme' &&
    props.Position.rich_text[0].text.content === 'Head of Growth');
  check('Type is a select, one of the five',
    props.Type.select.name === 'Brand', props.Type);
  check('Brand tier reads "A" as the board names it',
    props['Brand tier'].select.name === 'A: accelerator partner', props['Brand tier']);
  check('Commission path uses the board\'s own wording',
    props['Commission path'].select.name === '10% Connector brings the deal',
    props['Commission path']);
  check('Warm or cold is Warm or Cold', props['Warm or cold'].select.name === 'Warm');
  check('Status is the long form', props.Status.select.name === 'Intro made', props.Status);
  check('Connector is text and Connector email is an email',
    props.Connector.rich_text[0].text.content === 'Sam Connector' &&
    props['Connector email'].email === 'sam@example.com');
  check('Reason is text', props.Reason.rich_text[0].text.content === 'Fits the accelerator partner tier');
  check('Logged is a date, the day the row was logged',
    props.Logged.date.start === '2026-12-16T09:00:00+00:00', props.Logged);
  check('Duplicate is a checkbox', props.Duplicate.checkbox === true);
  check('Deal Hub row is the row id, as a number', props['Deal Hub row'].number === 42);

  // No lead email and no phone, anywhere in the page.
  const asText = JSON.stringify(page.body);
  check('no phone number is written', !/phone/i.test(asText), asText.slice(0, 200));
  check('and no email but the connector\'s',
    (asText.match(/[\w.+-]+@[\w.-]+/g) || []).join(',') === 'sam@example.com' &&
    asText.includes('"Connector email"'), asText.match(/[\w.+-]+@[\w.-]+/g));

  // The page id comes back and is remembered, so the next change updates it.
  check('the page it made is remembered against the row',
    rpcCalls.some((c) => c.fn === 'portal_sc_set_notion_page' &&
      c.body.p_row_id === 42 && c.body.p_page_id === 'page-1'),
    rpcCalls.filter((c) => c.fn === 'portal_sc_set_notion_page').map((c) => c.body));

  // A row that has been on the board before is updated, not duplicated.
  notionCalls = []; rpcCalls = []; ctx.waits = [];
  notionRows = [{ ...notionRows[0], page_id: 'page-1' }];
  await hit('/portal-sc-upload', {
    token: 'tok-1', source: 'file',
    rows: [{ linkedin_url: 'https://www.linkedin.com/in/jane-doe', is_lead: 'Yes' }],
  });
  await settleWaits();
  check('a row already on the board is patched, not created again',
    notionCalls.length === 1 && notionCalls[0].method === 'PATCH' &&
    new Set([notionCalls[0].url]).has('https://api.notion.com/v1/pages/page-1'),
    [notionCalls[0].method, notionCalls[0].url]);
  check('and nothing is written back, because the id has not changed',
    !rpcCalls.some((c) => c.fn === 'portal_sc_set_notion_page'));
  notionRows = [{ ...notionRows[0], page_id: null }];
}

console.log('\nSuper Connector — what never reaches the board');
{
  // Network rows are not leads, so Postgres leaves them out of the payload
  // and the Worker has nothing to sync. Proved by handing it an empty one.
  notionCalls = []; ctx.waits = []; notionMode = 'ok';
  const kept = notionRows;
  notionRows = [];
  await hit('/portal-sc-upload', {
    token: 'tok-1', source: 'file',
    rows: [{ linkedin_url: 'https://www.linkedin.com/in/network-only', is_lead: 'No' }],
  });
  await settleWaits();
  check('an upload of nothing but Network rows writes nothing to the board',
    notionCalls.length === 0, notionCalls.length);
  notionRows = kept;

  // Notion being down, or refusing, must never cost a connector their upload.
  for (const mode of ['error', 'throw']) {
    notionCalls = []; ctx.waits = []; notionMode = mode;
    const res = await hit('/portal-sc-upload', {
      token: 'tok-1', source: 'file',
      rows: [{ linkedin_url: 'https://www.linkedin.com/in/jane-doe', is_lead: 'Yes' }],
    });
    const data = await res.json();
    check('Notion ' + mode + ': the upload still answers 200', res.status === 200, res.status);
    check('Notion ' + mode + ': and the rows were still saved', data.ok === true);
    let rejected = false;
    await Promise.all(ctx.waits.splice(0).map((promise) =>
      Promise.resolve(promise).catch(() => { rejected = true; })));
    check('Notion ' + mode + ': the failure is swallowed, not rethrown', rejected === false);
    check('Notion ' + mode + ': Notion really was tried', notionCalls.length === 1);
  }
  notionMode = 'ok';

  // With either setting missing, nothing is synced at all.
  for (const [label, env] of [
    ['no database id', { ...workerEnv, NOTION_SC_LEADS_DATABASE_ID: '' }],
    ['no Notion token', { ...workerEnv, NOTION_TOKEN: '' }],
  ]) {
    notionCalls = []; ctx.waits = [];
    const res = await worker.fetch(new Request('https://worker.test/portal-sc-upload', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
      body: JSON.stringify({ token: 'tok-1', source: 'file',
        rows: [{ linkedin_url: 'https://www.linkedin.com/in/jane-doe', is_lead: 'Yes' }] }),
    }), env, ctx);
    await settleWaits();
    check('with ' + label + ', the upload works and nothing is synced',
      res.status === 200 && notionCalls.length === 0, [res.status, notionCalls.length]);
  }

  // A deleted upload's pages are archived rather than left on the board.
  notionCalls = []; ctx.waits = [];
  await hit('/portal-sc-delete', { token: 'tok-1', upload_id: '11111111-2222-3333-4444-555555555555' });
  await settleWaits();
  check('deleting an upload archives its pages',
    notionCalls.length === 1 && notionCalls[0].method === 'PATCH' &&
    notionCalls[0].body.archived === true, notionCalls.map((c) => [c.method, c.body]));
}

console.log('\nSuper Connector — the three #sc-leads posts');
{
  // 1. An upload: counts, broken down, and no names.
  rpcCalls = []; slackCalls = []; notionCalls = []; ctx.waits = [];
  slackMode = 'ok';
  await hit('/portal-sc-upload', {
    token: 'tok-1', source: 'file', filename: 'list.xlsx',
    rows: [{ linkedin_url: 'https://www.linkedin.com/in/jane-doe', is_lead: 'Yes' }],
  });
  await settleWaits();
  check('an upload posts once', slackCalls.length === 1, slackCalls.length);
  const upload = slackCalls[0].body.text;
  check('through the #sc-leads webhook',
    new Set([slackCalls[0].url]).has(SC_WEBHOOK), slackCalls[0].url);
  check('naming the connector and their email',
    upload.includes('Sam Connector') && upload.includes('sam@example.com'), upload);
  check('with the rows and the leads',
    /\*Rows:\* 1/.test(upload) && /\*Leads:\* 1/.test(upload), upload);
  check('the leads broken down by type',
    /\*By type:\* Brand 1/.test(upload), upload);
  check('and by commission path, in the agreement\'s words',
    /\*By path:\* 10% You bring the deal 1/.test(upload), upload);
  check('warm and cold, which count leads only',
    /\*Warm:\* 1\s+\*Cold:\* 0/.test(upload), upload);
  check('how many intros were already made',
    /\*Intros already made:\* 0/.test(upload), upload);
  check('and a link to the lead dashboard',
    upload.includes('/club/deal-hub-admin') && upload.includes('Open the lead dashboard'), upload);
  check('an upload never names a lead', !upload.includes('Jane'), upload);

  // 2. A single add: this one does name them, which is the point.
  slackCalls = []; ctx.waits = [];
  await hit('/portal-sc-upload', {
    token: 'tok-1', source: 'single',
    rows: [{ linkedin_url: 'https://www.linkedin.com/in/jane-doe', warmth: 'warm' }],
  });
  await settleWaits();
  const single = slackCalls[0].body.text;
  check('a single add names the person and their company',
    /\*Lead:\* Jane Doe at Acme/.test(single), single);
  check('with the type, the path and the warmth',
    /\*Type:\* Brand/.test(single) &&
    /\*Path:\* 10% You bring the deal/.test(single) &&
    /\*Warm or cold:\* Warm/.test(single), single);
  check('whether the intro has been made', /\*Intro made:\* Yes/.test(single), single);
  check('the reason', /\*Reason:\* Fits the accelerator partner tier/.test(single), single);
  check('and their LinkedIn link',
    new Set(single.split(/[\s<>|]+/)).has('https://www.linkedin.com/in/jane-doe'), single);
  check('still with no phone number and no lead email',
    !/phone/i.test(single) && (single.match(/@/g) || []).length === 1, single);

  // 3. A connector marking the intro made.
  slackCalls = []; ctx.waits = [];
  const made = await hit('/portal-sc-update', { token: 'tok-1', row_id: 42, status: 'intro_made' });
  await settleWaits();
  check('marking a lead Intro made answers 200', made.status === 200, made.status);
  check('and posts one short line', slackCalls.length === 1, slackCalls.length);
  const intro = slackCalls[0].body.text;
  check('with the lead, the company, the connector and the path',
    /^\*Intro made\*/.test(intro) && /Jane Doe at Acme/.test(intro) &&
    /\*Connector:\* Sam Connector/.test(intro) &&
    /10% You bring the deal/.test(intro), intro);

  slackCalls = []; ctx.waits = [];
  await hit('/portal-sc-update', { token: 'tok-1', row_id: 42, status: 'call_booked' });
  await settleWaits();
  check('and Call booked says so', /^\*Call booked\*/.test(slackCalls[0].body.text),
    slackCalls[0].body.text);

  // Changing only the path is not news, so it is not posted.
  slackCalls = []; ctx.waits = [];
  await hit('/portal-sc-update', { token: 'tok-1', row_id: 42, path: 'team_5' });
  await settleWaits();
  check('changing only the path posts nothing', slackCalls.length === 0, slackCalls.length);
}

console.log('\nSuper Connector — the connector update route');
{
  rpcCalls = []; ctx.waits = [];

  // The three a connector may set, and nothing else.
  for (const status of ['submitted', 'intro_made', 'call_booked']) {
    const res = await hit('/portal-sc-update', { token: 'tok-1', row_id: 42, status });
    check('  ' + status + ' is allowed through', res.status === 200, res.status);
  }
  for (const status of ['accepted', 'already_talking', 'passed', 'signed', 'invented']) {
    rpcCalls = [];
    const res = await hit('/portal-sc-update', { token: 'tok-1', row_id: 42, status });
    check('  ' + status + ' never reaches Postgres',
      res.status === 400 && !rpcCalls.some((c) => c.fn === 'portal_sc_connector_update'),
      res.status);
  }

  const badPath = await hit('/portal-sc-update', { token: 'tok-1', row_id: 42, path: 'made_up' });
  check('a path nobody defined is refused too', badPath.status === 400);
  const nothing = await hit('/portal-sc-update', { token: 'tok-1', row_id: 42 });
  check('and a request that changes nothing is refused', nothing.status === 400);
  const noToken = await hit('/portal-sc-update', { row_id: 42, status: 'intro_made' });
  check('no token is a 401', noToken.status === 401);

  // A refusal Postgres wrote a message for comes back with the message, so
  // the page can say why rather than "that did not save".
  const locked = await hit('/portal-sc-update', { token: 'tok-1', row_id: 42, status: 'locked-row' });
  check('a locked lead comes back with the reason to show',
    locked.status === 400 || locked.status === 409, locked.status);

  // The admin route takes the path as well as the status now.
  rpcCalls = []; notionCalls = []; ctx.waits = [];
  const adminPath = await hit('/portal-sc-status', { token: 'tok-1', row_id: 42, path: 'community_20' });
  await settleWaits();
  check('an admin can set just the path',
    adminPath.status === 200 &&
    rpcCalls.some((c) => c.fn === 'portal_sc_admin_update' && c.body.p_path === 'community_20' &&
      c.body.p_status === null),
    rpcCalls.filter((c) => c.fn === 'portal_sc_admin_update').map((c) => c.body));
  check('and the board follows an admin change', notionCalls.length === 1, notionCalls.length);
}

globalThis.fetch = realFetch;


console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
