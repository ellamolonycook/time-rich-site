// POST /partner-application: the route behind the form at
// superhumanaccelerator.com/application-role.
//
// What this suite is really about is the order things happen in, because an
// application is twenty minutes of someone's writing and the whole design is
// built around never losing one:
//
//   copy email  ->  Notion row  ->  alert to Ella
//
// The copy goes out BEFORE the write it is insuring against, so a Notion
// outage cannot cost us the answers. Only the Notion write decides what the
// applicant sees; a failed copy or a failed alert must not. So most of what
// is asserted here is which calls were made, in which order, and that the
// response the page gets is unmoved by the ones that failed.
//
// One fake fetch stands in for Notion and Resend and records every call, in
// order, so the ordering can be asserted rather than assumed.
import worker from '../../worker/src/index.js';
import { JSDOM } from 'jsdom';

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra !== undefined ? '  -> ' + JSON.stringify(extra) : '')); }
}

/* ---- the world the Worker runs in --------------------------------------- */

const RESEND = 'https://api.resend.com/emails';
const PARTNER_DB = '42bca5eb-e557-810f-b529-f1c30149d002';

const ENV = {
  ALLOWED_ORIGIN: 'https://timerich.ai,https://www.timerich.ai,https://superhumanaccelerator.com,https://www.superhumanaccelerator.com',
  NOTION_TOKEN: 'secret_test',
  NOTION_PARTNER_DATABASE_ID: PARTNER_DB,
  NOTION_DATABASE_ID: 'db-club-should-never-be-used',
  RESEND_API_KEY: 're_test_key',
  ONBOARDING_FROM: 'Time Rich <hello@timerich.ai>',
  PARTNER_ALERT_TO: 'ella@timerichclub.com',
  PARTNER_ALERT_CC: 'team@timerichclub.com',
};

// The database schema the Worker reads before it writes. Only the columns the
// test payload uses, plus the title and the Status the route stamps.
const SCHEMA = {
  'Full name': { type: 'title' },
  'Email': { type: 'email' },
  'Lane': { type: 'select' },
  'Seats applied for': { type: 'multi_select' },
  'Hours a week': { type: 'select' },
  'Front facing answer': { type: 'select' },
  'Trial answer': { type: 'select' },
  'LinkedIn': { type: 'url' },
  'Loom link': { type: 'url' },
  'Why now': { type: 'rich_text' },
  'Anything else': { type: 'rich_text' },
  'Source': { type: 'rich_text' },
  'Status': { type: 'select' },
};

// A filled-in application, in the shape the page posts: the Notion column
// names themselves, plus Lane, Primary seat and Source.
const APP = {
  'Full name': 'Dana Partner',
  'Email': 'dana@example.com',
  'Lane': 'Partner track',
  'Seats applied for': 'Operator, Community',
  'Hours a week': '20 to 30',
  'Front facing answer': 'Some of it specific sessions or channels',
  'Trial answer': 'Yes',
  'LinkedIn': 'https://linkedin.com/in/dana',
  'Loom link': 'https://loom.com/share/abc',
  'Why now': 'Because the timing is finally right.',
  'Anything else': 'Nothing I can think of.',
  'Source': 'linkedin',
  _gotcha: '',
  _loom_points: '3',
};

let calls, logs, notionCreateStatus, notionSchemaStatus, resendStatus;

const fakeFetch = async (url, init) => {
  url = String(url);
  if (url === RESEND) {
    const body = JSON.parse(init.body);
    calls.push({ kind: 'resend', subject: body.subject, body });
    if (resendStatus && resendStatus !== 200) {
      return new Response(JSON.stringify({ message: 'nope' }), { status: resendStatus });
    }
    return new Response(JSON.stringify({ id: 'email-1' }), { status: 200 });
  }
  if (url.includes('/v1/databases/')) {
    calls.push({ kind: 'notion-schema', url });
    if (notionSchemaStatus && notionSchemaStatus !== 200) {
      return new Response('schema boom', { status: notionSchemaStatus });
    }
    return new Response(JSON.stringify({ properties: SCHEMA }), { status: 200 });
  }
  if (url.includes('/v1/pages')) {
    calls.push({ kind: 'notion-create', body: JSON.parse(init.body) });
    if (notionCreateStatus && notionCreateStatus !== 200) {
      return new Response('Notion says the Status option does not exist', { status: notionCreateStatus });
    }
    return new Response(JSON.stringify({ url: 'https://notion.so/the-new-row' }), { status: 200 });
  }
  calls.push({ kind: 'other', url });
  return new Response('{}', { status: 200 });
};

const realLog = console.log, realErr = console.error;

async function post(body, opts = {}) {
  calls = []; logs = [];
  notionCreateStatus = opts.notionCreateStatus || 200;
  notionSchemaStatus = opts.notionSchemaStatus || 200;
  resendStatus = opts.resendStatus || 200;
  globalThis.fetch = fakeFetch;
  console.log = (...a) => logs.push(a.join(' '));
  console.error = (...a) => logs.push(a.join(' '));
  const pending = [];
  try {
    const res = await worker.fetch(new Request('https://w.dev/partner-application', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: opts.origin || 'https://superhumanaccelerator.com',
      },
      body: JSON.stringify(body),
    }), { ...ENV, ...(opts.env || {}) }, { waitUntil: (p) => pending.push(p) });
    await Promise.all(pending);
    return res;
  } finally {
    console.log = realLog; console.error = realErr;
  }
}

const kinds = () => calls.map((c) => c.kind);
const resends = () => calls.filter((c) => c.kind === 'resend');
const copyOf = () => resends().find((c) => /^Partner application copy:/.test(c.subject));
const alertOf = () => resends().find((c) => /^New partner application:/.test(c.subject));
const failOf = () => resends().find((c) => /^Notion save failed for/.test(c.subject));
const visible = (html) => new JSDOM(html).window.document.body.textContent.replace(/\s+/g, ' ').trim();

/* ---- CORS: the reason the form was failing ------------------------------ */

console.log('\nthe form\'s own origin is allowed');
{
  const res = await post(APP);
  check('a submission from superhumanaccelerator.com is answered to that origin',
    res.headers.get('Access-Control-Allow-Origin') === 'https://superhumanaccelerator.com',
    res.headers.get('Access-Control-Allow-Origin'));

  const pre = await worker.fetch(new Request('https://w.dev/partner-application', {
    method: 'OPTIONS',
    headers: { Origin: 'https://superhumanaccelerator.com' },
  }), ENV, { waitUntil: () => {} });
  check('and so is its preflight, which is what the browser checks first',
    pre.status === 204 &&
    pre.headers.get('Access-Control-Allow-Origin') === 'https://superhumanaccelerator.com',
    [pre.status, pre.headers.get('Access-Control-Allow-Origin')]);

  const www = await post(APP, { origin: 'https://www.superhumanaccelerator.com' });
  check('the www host too', www.headers.get('Access-Control-Allow-Origin') === 'https://www.superhumanaccelerator.com');

  const other = await post(APP, { origin: 'https://somewhere-else.example' });
  check('an origin nobody allowed still does not get itself back',
    other.headers.get('Access-Control-Allow-Origin') === 'https://timerich.ai',
    other.headers.get('Access-Control-Allow-Origin'));
}

/* ---- the happy path, and the order it happens in ------------------------ */

console.log('\na filled-in application');
{
  const res = await post(APP);
  check('the page gets its 200', res.status === 200);
  check('and the ok it waits for', JSON.stringify(await res.json()) === '{"ok":true}');

  check('copy first, then the Notion write, then the alert',
    JSON.stringify(kinds()) === JSON.stringify(['resend', 'notion-schema', 'notion-create', 'resend']),
    kinds());
  check('the first email is the copy, not the alert', Boolean(copyOf()) &&
    resends()[0].subject === copyOf().subject, resends().map((r) => r.subject));
  check('and the alert is the last thing that happens',
    Boolean(alertOf()) && resends()[1].subject === alertOf().subject);
  check('no save-failure email when nothing failed', !failOf());

  check('the row goes to the partner database, never the club one',
    calls.find((c) => c.kind === 'notion-create').body.parent.database_id === PARTNER_DB,
    calls.find((c) => c.kind === 'notion-create').body.parent.database_id);
  check('the route stamps Status = New',
    calls.find((c) => c.kind === 'notion-create').body.properties.Status.select.name === 'New');
  check('the title column gets the applicant\'s name',
    calls.find((c) => c.kind === 'notion-create').body.properties['Full name']
      .title[0].text.content === 'Dana Partner');
}

/* ---- the copy email: every answer, and the time ------------------------- */

console.log('\nthe copy email');
{
  await post(APP);
  const c = copyOf();
  check('it goes to emc@timerichclub.com', c && c.body.to.length === 1 &&
    c.body.to[0] === 'emc@timerichclub.com', c && c.body.to);
  check('it uses the same sender the other emails do', c && c.body.from === ENV.ONBOARDING_FROM);
  check('the subject names the applicant', c && c.subject === 'Partner application copy: Dana Partner');

  const text = c.body.text;
  const answered = Object.keys(APP).filter((k) => !k.startsWith('_') && APP[k]);
  check('every question and answer is in it (' + answered.length + ' of them)',
    answered.every((k) => text.includes(k + ': ' + APP[k])),
    answered.filter((k) => !text.includes(k + ': ' + APP[k])));
  check('including the long written ones', text.includes('Why now: Because the timing is finally right.'));
  check('and the time it was submitted',
    /Submitted: \d{4}-\d{2}-\d{2}T[\d:.]+Z/.test(text), text.split('\n')[0]);
  check('the page\'s own bookkeeping keys are left out',
    !text.includes('_gotcha') && !text.includes('_loom_points'), text);
  check('the html says the same things', visible(c.body.html).includes('Dana Partner') &&
    visible(c.body.html).includes('Because the timing is finally right.'));
  check('the log says how many answers went, and no address',
    logs.some((l) => /copy email sent, \d+ answers/.test(l)) &&
    !logs.some((l) => l.includes('dana@example.com')),
    logs.filter((l) => l.includes('partner-application')));
}

/* ---- a failed Notion write: the copy still went ------------------------- */

console.log('\nthe Notion write fails');
{
  const res = await post(APP, { notionCreateStatus: 400 });

  check('the copy email still went out first', Boolean(copyOf()) &&
    kinds()[0] === 'resend', kinds());
  check('the write was attempted and refused', kinds().includes('notion-create'));
  check('the applicant is told it did not work, so the answers stay on screen',
    res.status === 502, res.status);

  const f = failOf();
  check('a second short email names who needs adding by hand', Boolean(f) &&
    f.subject === 'Notion save failed for Dana Partner', f && f.subject);
  check('and says what Notion said', f &&
    f.body.text.startsWith('Notion save failed for Dana Partner: Notion says the Status option does not exist'),
    f && f.body.text);
  check('the message is what Notion said, not our JSON envelope',
    f && !f.body.text.includes('{"error"'), f && f.body.text);
  check('it points at the copy email for the answers',
    f && f.body.text.includes('copy email'));
  check('no alert went, because there is no row to alert about', !alertOf(),
    resends().map((r) => r.subject));
  check('the failure is logged', logs.some((l) => /Notion write FAILED/.test(l)),
    logs.filter((l) => l.includes('partner-application')));
}

console.log('\nthe Notion schema read fails (a wrong id, or no access)');
{
  const res = await post(APP, { notionSchemaStatus: 404 });
  check('the copy email still went out', Boolean(copyOf()));
  check('the applicant gets an error, not a false success', res.status === 502);
  check('and the team is told by email', Boolean(failOf()));
  check('nothing was written anywhere', !kinds().includes('notion-create'), kinds());
}

/* ---- a failed email must never cost the application -------------------- */

console.log('\nemail failures cannot lose an application');
{
  let res = await post(APP, { resendStatus: 500 });
  check('Resend refusing every email: the Notion row is still written',
    kinds().includes('notion-create'), kinds());
  check('and the page still gets its 200', res.status === 200);
  check('the copy failure is logged without an answer in it',
    logs.some((l) => /copy email failed/.test(l)) &&
    !logs.some((l) => l.includes('dana@example.com')),
    logs.filter((l) => l.includes('partner-application')));

  res = await post(APP, { env: { RESEND_API_KEY: undefined } });
  check('no Resend key at all: the row is written and the page gets 200',
    kinds().includes('notion-create') && res.status === 200, kinds());
  check('and the skip says why', logs.some((l) => l.includes('RESEND_API_KEY is not set')));

  res = await post(APP, { env: { ONBOARDING_FROM: undefined, PORTAL_PASSCODE_FROM: undefined } });
  check('no sender set: the row is written and the page gets 200',
    kinds().includes('notion-create') && res.status === 200);

  res = await post(APP, { env: { PARTNER_ALERT_TO: undefined } });
  check('no alert recipient: the copy still goes and the row is still written',
    Boolean(copyOf()) && kinds().includes('notion-create') && res.status === 200);
  check('and no alert was attempted', !alertOf(), resends().map((r) => r.subject));
}

/* ---- what must not be emailed ------------------------------------------ */

console.log('\nwhat is not a real application');
{
  let res = await post({ ...APP, _gotcha: 'bot was here' });
  check('a bot gets the same 200 everything else does', res.status === 200);
  check('and nothing at all is emailed or written', calls.length === 0, kinds());

  res = await post({ 'Full name': 'No Email Here' });
  check('no email address: the page is told, as it always was', res.status === 400);
  check('and nothing is emailed or written', calls.length === 0, kinds());

  res = await post(APP, { env: { NOTION_PARTNER_DATABASE_ID: undefined } });
  check('the database id missing: the page gets an error, not a false success',
    res.status === 500, res.status);
  check('but the copy email went out anyway, so the answers are not lost',
    Boolean(copyOf()), resends().map((r) => r.subject));
}

/* ---- the alert to Ella ------------------------------------------------- */

console.log('\nthe alert to Ella');
{
  await post(APP);
  const a = alertOf();
  check('it goes to PARTNER_ALERT_TO, with the CC', a &&
    JSON.stringify(a.body.to) === '["ella@timerichclub.com"]' &&
    JSON.stringify(a.body.cc) === '["team@timerichclub.com"]', a && [a.body.to, a.body.cc]);
  check('the subject names the applicant and the lane',
    a && a.subject === 'New partner application: Dana Partner (Partner track)', a && a.subject);
  check('it carries the answers that decide whether this is worth a call',
    a && ['Dana Partner', 'dana@example.com', '20 to 30', 'Yes'].every((v) => a.body.text.includes(v)),
    a && a.body.text);
  check('and a link to the row', a && a.body.text.includes('https://notion.so/the-new-row'));

  await post(APP, { env: { PARTNER_ALERT_CC: undefined } });
  check('no CC set: cc is left off the payload rather than sent empty',
    alertOf() && !('cc' in alertOf().body), alertOf() && alertOf().body.cc);
}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
