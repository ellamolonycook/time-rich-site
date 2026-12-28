// The Superhuman Founder Fellowship: POST /sf-fellowship, and the page that
// posts to it.
//
// The route is a third tenant of the "Grant Applications" database, so most of
// this mirrors the /stanley tests: the Grant select comes from the route and
// never the body, the honeypot accepts bots in silence, and a Notion failure
// is a 500 so the page keeps the answers.
//
// What is new, and what the first half is really about: an application is
// twenty minutes of someone's writing, so this form emails the whole thing to
// the archive address BEFORE Notion is touched, and emails a short note if
// the write then fails. Neither email may ever be the reason a submit fails.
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

// Everything the site serves lives under public/, exactly as
// superhumans-apply does, so a deploy cannot upload wrangler.toml as an asset.
const SITE = 'superhumanfounders-site/public';
const PAGE = SITE + '/fellowship/index.html';
const THANKS = SITE + '/fellowship/thanks/index.html';
const ENDPOINT = 'https://time-rich-forms.timerich.workers.dev/sf-fellowship';
const DATES = 'Submissions close Friday 5 February 2027.';

/* =====================================================================
 * 1. The Worker route.
 * ===================================================================== */

const grantEnv = {
  NOTION_TOKEN: 'secret_test',
  NOTION_GRANTS_DATABASE_ID: 'db-grants',
  SLACK_BOT_TOKEN: 'xoxb-test',
  SLACK_GRANTS_CHANNEL_ID: 'C-GRANTS',
  RESEND_API_KEY: 're_test',
  ONBOARDING_FROM: 'Time Rich <hello@timerich.ai>',
  ALLOWED_ORIGIN: 'https://timerich.ai,https://superhumanfounders.com,https://superhumanaccelerator.com',
};

const state = { notionStatus: 200, notionThrows: false, resendOk: true, calls: [], logs: [] };
const realError = console.error;
const realLog = console.log;
globalThis.fetch = async (url, init) => {
  const u = String(url);
  state.calls.push({
    url: u, init,
    body: init && typeof init.body === 'string' ? JSON.parse(init.body) : null,
  });
  if (u.includes('slack.com/api/chat.postMessage')) {
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }
  if (u.includes('api.resend.com/emails')) {
    return new Response('{}', { status: state.resendOk ? 200 : 422 });
  }
  if (u.endsWith('/v1/pages')) {
    if (state.notionThrows) throw new Error('socket hang up');
    if (state.notionStatus !== 200) return new Response('{"message":"bad"}', { status: state.notionStatus });
    return new Response(JSON.stringify({ id: 'page-g', url: 'https://notion.so/page-g' }), { status: 200 });
  }
  return new Response('{}', { status: 200 });
};

async function apply(path, body, opts = {}) {
  state.calls = [];
  state.logs = [];
  state.notionStatus = opts.notionStatus || 200;
  state.notionThrows = opts.notionThrows === true;
  state.resendOk = opts.resendOk !== false;
  const pending = [];
  const capture = (...a) => state.logs.push(a.map(String).join(' '));
  console.error = capture;
  console.log = capture;
  let res;
  try {
    res = await worker.fetch(new Request('https://w.dev' + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://superhumanfounders.com' },
      body: JSON.stringify(body),
    }), grantEnv, { waitUntil: (p) => pending.push(p) });
    await Promise.all(pending.map((p) => Promise.resolve(p).catch(() => null)));
  } finally {
    console.error = realError;
    console.log = realLog;
  }
  return res;
}

const notion = () => state.calls.find((c) => c.url.endsWith('/v1/pages'));
const emails = () => state.calls.filter((c) => c.url.includes('api.resend.com/emails'));
const props = () => notion().body.properties;

// Every question the page asks, shaped the way it posts them.
const SF = {
  form_version: 'sf-fellowship-v1',
  full_name: '  Grace Hopper  ',
  email: ' Grace@Example.com ',
  linkedin: 'linkedin.com/in/grace',
  company: 'Compiler Co',
  stage: 'Seed',
  revenue: '$10k-50k',
  platforms: ['LinkedIn', 'X'],
  posts: 'Three a week',
  followers: '12,000',
  why: 'Building in public already.',
  show_up: 'Yes',
  entry_steps: ['Subscribed to timerichclub.com', 'Followed Time Rich on LinkedIn'],
  share_sponsor: 'Happy to',
  source: 'A friend',
  _gotcha: '',
};

console.log('\n/sf-fellowship — a filed application');
{
  const res = await apply('/sf-fellowship', SF);
  check('it is accepted', res.status === 200, res.status);
  check('and says so plainly', JSON.stringify(await res.clone().json()) === '{"ok":true}');
  check('it goes to the same grants database as /ffg and /stanley',
    notion().body.parent.database_id === 'db-grants', notion().body.parent);
  check('the Grant is set from the route, so a body cannot choose it',
    props().Grant.select.name === 'Superhuman Founder Fellowship', props().Grant);
  check('Status is stamped New', props().Status.select.name === 'New');
  check('the name is the title, trimmed',
    props().Name.title[0].text.content === 'Grace Hopper', props().Name);
  check('the email is trimmed, as the other two grant forms trim it',
    props().Email.email === 'Grace@Example.com', props().Email);
  check('a bare LinkedIn handle is given its scheme',
    props().LinkedIn.url === 'https://linkedin.com/in/grace', props().LinkedIn);
  check('the columns this form shares with /stanley are written',
    props().Platforms.rich_text[0].text.content === 'LinkedIn, X' &&
    props().Posts.rich_text[0].text.content === 'Three a week' &&
    props().Followers.rich_text[0].text.content === '12,000',
    [props().Platforms, props().Posts, props().Followers]);
  check('the share answer goes in the column that already exists',
    props()['Share Stanley'].rich_text[0].text.content === 'Happy to',
    props()['Share Stanley']);
  check('and there is no "Built for you", because the page no longer asks',
    props()['Built for you'] === undefined, Object.keys(props()));
  check('the form version is carried through',
    props()['Form version'].rich_text[0].text.content === 'sf-fellowship-v1');

  const post = state.calls.find((c) => c.url.includes('chat.postMessage'));
  check('the team is told in Slack, under this grant\'s name',
    !!post && post.body.blocks[0].text.text.includes('Superhuman Founder Fellowship'),
    post && post.body.blocks[0].text.text);
  check('and the Slack line leaves out the question this form does not ask',
    !post.body.blocks[0].text.text.includes('built for them'),
    post.body.blocks[0].text.text);
}

console.log('\n/sf-fellowship — the answers are emailed before Notion is touched');
{
  const res = await apply('/sf-fellowship', SF);
  check('the application still answers 200', res.status === 200);

  const sent = emails();
  check('one email went out', sent.length === 1, sent.length);
  check('to the archive address', sent[0].body.to.join(',') === 'emc@timerichclub.com',
    sent[0].body.to);
  check('named for the grant and the applicant',
    sent[0].body.subject === 'Superhuman Founder Fellowship application copy: Grace Hopper',
    sent[0].body.subject);

  // The order is the whole point: if Notion is down, the answers are already
  // in an inbox.
  const emailAt = state.calls.findIndex((c) => c.url.includes('api.resend.com/emails'));
  const notionAt = state.calls.findIndex((c) => c.url.endsWith('/v1/pages'));
  check('and it went out BEFORE the Notion write, not after',
    emailAt > -1 && notionAt > -1 && emailAt < notionAt, [emailAt, notionAt]);

  check('every answer is in it',
    ['Grace Hopper', 'Grace@Example.com', 'Compiler Co', 'LinkedIn, X', 'Three a week',
     '12,000', 'Building in public already.', 'Happy to', 'A friend']
      .every((v) => sent[0].body.text.includes(v)), sent[0].body.text);
  check('the honeypot is not, any more than Notion stores it',
    !sent[0].body.text.includes('_gotcha'), sent[0].body.text);

  // A refused email is logged and nothing more.
  const refused = await apply('/sf-fellowship', SF, { resendOk: false });
  check('a refused copy email never fails the application', refused.status === 200);
  check('and the row is still written', !!notion());
}

console.log('\n/sf-fellowship — when the Notion save fails');
{
  const res = await apply('/sf-fellowship', SF, { notionStatus: 500 });
  check('the applicant is told, so the page keeps the answers',
    res.status === 500, res.status);
  check('with a message that does not pretend it saved',
    (await res.json()).error === 'Could not save the application');

  const sent = emails();
  check('both emails went out: the copy, then the alert', sent.length === 2, sent.length);
  check('the alert names whose application needs adding by hand',
    sent[1].body.subject === 'Notion save failed for Grace Hopper', sent[1].body.subject);
  check('and says what Notion said',
    sent[1].body.text.includes('Notion returned 500'), sent[1].body.text);
  check('nothing is posted to Slack for a row that was never written',
    !state.calls.some((c) => c.url.includes('chat.postMessage')),
    state.calls.map((c) => c.url));

  // A thrown fetch is the same story.
  const threw = await apply('/sf-fellowship', SF, { notionThrows: true });
  check('a network failure is a 500 too', threw.status === 500);
  check('and still sends the alert',
    emails().length === 2 && emails()[1].body.text.includes('socket hang up'),
    emails().map((e) => e.body.subject));
}

console.log('\n/sf-fellowship — who it refuses, and what it never stores');
{
  const bot = await apply('/sf-fellowship', { ...SF, _gotcha: 'bot' });
  check('a filled honeypot is accepted in silence', bot.status === 200);
  check('and nothing at all is saved or emailed',
    state.calls.length === 0, state.calls.map((c) => c.url));

  const noName = await apply('/sf-fellowship', { ...SF, full_name: '   ' });
  check('an empty name is a 400', noName.status === 400);
  check('and never reaches Notion', !notion());

  const badEmail = await apply('/sf-fellowship', { ...SF, email: 'not-an-email' });
  check('an address that is not one is a 400', badEmail.status === 400);

  const longEmail = await apply('/sf-fellowship',
    { ...SF, email: 'a'.repeat(200) + '@example.com' });
  check('and so is one too long for Notion\'s column', longEmail.status === 400);

  // Notion's rich_text limit is 2000, so a long answer must be clipped rather
  // than be what fails the write.
  const long = 'x'.repeat(2600);
  await apply('/sf-fellowship', { ...SF, why: long, company: long });
  check('a long answer is clipped to what Notion accepts',
    props().Why.rich_text[0].text.content.length === 2000 &&
    props().Company.rich_text[0].text.content.length === 2000,
    [props().Why.rich_text[0].text.content.length,
     props().Company.rich_text[0].text.content.length]);

  await apply('/sf-fellowship', { ...SF, linkedin: '' });
  check('an empty LinkedIn is left off, because Notion rejects "" for a url',
    props().LinkedIn === undefined, Object.keys(props()));

  const noConfig = await worker.fetch(new Request('https://w.dev/sf-fellowship', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://superhumanfounders.com' },
    body: JSON.stringify(SF),
  }), { ...grantEnv, NOTION_GRANTS_DATABASE_ID: '' }, { waitUntil: () => {} });
  check('with no database configured it says so rather than losing the application',
    noConfig.status === 500, noConfig.status);
}

console.log('\n/sf-fellowship — the origins the browser needs');
{
  const preflight = async (origin, path) => worker.fetch(
    new Request('https://w.dev' + path, { method: 'OPTIONS', headers: { Origin: origin } }),
    grantEnv, { waitUntil: () => {} });

  for (const origin of ['https://superhumanfounders.com']) {
    const res = await preflight(origin, '/sf-fellowship');
    check('the preflight answers for ' + origin,
      res.status === 204 && res.headers.get('Access-Control-Allow-Origin') === origin,
      [res.status, res.headers.get('Access-Control-Allow-Origin')]);
  }
  const live = await preflight('https://superhumanaccelerator.com', '/stanley');
  check('and /stanley still answers for its own origin, untouched',
    live.headers.get('Access-Control-Allow-Origin') === 'https://superhumanaccelerator.com',
    live.headers.get('Access-Control-Allow-Origin'));

  // Both new domains are in the deployed list, which is what the live
  // preflight reads.
  const toml = read('worker/wrangler.toml');
  const allowed = (toml.match(/^ALLOWED_ORIGIN = "(.*)"$/m) || [, ''])[1].split(',');
  const wanted = new Set(allowed);
  check('wrangler.toml carries both new domains',
    wanted.has('https://superhumanfounders.com') && wanted.has('https://www.superhumanfounders.com'),
    allowed);
  check('and still carries the ones that were already live',
    wanted.has('https://timerich.ai') && wanted.has('https://superhumanaccelerator.com') &&
    wanted.has('https://www.superhumanaccelerator.com'), allowed);
}

console.log('\n/stanley is untouched by any of this');
{
  const STANLEY = {
    form_version: 'stanley-v1', full_name: 'Ada Lovelace', email: 'ada@example.com',
    linkedin: 'linkedin.com/in/ada', company: 'Analytical Co', stage: 'Seed',
    revenue: 'Under $10k', platforms: ['LinkedIn'], built_for_you: 'Yes',
    posts: 'Two a week', followers: '900', why: 'Because.', show_up: 'Yes',
    entry_steps: ['Followed Time Rich on LinkedIn'], share_stanley: 'Yes',
    source: 'LinkedIn', _gotcha: '',
  };
  const res = await apply('/stanley', STANLEY);
  check('it still files under its own grant', res.status === 200 &&
    props().Grant.select.name === 'Founders Building in Public', props().Grant);
  check('it still writes the question only it asks',
    props()['Built for you'].rich_text[0].text.content === 'Yes');
  check('and it sends no copy email, because that is this form\'s addition',
    emails().length === 0, emails().map((e) => e.body.subject));
}

/* =====================================================================
 * 2. The page.
 * ===================================================================== */

const pageHtml = read(PAGE);
const thanksHtml = read(THANKS);

console.log('\nThe page — what it says and where it posts');
{
  check('it posts to /sf-fellowship', pageHtml.includes("'" + ENDPOINT + "'"), ENDPOINT);
  check('and never to /stanley', !pageHtml.includes('workers.dev/stanley'));
  check('it shows when submissions close', pageHtml.includes(DATES));
  check('the old October date is gone', !pageHtml.includes('26 October'));
  check('there is no Stanley anywhere on it, in any case',
    !/stanley/i.test(pageHtml), (pageHtml.match(/.{0,30}[Ss]tanley.{0,30}/) || [])[0]);
  check('nor on the thank-you page', !/stanley/i.test(thanksHtml),
    (thanksHtml.match(/.{0,30}[Ss]tanley.{0,30}/) || [])[0]);
  check('the "built for you" question is gone',
    !/built for you/i.test(pageHtml) && !pageHtml.includes('built_for_you'));
  check('Wispr Flow is the sponsor, and linked',
    /href="https:\/\/wisprflow\.ai\/timerich"/.test(pageHtml) &&
    pageHtml.includes('>Sponsored by Wispr Flow<'));
  check('the live sessions are the new dates',
    pageHtml.includes('Mondays and Fridays 12pm ET, Mon 8 Feb to Fri 12 Mar'));
  check('the thank-you page is named for this fellowship',
    thanksHtml.includes('Application received — Superhuman Founder Fellowship') &&
    thanksHtml.includes('Your Superhuman Founder Fellowship application is in. ' + DATES));
  check('the site root sends people to the one page there is',
    read(SITE + '/index.html').includes('url=/fellowship/'));
  check('the 5th of February is a Friday, and no Thursday is left anywhere',
    !/Thursday/.test(pageHtml) && !/Thursday/.test(thanksHtml),
    (pageHtml.match(/.{0,40}Thursday.{0,20}/) || [])[0]);
}

console.log('\nThe page — the banner is gone, the header mark is not');
{
  check('no banner element is left on the page',
    !pageHtml.includes('grant-banner') && !pageHtml.includes('sf-banner.png'),
    (pageHtml.match(/.{0,40}banner.{0,40}/) || [])[0]);
  check('nor on the thank-you page, which never had one',
    !thanksHtml.includes('grant-banner') && !thanksHtml.includes('sf-banner.png'));
  check('and the CSS rule only it used went with it',
    !pageHtml.includes('.grant-banner{'));
  check('nothing references an image that is not in the folder',
    !pageHtml.includes('founders-grant.png') && !pageHtml.includes('stanley-logo.png'));

  // The header mark stays, square and unstretched, 56 then 72.
  for (const [html, mark] of [[pageHtml, 's-mark-dark.png'], [thanksHtml, '../s-mark-dark.png']]) {
    check('  the S mark is the header mark, at its own proportions',
      html.includes('<img src="' + mark + '" alt="Superhuman Founders" width="1219" height="1340" />'));
    check('  56px high to start with, width following the height',
      html.includes('.brand-logo img{height:56px;width:auto;display:block}'));
    check('  72px from 700px up, written after the rule it overrides',
      html.indexOf('@media (min-width:700px){ .brand-logo img{height:72px} }') >
        html.indexOf('.brand-logo img{height:56px'));
    check('  and it is the favicon too',
      html.includes('<link rel="icon" type="image/png" href="' + mark + '" />'));
  }
}

console.log('\nThe site — every path it asks for is a file under public/');
{
  // Each page references its assets by absolute URL path, and public/ is the
  // asset root, so /sf-logo.png has to be public/sf-logo.png. This is what
  // would break if the move under public/ had missed something.
  const pages = [
    [SITE + '/index.html', read(SITE + '/index.html')],
    [PAGE, pageHtml],
    [THANKS, thanksHtml],
  ];
  const missing = [];
  for (const [where, html] of pages) {
    const refs = [...html.matchAll(/(?:src|href)="(\/[^"#?]*)"/g)].map((m) => m[1]);
    for (const ref of new Set(refs)) {
      // A directory path is served by its index.html.
      const rel = ref.endsWith('/') ? ref + 'index.html' : ref;
      if (!fs.existsSync(site(SITE + rel))) missing.push(where + ' -> ' + ref);
    }
  }
  check('/, /fellowship/ and /fellowship/thanks/ all resolve, assets and all',
    missing.length === 0, missing);

  for (const rel of ['/index.html', '/fellowship/index.html', '/fellowship/thanks/index.html',
                     '/sf-logo.png', '/fonts.css', '/js/pixel.js', '/js/affiliate.js']) {
    check('  public' + rel + ' is there', fs.existsSync(site(SITE + rel)));
  }
  check('and wrangler.toml sits OUTSIDE public/, so it is never served',
    fs.existsSync(site('superhumanfounders-site/wrangler.toml')) &&
    !fs.existsSync(site(SITE + '/wrangler.toml')));

  const toml = read('superhumanfounders-site/wrangler.toml');
  check('it names the worker and points at ./public',
    /^name = "superhumanfounders-site"$/m.test(toml) &&
    /^directory = "\.\/public"$/m.test(toml), toml.slice(0, 0));
  check('it carries no Worker code to run',
    !/^main = /m.test(toml));
  check('keep_vars is on, so a deploy cannot wipe a variable added by hand',
    /^keep_vars = true$/m.test(toml));
  check('both custom domains are on it',
    /pattern = "superhumanfounders\.com"/.test(toml) &&
    /pattern = "www\.superhumanfounders\.com"/.test(toml) &&
    (toml.match(/custom_domain = true/g) || []).length === 2);
  check('and it says not to deploy before the zone is active',
    /DO NOT DEPLOY until the superhumanfounders\.com zone is active/.test(toml));
}

console.log('\nThe page — the steps engine still runs, with one question fewer');
{
  const virtualConsole = new VirtualConsole();
  const dom = new JSDOM(pageHtml, {
    url: 'https://superhumanfounders.com/fellowship/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    virtualConsole,
  });
  const doc = dom.window.document;

  const steps = [...doc.querySelectorAll('.screen[data-step]')]
    .filter((el) => el.id !== 's-submit');
  check('thirteen questions, numbered 1 to 13',
    steps.map((el) => el.getAttribute('data-step')).join(',') ===
      '1,2,3,4,5,6,7,8,9,10,11,12,13',
    steps.map((el) => el.getAttribute('data-step')));
  check('and the eyebrows agree with them',
    [...doc.querySelectorAll('.q-eyebrow')]
      .map((el) => el.textContent)
      .filter((x) => x.startsWith('Question'))
      .join(',') === steps.map((_, i) => 'Question ' + (i + 1)).join(','),
    [...doc.querySelectorAll('.q-eyebrow')].map((el) => el.textContent));
  check('every question still points at its own error and heading',
    steps.every((el) => {
      const n = el.getAttribute('data-step');
      return doc.getElementById('e-' + n) !== null &&
        (el.hasAttribute('data-select') ? doc.getElementById('h-' + n) !== null : true);
    }));
  check('the progress bar counts to thirteen',
    doc.getElementById('bar').getAttribute('aria-valuemax') === '13' &&
    doc.getElementById('progressLabel').textContent === '1 of 13');
  check('the honeypot is still there, and still off screen',
    doc.getElementById('f-gotcha') !== null &&
    doc.getElementById('f-gotcha').style.position === 'absolute');

  dom.window.close();
}

console.log('\nThe page — a failed submit keeps every answer');
{
  const answers = {
    full_name: 'Grace Hopper', email: 'grace@example.com',
    linkedin: 'linkedin.com/in/grace', company: 'Compiler Co', stage: 'Seed',
    revenue: '$10k-50k', platforms: ['LinkedIn'], posts: 'Three a week',
    followers: '12,000', why: 'Building in public already, every week.',
    show_up: 'Yes',
    entry_steps: ['Tagged or sent this to 2 founders', 'Subscribed to timerichclub.com',
      'Followed Ella Molony Cook on LinkedIn', 'Followed Time Rich on LinkedIn'],
    share_sponsor: 'Yes', source: 'A friend',
  };

  const posted = [];
  const navigated = [];
  const virtualConsole = new VirtualConsole();
  // jsdom cannot navigate and its location.replace cannot be stubbed, so a
  // redirect to the thank-you page arrives as a jsdomError.
  virtualConsole.on('jsdomError', (err) => {
    if (/navigation/i.test(String(err && err.message))) navigated.push('navigate');
  });
  const dom = new JSDOM(pageHtml, {
    url: 'https://superhumanfounders.com/fellowship/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    virtualConsole,
    beforeParse(window) {
      // A complete application already in progress, so this can submit
      // without walking all thirteen screens.
      window.sessionStorage.setItem('sfFellowshipApply',
        JSON.stringify({ answers, idx: 99 }));
      window.fetch = (url, init) => {
        posted.push({ url: String(url), init, body: JSON.parse(init.body) });
        // The Worker said no. Node's Response: jsdom's window has none.
        return Promise.resolve(new Response('{"ok":false}', { status: 500 }));
      };
    },
  });
  const doc = dom.window.document;
  doc.getElementById('applyForm').dispatchEvent(
    new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  for (let i = 0; i < 20; i++) await sleep(0);

  check('the saved answers are posted to the fellowship route',
    posted.length === 1 && posted[0].url === ENDPOINT, posted.map((x) => x.url));
  check('with the sponsor-share answer under its own key',
    posted[0].body.share_sponsor === 'Yes' &&
    posted[0].body.built_for_you === undefined, Object.keys(posted[0].body));
  check('and the form version this page sends',
    posted[0].body.form_version === 'sf-fellowship-v1', posted[0].body.form_version);
  check('every answer is in it, not just the last screen\'s',
    Object.keys(answers).every((k) => k in posted[0].body) &&
    posted[0].body.entry_steps.length === 4, posted[0].body);
  check('a 500 leaves the answers in the browser, so nothing is lost',
    dom.window.sessionStorage.getItem('sfFellowshipApply') !== null,
    dom.window.sessionStorage.getItem('sfFellowshipApply'));
  check('the applicant is told to try again',
    /try again/i.test(doc.getElementById('e-submit').textContent),
    doc.getElementById('e-submit').textContent);
  check('and is never sent to the thank-you page',
    navigated.length === 0 &&
    dom.window.sessionStorage.getItem('sfFellowshipThanks') === null, navigated);

  dom.window.close();
}

console.log('\nThe live Stanley page — the dates are no longer last October');
{
  const live = read('superhumans-apply/public/fellowship/index.html');
  check('applications close in January now',
    live.includes('Applications close Tuesday 5 January 2027.'), );
  check('and the old sentence is gone',
    !live.includes('Applications close Monday 26 October, 9am ET, when winners are announced.'));
  check('its live sessions read the same as the fellowship\'s',
    live.includes('Mondays and Fridays 12pm ET, Mon 8 Feb to Fri 12 Mar'));
  check('and it still posts to /stanley, which did not change',
    live.includes('workers.dev/stanley'));
}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
if (fail) process.exit(1);
