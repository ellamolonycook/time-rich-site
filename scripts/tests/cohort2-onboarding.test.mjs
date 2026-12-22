// Cohort 2 onboarding, Phase 1.
//
// Five things are pinned here, because each one is a way this could go wrong
// quietly rather than loudly:
//
//   1. completion    computed from the required answers in every step, never
//                    from anything the browser sends, and an all-optional
//                    step cannot hold it open;
//   2. plus one      refused before a portal_members row is created, so a
//                    rejected address never leaves a member behind;
//   3. track lock    a track change after completion is refused, and a value
//                    that is not founders/smb never reaches Postgres;
//   4. test mode     a ThriveCart test order writes a cohort row only for an
//                    address on ONBOARDING_TEST_EMAILS, flagged is_test;
//   5. refund        deactivates that order's rows for the current cohort
//                    and nothing else - portal_members is not touched.
//
// Supabase is faked at the RPC level so every assertion can be made about the
// call the Worker actually made. node:test and node:assert only: nothing here
// needs installing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker, {
  onboardingRequiredSpec,
  onboardingComputeCompletion,
  onboardingSanitizeAnswers,
  onboardingTestEmails,
  onboardingIsTestEmail,
  onboardingCurrentCohort,
} from '../../worker/src/index.js';

const SB_URL = 'https://sb.test';

const ENV = {
  ALLOWED_ORIGIN: 'https://timerich.ai',
  THRIVECART_SECRET: 'tc-secret',
  SUPABASE_URL: SB_URL,
  SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_test_key',
  COHORT_CURRENT: '2',
  ONBOARDING_GATE_ENABLED: 'false',
  ONBOARDING_TEST_EMAILS: '',
  WHATSAPP_INVITE_URL: 'https://chat.whatsapp.com/cohort2',
  // Notion and Resend are deliberately absent: the webhook must reach the
  // cohort write without either of them configured.
};

// The limiter fails closed, so every run needs a working namespace. This also
// means a test that forgets it gets a 429 rather than a false pass.
function fakeKv() {
  const store = new Map();
  return {
    store,
    get: async (k) => (store.has(k) ? store.get(k) : null),
    put: async (k, v) => { store.set(k, v); },
  };
}

const TOKEN = 'tok-' + 'a'.repeat(60);

/* One run. `rpc` maps a function name to its reply; anything not named gets
 * {ok:true}. Every call is recorded in calls[]. */
function harness(rpc = {}) {
  const calls = [];
  const logs = [];
  const fakeFetch = async (url, init) => {
    url = String(url);
    const m = /\/rest\/v1\/rpc\/([a-z0-9_]+)$/.exec(url);
    if (m) {
      const name = m[1];
      const args = JSON.parse(init.body);
      calls.push({ name, args });
      const reply = Object.prototype.hasOwnProperty.call(rpc, name) ? rpc[name] : { ok: true };
      if (reply && reply.__status) {
        return new Response(JSON.stringify({}), { status: reply.__status });
      }
      return new Response(JSON.stringify(reply), { status: 200 });
    }
    // Notion, Resend, Google Sheets: not under test.
    calls.push({ name: 'OTHER', url });
    return new Response(JSON.stringify({ id: 'x' }), { status: 200 });
  };

  return { calls, logs, fakeFetch };
}

async function run(path, { method = 'POST', body, env = {}, rpc = {}, headers = {} } = {}) {
  const h = harness(rpc);
  const realFetch = globalThis.fetch;
  const realLog = console.log, realErr = console.error;
  globalThis.fetch = h.fakeFetch;
  console.log = (...a) => h.logs.push(a.join(' '));
  console.error = (...a) => h.logs.push(a.join(' '));
  const pending = [];
  try {
    const res = await worker.fetch(
      new Request('https://w.dev' + path, {
        method,
        headers: { 'Content-Type': 'application/json', Origin: 'https://timerich.ai', ...headers },
        ...(method === 'GET' ? {} : { body: JSON.stringify(body ?? {}) }),
      }),
      { ...ENV, PORTAL_LOGIN_RL: fakeKv(), ...env },
      { waitUntil: (p) => pending.push(p) },
    );
    await Promise.all(pending);
    let json = null;
    try { json = await res.clone().json(); } catch { /* not every reply is json */ }
    return { res, json, calls: h.calls, logs: h.logs };
  } finally {
    globalThis.fetch = realFetch;
    console.log = realLog;
    console.error = realErr;
  }
}

// A good session, so the token check passes and the test is about the thing
// it says it is about.
const GOOD_SESSION = { ok: true, member: { first_name: 'Bea', role: 'buyer' } };

const named = (calls, name) => calls.filter((c) => c.name === name);


// ---- 1. Completion -------------------------------------------------------

test('required spec names only required keys, and omits all-optional steps', () => {
  const spec = onboardingRequiredSpec();
  assert.deepEqual(spec['1'], ['track', 'placeholder_goal']);
  assert.ok(!('4' in spec), 'step 4 is entirely optional, so it must not be named');
  for (const keys of Object.values(spec)) assert.ok(keys.length > 0);
});

test('completion needs every required key in every required step', () => {
  const full = {
    '1': { answers: { track: 'founders', placeholder_goal: 'ship' } },
    '2': { answers: { placeholder_stage: 'early', placeholder_team_size: '2-5' } },
    '3': { answers: { placeholder_build_first: 'agents', placeholder_tools_today: 'notion' } },
  };
  assert.equal(onboardingComputeCompletion(full), true);

  // Step 4 is all optional, so never saving it must not hold completion open.
  assert.equal(onboardingComputeCompletion({ ...full, '4': undefined }), true);

  // A missing step.
  const noStep3 = { ...full };
  delete noStep3['3'];
  assert.equal(onboardingComputeCompletion(noStep3), false);

  // A present step with one required key blank.
  const blank = JSON.parse(JSON.stringify(full));
  blank['2'].answers.placeholder_team_size = '   ';
  assert.equal(onboardingComputeCompletion(blank), false);

  // An optional key missing is fine.
  const noOptional = JSON.parse(JSON.stringify(full));
  delete noOptional['1'].answers.placeholder_blocker;
  assert.equal(onboardingComputeCompletion(noOptional), true);

  assert.equal(onboardingComputeCompletion({}), false);
  assert.equal(onboardingComputeCompletion(null), false);
});

test('completion treats false and 0 as answered but null as not', () => {
  const steps = [{ step: 1, keys: [{ key: 'a', required: true }, { key: 'b', required: true }] }];
  assert.equal(onboardingComputeCompletion({ '1': { answers: { a: false, b: 0 } } }, steps), true);
  assert.equal(onboardingComputeCompletion({ '1': { answers: { a: null, b: 1 } } }, steps), false);
  assert.equal(onboardingComputeCompletion({ '1': { answers: { a: [], b: 1 } } }, steps), false);
});

test('a client-sent completion flag is never stored', () => {
  const clean = onboardingSanitizeAnswers(1, {
    track: 'smb',
    placeholder_goal: 'grow',
    onboarding_completed_at: '2026-01-01',
    completed: true,
    placeholder_stage: 'belongs to step 2',
  });
  assert.deepEqual(Object.keys(clean).sort(), ['placeholder_goal', 'track']);
});

test('the step route never trusts a completed flag from the body', async () => {
  const { json, calls } = await run('/portal-onboarding/step', {
    body: {
      token: TOKEN, step: 1, completed: true, onboarding_completed_at: '2026-01-01',
      answers: { track: 'founders', placeholder_goal: 'ship' },
    },
    rpc: {
      portal_get_by_token: GOOD_SESSION,
      portal_onboarding_save_step: { ok: true, completed: false, track: 'founders', track_locked: false },
    },
  });
  const save = named(calls, 'portal_onboarding_save_step')[0];
  assert.ok(save, 'the save RPC ran');
  assert.deepEqual(Object.keys(save.args.p_answers).sort(), ['placeholder_goal', 'track']);
  // The reply is Postgres's, not the browser's.
  assert.equal(json.completed, false);
  // And the required spec went with it, so Postgres computes the same thing.
  assert.deepEqual(save.args.p_required, onboardingRequiredSpec());
});


// ---- 2. Plus one ---------------------------------------------------------

test('a refused plus one never creates a portal_members row', async () => {
  for (const [error, status] of [
    ['already_set', 409],
    ['already_in_cohort', 409],
    ['same_as_buyer', 400],
    ['not_a_buyer', 403],
    ['not_in_cohort', 403],
    // The write-failed path: the SQL function raised after it had begun
    // writing, so its savepoint unwound. The Worker must not have made a
    // portal_members write of its own that could survive that rollback.
    ['write failed', 503],
  ]) {
    const { res, json, calls } = await run('/portal-onboarding/plus-one', {
      body: { token: TOKEN, plus_one_email: 'two@example.com', plus_one_name: 'Two' },
      rpc: {
        portal_get_by_token: GOOD_SESSION,
        portal_onboarding_add_plus_one: { ok: false, error },
      },
    });
    assert.equal(res.status, status, `${error} -> ${status}`);
    assert.equal(json.error, error);
    assert.equal(named(calls, 'portal_upsert_member').length, 0,
      `${error}: the Worker must never write portal_members itself`);
  }
});

test('the plus one is one call, and the Worker writes no member row of its own', async () => {
  const { calls } = await run('/portal-onboarding/plus-one', {
    body: { token: TOKEN, plus_one_email: 'two@example.com', plus_one_name: 'Two' },
    rpc: {
      portal_get_by_token: GOOD_SESSION,
      portal_onboarding_add_plus_one: { ok: true, plus_one_email: 'two@example.com', plus_one_status: 'added', member_created: true },
    },
  });
  assert.deepEqual(calls.filter((c) => c.name !== 'OTHER').map((c) => c.name),
    ['portal_get_by_token', 'portal_onboarding_add_plus_one'],
    'the session check, then the one atomic function, and nothing else');
});

test('a plus one that fails mid-write leaves nothing behind', async () => {
  // The RPC itself erroring at the transport level is the harshest case: the
  // Worker cannot know how far Postgres got, so it must not have anything of
  // its own to clean up.
  const { res, json, calls } = await run('/portal-onboarding/plus-one', {
    body: { token: TOKEN, plus_one_email: 'two@example.com', plus_one_name: 'Two' },
    rpc: {
      portal_get_by_token: GOOD_SESSION,
      portal_onboarding_add_plus_one: { __status: 500 },
    },
  });
  assert.equal(res.status, 503);
  assert.equal(json.error, 'unavailable');
  assert.equal(named(calls, 'portal_upsert_member').length, 0,
    'no portal_members row is written outside the transaction');
  assert.equal(named(calls, 'portal_onboarding_add_plus_one').length, 1,
    'and it is not retried, which would risk a duplicate');
});

test('a malformed plus-one address is refused before any RPC', async () => {
  const { res, json, calls } = await run('/portal-onboarding/plus-one', {
    body: { token: TOKEN, plus_one_email: 'not-an-email' },
    rpc: { portal_get_by_token: GOOD_SESSION },
  });
  assert.equal(res.status, 400);
  assert.equal(json.error, 'bad_email');
  assert.equal(named(calls, 'portal_onboarding_add_plus_one').length, 0);
});

test('an accepted plus one hands the normalised address and name to Postgres', async () => {
  const { res, json, calls } = await run('/portal-onboarding/plus-one', {
    body: { token: TOKEN, plus_one_email: '  Two@Example.COM ', plus_one_name: '  Two Seat  ' },
    rpc: {
      portal_get_by_token: GOOD_SESSION,
      portal_onboarding_add_plus_one: { ok: true, plus_one_email: 'two@example.com', plus_one_status: 'added', member_created: true },
    },
  });
  assert.equal(res.status, 200);
  assert.equal(json.plus_one_status, 'added');
  assert.equal(json.plus_one_email, 'two@example.com', 'the address is normalised');
  assert.equal(json.whatsapp_url, 'https://chat.whatsapp.com/cohort2');

  const add = named(calls, 'portal_onboarding_add_plus_one')[0];
  assert.equal(add.args.p_email, 'two@example.com');
  assert.equal(add.args.p_full_name, 'Two Seat');
  assert.equal(add.args.p_cohort, 2);
  // The order id is read from the buyer's row inside the function, so the
  // Worker must not be passing one in from the browser.
  assert.ok(!('p_order_id' in add.args), 'the order id is never taken from the request');
});

test('the whatsapp link comes only from WHATSAPP_INVITE_URL', async () => {
  const { json } = await run('/portal-onboarding/whatsapp-click', {
    body: { token: TOKEN },
    env: { WHATSAPP_INVITE_URL: '' },
    rpc: {
      portal_get_by_token: GOOD_SESSION,
      portal_onboarding_whatsapp_click: { ok: true, whatsapp_clicked_at: '2026-12-21T00:00:00Z' },
    },
  });
  assert.equal(json.ok, true);
  assert.equal(json.whatsapp_url, null, 'no literal fallback');
});


// ---- 3. Track lock -------------------------------------------------------

test('a locked track is refused with 409 and reports the track that stands', async () => {
  const { res, json } = await run('/portal-onboarding/step', {
    body: { token: TOKEN, step: 1, answers: { track: 'smb', placeholder_goal: 'grow' } },
    rpc: {
      portal_get_by_token: GOOD_SESSION,
      portal_onboarding_save_step: { ok: false, error: 'track_locked', track: 'founders' },
    },
  });
  assert.equal(res.status, 409);
  assert.equal(json.error, 'track_locked');
  assert.equal(json.track, 'founders');
});

test('a track that is not founders or smb never reaches Postgres', async () => {
  const { res, json, calls } = await run('/portal-onboarding/step', {
    body: { token: TOKEN, step: 1, answers: { track: 'enterprise', placeholder_goal: 'x' } },
    rpc: { portal_get_by_token: GOOD_SESSION },
  });
  assert.equal(res.status, 400);
  assert.equal(json.error, 'bad_track');
  assert.equal(named(calls, 'portal_onboarding_save_step').length, 0);
});

test('a step the config does not define is refused', async () => {
  for (const step of [0, 9, 'two', null]) {
    const { res, calls } = await run('/portal-onboarding/step', {
      body: { token: TOKEN, step, answers: {} },
      rpc: { portal_get_by_token: GOOD_SESSION },
    });
    assert.equal(res.status, 400, `step ${step}`);
    assert.equal(named(calls, 'portal_onboarding_save_step').length, 0);
  }
});

test('an unverified token is refused before any onboarding RPC', async () => {
  const { res, calls } = await run('/portal-onboarding/step', {
    body: { token: TOKEN, step: 1, answers: { track: 'smb' } },
    rpc: { portal_get_by_token: { ok: false } },
  });
  assert.equal(res.status, 401);
  assert.equal(named(calls, 'portal_onboarding_save_step').length, 0);
});

test('the limiter fails closed with no KV namespace bound', async () => {
  const { res, json, calls } = await run('/portal-onboarding/step', {
    body: { token: TOKEN, step: 1, answers: { track: 'smb' } },
    env: { PORTAL_LOGIN_RL: undefined },
    rpc: { portal_get_by_token: GOOD_SESSION },
  });
  assert.equal(res.status, 429);
  assert.equal(json.error, 'rate_limited');
  assert.equal(calls.filter((c) => c.name !== 'OTHER').length, 0,
    'nothing is read or written when the limiter cannot count');
});


// ---- 4. Test-mode filtering ---------------------------------------------

const TC_BASE = {
  thrivecart_secret: 'tc-secret',
  order_id: 'TC-555',
  order_total: '99700',
  customer: { email: 'Buyer@Example.com', first_name: 'Bea', last_name: 'Buyer' },
};

test('test-mode list parsing', () => {
  assert.deepEqual(onboardingTestEmails({ ONBOARDING_TEST_EMAILS: 'A@b.com, c@d.com  e@f.com' }),
    ['a@b.com', 'c@d.com', 'e@f.com']);
  assert.deepEqual(onboardingTestEmails({}), []);
  assert.equal(onboardingIsTestEmail({ ONBOARDING_TEST_EMAILS: 'a@b.com' }, ' A@B.com '), true);
  assert.equal(onboardingIsTestEmail({ ONBOARDING_TEST_EMAILS: '' }, 'a@b.com'), false);
});

test('a test-mode order writes nothing when the buyer is not on the list', async () => {
  const { res, calls } = await run('/thrivecart-webhook', {
    body: { ...TC_BASE, event: 'order.success', mode: 'test' },
    env: { ONBOARDING_TEST_EMAILS: 'someone@else.com' },
  });
  assert.equal(res.status, 200, 'ThriveCart still gets its 200');
  assert.equal(named(calls, 'portal_cohort_upsert_member').length, 0);
  assert.equal(named(calls, 'portal_upsert_member').length, 0,
    'the existing Cohort 1 gate already drops test orders');
});

test('a test-mode order from a listed address is written with is_test true', async () => {
  const { res, calls } = await run('/thrivecart-webhook', {
    body: { ...TC_BASE, event: 'order.success', mode: 'test' },
    env: { ONBOARDING_TEST_EMAILS: 'buyer@example.com' },
    rpc: { portal_cohort_upsert_member: { ok: true, id: 'mc-1', created: true } },
  });
  assert.equal(res.status, 200);
  const up = named(calls, 'portal_cohort_upsert_member')[0];
  assert.ok(up, 'the cohort row is written');
  assert.equal(up.args.p_email, 'buyer@example.com');
  assert.equal(up.args.p_cohort, 2);
  assert.equal(up.args.p_role, 'buyer');
  assert.equal(up.args.p_is_test, true);
  assert.equal(named(calls, 'portal_upsert_member').length, 0,
    'a test order still gets no portal_members row');
});

test('a live order is written with is_test false', async () => {
  const { calls } = await run('/thrivecart-webhook', {
    body: { ...TC_BASE, event: 'order.success', mode: 'live' },
    rpc: {
      portal_upsert_member: { ok: true, id: 'member-1', created: true },
      portal_cohort_upsert_member: { ok: true, id: 'mc-1', created: true },
    },
  });
  const up = named(calls, 'portal_cohort_upsert_member')[0];
  assert.ok(up);
  assert.equal(up.args.p_is_test, false);
  assert.equal(up.args.p_cohort, 2);
  assert.equal(up.args.p_buyer_email, null, 'a buyer has no buyer_email');
});

test('no cohort row is written when COHORT_CURRENT is missing or junk', async () => {
  for (const COHORT_CURRENT of [undefined, '', 'two', '0', '-1']) {
    const { res, calls } = await run('/thrivecart-webhook', {
      body: { ...TC_BASE, event: 'order.success', mode: 'live' },
      env: { COHORT_CURRENT },
      rpc: { portal_upsert_member: { ok: true, id: 'member-1', created: true } },
    });
    assert.equal(res.status, 200);
    assert.equal(named(calls, 'portal_cohort_upsert_member').length, 0,
      `COHORT_CURRENT=${String(COHORT_CURRENT)} must write no cohort row`);
  }
  assert.equal(onboardingCurrentCohort({ COHORT_CURRENT: '2' }), 2);
  assert.equal(onboardingCurrentCohort({ COHORT_CURRENT: 'x' }), null);
});

test('onboarding routes answer 503 when COHORT_CURRENT is unusable', async () => {
  const { res, calls } = await run('/portal-onboarding/step', {
    body: { token: TOKEN, step: 1, answers: { track: 'smb' } },
    env: { COHORT_CURRENT: '' },
    rpc: { portal_get_by_token: GOOD_SESSION },
  });
  assert.equal(res.status, 503);
  assert.equal(calls.filter((c) => c.name !== 'OTHER').length, 0);
});


// ---- 5. Refund scope -----------------------------------------------------

test('a refund deactivates the cohort rows for that order only', async () => {
  const { res, calls } = await run('/thrivecart-webhook', {
    body: { ...TC_BASE, event: 'order.refund', mode: 'live' },
    rpc: { portal_cohort_deactivate_by_order: { ok: true, buyers: 1, second_seats: 1 } },
  });
  assert.equal(res.status, 200);

  const off = named(calls, 'portal_cohort_deactivate_by_order')[0];
  assert.ok(off, 'the refund deactivates the cohort rows');
  assert.equal(off.args.p_order_id, 'TC-555');
  assert.equal(off.args.p_cohort, 2, 'scoped to the current cohort, not every cohort');

  // The three things a refund must NOT do.
  assert.equal(named(calls, 'portal_cohort_upsert_member').length, 0,
    'a refund never adds a cohort row');
  assert.equal(named(calls, 'portal_upsert_member').length, 0,
    'portal_members is never touched by a refund');
  assert.equal(named(calls, 'portal_onboarding_add_plus_one').length, 0);
});

test('a refund with no order id deactivates nothing', async () => {
  const { res, calls, logs } = await run('/thrivecart-webhook', {
    body: { ...TC_BASE, order_id: '', event: 'order.refund', mode: 'live' },
  });
  assert.equal(res.status, 200);
  assert.equal(named(calls, 'portal_cohort_deactivate_by_order').length, 0,
    'no order id means no blanket deactivation');
  assert.ok(logs.some((l) => l.includes('carried no order id')));
});

// ---- the cohort code can never break the webhook -------------------------
//
// main's response to a live order is {ok:true, event, trackingId} with a 200.
// Every case below has to match it exactly.
const MAIN_RESPONSE = { ok: true, event: 'order.success', trackingId: '' };

/* An env whose COHORT_CURRENT throws the moment the cohort code reads it.
 * Nothing before the cohort block touches that key, so this isolates the
 * failure to the new code. Built with a getter rather than spread, because
 * spreading would fire it inside the harness. */
function throwingEnv() {
  const env = { ...ENV, PORTAL_LOGIN_RL: fakeKv() };
  Object.defineProperty(env, 'COHORT_CURRENT', {
    enumerable: true,
    get() { throw new Error('boom from the cohort code'); },
  });
  return env;
}

test('a thrown cohort error still returns exactly what main returns', async () => {
  const h = harness({ portal_upsert_member: { ok: true, id: 'member-1', created: true } });
  const realFetch = globalThis.fetch, realLog = console.log, realErr = console.error;
  globalThis.fetch = h.fakeFetch;
  console.log = (...a) => h.logs.push(a.join(' '));
  console.error = (...a) => h.logs.push(a.join(' '));
  const pending = [];
  let res, body;
  try {
    res = await worker.fetch(
      new Request('https://w.dev/thrivecart-webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://timerich.ai' },
        body: JSON.stringify({ ...TC_BASE, event: 'order.success', mode: 'live' }),
      }),
      throwingEnv(),
      { waitUntil: (p) => pending.push(p) },
    );
    await Promise.all(pending);
    body = await res.json();
  } finally {
    globalThis.fetch = realFetch; console.log = realLog; console.error = realErr;
  }

  assert.equal(res.status, 200, 'the webhook still answers 200');
  assert.deepEqual(body, MAIN_RESPONSE, 'and the body is byte-for-byte what main sends');
  assert.ok(h.logs.some((l) => l.includes('cohort:') && l.includes('threw')),
    'the error is logged rather than swallowed silently');
  // The three writes that were already there must have happened anyway.
  assert.equal(named(h.calls, 'portal_upsert_member').length, 1,
    'the portal_members write is untouched by the cohort failure');
});

test('a cohort RPC that fails at the transport level changes nothing either', async () => {
  const { res, json, calls, logs } = await run('/thrivecart-webhook', {
    body: { ...TC_BASE, event: 'order.success', mode: 'live' },
    rpc: {
      portal_upsert_member: { ok: true, id: 'member-1', created: true },
      portal_cohort_upsert_member: { __status: 500 },
    },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(json, MAIN_RESPONSE);
  assert.equal(named(calls, 'portal_upsert_member').length, 1);
  assert.ok(logs.some((l) => l.includes('upsert FAILED')));
});

test('a refund whose cohort call throws still returns main\'s refund response', async () => {
  const h = harness();
  const realFetch = globalThis.fetch, realLog = console.log, realErr = console.error;
  globalThis.fetch = h.fakeFetch;
  console.log = (...a) => h.logs.push(a.join(' '));
  console.error = (...a) => h.logs.push(a.join(' '));
  const pending = [];
  let res, body;
  try {
    res = await worker.fetch(
      new Request('https://w.dev/thrivecart-webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://timerich.ai' },
        body: JSON.stringify({ ...TC_BASE, event: 'order.refund', mode: 'live' }),
      }),
      throwingEnv(),
      { waitUntil: (p) => pending.push(p) },
    );
    await Promise.all(pending);
    body = await res.json();
  } finally {
    globalThis.fetch = realFetch; console.log = realLog; console.error = realErr;
  }
  assert.equal(res.status, 200);
  assert.deepEqual(body, { ok: true, event: 'order.refund', trackingId: '' });
  assert.ok(h.logs.some((l) => l.includes('cohort:') && l.includes('threw')));
});


// ---- track is always asked ----------------------------------------------

test('the status response carries no track_prefill', async () => {
  const { json } = await run('/portal-onboarding/status', {
    method: 'GET',
    headers: { Authorization: 'Bearer ' + TOKEN },
    rpc: {
      portal_get_by_token: GOOD_SESSION,
      portal_onboarding_status: {
        ok: true, role: 'buyer', track: 'founders', track_locked: false,
        plus_one_status: 'pending', steps: {},
      },
    },
  });
  assert.equal(json.ok, true);
  const step1 = json.steps.find((s) => s.step === 1);
  assert.ok(step1, 'step 1 is in the response');
  assert.ok(!('track_prefill' in step1), 'no pre-fill is offered');
  assert.ok(step1.keys.some((k) => k.key === 'track' && k.required),
    'step 1 always asks for the track, and it is required');
  for (const s of json.steps) assert.ok(!('track_prefill' in s));
});

test('an ignored ThriveCart event touches no cohort row', async () => {
  const { res, calls } = await run('/thrivecart-webhook', {
    body: { ...TC_BASE, event: 'order.subscription_payment', mode: 'live' },
  });
  assert.equal(res.status, 200);
  assert.equal(calls.filter((c) => c.name !== 'OTHER').length, 0);
});

test('a bad webhook secret reaches nothing at all', async () => {
  const { res, calls } = await run('/thrivecart-webhook', {
    body: { ...TC_BASE, thrivecart_secret: 'wrong', event: 'order.refund', mode: 'live' },
  });
  assert.equal(res.status, 401);
  assert.equal(calls.length, 0);
});


// ---- the legacy questionnaire log ---------------------------------------

test('/onboard-questionnaire logs one line per hit and nothing else changes', async () => {
  const { logs } = await run('/onboard-questionnaire', { body: { email: 'a@b.com' } });
  assert.equal(logs.filter((l) => l.includes('hit /onboard-questionnaire')).length, 1);
});
