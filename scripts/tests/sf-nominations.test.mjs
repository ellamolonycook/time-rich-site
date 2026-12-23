// Speaker & Mentor Nominations: POST /nominations, and the page at
// superhumanfounders.com/nominate/ that posts to it.
//
// The thing worth testing hardest is the fork. One question decides which
// other questions are required, and the browser is not trusted to have got it
// right: a payload that claims to be a peer nomination must not be able to
// skip the Loom link, and a self-nomination must not be able to skip the
// commitments. Everything about "recompute it server-side" is checked here by
// sending payloads that lie.
//
// After that: the honeypot, the per-IP limiter that FAILS CLOSED, the caps on
// every field, the empty-database 503, and that a name with markup in it
// stays characters rather than becoming elements.
import worker from '../../worker/src/index.js';
import fs, { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { JSDOM, VirtualConsole } from 'jsdom';

const site = (rel) => fileURLToPath(new URL('../../' + rel, import.meta.url));
const read = (rel) => readFileSync(site(rel), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra !== undefined ? '  -> ' + JSON.stringify(extra) : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SITE = 'superhumanfounders-site/public';
const PAGE = SITE + '/nominate/index.html';
const SCRIPT = SITE + '/nominate/nominate.js';
const STYLES = SITE + '/nominate/nominate.css';
const THANKS = SITE + '/nominate/thanks/index.html';
const ENDPOINT = 'https://time-rich-forms.timerich.workers.dev/nominations';
const WEBHOOK = 'https://hooks.slack.com/services/T0/B0/dontlogme';

/* Which service a request went to is decided by PARSING the URL, never by
 * looking for a host inside it. "api.resend.com/emails" appearing somewhere
 * in a string is not the same thing as a request having been made to it:
 * https://evil.example/?x=api.resend.com/emails contains it and is not it. */
const host = (u) => { try { return new URL(u).hostname; } catch { return ''; } };
const urlPath = (u) => { try { return new URL(u).pathname; } catch { return ''; } };
const isResendEmail = (u) => host(u) === 'api.resend.com' && urlPath(u) === '/emails';
const isSlackWebhook = (u) => host(u) === 'hooks.slack.com';

// The part of the webhook that is actually the secret. Asserting the log does
// not contain THIS is stricter than asserting it does not contain the whole
// URL, and it is not a substring check against a URL.
const WEBHOOK_SECRET = urlPath(WEBHOOK);

/* =====================================================================
 * 1. The Worker route.
 * ===================================================================== */

// A KV namespace that behaves. Each post gets a fresh one unless a test is
// deliberately spending the limit.
function fakeKv() {
  const store = new Map();
  return {
    store,
    get: async (k) => (store.has(k) ? store.get(k) : null),
    put: async (k, v) => { store.set(k, v); },
  };
}

const baseEnv = {
  NOTION_TOKEN: 'secret_test',
  NOMINATIONS_NOTION_DB: 'db-nominations',
  NOMINATIONS_TEAM_INBOX: 'team@example.com',
  NOMINATIONS_SLACK_ENABLED: 'true',
  SLACK_FORMS_WEBHOOK_URL: WEBHOOK,
  RESEND_API_KEY: 're_test',
  ONBOARDING_FROM: 'Superhuman Founders <hello@example.com>',
  ALLOWED_ORIGIN: 'https://timerich.ai,https://superhumanfounders.com',
};

// What Notion really answers when it refuses a write: an error code, and a
// message that quotes the value it did not like. That value is somebody's
// answer, which is exactly what must not reach the log.
const NOTION_ERROR_BODY = JSON.stringify({
  object: 'error',
  status: 400,
  code: 'validation_error',
  message: 'body failed validation: body.properties.Name.title[0].text.content ' +
    'was "Grace Hopper" and should be ≤ 2000 characters',
});

const state = {
  notionStatus: 200, notionThrows: false,
  resendOk: true, resendPlan: null, resendCalls: 0,
  calls: [], logs: [],
};
const realError = console.error;
const realLog = console.log;
globalThis.fetch = async (url, init) => {
  const u = String(url);
  state.calls.push({
    url: u, init,
    body: init && typeof init.body === 'string' ? JSON.parse(init.body) : null,
  });
  if (isSlackWebhook(u)) return new Response('ok', { status: 200 });
  if (isResendEmail(u)) {
    state.resendCalls++;
    // resendPlan lets one send succeed and the next fail, which is the only
    // way to exercise "the first copy never went, the failure note did".
    const planned = state.resendPlan ? state.resendPlan[state.resendCalls - 1] : undefined;
    const ok = planned === undefined ? state.resendOk : planned !== false;
    return new Response('{}', { status: ok ? 200 : 422 });
  }
  if (u.endsWith('/v1/pages')) {
    if (state.notionThrows) throw new Error('socket hang up');
    if (state.notionStatus !== 200) return new Response(NOTION_ERROR_BODY, { status: state.notionStatus });
    return new Response(JSON.stringify({ id: 'page-n', url: 'https://notion.so/page-n' }), { status: 200 });
  }
  return new Response('{}', { status: 200 });
};

async function post(body, opts = {}) {
  state.calls = [];
  state.logs = [];
  state.notionStatus = opts.notionStatus || 200;
  state.notionThrows = opts.notionThrows === true;
  state.resendOk = opts.resendOk !== false;
  state.resendPlan = opts.resendPlan || null;
  state.resendCalls = 0;
  const env = { ...baseEnv, ...(opts.env || {}) };
  if (!('PORTAL_LOGIN_RL' in env)) env.PORTAL_LOGIN_RL = opts.kv || fakeKv();
  const pending = [];
  const capture = (...a) => state.logs.push(a.map(String).join(' '));
  console.error = capture;
  console.log = capture;
  let res;
  try {
    res = await worker.fetch(new Request('https://w.dev/nominations', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: opts.origin || 'https://superhumanfounders.com',
        'CF-Connecting-IP': opts.ip || '203.0.113.' + Math.floor(Math.random() * 250),
      },
      body: JSON.stringify(body),
    }), env, { waitUntil: (p) => pending.push(p) });
    await Promise.all(pending.map((p) => Promise.resolve(p).catch(() => null)));
  } finally {
    console.error = realError;
    console.log = realLog;
  }
  return res;
}

const notion = () => state.calls.find((c) => c.url.endsWith('/v1/pages'));
const emails = () => state.calls.filter((c) => isResendEmail(c.url));
const slack = () => state.calls.find((c) => isSlackWebhook(c.url));
const props = () => notion().body.properties;
const bodyText = () => notion().body.children.map((b) => b.paragraph.rich_text[0].text.content);

// What the page sends when somebody nominates themselves.
const SELF = {
  form_version: 'sf-nominations-v1',
  nominating: 'Myself',
  nominator_name: '', nominator_email: '', nominator_linkedin: '',
  know_them: '', know_them_other: '', taught_you: '', tell_them: '',
  nominee_name: 'Grace Hopper',
  nominee_email: 'grace@example.com',
  nominee_linkedin: 'https://linkedin.com/in/grace',
  nominee_website: 'https://gracehopper.dev',
  based_in: 'Arlington, United States',
  lane: 'AI systems that grow revenue',
  lane_other: '',
  audience_type: 'B2B',
  format: 'Live build',
  session_outcome: 'An agent that answers their inbound leads, live in their inbox.',
  result: '40 sales calls booked in a month',
  platform: 'LinkedIn',
  platform_other: '',
  audience_band: '25,000 to 100,000',
  community: 'A Slack group of 400 founders',
  loom: 'https://loom.com/share/abc123',
  public_link: 'https://youtube.com/watch?v=abc',
  commitments: [
    'Outline and prompts 14 days before',
    'One prep call',
    'Pep-talk video',
    'Post about my session once',
    'Teach, not pitch',
  ],
  linkedin_label: true,
  timing: ['February', 'Any week works'],
  partner_interest: ['Earn commission by referring founders to the accelerator'],
  heard_from: 'Time Rich Substack',
  heard_from_other: '',
  share_ok: 'Yes',
  substack_optin: true,
  _gotcha: '',
};

// And when somebody puts a peer forward. Screens 8 and 9 never ran, so the
// Loom link and the commitments are genuinely absent.
const PEER = {
  form_version: 'sf-nominations-v1',
  nominating: 'Someone else',
  nominator_name: 'Ada Lovelace',
  nominator_email: 'ada@example.com',
  nominator_linkedin: 'https://linkedin.com/in/ada',
  know_them: 'I took their course or workshop',
  know_them_other: '',
  taught_you: 'She showed me how to write one cold email that actually gets replies.',
  tell_them: 'Yes, tell them it was me',
  nominee_name: 'Grace Hopper',
  nominee_email: '',
  nominee_linkedin: 'https://linkedin.com/in/grace',
  nominee_website: '',
  based_in: 'Arlington, United States',
  lane: 'Go-to-market',
  lane_other: '',
  audience_type: 'Both',
  format: 'Breakout mentor',
  session_outcome: '',
  result: '',
  platform: 'Substack or newsletter',
  platform_other: '',
  audience_band: 'Over 100,000',
  community: '',
  loom: '',
  public_link: '',
  commitments: [],
  linkedin_label: false,
  timing: ['March'],
  partner_interest: [],
  heard_from: 'A friend or colleague',
  heard_from_other: '',
  share_ok: '',
  substack_optin: false,
  _gotcha: '',
};

console.log('\n/nominations — a self-nomination');
{
  const res = await post(SELF);
  check('it is accepted', res.status === 200, res.status);
  check('and says so plainly', JSON.stringify(await res.clone().json()) === '{"ok":true}');
  check('it goes to the database the new var names',
    notion().body.parent.database_id === 'db-nominations', notion().body.parent);
  check('the nominee is the title', props().Name.title[0].text.content === 'Grace Hopper');
  check('Self or peer is the database word, not the form word',
    props()['Self or peer'].select.name === 'Self', props()['Self or peer']);
  check('"Nominated by" reads Self rather than repeating the name',
    props()['Nominated by'].rich_text[0].text.content === 'Self',
    props()['Nominated by']);
  check('Status is stamped New, with the capital the database uses',
    props().Status.select.name === 'New', props().Status);
  check('Score is left empty for a human to fill in', props().Score.number === null);
  check('Submitted is a date, and is today',
    typeof props().Submitted.date.start === 'string' &&
    !isNaN(Date.parse(props().Submitted.date.start)), props().Submitted);
  check('the lane, format and audience are selects',
    props().Lane.select.name === 'AI systems that grow revenue' &&
    props().Format.select.name === 'Live build' &&
    props()['B2B or B2C'].select.name === 'B2B' &&
    props().Platform.select.name === 'LinkedIn' &&
    props()['Audience band'].select.name === '25K to 100K' &&
    props()['Heard from'].select.name === 'Time Rich Substack',
    [props().Lane, props().Format, props()['B2B or B2C']]);
  check('the band is spelled without its commas, which Notion refuses in an option',
    props()['Audience band'].select.name === '25K to 100K', props()['Audience band']);
  check('while the form still posted the band with them',
    SELF.audience_band === '25,000 to 100,000', SELF.audience_band);
  check('and the page body keeps the wording the person actually read',
    bodyText().includes('Audience band: 25,000 to 100,000'), bodyText());
  check('all five commitments land as a multi-select',
    props().Commitments.multi_select.length === 5, props().Commitments);
  check('and the one with a comma in it is spelled without',
    props().Commitments.multi_select.map((o) => o.name).includes('Teach not pitch') &&
    !props().Commitments.multi_select.map((o) => o.name).includes('Teach, not pitch'),
    props().Commitments.multi_select.map((o) => o.name));
  check('though the form posted it, and the email shows it, with the comma',
    SELF.commitments.includes('Teach, not pitch') &&
    emails()[0].body.text.includes('Teach, not pitch'),
    SELF.commitments);
  check('the timing and partner answers are multi-selects too',
    props().Timing.multi_select.map((o) => o.name).join(',') === 'February,Any week works' &&
    props()['Partner interest'].multi_select.length === 1,
    [props().Timing, props()['Partner interest']]);
  check('the three links are urls',
    props().LinkedIn.url === 'https://linkedin.com/in/grace' &&
    props().Loom.url === 'https://loom.com/share/abc123' &&
    props().Website.url === 'https://gracehopper.dev/',
    [props().LinkedIn, props().Loom, props().Website]);
  check('the two LinkedIn/Substack ticks are checkboxes',
    props()['LinkedIn label'].checkbox === true &&
    props()['Substack opt-in'].checkbox === true,
    [props()['LinkedIn label'], props()['Substack opt-in']]);
  check('Anonymous is false: nobody asked to be hidden on this path',
    props().Anonymous.checkbox === false);
  check('Share OK carries the answer', props()['Share OK'].select.name === 'Yes');
  check('there is no Nominator email, because there is no nominator',
    props()['Nominator email'] === undefined, Object.keys(props()));
  check('every answer is also in the page body, so nothing is only in a column',
    bodyText().some((l) => l.startsWith('Session outcome: An agent')) &&
    bodyText().some((l) => l === 'Result: 40 sales calls booked in a month'),
    bodyText());
}

console.log('\n/nominations — a peer nomination');
{
  const res = await post(PEER);
  check('it is accepted', res.status === 200, res.status);
  check('Self or peer reads Peer, where the form said Someone else',
    props()['Self or peer'].select.name === 'Peer', props()['Self or peer']);
  check('the nominator is named', props()['Nominated by'].rich_text[0].text.content === 'Ada Lovelace');
  check('and their address is on the row',
    props()['Nominator email'].email === 'ada@example.com', props()['Nominator email']);
  check('the nominee is still the title', props().Name.title[0].text.content === 'Grace Hopper');
  check('no Loom is needed, and none is written',
    props().Loom === undefined, Object.keys(props()));
  check('Commitments is empty rather than absent',
    props().Commitments.multi_select.length === 0, props().Commitments);
  check('Share OK is cleared, because screen 11 never asked',
    props()['Share OK'].select === null, props()['Share OK']);
  check('Anonymous is false when they said we may name them',
    props().Anonymous.checkbox === false);
  check('what they were taught is in the page body',
    bodyText().some((l) => l.startsWith('What they taught them: She showed me')), bodyText());
  check('and so is how they know them',
    bodyText().some((l) => l === 'How they know them: I took their course or workshop'), bodyText());

  const anon = await post({ ...PEER, tell_them: 'No, keep me anonymous' });
  check('asking to be anonymous ticks the Anonymous box',
    anon.status === 200 && props().Anonymous.checkbox === true, props().Anonymous);
  check('and the nominator is still recorded, so we know who to not name',
    props()['Nominated by'].rich_text[0].text.content === 'Ada Lovelace');
}

console.log('\n/nominations — the fork is recomputed here, not taken from the body');
{
  // Screens 8 and 9 are the self path's. A payload that says "Myself" but
  // carries a peer payload's body must still be refused for them.
  const sneaky = await post({ ...PEER, nominating: 'Myself' });
  check('claiming "Myself" with no Loom and no commitments is a 400',
    sneaky.status === 400, sneaky.status);
  const why = await sneaky.json();
  check('and the answer names every field that is actually missing',
    why.fields.join(',') === 'commitments,loom,nominee_email,result,session_outcome,share_ok',
    why.fields);
  check('nothing was written', !notion(), state.calls.map((c) => c.url));

  // And the other way round: the peer path's own questions cannot be skipped
  // by sending a self payload under "Someone else".
  const other = await post({ ...SELF, nominating: 'Someone else' });
  check('claiming "Someone else" with no nominator is a 400', other.status === 400);
  check('and it names the nominator fields',
    (await other.json()).fields.join(',') === 'know_them,nominator_email,nominator_name,taught_you,tell_them');

  const neither = await post({ ...SELF, nominating: 'Somebody' });
  check('an answer to Q1 that is not one of the two is a 400', neither.status === 400);
  check('with a message about Q1 and nothing else',
    (await neither.json()).error === 'Tell us who you are nominating');
  check('and still nothing written', !notion());

  // Only the five we offer, and only the five, count as the commitments.
  const invented = await post({
    ...SELF,
    commitments: SELF.commitments.concat(['I will also bring snacks']),
  });
  check('an invented commitment is dropped rather than made into an option',
    invented.status === 200 && props().Commitments.multi_select.length === 5,
    props().Commitments.multi_select.map((o) => o.name));

  const inventedSelect = await post({ ...SELF, lane: 'Whatever I feel like' });
  check('an invented Lane is a 400, not a new Notion option', inventedSelect.status === 400);
  check('and it says which answer it did not recognise',
    (await inventedSelect.json()).error === 'Unexpected answer for lane');
}

console.log('\n/nominations — required fields');
{
  const noName = await post({ ...SELF, nominee_name: '' });
  check('no nominee name is a 400', noName.status === 400, noName.status);
  check('and the field is named', (await noName.json()).fields.includes('nominee_name'));

  const noLoom = await post({ ...SELF, loom: '' });
  check('a self-nomination with no Loom link is a 400', noLoom.status === 400);

  const partCommit = await post({ ...SELF, commitments: ['One prep call'] });
  check('one commitment out of five is a 400, not a partial row', partCommit.status === 400);
  check('and the list is what it complains about',
    (await partCommit.json()).fields.join(',') === 'commitments');

  const noNomineeEmail = await post({ ...SELF, nominee_email: '' });
  check('a self-nomination must give an email', noNomineeEmail.status === 400);
  const peerNoEmail = await post({ ...PEER, nominee_email: '' });
  check('a peer nomination need not: we will find them', peerNoEmail.status === 200);

  const badEmail = await post({ ...PEER, nominator_email: 'not-an-email' });
  check('an address that is not one is a 400', badEmail.status === 400);
  check('with a message about the email', (await badEmail.json()).error === 'Invalid email');

  const longEmail = await post({ ...SELF, nominee_email: 'a'.repeat(240) + '@example.com' });
  check('an address longer than Notion\'s column is refused rather than cut',
    longEmail.status === 400, longEmail.status);

  const noTiming = await post({ ...SELF, timing: [] });
  check('no week at all is a 400', noTiming.status === 400);
}

console.log('\n/nominations — the honeypot');
{
  const res = await post({ ...SELF, _gotcha: 'http://spam.example' });
  check('a filled honeypot is refused', res.status === 400, res.status);
  check('nothing is written', !notion(), state.calls.map((c) => c.url));
  check('and nobody is emailed about it', emails().length === 0);
}

console.log('\n/nominations — links');
{
  const bad = await post({ ...SELF, loom: 'not a link at all' });
  check('a Loom that is not a link is a 400', bad.status === 400, bad.status);
  check('and the answer says which field', (await bad.json()).error === 'Invalid URL for loom');
  check('nothing is written', !notion());

  const badSite = await post({ ...SELF, nominee_website: 'javascript:alert(1)' });
  check('a javascript: url is refused too', badSite.status === 400, badSite.status);

  const bare = await post({ ...SELF, nominee_linkedin: 'linkedin.com/in/grace' });
  check('a bare host is given its scheme rather than refused',
    bare.status === 200 && props().LinkedIn.url === 'https://linkedin.com/in/grace',
    bare.status === 200 ? props().LinkedIn : null);

  const blank = await post({ ...SELF, nominee_website: '', public_link: '' });
  check('an empty optional link is left off, because Notion rejects "" for a url',
    blank.status === 200 && props().Website === undefined && props()['Public link'] === undefined,
    Object.keys(props()));
}

console.log('\n/nominations — oversize answers are capped, never refused');
{
  const long = 'x'.repeat(4000);
  const res = await post({
    ...SELF,
    session_outcome: long,
    result: long,
    based_in: long,
    community: long,
  });
  check('a very long nomination is still accepted', res.status === 200, res.status);
  check('the long answers are cut to Notion\'s rich-text limit',
    props()['Session outcome'].rich_text[0].text.content.length === 2000,
    props()['Session outcome'].rich_text[0].text.content.length);
  check('and the short ones to the short cap',
    props().Result.rich_text[0].text.content.length === 300 &&
    props()['Based in'].rich_text[0].text.content.length === 300 &&
    props().Community.rich_text[0].text.content.length === 300,
    [props().Result.rich_text[0].text.content.length,
     props()['Based in'].rich_text[0].text.content.length]);
  check('the title is capped as well, so one field cannot fail the write',
    (await post({ ...SELF, nominee_name: long })).status === 200 &&
    props().Name.title[0].text.content.length === 300,
    props().Name.title[0].text.content.length);
}

console.log('\n/nominations — the per-IP limit, which fails closed');
{
  const kv = fakeKv();
  const results = [];
  for (let i = 0; i < 9; i++) {
    results.push((await post(SELF, { kv, ip: '198.51.100.7' })).status);
  }
  check('eight nominations from one address go through',
    results.slice(0, 8).every((s) => s === 200), results);
  check('and the ninth is refused', results[8] === 429, results);
  check('with a plain rate_limited', JSON.stringify(await (await post(SELF, { kv, ip: '198.51.100.7' })).json()) === '{"ok":false,"error":"rate_limited"}');
  check('nothing was written for the refused one', !notion());

  const other = await post(SELF, { kv, ip: '198.51.100.8' });
  check('a different address is unaffected', other.status === 200, other.status);

  // Fails closed, which is the opposite of the portal sign-in limiter.
  const unbound = await post(SELF, { env: { PORTAL_LOGIN_RL: undefined } });
  check('with no namespace bound every post is refused, rather than allowed',
    unbound.status === 429, unbound.status);

  const broken = await post(SELF, {
    kv: { get: async () => { throw new Error('kv down'); }, put: async () => {} },
  });
  check('and an unreadable namespace is refused as well', broken.status === 429, broken.status);
  check('so a broken limiter never leaves the write path open', !notion());
}

console.log('\n/nominations — its limiter keys cannot collide with the portal\'s');
{
  // Both live in PORTAL_LOGIN_RL. A shared key would mean a burst of
  // nominations locking a member out of the portal from the same office.
  const kv = fakeKv();
  for (let i = 0; i < 9; i++) await post(SELF, { kv, ip: '198.51.100.42' });

  const keys = [...kv.store.keys()];
  check('every key this route writes is prefixed "nominations:"',
    keys.length > 0 && keys.every((k) => k.startsWith('nominations:')), keys);
  check('and none of them is a portal-login key',
    !keys.some((k) => k.startsWith('portal-login:')), keys);
  check('nor a portal-progress or onboarding one',
    !keys.some((k) => k.startsWith('portal-progress:') || k.startsWith('onboarding-')), keys);
  check('the IP and the window are still in the key, so the limit works at all',
    keys.every((k) => /^nominations:198\.51\.100\.42:\d+$/.test(k)), keys);

  // The proof that matters: the same address, over its nominations limit,
  // signing in to the portal.
  const portalEnv = {
    ...baseEnv,
    PORTAL_LOGIN_RL: kv,
    SUPABASE_URL: 'https://sb.example',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-test',
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/rpc/portal_login')) {
      return new Response(JSON.stringify({ ok: true, token: 'tok-123' }), { status: 200 });
    }
    return realFetch(url, init);
  };
  let login;
  try {
    login = await worker.fetch(new Request('https://w.dev/portal-login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.42' },
      body: JSON.stringify({ email: 'member@example.com' }),
    }), portalEnv, { waitUntil: () => {} });
  } finally {
    globalThis.fetch = realFetch;
  }
  check('a burst of nominations does not rate-limit a portal login from that IP',
    login.status === 200, login.status);
  const out = await login.json();
  check('the member is signed in as normal', out.ok === true && out.token === 'tok-123', out);
  check('and a portal-login key now exists alongside the nominations ones',
    [...kv.store.keys()].some((k) => k.startsWith('portal-login:198.51.100.42:')),
    [...kv.store.keys()]);
}

console.log('\n/nominations — with no database configured');
{
  const res = await post(SELF, { env: { NOMINATIONS_NOTION_DB: '' } });
  check('it answers 503', res.status === 503, res.status);
  check('and says it is not configured', (await res.json()).error === 'not configured');
  check('nothing is written', !notion(), state.calls.map((c) => c.url));
  check('and nothing is emailed either: write nothing means nothing',
    emails().length === 0, emails().length);

  const spaces = await post(SELF, { env: { NOMINATIONS_NOTION_DB: '   ' } });
  check('a var holding only spaces counts as empty', spaces.status === 503, spaces.status);

  const noToken = await post(SELF, { env: { NOTION_TOKEN: '' } });
  check('and so does a missing Notion token', noToken.status === 503, noToken.status);
}

console.log('\n/nominations — a name with markup in it stays characters');
{
  const XSS = '<img src=x onerror=alert(1)>Grace</img>';
  const res = await post({ ...SELF, nominee_name: XSS, based_in: XSS });
  check('it is accepted like any other name', res.status === 200, res.status);
  check('and Notion is sent the characters that were typed, as text',
    props().Name.title[0].text.content === XSS, props().Name);
  check('nothing about it reaches a select or a url',
    props().Lane.select.name === 'AI systems that grow revenue' &&
    props().LinkedIn.url === 'https://linkedin.com/in/grace');

  const mail = emails()[0];
  check('the email escapes it rather than carrying the tag through',
    mail.body.html.includes('&lt;img src=x onerror=alert(1)&gt;') &&
    !mail.body.html.includes('<img src=x'), mail.body.html.slice(0, 400));
  check('and the plain-text part has it verbatim, where it is harmless',
    mail.body.text.includes(XSS));

  check('the Slack post carries no raw angle brackets around it either',
    !slack().body.blocks[0].text.text.includes('<img src=x'),
    slack().body.blocks[0].text.text);
}

console.log('\n/nominations — the team email');
{
  const res = await post(SELF);
  check('one email goes out', res.status === 200 && emails().length === 1, emails().length);
  check('to the inbox the new var names',
    emails()[0].body.to.join(',') === 'team@example.com', emails()[0].body.to);
  check('named for the nominee, and marked as a self-nomination',
    emails()[0].body.subject === 'Nomination (self): Grace Hopper', emails()[0].body.subject);

  // The order is the point: if Notion is down, the answers are in an inbox.
  const emailAt = state.calls.findIndex((c) => isResendEmail(c.url));
  const notionAt = state.calls.findIndex((c) => c.url.endsWith('/v1/pages'));
  check('and it goes out BEFORE the Notion write, not after',
    emailAt > -1 && notionAt > -1 && emailAt < notionAt, [emailAt, notionAt]);
  check('every answer is in it',
    ['Grace Hopper', 'grace@example.com', 'Arlington, United States',
     '40 sales calls booked in a month', 'loom.com/share/abc123']
      .every((v) => emails()[0].body.text.includes(v)), emails()[0].body.text);
  check('the honeypot is not, any more than Notion stores it',
    !emails()[0].body.text.includes('_gotcha'));

  await post(PEER);
  check('a peer nomination is subjected differently',
    emails()[0].body.subject === 'Nomination: Grace Hopper', emails()[0].body.subject);

  const quiet = await post(SELF, { env: { NOMINATIONS_TEAM_INBOX: '' } });
  check('an empty inbox var means no email at all', quiet.status === 200 && emails().length === 0);
  check('and the row is still written', !!notion());

  const refused = await post(SELF, { resendOk: false });
  check('a refused email never fails a nomination', refused.status === 200);
  check('and the row is still written', !!notion());
}

console.log('\n/nominations — the Slack alert');
{
  await post(SELF);
  check('it posts to the Time Rich Forms webhook', !!slack(), state.calls.map((c) => c.url));
  check('with the nominee in it', slack().body.blocks[0].text.text.includes('Grace Hopper'));
  // The link is pulled out of the mrkdwn and parsed, rather than looked for
  // as a substring of the whole serialised block.
  const context = slack().body.blocks.find((b) => b.type === 'context');
  const linked = ((context && context.elements[0].text).match(/^<([^|]+)\|/) || [])[1] || '';
  check('and a link to the row',
    host(linked) === 'notion.so' && urlPath(linked) === '/page-n', linked);
  check('the webhook URL is never logged',
    !state.logs.join(' ').includes(WEBHOOK_SECRET), state.logs);

  const off = await post(SELF, { env: { NOMINATIONS_SLACK_ENABLED: 'false' } });
  check('with the switch off nothing is posted', off.status === 200 && !slack());
  const unset = await post(SELF, { env: { NOMINATIONS_SLACK_ENABLED: undefined } });
  check('and unset is off as well', unset.status === 200 && !slack());
  const shouty = await post(SELF, { env: { NOMINATIONS_SLACK_ENABLED: 'TRUE' } });
  check('only exactly "true" turns it on', shouty.status === 200 && !slack());

  const noHook = await post(SELF, { env: { SLACK_FORMS_WEBHOOK_URL: '' } });
  check('the switch on with no webhook is still a 200', noHook.status === 200 && !slack());
}

console.log('\n/nominations — email ok, Notion fails');
{
  // The nomination IS captured: it is in the team inbox. The person who
  // wrote it has nothing to do differently, so they get the thank-you page.
  const res = await post(SELF, { notionStatus: 400 });
  check('the nominator is told it worked, because for them it did',
    res.status === 200, res.status);
  const bodyJson = await res.clone().json();
  check('and the answer says the row did not land, for anything reading it',
    bodyJson.ok === true && bodyJson.saved === false, bodyJson);

  check('two emails went out: the copy, then the failure note',
    emails().length === 2, emails().map((e) => e.body.subject));
  check('the first is the ordinary copy',
    emails()[0].body.subject === 'Nomination (self): Grace Hopper',
    emails()[0].body.subject);
  check('the second is subjected so it cannot be skimmed past',
    emails()[1].body.subject === 'Notion write failed - Nomination (self): Grace Hopper',
    emails()[1].body.subject);
  check('and it carries the "Notion write failed" line',
    emails()[1].body.text.startsWith('Notion write failed (status 400 (validation_error))'),
    emails()[1].body.text.slice(0, 120));
  check('saying plainly that it has to be added by hand',
    /NOT in the database - please add it by hand/.test(emails()[1].body.text),
    emails()[1].body.text.slice(0, 200));
  check('with every answer repeated, so the note stands on its own',
    ['Grace Hopper', 'grace@example.com', 'Arlington, United States',
     '40 sales calls booked in a month'].every((x) => emails()[1].body.text.includes(x)),
    emails()[1].body.text);
  check('nothing is posted to Slack about a row that does not exist', !slack());
}

console.log('\n/nominations — what the failed write is allowed to log');
{
  await post(SELF, { notionStatus: 400 });
  const log = state.logs.join(' ');
  check('the status and Notion\'s own error code are logged',
    log.includes('notion write failed: status 400 (validation_error)'), state.logs);
  check('but not the message, which quotes what somebody typed',
    !log.includes('Grace Hopper') && !log.includes('body failed validation'),
    state.logs);
  check('nor any other answer on the form',
    !['grace@example.com', 'Arlington, United States', 'loom.com/share/abc123',
      '40 sales calls booked in a month'].some((x) => log.includes(x)), state.logs);
  check('nor the Notion token, nor the Slack webhook',
    !log.includes('secret_test') && !log.includes(WEBHOOK_SECRET) && !log.includes('re_test'),
    state.logs);
}

console.log('\n/nominations — email fails, Notion is written anyway');
{
  const res = await post(SELF, { resendOk: false });
  check('the nomination is accepted', res.status === 200, res.status);
  check('and saved, so there is nothing to flag',
    (await res.clone().json()).saved === undefined, await res.clone().json());
  check('the row really was written', !!notion(), state.calls.map((c) => c.url));
  check('only the one email was attempted: there was no failure to report',
    emails().length === 1, emails().length);
  check('and Slack still gets the row', !!slack());

  // The order matters: a refused email must not stop the write.
  const emailAt = state.calls.findIndex((c) => isResendEmail(c.url));
  const notionAt = state.calls.findIndex((c) => c.url.endsWith('/v1/pages'));
  check('the write was still attempted after the email was refused',
    emailAt > -1 && notionAt > emailAt, [emailAt, notionAt]);
}

console.log('\n/nominations — both fail');
{
  const res = await post(SELF, { notionStatus: 500, resendOk: false });
  check('now the nominator IS told, because nothing captured it',
    res.status === 500, res.status);
  check('with a message that does not pretend it saved',
    (await res.json()).error === 'Could not save the nomination');
  check('both sends were attempted before giving up',
    emails().length === 2, emails().length);
  check('and nothing went to Slack', !slack());

  const threw = await post(SELF, { notionThrows: true, resendOk: false });
  check('a thrown write with a refused email is the same 500',
    threw.status === 500, threw.status);
  const threwAlone = await post(SELF, { notionThrows: true });
  check('but a thrown write with a good email is still a 200',
    threwAlone.status === 200, threwAlone.status);

  // The rescue case: the copy never went, but the failure note did, so the
  // answers ARE in an inbox after all.
  const rescued = await post(SELF, { notionStatus: 500, resendPlan: [false, true] });
  check('a failed copy plus a delivered note still counts as captured',
    rescued.status === 200, rescued.status);
  check('and the note is the one carrying the answers',
    emails().length === 2 && emails()[1].body.text.includes('Grace Hopper'),
    emails().length);
}

console.log('\n/nominations — with no team inbox, a failed write has nothing to fall back on');
{
  const res = await post(SELF, { notionStatus: 500, env: { NOMINATIONS_TEAM_INBOX: '' } });
  check('so the nominator is told, and keeps their answers',
    res.status === 500, res.status);
  check('no email was even attempted', emails().length === 0, emails().length);

  const fine = await post(SELF, { env: { NOMINATIONS_TEAM_INBOX: '' } });
  check('while a good write with no inbox is still a plain 200',
    fine.status === 200 && !!notion(), fine.status);
}

console.log('\n/nominations — every select and multi_select value it can write');
{
  // The database's option lists have to match these exactly, so this does not
  // read them off the source: it drives the route with every answer the form
  // offers and collects what actually reached Notion. The printed table at the
  // end is the list to check the database against.
  const emitted = {};
  const record = (prop, value) => {
    (emitted[prop] = emitted[prop] || new Set()).add(value);
  };

  const SELECTS = [
    ['Lane', 'lane', ['Go-to-market', 'Visibility and social',
      'AI systems that grow revenue', 'Something else']],
    ['B2B or B2C', 'audience_type', ['B2B', 'B2C', 'Both']],
    ['Format', 'format', ['Live build', 'Breakout mentor', 'Open to either']],
    ['Platform', 'platform', ['LinkedIn', 'Substack or newsletter', 'YouTube', 'Instagram',
      'TikTok', 'X', 'Podcast', 'Own community', 'Other']],
    ['Audience band', 'audience_band', ['Under 1,000', '1,000 to 5,000', '5,000 to 25,000',
      '25,000 to 100,000', 'Over 100,000', 'Not sure']],
    ['Heard from', 'heard_from', ['Time Rich Substack', 'LinkedIn', "A community I'm in",
      'A friend or colleague', 'Wispr Flow', 'Other']],
    ['Share OK', 'share_ok', ['Yes', 'Ask me first']],
  ];

  let refused = 0;
  for (const [prop, key, options] of SELECTS) {
    for (const value of options) {
      const extra = {};
      // "Other" and "Something else" are refused without their short text.
      if (value === 'Other' || value === 'Something else') extra[key + '_other'] = 'Typed by hand';
      const res = await post({ ...SELF, [key]: value, ...extra });
      if (res.status !== 200) { refused++; continue; }
      record(prop, props()[prop].select.name);
    }
  }
  check('every option the form offers is accepted by the route', refused === 0, refused);

  const MULTIS = [
    ['Commitments', 'commitments', ['Outline and prompts 14 days before', 'One prep call',
      'Pep-talk video', 'Post about my session once', 'Teach, not pitch']],
    ['Timing', 'timing', ['February', 'March', 'Any week works', 'Not sure yet']],
    ['Partner interest', 'partner_interest', ['Partner my community with Time Rich Club',
      'Earn commission by referring founders to the accelerator',
      'Earn commission by introducing sponsors or community partners', 'Not right now']],
  ];
  for (const [prop, key, options] of MULTIS) {
    const res = await post({ ...SELF, [key]: options });
    if (res.status !== 200) { check('posting every ' + prop + ' option is accepted', false, res.status); continue; }
    props()[prop].multi_select.forEach((o) => record(prop, o.name));
  }

  // The two the route decides for itself rather than taking from an answer.
  await post(SELF);
  record('Self or peer', props()['Self or peer'].select.name);
  record('Status', props().Status.select.name);
  await post(PEER);
  record('Self or peer', props()['Self or peer'].select.name);
  record('Status', props().Status.select.name);
  check('on the peer path Share OK is cleared rather than given a name',
    props()['Share OK'].select === null, props()['Share OK']);

  const EXPECTED = {
    'Self or peer': ['Self', 'Peer'],
    'Status': ['New'],
    'Lane': ['Go-to-market', 'Visibility and social', 'AI systems that grow revenue',
      'Something else'],
    'B2B or B2C': ['B2B', 'B2C', 'Both'],
    'Format': ['Live build', 'Breakout mentor', 'Open to either'],
    'Platform': ['LinkedIn', 'Substack or newsletter', 'YouTube', 'Instagram', 'TikTok', 'X',
      'Podcast', 'Own community', 'Other'],
    'Audience band': ['Under 1K', '1K to 5K', '5K to 25K', '25K to 100K',
      'Over 100K', 'Not sure'],
    'Heard from': ['Time Rich Substack', 'LinkedIn', "A community I'm in", 'A friend or colleague',
      'Wispr Flow', 'Other'],
    'Share OK': ['Yes', 'Ask me first'],
    'Commitments': ['Outline and prompts 14 days before', 'One prep call', 'Pep-talk video',
      'Post about my session once', 'Teach not pitch'],
    'Timing': ['February', 'March', 'Any week works', 'Not sure yet'],
    'Partner interest': ['Partner my community with Time Rich Club',
      'Earn commission by referring founders to the accelerator',
      'Earn commission by introducing sponsors or community partners', 'Not right now'],
  };

  for (const [prop, want] of Object.entries(EXPECTED)) {
    const got = [...(emitted[prop] || [])].sort();
    check(prop + ' writes exactly its ' + want.length + ' known value(s)',
      JSON.stringify(got) === JSON.stringify([...want].sort()), got);
  }
  check('and no property writes a value this list does not name',
    Object.keys(emitted).every((p) => EXPECTED[p]), Object.keys(emitted));

  // Notion refuses a comma inside a select or multi_select option name, and
  // answers the whole write with a 400 when it sees one. This is the guard:
  // it looks at what the route really emitted, not at the lists above, so a
  // new option with a comma in it fails here rather than in production.
  const withCommas = [];
  for (const [prop, values] of Object.entries(emitted)) {
    for (const value of values) if (value.includes(',')) withCommas.push(prop + ': ' + value);
  }
  check('no select or multi_select value the route can write contains a comma',
    withCommas.length === 0, withCommas);

  // The same guard over the literal table, so the two can never disagree
  // about what is allowed.
  const listedWithCommas = Object.entries(EXPECTED)
    .flatMap(([prop, values]) => values.filter((x) => x.includes(',')).map((x) => prop + ': ' + x));
  check('nor does the list this test pins them to', listedWithCommas.length === 0, listedWithCommas);

  // Printed so the database can be checked against what the route really does.
  console.log('\n  --- values this route can write, per property ---');
  for (const [prop, want] of Object.entries(EXPECTED)) {
    console.log('  ' + prop + ':');
    for (const value of want) console.log('      ' + value);
  }
  console.log('  Status also has Scored, Call, Yes, Next cohort and No in the database;');
  console.log('  this route never writes them.\n');
}

console.log('\n/nominations — the origins the browser needs');
{
  const preflight = (origin) => worker.fetch(
    new Request('https://w.dev/nominations', { method: 'OPTIONS', headers: { Origin: origin } }),
    { ...baseEnv, PORTAL_LOGIN_RL: fakeKv() }, { waitUntil: () => {} });

  for (const origin of [
    'https://superhumanfounders.com',
    'https://www.superhumanfounders.com',
    'http://127.0.0.1:8799',
    'http://127.0.0.1',
  ]) {
    const res = await preflight(origin);
    check('the preflight answers for ' + origin,
      res.status === 204 && res.headers.get('Access-Control-Allow-Origin') === origin,
      [res.status, res.headers.get('Access-Control-Allow-Origin')]);
  }

  for (const origin of [
    'https://timerich.ai',
    'https://superhumanaccelerator.com',
    'http://localhost:8799',
    'https://evil.example',
  ]) {
    const res = await preflight(origin);
    check('but not for ' + origin + ', even one of ours',
      res.headers.get('Access-Control-Allow-Origin') === 'https://superhumanfounders.com',
      res.headers.get('Access-Control-Allow-Origin'));
  }

  const res = await post(SELF, { origin: 'https://www.superhumanfounders.com' });
  check('and the POST itself echoes the www origin back',
    res.headers.get('Access-Control-Allow-Origin') === 'https://www.superhumanfounders.com',
    res.headers.get('Access-Control-Allow-Origin'));
  check('with Vary: Origin, so a cache cannot cross the two',
    res.headers.get('Vary') === 'Origin');
}

console.log('\n/nominations — the routes it must not have disturbed');
{
  const grantEnv = {
    NOTION_TOKEN: 'secret_test',
    NOTION_GRANTS_DATABASE_ID: 'db-grants',
    ALLOWED_ORIGIN: 'https://timerich.ai,https://superhumanfounders.com',
  };
  const pending = [];
  const capture = () => {};
  console.error = capture; console.log = capture;
  let res, pre;
  try {
    state.calls = [];
    res = await worker.fetch(new Request('https://w.dev/stanley', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://timerich.ai' },
      body: JSON.stringify({ full_name: 'Ada Lovelace', email: 'ada@example.com' }),
    }), grantEnv, { waitUntil: (p) => pending.push(p) });
    await Promise.all(pending.map((p) => Promise.resolve(p).catch(() => null)));
    pre = await worker.fetch(
      new Request('https://w.dev/feedback', { method: 'OPTIONS', headers: { Origin: 'https://timerich.ai' } }),
      grantEnv, { waitUntil: () => {} });
  } finally {
    console.error = realError; console.log = realLog;
  }
  check('/stanley still files a grant application', res.status === 200, res.status);
  check('and is not rate limited, because it never was',
    !!state.calls.find((c) => c.url.endsWith('/v1/pages')));
  check('the Worker-wide preflight still answers for timerich.ai',
    pre.status === 204 && pre.headers.get('Access-Control-Allow-Origin') === 'https://timerich.ai',
    [pre.status, pre.headers.get('Access-Control-Allow-Origin')]);
}

/* =====================================================================
 * 2. The page.
 * ===================================================================== */

const pageHtml = read(PAGE);
const scriptJs = read(SCRIPT);
const cssText = read(STYLES);
const thanksHtml = read(THANKS);

// The page loads its script with a src, which jsdom will not fetch. Inlining
// it is the whole difference between the file on disk and what is parsed.
const pageForDom = pageHtml.replace(
  '<script src="nominate.js"></script>',
  '<script>' + scriptJs + '</script>'
);

function bootPage(opts = {}) {
  const virtualConsole = new VirtualConsole();
  const navigated = [];
  virtualConsole.on('jsdomError', (err) => {
    if (/navigation/i.test(String(err && err.message))) navigated.push('navigate');
  });
  const posted = [];
  const dom = new JSDOM(pageForDom, {
    url: 'https://superhumanfounders.com/nominate/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    virtualConsole,
    beforeParse(window) {
      if (opts.store) window.localStorage.setItem('sfNominate', JSON.stringify(opts.store));
      window.fetch = (url, init) => {
        posted.push({ url: String(url), body: JSON.parse(init.body) });
        return Promise.resolve(new Response(
          opts.submitStatus === 200 ? '{"ok":true}' : '{"ok":false}',
          { status: opts.submitStatus || 500 }
        ));
      };
    },
  });
  return { dom, doc: dom.window.document, posted, navigated };
}

console.log('\nThe page — what it is and where it posts');
{
  check('it posts to /nominations', scriptJs.includes("'" + ENDPOINT + "'"), ENDPOINT);
  check('it is noindex in the markup',
    /<meta name="robots" content="noindex, nofollow"/.test(pageHtml));
  check('and the thank-you page is too',
    /<meta name="robots" content="noindex, nofollow"/.test(thanksHtml));
  check('_headers keeps /nominate/* out of the index as well',
    /\/nominate\/\*[\s\S]*?X-Robots-Tag: noindex/.test(read(SITE + '/_headers')),
    read(SITE + '/_headers'));
  check('and /portal/* is still in there, untouched',
    /\/portal\/\*[\s\S]*?X-Robots-Tag: noindex/.test(read(SITE + '/_headers')));

  check('the honeypot is there, and off screen',
    /id="f-gotcha"[^>]*left:-9999px/.test(pageHtml));
  check('the S-mark comes from the portal assets, one level up',
    cssText.includes('url("../portal/assets/s-mark.png")'), cssText.includes('s-mark'));
  check('and so does Ella\'s portrait',
    pageHtml.includes('src="../portal/assets/img/ella-editorial.jpg"'));
  check('Inter is the face, and is reached the same way',
    cssText.includes('url("../portal/assets/fonts/Inter-Variable.woff2")') &&
    pageHtml.includes('href="../portal/assets/fonts/Inter-Variable.woff2"') &&
    thanksHtml.includes('href="../../portal/assets/fonts/Inter-Variable.woff2"'),
    'Inter-Variable.woff2');
}

console.log('\nThe page — nothing is addressed from the site root');
{
  // The Pages preview serves the repo at a prefix, so a path beginning with
  // "/" resolves to the preview root and 404s. Everything the four files
  // reach for is relative, which works there AND at
  // superhumanfounders.com/nominate/.
  const FILES = [
    ['index.html', pageHtml],
    ['nominate.css', cssText],
    ['nominate.js', scriptJs],
    ['thanks/index.html', thanksHtml],
  ];

  // The case that broke the preview.
  const rootPortal = [];
  for (const [name, text] of FILES) {
    for (const hit of text.match(/["'(]\/portal\//g) || []) rootPortal.push(name + ': ' + hit);
  }
  check('no file reaches /portal/ from the site root', rootPortal.length === 0, rootPortal);

  // And everything else addressed the same way: the logo, the page links,
  // and the thank-you redirect.
  const rootAbsolute = [];
  for (const [name, text] of FILES) {
    const hits = text.match(/(?:href|src)="\/[^"]*"|url\(["']?\/[^)]*\)|'\/[a-z][^']*'/g) || [];
    for (const hit of hits) rootAbsolute.push(name + ': ' + hit);
  }
  check('nor is anything else addressed from the site root', rootAbsolute.length === 0, rootAbsolute);

  // The relative paths really do point at files that exist.
  const base = site(SITE + '/nominate/');
  for (const rel of ['../sf-logo.png', '../portal/assets/s-mark.png',
    '../portal/assets/img/ella-editorial.jpg', '../portal/assets/fonts/Inter-Variable.woff2']) {
    check('../nominate/' + rel + ' resolves to a file that is there',
      fs.existsSync(new URL(rel, 'file://' + base.replace(/\\/g, '/'))), rel);
  }

  check('and the thank-you redirect is relative, so it lands inside /nominate/',
    /var THANKS_URL = 'thanks\/';/.test(scriptJs),
    (scriptJs.match(/var THANKS_URL = .*/) || [])[0]);
  check('the thank-you page links back up to the form, not to the site root',
    (thanksHtml.match(/href="\.\.\/"/g) || []).length === 2,
    (thanksHtml.match(/href="[^"]*"/g) || []));
}

console.log('\nThe page — the palette and the tap targets');
{
  for (const [name, hex] of [
    ['cream', '#FFFEF6'], ['deep green', '#2C3422'], ['sage', '#DCDEBF'],
    ['muted', '#5B6449'], ['dim', '#7E8768'],
  ]) {
    check('the ' + name + ' is ' + hex, cssText.includes(hex), hex);
  }
  // Dim is 3.7:1 on cream, so it may only ever be display-size. The only rule
  // that uses it is the card numeral, at 28px.
  const dimRules = cssText.split('\n').filter((l) => l.includes('var(--dim)'));
  check('Dim is used once, on the card numeral, and nowhere else',
    dimRules.length === 1 && dimRules[0].includes('card-n'), dimRules);
  check('and that numeral is display-size', /\.card-n\{[^}]*font-size:28px/.test(cssText));

  check('options are at least 44px tall', /\.opt\{[^}]*min-height:56px/.test(cssText));
  check('so are the inputs', /min-height:52px/.test(cssText));
  check('and the buttons, Back included',
    /\.btn\{[^}]*min-height:52px/.test(cssText) &&
    /\.btn-back\{[^}]*min-height:44px/.test(cssText));
  check('the brand link in the top bar is a tap target too',
    /\.brand\{[^}]*min-height:44px/.test(cssText));
  check('there is no dark theme to go wrong: this page is light only',
    !cssText.includes('prefers-color-scheme'));
}

console.log('\nThe page — no Time Rich branding, bar the three Ella is confirming');
{
  const brand = (pageHtml.match(/Time Rich/g) || []).length;
  check('"Time Rich" appears only in the three questions that name it',
    brand === 5, brand);           // Q24 and Q25 twice each (value + label), Q27 once
  check('Q24 offers the Time Rich Club partnership',
    pageHtml.includes('Partner my community with Time Rich Club'));
  check('Q25 lists the Time Rich Substack',
    pageHtml.includes('>Time Rich Substack<'));
  check('Q27 asks about the Time Rich Substack',
    pageHtml.includes('Want the Time Rich Substack too?'));
  check('nothing else carries the Time Rich lockup',
    !/Time Rich Club OS|timerichclub\.com|Time Rich<\/b>/.test(pageHtml));
  check('the brand in the top bar is Superhuman Founders',
    /<b>Superhuman<\/b>[\s\S]*?<small>Founders<\/small>/.test(pageHtml));
  check('and the thank-you page carries no Time Rich at all',
    !/Time Rich/.test(thanksHtml),
    (thanksHtml.match(/.{0,30}Time Rich.{0,30}/) || [])[0]);
}

console.log('\nThe page — the copy Ella wrote');
{
  for (const line of [
    'We&rsquo;re on the hunt for the best founders and educators in AI.',
    'Who taught you the most about AI this year? Not the loudest account.',
    'Nominate them, or nominate yourself. Both count the same.',
    'Cohort 1 had 312 founders, with about 140 live on each call.',
    'Anyone looking for a stage to pitch from, or agencies hunting for leads. This room is for teaching.',
    'Nominations close at 11:59pm Pacific on Sunday 10 January 2027',
    '(7:59am Monday in London, 6:59pm Monday in Sydney)',
    'Run by Ella Molony Cook, a 4x founder with 1 exit and an investor in Anthropic.',
    '>Start a nomination<',
    '>Send nomination<',
  ]) {
    check('it says: ' + line.slice(0, 54), pageHtml.includes(line), line);
  }
  check('Wispr Flow is the presenter, on the partner link',
    (pageHtml.match(/href="https:\/\/wisprflow\.ai\/partner\/timerich"/g) || []).length === 2,
    (pageHtml.match(/wisprflow[^"]*/g) || []));
  check('the three lanes are numbered cards',
    (pageHtml.match(/class="card-n" aria-hidden="true">[123]</g) || []).length === 5,
    (pageHtml.match(/class="card-n" aria-hidden="true">\d</g) || []));
  check('the accelerator dates are right',
    pageHtml.includes('running 8 February to 12 March 2027'));
}

console.log('\nThe page — the screens, and which ones each path sees');
{
  const { dom, doc } = bootPage();
  const screens = [...doc.querySelectorAll('.screen[data-step]')];
  check('eleven numbered screens',
    screens.map((el) => el.id).join(',') === 's-1,s-2,s-3,s-4,s-5,s-6,s-7,s-8,s-9,s-10,s-11',
    screens.map((el) => el.id));
  check('screen 2 belongs to the peer path only',
    doc.getElementById('s-2').getAttribute('data-path') === 'peer');
  check('screens 8 and 9 belong to the self path only',
    doc.getElementById('s-8').getAttribute('data-path') === 'self' &&
    doc.getElementById('s-9').getAttribute('data-path') === 'self');
  check('every question block names a key',
    [...doc.querySelectorAll('.q-block')].every((b) => b.getAttribute('data-key')));
  check('and every one has its own error slot',
    [...doc.querySelectorAll('.q-block')].every((b) => b.querySelector('.q-error')));
  check('the intro is what is showing', !doc.getElementById('s-intro').hidden);
  check('and the progress bar is hidden until it starts',
    doc.getElementById('progress').hidden);
  dom.window.close();
}

console.log('\nThe page — Q1 forks it, and the bar counts the right path');
{
  const { dom, doc } = bootPage();
  const win = dom.window;
  doc.getElementById('startBtn').click();
  for (let i = 0; i < 40; i++) await sleep(0);
  check('starting lands on screen 1', !doc.getElementById('s-1').hidden);

  // Myself: ten steps, and screen 2 is not one of them.
  doc.querySelector('#s-1 .opt[data-value="Myself"]').click();
  check('picking Myself counts ten steps',
    doc.getElementById('progressLabel').textContent === '1 of 10',
    doc.getElementById('progressLabel').textContent);
  doc.querySelector('#s-1 [data-next]').click();
  for (let i = 0; i < 40; i++) await sleep(0);
  check('and Continue skips screen 2 entirely',
    doc.getElementById('s-2').hidden && !doc.getElementById('s-3').hidden,
    [doc.getElementById('s-2').hidden, doc.getElementById('s-3').hidden]);
  check('the wording is the first person',
    doc.querySelector('label[for="f-based_in"]').textContent === 'Where are you based?',
    doc.querySelector('label[for="f-based_in"]').textContent);
  check('and the bar says 2 of 10, because screen 2 is not on this path',
    doc.getElementById('progressLabel').textContent === '2 of 10',
    doc.getElementById('progressLabel').textContent);

  // Someone else: nine steps, screen 2 is in, screens 8 and 9 are out.
  doc.querySelector('#s-3 [data-back]').click();
  for (let i = 0; i < 40; i++) await sleep(0);
  doc.querySelector('#s-1 .opt[data-value="Someone else"]').click();
  check('switching to Someone else counts nine steps',
    doc.getElementById('progressLabel').textContent === '1 of 9',
    doc.getElementById('progressLabel').textContent);
  doc.querySelector('#s-1 [data-next]').click();
  for (let i = 0; i < 40; i++) await sleep(0);
  check('and now screen 2 is the one that comes next',
    !doc.getElementById('s-2').hidden, doc.getElementById('s-2').hidden);
  check('the wording on screens 3 to 7 is the third person',
    doc.querySelector('label[for="f-based_in"]').textContent === 'Where are they based?',
    doc.querySelector('label[for="f-based_in"]').textContent);
  check('every "they" question switched, not just the first',
    doc.getElementById('l-audience_type').textContent === 'Which founders do they teach best?' &&
    doc.getElementById('l-timing').textContent === 'When could they teach?' &&
    doc.querySelector('label[for="f-result"]').textContent === 'What’s one result from what they teach?' &&
    doc.querySelector('label[for="f-community"]').textContent.startsWith('Do they run, or belong to,'),
    [doc.getElementById('l-audience_type').textContent,
     doc.querySelector('label[for="f-result"]').textContent]);
  check('and the nominee email picks up its peer helper',
    doc.querySelector('#f-nominee_email').closest('.q-block').textContent
      .includes('If you have it. If not, we’ll find them.'),
    doc.querySelector('#f-nominee_email').closest('.q-block').textContent);
  check('Q26 is hidden on this path, because it is a self question',
    doc.querySelector('[data-key="share_ok"]').getAttribute('data-path') === 'self');
  win.close();
}

console.log('\nThe page — Continue will not step over an unanswered question');
{
  const { dom, doc } = bootPage();
  doc.getElementById('startBtn').click();
  for (let i = 0; i < 40; i++) await sleep(0);
  doc.querySelector('#s-1 [data-next]').click();
  for (let i = 0; i < 40; i++) await sleep(0);
  check('screen 1 stays put with nothing picked', !doc.getElementById('s-1').hidden);
  check('and says so', doc.getElementById('e-nominating').textContent === 'Pick one.',
    doc.getElementById('e-nominating').textContent);

  doc.querySelector('#s-1 .opt[data-value="Myself"]').click();
  doc.querySelector('#s-1 [data-next]').click();
  for (let i = 0; i < 40; i++) await sleep(0);
  doc.querySelector('#s-3 [data-next]').click();
  for (let i = 0; i < 40; i++) await sleep(0);
  check('and a bad email on screen 3 is caught before Continue',
    doc.getElementById('e-nominee_name').textContent === 'Please add their full name.',
    doc.getElementById('e-nominee_name').textContent);

  doc.getElementById('f-nominee_name').value = 'Grace Hopper';
  doc.getElementById('f-nominee_email').value = 'nope';
  doc.getElementById('f-nominee_linkedin').value = 'linkedin.com/in/grace';
  doc.getElementById('f-based_in').value = 'Arlington';
  doc.querySelector('#s-3 [data-next]').click();
  for (let i = 0; i < 40; i++) await sleep(0);
  check('an address that is not one keeps the screen',
    !doc.getElementById('s-3').hidden &&
    doc.getElementById('e-nominee_email').textContent.includes('doesn’t look right'),
    doc.getElementById('e-nominee_email').textContent);
  dom.window.close();
}

console.log('\nThe page — an "Other" option asks for the words');
{
  // The page opens on the first screen that is not finished, so screen 3 has
  // to be answered for screen 4 to be the one showing.
  const { dom, doc } = bootPage({
    store: {
      answers: {
        nominating: 'Myself',
        nominee_name: 'Grace Hopper', nominee_email: 'grace@example.com',
        nominee_linkedin: 'https://linkedin.com/in/grace', based_in: 'Arlington',
      },
      screen: 's-4',
    },
  });
  for (let i = 0; i < 40; i++) await sleep(0);
  const block = doc.querySelector('[data-key="lane"]');
  check('the short text is hidden until Something else is picked',
    block.querySelector('.q-other').hidden);
  block.querySelector('.opt[data-value="Something else"]').click();
  check('picking it reveals the field', !block.querySelector('.q-other').hidden);
  doc.querySelector('#s-4 .opt[data-value="B2B"]').click();
  doc.querySelector('#s-4 [data-next]').click();
  for (let i = 0; i < 40; i++) await sleep(0);
  check('and Continue asks for the words before moving on',
    !doc.getElementById('s-4').hidden &&
    doc.getElementById('e-lane').textContent === 'Tell us which, in a few words.',
    doc.getElementById('e-lane').textContent);
  block.querySelector('.opt[data-value="Go-to-market"]').click();
  check('switching back to a real lane hides the field again',
    block.querySelector('.q-other').hidden);
  dom.window.close();
}

console.log('\nThe page — localStorage holds every answer as it is typed');
{
  const { dom, doc } = bootPage();
  const win = dom.window;
  doc.getElementById('startBtn').click();
  for (let i = 0; i < 40; i++) await sleep(0);
  doc.querySelector('#s-1 .opt[data-value="Myself"]').click();
  check('an option tap is saved at once',
    JSON.parse(win.localStorage.getItem('sfNominate')).answers.nominating === 'Myself',
    win.localStorage.getItem('sfNominate'));

  doc.querySelector('#s-1 [data-next]').click();
  for (let i = 0; i < 40; i++) await sleep(0);
  const field = doc.getElementById('f-nominee_name');
  field.value = 'Grace Hop';
  field.dispatchEvent(new win.Event('input', { bubbles: true }));
  check('and typing is saved as it happens, not on Continue',
    JSON.parse(win.localStorage.getItem('sfNominate')).answers.nominee_name === 'Grace Hop',
    win.localStorage.getItem('sfNominate'));
  check('which screen they were on is saved too',
    JSON.parse(win.localStorage.getItem('sfNominate')).screen === 's-3',
    win.localStorage.getItem('sfNominate'));
  check('it is localStorage, so it survives the tab closing',
    scriptJs.includes('localStorage.setItem(STORE_KEY') &&
    !scriptJs.includes('sessionStorage'));
  win.close();
}

console.log('\nThe page — a reload comes back where it was, with the answers in');
{
  const store = {
    answers: {
      nominating: 'Someone else',
      nominator_name: 'Ada Lovelace',
      nominator_email: 'ada@example.com',
      know_them: 'Other',
      know_them_other: 'We met at a meetup',
    },
    screen: 's-2',
  };
  const { dom, doc } = bootPage({ store });
  for (let i = 0; i < 40; i++) await sleep(0);
  check('it opens on the screen it was left on', !doc.getElementById('s-2').hidden,
    [...doc.querySelectorAll('.screen')].filter((s) => !s.hidden).map((s) => s.id));
  check('with the typing back in the fields',
    doc.getElementById('f-nominator_name').value === 'Ada Lovelace' &&
    doc.getElementById('f-nominator_email').value === 'ada@example.com',
    doc.getElementById('f-nominator_name').value);
  check('the option that was picked is still picked',
    doc.querySelector('#s-2 .opt[data-value="Other"]').getAttribute('aria-pressed') === 'true');
  check('and its "Other" words are back, with the field showing',
    doc.getElementById('f-know_them_other').value === 'We met at a meetup' &&
    !doc.querySelector('[data-key="know_them"] .q-other').hidden,
    doc.getElementById('f-know_them_other').value);
  dom.window.close();
}

console.log('\nThe page — a failed submit keeps everything');
{
  const answers = {
    nominating: 'Myself',
    nominee_name: 'Grace Hopper', nominee_email: 'grace@example.com',
    nominee_linkedin: 'linkedin.com/in/grace', nominee_website: 'gracehopper.dev',
    based_in: 'Arlington, United States',
    lane: 'AI systems that grow revenue', audience_type: 'B2B', format: 'Live build',
    session_outcome: 'An agent that answers their inbound leads.',
    result: '40 sales calls booked in a month',
    platform: 'LinkedIn', audience_band: '25,000 to 100,000', community: '',
    loom: 'loom.com/share/abc', public_link: '',
    commitments: ['Outline and prompts 14 days before', 'One prep call', 'Pep-talk video',
      'Post about my session once', 'Teach, not pitch'],
    linkedin_label: ['Add Mentor, Superhuman Founders Cohort 2 to my LinkedIn'],
    timing: ['February'], partner_interest: [],
    heard_from: 'LinkedIn', share_ok: 'Yes',
    substack_optin: ['Yes, send it to me'],
  };
  const { dom, doc, posted, navigated } = bootPage({
    store: { answers, screen: 's-11' }, submitStatus: 500,
  });
  const win = dom.window;
  for (let i = 0; i < 40; i++) await sleep(0);
  doc.getElementById('nomForm').dispatchEvent(
    new win.Event('submit', { bubbles: true, cancelable: true }));
  for (let i = 0; i < 40; i++) await sleep(0);

  check('it posts once, to /nominations',
    posted.length === 1 && posted[0].url === ENDPOINT, posted.map((p) => p.url));
  check('with the Q1 answer, which is what the Worker forks on',
    posted[0].body.nominating === 'Myself', posted[0].body.nominating);
  check('and the form version this page sends',
    posted[0].body.form_version === 'sf-nominations-v1', posted[0].body.form_version);
  check('bare links are given their scheme before they go',
    posted[0].body.loom === 'https://loom.com/share/abc' &&
    posted[0].body.nominee_linkedin === 'https://linkedin.com/in/grace',
    [posted[0].body.loom, posted[0].body.nominee_linkedin]);
  check('the two single ticks go as booleans',
    posted[0].body.linkedin_label === true && posted[0].body.substack_optin === true,
    [posted[0].body.linkedin_label, posted[0].body.substack_optin]);
  check('all five commitments go as a list',
    posted[0].body.commitments.length === 5, posted[0].body.commitments);
  check('a 500 leaves every answer in the browser',
    win.localStorage.getItem('sfNominate') !== null,
    win.localStorage.getItem('sfNominate'));
  check('the nominator is told to try again',
    /try again/i.test(doc.getElementById('e-submit').textContent),
    doc.getElementById('e-submit').textContent);
  check('and is never sent to the thank-you page',
    navigated.length === 0 && win.localStorage.getItem('sfNominateThanks') === null,
    navigated);
  check('the button goes back to saying what it does',
    doc.getElementById('submitBtn').textContent === 'Send nomination' &&
    doc.getElementById('submitBtn').disabled === false,
    doc.getElementById('submitBtn').textContent);
  win.close();
}

console.log('\nThe page — a successful submit is the only thing that clears it');
{
  const answers = {
    nominating: 'Someone else',
    nominator_name: 'Ada Lovelace', nominator_email: 'ada@example.com',
    nominator_linkedin: '', know_them: 'I took their course or workshop',
    taught_you: 'She showed me how to write a cold email that gets replies.',
    tell_them: 'Yes, tell them it was me',
    nominee_name: 'Grace Hopper', nominee_email: '',
    nominee_linkedin: 'linkedin.com/in/grace', nominee_website: '',
    based_in: 'Arlington', lane: 'Go-to-market', audience_type: 'Both',
    format: 'Breakout mentor', platform: 'LinkedIn', audience_band: 'Over 100,000',
    timing: ['March'], heard_from: 'LinkedIn',
  };
  const { dom, doc, posted, navigated } = bootPage({
    store: { answers, screen: 's-11' }, submitStatus: 200,
  });
  const win = dom.window;
  for (let i = 0; i < 40; i++) await sleep(0);
  doc.getElementById('nomForm').dispatchEvent(
    new win.Event('submit', { bubbles: true, cancelable: true }));
  for (let i = 0; i < 40; i++) await sleep(0);

  check('the peer path submits without the self-only answers',
    posted.length === 1 && posted[0].body.loom === '' && posted[0].body.share_ok === '',
    posted[0] && [posted[0].body.loom, posted[0].body.share_ok]);
  check('a 2xx clears the answers', win.localStorage.getItem('sfNominate') === null,
    win.localStorage.getItem('sfNominate'));
  check('and leaves the thank-you page what it needs',
    JSON.parse(win.localStorage.getItem('sfNominateThanks')).nominee === 'Grace Hopper' &&
    JSON.parse(win.localStorage.getItem('sfNominateThanks')).nominating === 'Someone else',
    win.localStorage.getItem('sfNominateThanks'));
  check('then goes there', navigated.length === 1, navigated);
  win.close();
}

console.log('\nThe thank-you page — two endings, and a name that stays text');
{
  function bootThanks(handoff) {
    const virtualConsole = new VirtualConsole();
    const dom = new JSDOM(thanksHtml, {
      url: 'https://superhumanfounders.com/nominate/thanks/',
      runScripts: 'dangerously',
      virtualConsole,
      beforeParse(window) {
        if (handoff) window.localStorage.setItem('sfNominateThanks', JSON.stringify(handoff));
      },
    });
    return dom;
  }

  const self = bootThanks({ nominating: 'Myself', nominee: 'Grace Hopper' });
  check('a self-nomination is told it is in',
    self.window.document.getElementById('confirmHead').textContent === 'You’re in.',
    self.window.document.getElementById('confirmHead').textContent);
  check('with the week we reply by',
    self.window.document.getElementById('confirmSub').textContent
      .includes('we’ll reply to everyone by the week of 18 January 2027'),
    self.window.document.getElementById('confirmSub').textContent);
  check('and is asked for one more name',
    self.window.document.getElementById('againAsk').textContent ===
      'Know someone who should be on this list too?' &&
    self.window.document.getElementById('againBtn').textContent === 'Nominate them' &&
    // "../" rather than "/nominate/": from /nominate/thanks/ that is the form,
    // on the live site and under a preview prefix alike.
    self.window.document.getElementById('againBtn').getAttribute('href') === '../');
  check('the handoff is cleared, so a refresh does not repeat it',
    self.window.localStorage.getItem('sfNominateThanks') === null);
  self.window.close();

  const peer = bootThanks({ nominating: 'Someone else', nominee: 'Grace Hopper' });
  const pdoc = peer.window.document;
  check('a peer nomination is thanked by name',
    pdoc.getElementById('confirmHead').textContent === 'Thank you for putting Grace Hopper forward.',
    pdoc.getElementById('confirmHead').textContent);
  check('and promised the anonymity they asked for',
    pdoc.getElementById('confirmSub').textContent ===
      'We’ll reach out to them, and we’ll only say it was you if you said yes.',
    pdoc.getElementById('confirmSub').textContent);
  check('with the other button',
    pdoc.getElementById('againAsk').textContent === 'Know someone else?' &&
    pdoc.getElementById('againBtn').textContent === 'Nominate another person');
  peer.window.close();

  const XSS = '<img src=x onerror=alert(1)>';
  const nasty = bootThanks({ nominating: 'Someone else', nominee: XSS });
  const ndoc = nasty.window.document;
  check('a name made of markup is shown as the characters that were typed',
    ndoc.getElementById('confirmHead').textContent === 'Thank you for putting ' + XSS + ' forward.',
    ndoc.getElementById('confirmHead').textContent);
  check('and no element came out of it',
    ndoc.getElementById('confirmHead').querySelector('img') === null &&
    ndoc.querySelectorAll('img').length === 0,
    ndoc.getElementById('confirmHead').innerHTML);
  check('the page never assigns innerHTML, which is how it stays text',
    !/\.innerHTML\s*=/.test(thanksHtml) && !/insertAdjacentHTML|document\.write/.test(thanksHtml),
    (thanksHtml.match(/.{0,40}innerHTML.{0,40}/) || [])[0]);
  check('and it sets the name with textContent',
    /head\.textContent\s*=/.test(thanksHtml));
  nasty.window.close();

  const direct = bootThanks(null);
  check('and a direct visit with nothing stored still reads correctly',
    direct.window.document.getElementById('confirmHead').textContent === 'You’re in.',
    direct.window.document.getElementById('confirmHead').textContent);
  direct.window.close();
}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
if (fail) process.exit(1);
