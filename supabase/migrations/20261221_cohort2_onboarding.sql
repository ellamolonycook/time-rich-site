-- ---------------------------------------------------------------------
-- Cohort 2 onboarding, Phase 1. Additive only.
--
-- Nothing the live Cohort 1 portal uses is altered: portal_login,
-- portal_get, portal_get_by_token, portal_payload, portal_set_progress
-- and portal_set_setup are not touched, and no row in portal_members,
-- portal_weeks, portal_items or portal_sessions is written here.
--
-- What this adds:
--   1. member_cohorts             one row per person per cohort
--   2. portal_onboarding_answers  one row per person per cohort per step
--   3. portal_weeks.cohort        null = Cohort 1 (every existing row)
--   4. portal_items.tracks        null = everyone (every existing row)
--   5. Eight SECURITY DEFINER functions, service_role only
--
-- RLS is on and no policies are defined, so anon and authenticated are
-- denied everything. The explicit revokes are belt and braces against
-- Supabase's default grants, the same shape portal_schema.sql uses.
--
-- One transaction: a failure part way through leaves nothing behind.
-- ---------------------------------------------------------------------

begin;

-- ---- 1. member_cohorts ----------------------------------------------
--
-- Email is stored lowercased and the check constraint enforces it, so
-- the unique (email, cohort) really is one row per person per cohort.
-- A Cohort 1 member who buys again gets a SECOND row here, not an
-- edited one: cohort is part of the key.
create table if not exists public.member_cohorts (
  id                      uuid        primary key default gen_random_uuid(),
  email                   text        not null,
  cohort                  integer     not null,
  role                    text        not null
                                        check (role in ('buyer', 'second_seat')),
  order_id                text,
  -- Set on a second seat only: the buyer whose order carried it.
  buyer_email             text,
  -- Null until the member picks one in step 1.
  track                   text        check (track in ('founders', 'smb')),
  plus_one_status         text        not null default 'pending'
                                        check (plus_one_status in ('pending', 'added')),
  whatsapp_clicked_at     timestamptz,
  onboarding_completed_at timestamptz,
  active                  boolean     not null default true,
  is_test                 boolean     not null default false,
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now(),
  constraint member_cohorts_email_lower_ck   check (email = lower(email)),
  constraint member_cohorts_buyer_lower_ck   check (buyer_email is null
                                                    or buyer_email = lower(buyer_email)),
  constraint member_cohorts_email_cohort_key unique (email, cohort)
);

create index if not exists member_cohorts_cohort_active_idx
  on public.member_cohorts (cohort, active);
create index if not exists member_cohorts_order_idx
  on public.member_cohorts (order_id) where order_id is not null;
create index if not exists member_cohorts_buyer_idx
  on public.member_cohorts (buyer_email) where buyer_email is not null;

comment on table public.member_cohorts is
  'One row per person per cohort. Cohort 1 is not backfilled by this migration.';
comment on column public.member_cohorts.is_test is
  'True for a ThriveCart test-mode order from an address on ONBOARDING_TEST_EMAILS.';
comment on column public.member_cohorts.onboarding_completed_at is
  'Set by portal_onboarding_save_step only, from the required answers. Never from a client flag.';


-- ---- 2. portal_onboarding_answers ------------------------------------
--
-- One row per step, so a save is idempotent: the same step saved twice
-- updates that row rather than adding another.
create table if not exists public.portal_onboarding_answers (
  email                text        not null,
  cohort               integer     not null,
  step                 integer     not null,
  question_set_version integer     not null default 1,
  answers              jsonb       not null default '{}'::jsonb,
  updated_at           timestamptz not null default now(),
  constraint portal_onboarding_answers_email_lower_ck check (email = lower(email)),
  constraint portal_onboarding_answers_pkey primary key (email, cohort, step)
);

comment on table public.portal_onboarding_answers is
  'Raw onboarding answers, one row per step. Completion is derived, never stored here.';


-- ---- 3. Additive columns on the two curriculum tables -----------------
--
-- Both are nullable with no default, so every existing row keeps the
-- meaning it already had: a week with a null cohort is Cohort 1, and an
-- item with null tracks is shown to everyone. portal_payload does not
-- read either column, so the live portal is unchanged.
alter table public.portal_weeks add column if not exists cohort integer;
alter table public.portal_items add column if not exists tracks text[];

comment on column public.portal_weeks.cohort is
  'Null means Cohort 1. portal_session_read_v2 filters on coalesce(cohort, 1).';
comment on column public.portal_items.tracks is
  'Null means every track. Otherwise the tracks that may see this item.';

create index if not exists portal_weeks_cohort_idx
  on public.portal_weeks (cohort);


-- ---- 4. RLS and revokes ----------------------------------------------
alter table public.member_cohorts            enable row level security;
alter table public.portal_onboarding_answers enable row level security;

revoke all on table public.member_cohorts            from public;
revoke all on table public.portal_onboarding_answers from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on table public.member_cohorts from anon';
    execute 'revoke all on table public.portal_onboarding_answers from anon';
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'revoke all on table public.member_cohorts from authenticated';
    execute 'revoke all on table public.portal_onboarding_answers from authenticated';
  end if;
end;
$$;


-- ---- 5. Shared helper: token -> member ------------------------------
--
-- The same join portal_get_by_token and portal_set_progress use. The
-- browser only ever holds a session token, so every function below
-- resolves the member itself rather than trusting an email from the
-- request body.
create or replace function public.portal_onboarding_member(p_token text)
returns public.portal_members
language sql
stable
security definer
set search_path = pg_catalog, public
as $fn$
  select m.*
    from public.portal_login_sessions s
    join public.portal_members m on m.id = s.member_id
   where s.token = nullif(btrim(coalesce(p_token, '')), '')
     and s.expires_at > now()
     and m.active
   limit 1;
$fn$;

comment on function public.portal_onboarding_member(text) is
  'Session token in, portal_members row out. Service role only.';


-- ---- 6. Upsert one cohort membership ---------------------------------
--
-- Called by the Worker from the ThriveCart webhook and from the plus-one
-- route. Email is the key together with cohort, so a webhook retry or a
-- repeat order updates that cohort row instead of adding another.
--
-- Returns {"ok": true, "id": <uuid>, "created": <bool>}.
--
-- A row that already exists keeps its track, plus_one_status, timestamps
-- and is_test: this is the purchase path, and it must never undo
-- onboarding someone has already done. active is set back to true, so a
-- refund followed by a repurchase restores access.
create or replace function public.portal_cohort_upsert_member(
  p_email       text,
  p_cohort      integer,
  p_role        text,
  p_order_id    text,
  p_buyer_email text,
  p_is_test     boolean
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public
as $fn$
declare
  v_email text;
  v_buyer text;
  v_id    uuid;
  v_new   boolean;
begin
  v_email := nullif(btrim(lower(coalesce(p_email, ''))), '');
  v_buyer := nullif(btrim(lower(coalesce(p_buyer_email, ''))), '');

  if v_email is null or p_cohort is null then
    return jsonb_build_object('ok', false, 'error', 'email and cohort are required');
  end if;
  if p_role is null or p_role not in ('buyer', 'second_seat') then
    return jsonb_build_object('ok', false, 'error', 'role must be buyer or second_seat');
  end if;

  insert into public.member_cohorts as mc
    (email, cohort, role, order_id, buyer_email, is_test)
  values
    (v_email, p_cohort, p_role, nullif(btrim(coalesce(p_order_id, '')), ''),
     v_buyer, coalesce(p_is_test, false))
  on conflict (email, cohort) do update
     set order_id    = coalesce(excluded.order_id, mc.order_id),
         buyer_email = coalesce(excluded.buyer_email, mc.buyer_email),
         -- A buyer is never demoted to a second seat by a later write.
         role        = case when mc.role = 'buyer' then mc.role else excluded.role end,
         active      = true,
         updated_at  = now()
  returning mc.id, (mc.xmax = 0) into v_id, v_new;

  return jsonb_build_object('ok', true, 'id', v_id, 'created', v_new);
exception
  when others then
    raise warning 'portal_cohort_upsert_member failed: % (%)', sqlerrm, sqlstate;
    return jsonb_build_object('ok', false, 'error', 'write failed');
end;
$fn$;


-- ---- 7. Save one onboarding step -------------------------------------
--
-- p_required is the Worker's step config, flattened to
-- {"1": ["track", ...], "2": [...]}. It is passed in rather than stored
-- here so the question set has exactly one home: the Worker. Completion
-- is recomputed from the stored answers on every save, inside this one
-- transaction, and never comes from the caller.
--
-- Track: mirrored onto member_cohorts.track when step 1 carries a valid
-- one, and frozen once onboarding_completed_at is set.
create or replace function public.portal_onboarding_save_step(
  p_token    text,
  p_cohort   integer,
  p_step     integer,
  p_version  integer,
  p_answers  jsonb,
  p_required jsonb
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public
as $fn$
declare
  v_member   public.portal_members%rowtype;
  v_email    text;
  v_mc       public.member_cohorts%rowtype;
  v_track    text;
  v_locked   boolean;
  v_complete boolean := true;
  v_rec      record;
  v_key      text;
  v_answers  jsonb;
begin
  if p_cohort is null or p_step is null or p_answers is null
     or jsonb_typeof(p_answers) <> 'object' then
    return jsonb_build_object('ok', false);
  end if;

  v_member := public.portal_onboarding_member(p_token);
  if v_member.id is null then
    return jsonb_build_object('ok', false);
  end if;
  v_email := btrim(lower(coalesce(v_member.email, '')));
  if v_email = '' then
    return jsonb_build_object('ok', false);
  end if;

  select mc.* into v_mc
    from public.member_cohorts mc
   where mc.email = v_email and mc.cohort = p_cohort and mc.active
   limit 1;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'not_in_cohort');
  end if;

  v_locked := v_mc.onboarding_completed_at is not null;

  -- Track comes from step 1 only. Once onboarding is complete it is
  -- frozen: a request that would change it is refused outright, so the
  -- stored answer and member_cohorts.track cannot drift apart.
  v_track := nullif(btrim(coalesce(p_answers->>'track', '')), '');
  if v_track is not null and v_track not in ('founders', 'smb') then
    return jsonb_build_object('ok', false, 'error', 'bad_track');
  end if;
  if v_track is not null and v_locked and v_track is distinct from v_mc.track then
    return jsonb_build_object('ok', false, 'error', 'track_locked',
                              'track', v_mc.track);
  end if;

  insert into public.portal_onboarding_answers
    (email, cohort, step, question_set_version, answers, updated_at)
  values
    (v_email, p_cohort, p_step, coalesce(p_version, 1), p_answers, now())
  on conflict (email, cohort, step) do update
     set answers              = excluded.answers,
         question_set_version = excluded.question_set_version,
         updated_at           = now();

  if v_track is not null and not v_locked then
    update public.member_cohorts
       set track = v_track, updated_at = now()
     where id = v_mc.id;
    v_mc.track := v_track;
  end if;

  -- Completion: every step named in p_required must have a stored row
  -- whose answers carry a non-blank value for each of its keys.
  if p_required is null or jsonb_typeof(p_required) <> 'object'
     or p_required = '{}'::jsonb then
    v_complete := false;
  else
    for v_rec in select key, value from jsonb_each(p_required) loop
      select a.answers into v_answers
        from public.portal_onboarding_answers a
       where a.email = v_email
         and a.cohort = p_cohort
         and a.step = v_rec.key::integer;

      if not found then
        v_complete := false;
        exit;
      end if;

      for v_key in select jsonb_array_elements_text(v_rec.value) loop
        if nullif(btrim(coalesce(v_answers->>v_key, '')), '') is null then
          v_complete := false;
          exit;
        end if;
      end loop;

      exit when not v_complete;
    end loop;
  end if;

  if v_complete and v_mc.onboarding_completed_at is null then
    update public.member_cohorts
       set onboarding_completed_at = now(), updated_at = now()
     where id = v_mc.id
    returning onboarding_completed_at into v_mc.onboarding_completed_at;
  end if;

  return jsonb_build_object(
    'ok', true,
    'saved', true,
    'step', p_step,
    'completed', (v_mc.onboarding_completed_at is not null),
    'onboarding_completed_at', v_mc.onboarding_completed_at,
    'track', v_mc.track,
    'track_locked', (v_mc.onboarding_completed_at is not null)
  );
exception
  when others then
    raise warning 'portal_onboarding_save_step failed: % (%)', sqlerrm, sqlstate;
    return jsonb_build_object('ok', false, 'error', 'write failed');
end;
$fn$;


-- ---- 8. Status -------------------------------------------------------
create or replace function public.portal_onboarding_status(
  p_token  text,
  p_cohort integer
)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $fn$
declare
  v_member public.portal_members%rowtype;
  v_email  text;
  v_mc     public.member_cohorts%rowtype;
  v_steps  jsonb;
begin
  v_member := public.portal_onboarding_member(p_token);
  if v_member.id is null then
    return jsonb_build_object('ok', false);
  end if;
  v_email := btrim(lower(coalesce(v_member.email, '')));

  select mc.* into v_mc
    from public.member_cohorts mc
   where mc.email = v_email and mc.cohort = p_cohort and mc.active
   limit 1;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'not_in_cohort');
  end if;

  select coalesce(
           jsonb_object_agg(a.step::text,
             jsonb_build_object(
               'answers',              a.answers,
               'question_set_version', a.question_set_version,
               'updated_at',           a.updated_at
             )),
           '{}'::jsonb)
    into v_steps
    from public.portal_onboarding_answers a
   where a.email = v_email and a.cohort = p_cohort;

  return jsonb_build_object(
    'ok', true,
    'cohort', v_mc.cohort,
    'role', v_mc.role,
    'track', v_mc.track,
    'track_locked', (v_mc.onboarding_completed_at is not null),
    'plus_one_status', v_mc.plus_one_status,
    'whatsapp_clicked_at', v_mc.whatsapp_clicked_at,
    'onboarding_completed_at', v_mc.onboarding_completed_at,
    'completed', (v_mc.onboarding_completed_at is not null),
    'is_test', v_mc.is_test,
    'steps', v_steps
  );
exception
  when others then
    raise warning 'portal_onboarding_status failed: % (%)', sqlerrm, sqlstate;
    return jsonb_build_object('ok', false);
end;
$fn$;


-- ---- 9. Plus one -----------------------------------------------------
--
-- One function, one transaction. It re-validates, creates the
-- portal_members row and inserts the member_cohorts row, and the Worker
-- calls nothing else.
--
-- Atomicity is what this buys. A plpgsql block with an EXCEPTION clause
-- runs inside its own savepoint, so if any write below fails - a unique
-- violation from a concurrent request, a refusal from
-- portal_upsert_member - every write in this function is rolled back and
-- the caller gets ok:false. There is no path that leaves a
-- portal_members row behind for a plus one that was not added.
--
-- The buyer's row is locked before the checks, so two tabs cannot both
-- pass them, and the member_cohorts insert is a plain insert rather than
-- an upsert: the row was proved absent under that lock, and a row that
-- appears anyway must fail rather than be quietly overwritten.
--
-- portal_members is written by calling portal_upsert_member itself, not
-- by copying what it does, so the two can never drift apart. That
-- function raises on a bad email or role, which this block catches.
create or replace function public.portal_onboarding_add_plus_one(
  p_token     text,
  p_cohort    integer,
  p_email     text,
  p_full_name text
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public
as $fn$
declare
  v_member public.portal_members%rowtype;
  v_buyer  text;
  v_target text;
  v_mc     public.member_cohorts%rowtype;
  v_up     jsonb;
begin
  v_member := public.portal_onboarding_member(p_token);
  if v_member.id is null then
    return jsonb_build_object('ok', false);
  end if;
  v_buyer  := btrim(lower(coalesce(v_member.email, '')));
  v_target := nullif(btrim(lower(coalesce(p_email, ''))), '');

  if v_target is null
     or v_target !~ '^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+$' then
    return jsonb_build_object('ok', false, 'error', 'bad_email');
  end if;

  -- Locked for the rest of the function.
  select mc.* into v_mc
    from public.member_cohorts mc
   where mc.email = v_buyer and mc.cohort = p_cohort and mc.active
   for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'not_in_cohort');
  end if;
  if v_mc.role <> 'buyer' then
    return jsonb_build_object('ok', false, 'error', 'not_a_buyer');
  end if;
  if v_mc.plus_one_status = 'added' then
    return jsonb_build_object('ok', false, 'error', 'already_set');
  end if;
  if v_target = v_buyer then
    return jsonb_build_object('ok', false, 'error', 'same_as_buyer');
  end if;
  if exists (select 1 from public.member_cohorts mc2
              where mc2.email = v_target and mc2.cohort = p_cohort) then
    return jsonb_build_object('ok', false, 'error', 'already_in_cohort');
  end if;

  -- Every check has passed. The three writes below stand or fall together.
  v_up := public.portal_upsert_member(v_target, p_full_name, 'second_seat', v_mc.order_id);
  if coalesce(v_up->>'ok', 'false') <> 'true' then
    raise exception 'portal_onboarding_add_plus_one: portal_upsert_member refused'
      using errcode = '22023';
  end if;

  insert into public.member_cohorts
    (email, cohort, role, order_id, buyer_email, is_test)
  values
    (v_target, p_cohort, 'second_seat', v_mc.order_id, v_buyer, v_mc.is_test);

  update public.member_cohorts
     set plus_one_status = 'added', updated_at = now()
   where id = v_mc.id;

  return jsonb_build_object(
    'ok', true,
    'plus_one_email', v_target,
    'plus_one_status', 'added',
    'member_created', (v_up->>'created')::boolean
  );
exception
  when others then
    -- The savepoint unwinds here: no portal_members row, no cohort row,
    -- and plus_one_status is still 'pending'.
    raise warning 'portal_onboarding_add_plus_one failed: % (%)', sqlerrm, sqlstate;
    return jsonb_build_object('ok', false, 'error', 'write failed');
end;
$fn$;


-- ---- 10. WhatsApp click ----------------------------------------------
-- First click wins, so the timestamp is when they first went to join.
create or replace function public.portal_onboarding_whatsapp_click(
  p_token  text,
  p_cohort integer
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public
as $fn$
declare
  v_member public.portal_members%rowtype;
  v_email  text;
  v_at     timestamptz;
begin
  v_member := public.portal_onboarding_member(p_token);
  if v_member.id is null then
    return jsonb_build_object('ok', false);
  end if;
  v_email := btrim(lower(coalesce(v_member.email, '')));

  update public.member_cohorts
     set whatsapp_clicked_at = coalesce(whatsapp_clicked_at, now()),
         updated_at = now()
   where email = v_email and cohort = p_cohort and active
  returning whatsapp_clicked_at into v_at;

  if not found then
    return jsonb_build_object('ok', false, 'error', 'not_in_cohort');
  end if;
  return jsonb_build_object('ok', true, 'whatsapp_clicked_at', v_at);
exception
  when others then
    raise warning 'portal_onboarding_whatsapp_click failed: % (%)', sqlerrm, sqlstate;
    return jsonb_build_object('ok', false);
end;
$fn$;


-- ---- 11. Refund ------------------------------------------------------
--
-- Deactivates the buyer's row for this cohort and the second seat that
-- hangs off it. Scoped three ways: the order id, the cohort, and
-- buyer_email for the +1. portal_members is never touched, so a refunded
-- Cohort 2 buyer who is also a Cohort 1 member keeps the Cohort 1
-- portal exactly as it was.
create or replace function public.portal_cohort_deactivate_by_order(
  p_order_id text,
  p_cohort   integer
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public
as $fn$
declare
  v_order  text;
  v_buyers text[];
  v_count  integer := 0;
  v_seats  integer := 0;
begin
  v_order := nullif(btrim(coalesce(p_order_id, '')), '');
  if v_order is null or p_cohort is null then
    return jsonb_build_object('ok', false, 'error', 'order_id and cohort are required');
  end if;

  with touched as (
    update public.member_cohorts
       set active = false, updated_at = now()
     where order_id = v_order and cohort = p_cohort and role = 'buyer' and active
    returning email
  )
  select coalesce(array_agg(email), '{}'::text[]), count(*)
    into v_buyers, v_count
    from touched;

  if array_length(v_buyers, 1) is not null then
    with seats as (
      update public.member_cohorts
         set active = false, updated_at = now()
       where cohort = p_cohort
         and role = 'second_seat'
         and active
         and buyer_email = any(v_buyers)
      returning 1 as hit
    )
    select count(*) into v_seats from seats;
  end if;

  return jsonb_build_object('ok', true, 'buyers', v_count, 'second_seats', v_seats);
exception
  when others then
    raise warning 'portal_cohort_deactivate_by_order failed: % (%)', sqlerrm, sqlstate;
    return jsonb_build_object('ok', false, 'error', 'write failed');
end;
$fn$;


-- ---- 12. portal_session_read_v2 --------------------------------------
--
-- portal_payload's logic, with four differences:
--   * an active member_cohorts row for p_cohort is required;
--   * with p_gate_enabled and no onboarding_completed_at it returns
--     {"ok": true, "needs_onboarding": true} and NO content at all;
--   * weeks are filtered on coalesce(w.cohort, 1) = p_cohort;
--   * items are filtered on tracks is null or the member's track.
--
-- portal_payload itself is untouched, so /portal-session and the live
-- Cohort 1 portal keep the exact payload they have today.
--
-- Sessions: portal_sessions has no cohort of its own, so a session is
-- matched through its week. A session with a null week_id therefore
-- belongs to Cohort 1 only. See the PROPOSAL file: portal_sessions
-- probably wants its own cohort column in Phase 2.
create or replace function public.portal_session_read_v2(
  p_token        text,
  p_cohort       integer,
  p_gate_enabled boolean
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public
as $fn$
declare
  v_member   public.portal_members%rowtype;
  v_email    text;
  v_mc       public.member_cohorts%rowtype;
  v_track    text;
  v_weeks    jsonb;
  v_sessions jsonb;
begin
  v_member := public.portal_onboarding_member(p_token);
  if v_member.id is null then
    return jsonb_build_object('ok', false);
  end if;
  v_email := btrim(lower(coalesce(v_member.email, '')));

  select mc.* into v_mc
    from public.member_cohorts mc
   where mc.email = v_email and mc.cohort = p_cohort and mc.active
   limit 1;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'not_in_cohort');
  end if;

  if coalesce(p_gate_enabled, false) and v_mc.onboarding_completed_at is null then
    return jsonb_build_object(
      'ok', true,
      'needs_onboarding', true,
      'member', jsonb_build_object(
        'first_name', nullif(split_part(btrim(coalesce(v_member.full_name, '')), ' ', 1), ''),
        'role',       v_member.role
      )
    );
  end if;

  v_track := v_mc.track;

  update public.portal_members set last_seen_at = now() where id = v_member.id;

  select coalesce(
           jsonb_agg(
             jsonb_build_object(
               'id',         w.id,
               'title',      w.title,
               'summary',    w.summary,
               'release_at', w.release_at,
               'unlocked',   (w.release_at <= now()),
               'items',
                 case when w.release_at <= now() then
                   coalesce(
                     (select jsonb_agg(
                               jsonb_build_object(
                                 'id',    i.id,
                                 'kind',  i.kind,
                                 'title', i.title,
                                 'body',  i.body,
                                 'url',   i.url,
                                 'sort',  i.sort
                               )
                               order by i.sort, i.id
                             )
                        from public.portal_items i
                       where i.week_id = w.id
                         and i.published
                         and (i.tracks is null or v_track = any(i.tracks))),
                     '[]'::jsonb)
                 else
                   '[]'::jsonb
                 end
             )
             order by w.id
           ),
           '[]'::jsonb)
    into v_weeks
    from public.portal_weeks w
   where coalesce(w.cohort, 1) = p_cohort;

  select coalesce(
           jsonb_agg(
             jsonb_build_object(
               'title',         s.title,
               'starts_at',     s.starts_at,
               'join_url',      s.join_url,
               'recording_url', s.recording_url,
               'addevent_url',  s.addevent_url,
               'week_id',       s.week_id
             )
             order by s.starts_at, s.id
           ),
           '[]'::jsonb)
    into v_sessions
    from public.portal_sessions s
   where exists (select 1 from public.portal_weeks w
                  where w.id = s.week_id
                    and coalesce(w.cohort, 1) = p_cohort)
      or (s.week_id is null and p_cohort = 1);

  return jsonb_build_object(
    'ok', true,
    'needs_onboarding', false,
    'cohort', p_cohort,
    'track', v_track,
    'member', jsonb_build_object(
      'first_name', nullif(split_part(btrim(coalesce(v_member.full_name, '')), ' ', 1), ''),
      'role',       v_member.role
    ),
    'weeks',    v_weeks,
    'sessions', v_sessions
  );
exception
  when others then
    raise warning 'portal_session_read_v2 failed: % (%)', sqlerrm, sqlstate;
    return jsonb_build_object('ok', false);
end;
$fn$;


-- ---- 13. Privileges --------------------------------------------------
-- Worker-only, exactly like portal_login and portal_get_by_token: the
-- browser cannot reach any of these directly.
revoke all on function public.portal_onboarding_member(text) from public;
revoke all on function public.portal_cohort_upsert_member(text, integer, text, text, text, boolean) from public;
revoke all on function public.portal_onboarding_save_step(text, integer, integer, integer, jsonb, jsonb) from public;
revoke all on function public.portal_onboarding_status(text, integer) from public;
revoke all on function public.portal_onboarding_add_plus_one(text, integer, text, text) from public;
revoke all on function public.portal_onboarding_whatsapp_click(text, integer) from public;
revoke all on function public.portal_cohort_deactivate_by_order(text, integer) from public;
revoke all on function public.portal_session_read_v2(text, integer, boolean) from public;

do $$
declare
  fn text;
begin
  for fn in select unnest(array[
    'public.portal_onboarding_member(text)',
    'public.portal_cohort_upsert_member(text, integer, text, text, text, boolean)',
    'public.portal_onboarding_save_step(text, integer, integer, integer, jsonb, jsonb)',
    'public.portal_onboarding_status(text, integer)',
    'public.portal_onboarding_add_plus_one(text, integer, text, text)',
    'public.portal_onboarding_whatsapp_click(text, integer)',
    'public.portal_cohort_deactivate_by_order(text, integer)',
    'public.portal_session_read_v2(text, integer, boolean)'
  ])
  loop
    if exists (select 1 from pg_roles where rolname = 'anon') then
      execute format('revoke all on function %s from anon', fn);
    end if;
    if exists (select 1 from pg_roles where rolname = 'authenticated') then
      execute format('revoke all on function %s from authenticated', fn);
    end if;
    if exists (select 1 from pg_roles where rolname = 'service_role') then
      execute format('grant execute on function %s to service_role', fn);
    end if;
  end loop;
end;
$$;

commit;
