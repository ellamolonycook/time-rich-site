-- =====================================================================
-- Super Connector Club, round 2: the commission paths, the intro status
-- a connector can set themselves, and the Notion board.
--
-- The paths come from the signed Superconnector agreement. There are five
-- and the labels are the agreement's own:
--
--   team_5          5% We do the outreach
--   connector_10    10% You bring the deal
--   accelerator_20  20% Founder into the accelerator
--   community_20    20% Founder community
--   none            No path yet
--
-- "none" is not a refusal. Expert speaker and Other are not covered by the
-- agreement at all, so their rows come in on no path and Ella decides.
--
-- EVERYTHING HERE IS ADDITIVE. portal_payload is not touched. The two new
-- columns both have defaults, so every row that already exists stays
-- valid, and the backfill below gives them the path the rule would have
-- given them.
--
-- Three migrations before this one already shipped and have been applied,
-- so none of them is edited: 20261215090000 (the Deal Hub),
-- 20261215140000 (the agreement link) and 20261215160000 (warm and cold
-- count leads only). This file carries their function bodies forward
-- where it has to replace one.
--
-- Safe to run more than once: every table change is "if not exists",
-- every function is "create or replace", and the one-time backfill is
-- guarded by a row in portal_settings so a second run cannot undo a path
-- somebody has since changed by hand.
-- =====================================================================

begin;

-- ---------------------------------------------------------------------
-- 1. The two new columns.
--
--    commission_path is which of the agreement's five paths a row is on.
--    notion_page_id is the page the Worker made for it on the lead board,
--    so the next change updates that page rather than making a second.
-- ---------------------------------------------------------------------
alter table public.portal_sc_rows
  add column if not exists commission_path text not null default 'none';

alter table public.portal_sc_rows
  add column if not exists notion_page_id text;

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'portal_sc_rows_commission_path_check'
       and conrelid = 'public.portal_sc_rows'::regclass
  ) then
    alter table public.portal_sc_rows
      add constraint portal_sc_rows_commission_path_check
      check (commission_path in ('team_5', 'connector_10', 'accelerator_20',
                                 'community_20', 'none'));
  end if;
end
$$;

comment on column public.portal_sc_rows.commission_path is
  'Which path in the signed agreement this row earns on: team_5 (5%, we do the '
  'outreach), connector_10 (10%, the connector brings the deal), accelerator_20 '
  '(20%, a founder into the accelerator), community_20 (20%, a founder '
  'community), or none (Expert speaker and Other, which the agreement does not '
  'cover, so Ella decides).';

comment on column public.portal_sc_rows.notion_page_id is
  'The page on the Notion lead board for this row. Set by the Worker after it '
  'creates one; null until then, and for Network rows, which are never synced.';


-- ---------------------------------------------------------------------
-- 2. The default path.
--
--    THE ONE PLACE THIS RULE LIVES. The browser pre-fills the Add one
--    person form from the same rule, but what is stored is always what
--    this function says, so the two cannot disagree about a saved row.
--
--    Founder community -> community_20
--    Founder           -> accelerator_20
--    Brand             -> connector_10 when the connector is making the
--                         intro themselves (warm, or "Who reaches out"
--                         says so), otherwise team_5
--    anything else      -> none
-- ---------------------------------------------------------------------
create or replace function public.portal_sc_default_path(
  p_area        text,
  p_warmth      text,
  p_who_reaches text
)
returns text
language sql
immutable
set search_path = pg_catalog, public
as $fn$
  select case
           when lower(btrim(coalesce(p_area, ''))) = 'founder community' then 'community_20'
           when lower(btrim(coalesce(p_area, ''))) = 'founder'           then 'accelerator_20'
           when lower(btrim(coalesce(p_area, ''))) = 'brand' then
             case
               when lower(btrim(coalesce(p_warmth, ''))) like 'warm%' then 'connector_10'
               -- "I'll make the intro" is what the sorting prompt writes
               -- for a warm contact; the apostrophe may be either kind.
               when lower(coalesce(p_who_reaches, '')) like '%make the intro%' then 'connector_10'
               else 'team_5'
             end
           else 'none'
         end;
$fn$;

comment on function public.portal_sc_default_path(text, text, text) is
  'The path a row starts on, from the signed agreement. Expert speaker, Other '
  'and a blank area all start on none, which the agreement does not cover.';


-- ---------------------------------------------------------------------
-- 3. Reading a path somebody typed.
--
--    A connector's spreadsheet may carry a "Commission path" column with
--    the agreement's wording in it, or a percentage, or one of our own
--    keys. All of those are accepted; anything else is null, and the
--    caller falls back to the default rule.
-- ---------------------------------------------------------------------
create or replace function public.portal_sc_normalize_path(p_value text)
returns text
language plpgsql
immutable
set search_path = pg_catalog, public
as $fn$
declare
  v text := lower(btrim(coalesce(p_value, '')));
begin
  if v = '' then
    return null;
  end if;

  -- Our own keys, first, so a round trip through a CSV export is lossless.
  if v in ('team_5', 'connector_10', 'accelerator_20', 'community_20', 'none') then
    return v;
  end if;

  if v like '%no path%' or v = 'n/a' or v = '-' then
    return 'none';
  end if;
  -- Community before accelerator: "20% founder community" contains neither
  -- the word accelerator nor the word brand, but both are 20%.
  if v like '%communit%' then
    return 'community_20';
  end if;
  if v like '%accelerator%' then
    return 'accelerator_20';
  end if;
  if v like '%we do the outreach%' or v like '%our team%' or v like '5%%' or v = '5' then
    return 'team_5';
  end if;
  if v like '%bring%the deal%' or v like '%you bring%' or v like '10%%' or v = '10' then
    return 'connector_10';
  end if;
  if v like '20%%' or v = '20' then
    -- 20% with nothing to say which of the two it is: the area decides, so
    -- leave it to the default rule.
    return null;
  end if;

  return null;
end;
$fn$;

comment on function public.portal_sc_normalize_path(text) is
  'One of the five path keys from whatever a spreadsheet wrote, or null when it '
  'cannot be read, in which case the default rule applies.';


-- ---------------------------------------------------------------------
-- 4. The one-time backfill.
--
--    Every row that already exists came in before there were paths, so it
--    is sitting on the column default. This gives it the path the rule
--    would have given it.
--
--    GUARDED, because a second run must not undo a path somebody has
--    changed by hand since. The flag goes in portal_settings, which is
--    already service_role only.
-- ---------------------------------------------------------------------
do $$
begin
  if not exists (select 1 from public.portal_settings where key = 'sc_paths_backfilled') then
    update public.portal_sc_rows
       set commission_path = public.portal_sc_default_path(area, warmth, who_reaches)
     where commission_path = 'none';

    insert into public.portal_settings (key, value)
    values ('sc_paths_backfilled', to_jsonb(now()::text))
    on conflict (key) do nothing;
  end if;
end
$$;


-- ---------------------------------------------------------------------
-- 5. portal_sc_save_rows, now setting the path.
--
--    CARRIED FORWARD FROM 20261215160000_super_connector_slack_lead_counts
--    .sql, which is the newest definition, with three things added: the
--    path is set from the file's own column or from the default rule, the
--    answer carries the leads it wrote so the Worker can put them on the
--    Notion board, and the counts the Slack post needs are broken down by
--    type and by path.
--
--    Everything else is unchanged: the duplicate rule and its silence
--    about who, the re-upload-is-an-update rule, the created_at that
--    keeps the credit, and warm/cold counting leads only.
-- ---------------------------------------------------------------------
create or replace function public.portal_sc_save_rows(
  p_token    text,
  p_linkedin text,
  p_source   text,
  p_filename text,
  p_rows     jsonb
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public
as $fn$
declare
  v_member  public.portal_members%rowtype;
  v_upload  uuid;
  v_row     jsonb;
  v_url     text;
  v_lead    boolean;
  v_warm    text;
  v_area    text;
  v_who     text;
  v_path    text;
  v_id      bigint;
  v_saved   int := 0;
  v_skipped int := 0;
  v_leads   int := 0;
  v_warm_n  int := 0;
  v_cold_n  int := 0;
  v_dupes   int := 0;
  v_intros  int := 0;
  v_is_dupe boolean;
  v_lead_at timestamptz;
  v_made    boolean;
  v_ids     bigint[] := '{}';
  v_max     constant int := 20000;
  -- How many of an upload's leads are handed back for the Notion board.
  -- Notion takes three requests a second, so a file with hundreds of leads
  -- in it would hold the Worker open for minutes. The rest are on the
  -- board the next time that row is touched.
  v_notion_cap constant int := 50;
begin
  v_member := public.portal_sc_member(p_token);

  if p_source is null or p_source not in ('file', 'single') then
    raise exception 'portal_sc_save_rows: bad source' using errcode = '22023';
  end if;
  if jsonb_typeof(coalesce(p_rows, 'null'::jsonb)) <> 'array' then
    raise exception 'portal_sc_save_rows: rows must be an array' using errcode = '22023';
  end if;
  if jsonb_array_length(p_rows) = 0 then
    raise exception 'portal_sc_save_rows: no rows' using errcode = '22023';
  end if;
  if jsonb_array_length(p_rows) > v_max then
    raise exception 'portal_sc_save_rows: too many rows' using errcode = '22023';
  end if;

  insert into public.portal_sc_uploads (member_id, source, filename, linkedin)
  values (v_member.id, p_source, left(nullif(btrim(coalesce(p_filename, '')), ''), 300),
          public.portal_sc_normalize_linkedin(p_linkedin))
  returning id into v_upload;

  for v_row in select * from jsonb_array_elements(p_rows)
  loop
    v_url := public.portal_sc_normalize_linkedin(v_row ->> 'linkedin_url');
    if v_url is null then
      v_skipped := v_skipped + 1;
      continue;
    end if;

    -- A row is a Lead only when "Submit as lead" says yes, or when it was
    -- added one at a time. Everything else is Network, admins only.
    v_lead := (p_source = 'single')
              or lower(btrim(coalesce(v_row ->> 'is_lead', ''))) in ('yes', 'y', 'true', 't', '1');
    v_warm := case when lower(btrim(coalesce(v_row ->> 'warmth', ''))) like 'warm%'
                   then 'warm' else 'cold' end;
    v_area := left(nullif(btrim(coalesce(v_row ->> 'area', '')), ''), 120);
    v_who  := left(nullif(btrim(coalesce(v_row ->> 'who_reaches', '')), ''), 200);

    -- The file's own column if it has one we can read, the rule if not.
    v_path := coalesce(public.portal_sc_normalize_path(v_row ->> 'commission_path'),
                       public.portal_sc_default_path(v_area, v_warm, v_who));

    -- "I've already made the intro" on the single-add form.
    v_made := lower(btrim(coalesce(v_row ->> 'intro_made', ''))) in ('yes', 'y', 'true', 't', '1');

    -- Did another connector claim this person as a lead first? Checked
    -- before the write, so a row can never be its own duplicate.
    v_is_dupe := false;
    if v_lead then
      select min(r.lead_at) into v_lead_at
        from public.portal_sc_rows r
       where r.linkedin_url = v_url
         and r.is_lead
         and r.member_id <> v_member.id;
      v_is_dupe := v_lead_at is not null;
    end if;

    insert into public.portal_sc_rows as r (
      upload_id, member_id, linkedin_url,
      first_name, last_name, company, position, connected_on,
      area, tier, warmth, who_reaches, reason,
      is_lead, is_duplicate, lead_at, commission_path, status
    )
    values (
      v_upload, v_member.id, v_url,
      left(nullif(btrim(coalesce(v_row ->> 'first_name', '')), ''), 200),
      left(nullif(btrim(coalesce(v_row ->> 'last_name', '')), ''), 200),
      left(nullif(btrim(coalesce(v_row ->> 'company', '')), ''), 300),
      left(nullif(btrim(coalesce(v_row ->> 'position', '')), ''), 300),
      left(nullif(btrim(coalesce(v_row ->> 'connected_on', '')), ''), 60),
      v_area,
      left(nullif(btrim(coalesce(v_row ->> 'tier', '')), ''), 120),
      v_warm,
      v_who,
      left(nullif(btrim(coalesce(v_row ->> 'reason', '')), ''), 2000),
      v_lead, v_is_dupe,
      case when v_lead then now() else null end,
      v_path,
      case when v_lead and v_made then 'intro_made' else 'submitted' end
    )
    on conflict (member_id, linkedin_url) do update
       set upload_id    = excluded.upload_id,
           first_name   = coalesce(excluded.first_name, r.first_name),
           last_name    = coalesce(excluded.last_name, r.last_name),
           company      = coalesce(excluded.company, r.company),
           position     = coalesce(excluded.position, r.position),
           connected_on = coalesce(excluded.connected_on, r.connected_on),
           area         = coalesce(excluded.area, r.area),
           tier         = coalesce(excluded.tier, r.tier),
           warmth       = excluded.warmth,
           who_reaches  = coalesce(excluded.who_reaches, r.who_reaches),
           reason       = coalesce(excluded.reason, r.reason),
           -- Network never un-leads a row that is already a lead.
           is_lead      = r.is_lead or excluded.is_lead,
           is_duplicate = case when r.lead_at is not null then r.is_duplicate
                               else excluded.is_duplicate end,
           -- The first claim keeps the credit, so created_at and lead_at
           -- are never moved forward by a re-upload.
           lead_at      = coalesce(r.lead_at, excluded.lead_at),
           -- A re-upload may correct the path, but it never drags a row
           -- back to "no path yet" once one has been chosen.
           commission_path = case when excluded.commission_path = 'none'
                                  then r.commission_path
                                  else excluded.commission_path end,
           -- And it never overrides a status, from either side.
           status       = case when r.status = 'submitted' and excluded.status = 'intro_made'
                               then excluded.status else r.status end,
           updated_at   = now()
    returning r.id into v_id;

    v_saved := v_saved + 1;
    if v_lead then
      v_leads := v_leads + 1;
      if array_length(v_ids, 1) is null or array_length(v_ids, 1) < v_notion_cap then
        v_ids := v_ids || v_id;
      end if;
    end if;
    if v_is_dupe then v_dupes := v_dupes + 1; end if;
    -- Warm and Cold count LEADS, not every row.
    if v_lead then
      if v_warm = 'warm' then v_warm_n := v_warm_n + 1; else v_cold_n := v_cold_n + 1; end if;
      if v_made then v_intros := v_intros + 1; end if;
    end if;
  end loop;

  update public.portal_sc_uploads set row_count = v_saved where id = v_upload;

  -- A file of nothing but unusable URLs leaves no upload behind.
  if v_saved = 0 then
    delete from public.portal_sc_uploads where id = v_upload;
    return jsonb_build_object('ok', false, 'error', 'no_valid_rows', 'skipped', v_skipped);
  end if;

  return jsonb_build_object(
    'ok', true,
    'upload_id', v_upload,
    'saved', v_saved,
    'skipped', v_skipped,
    'leads', v_leads,
    'network', v_saved - v_leads,
    'warm', v_warm_n,
    'cold', v_cold_n,
    'duplicates', v_dupes,
    'intros_made', v_intros,
    'connector_name', nullif(btrim(coalesce(v_member.full_name, '')), ''),
    'connector_email', v_member.email,
    -- The leads in this upload, broken down the way the Slack post reads
    -- them. Counted here rather than in the Worker so there is one answer.
    'by_type', (
      select coalesce(jsonb_object_agg(t.area, t.n), '{}'::jsonb)
        from (select coalesce(nullif(btrim(coalesce(area, '')), ''), 'Other') as area,
                     count(*) as n
                from public.portal_sc_rows
               where id = any(v_ids)
               group by 1) t
    ),
    'by_path', (
      select coalesce(jsonb_object_agg(t.commission_path, t.n), '{}'::jsonb)
        from (select commission_path, count(*) as n
                from public.portal_sc_rows
               where id = any(v_ids)
               group by 1) t
    ),
    -- Everything the Notion board needs, for the leads in this upload.
    'notion', public.portal_sc_notion_payload(v_ids)
  );
end;
$fn$;

comment on function public.portal_sc_save_rows(text, text, text, text, jsonb) is
  'Saves one upload for the signed-in Super Connector. Returns counts only for '
  'the Slack post -- the duplicate count never says who shared the person first '
  'and warm/cold count the leads -- plus the leads themselves, for the Notion '
  'board, capped so a huge file cannot hold the Worker open.';


-- ---------------------------------------------------------------------
-- 6. What the Notion board needs for a set of rows.
--
--    One shape, used by every path into the board: an upload, a single
--    add, a path change and a status change. LEADS ONLY -- a Network row
--    is never on the board, so it is filtered here rather than in four
--    places in the Worker.
--
--    No email address and no phone number for the LEAD. The connector's
--    own email is in here because the board is Ella's and she needs to
--    know whose lead it is.
-- ---------------------------------------------------------------------
create or replace function public.portal_sc_notion_payload(p_ids bigint[])
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, public
as $fn$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', r.id,
           'page_id', r.notion_page_id,
           'first_name', r.first_name,
           'last_name', r.last_name,
           'linkedin_url', r.linkedin_url,
           'company', r.company,
           'position', r.position,
           'area', r.area,
           'tier', r.tier,
           'commission_path', r.commission_path,
           'warmth', r.warmth,
           'status', r.status,
           'reason', r.reason,
           'is_duplicate', r.is_duplicate,
           'created_at', r.created_at,
           'connector', coalesce(nullif(btrim(coalesce(m.full_name, '')), ''), m.email),
           'connector_email', m.email
         ) order by r.id), '[]'::jsonb)
    from public.portal_sc_rows r
    join public.portal_members m on m.id = r.member_id
   where r.id = any(coalesce(p_ids, '{}'::bigint[]))
     and r.is_lead;
$fn$;

comment on function public.portal_sc_notion_payload(bigint[]) is
  'Everything the Notion lead board needs for these rows. Leads only, and never '
  'the lead''s own email or phone, which are not stored at all.';


-- ---------------------------------------------------------------------
-- 7. What a connector may change on their own lead.
--
--    Two things, and only on a row that is theirs:
--      the commission path, and
--      the intro status, which for them is one of
--        submitted ("Not yet"), intro_made, call_booked.
--
--    A row an admin has moved on -- accepted, already talking, passed or
--    signed -- is out of their hands, and saying so plainly is the point:
--    the error comes back with a message the page shows.
-- ---------------------------------------------------------------------
create or replace function public.portal_sc_connector_update(
  p_token   text,
  p_row_id  bigint,
  p_status  text default null,
  p_path    text default null
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public
as $fn$
declare
  v_member public.portal_members%rowtype;
  v_row    public.portal_sc_rows%rowtype;
begin
  v_member := public.portal_sc_member(p_token);

  if p_status is null and p_path is null then
    raise exception 'portal_sc_connector_update: nothing to change' using errcode = '22023';
  end if;
  if p_status is not null and p_status not in ('submitted', 'intro_made', 'call_booked') then
    raise exception 'portal_sc_connector_update: a connector can only set Not yet, Intro made or Call booked'
      using errcode = '22023';
  end if;
  if p_path is not null and p_path not in ('team_5', 'connector_10', 'accelerator_20',
                                           'community_20', 'none') then
    raise exception 'portal_sc_connector_update: unknown commission path' using errcode = '22023';
  end if;

  select * into v_row
    from public.portal_sc_rows
   where id = p_row_id
     and member_id = v_member.id;

  -- Somebody else's row, or no such row: the same answer either way, so
  -- this cannot be used to find out what another connector has shared.
  if not found then
    return jsonb_build_object('ok', false, 'error', 'not_found',
      'message', 'That lead is not one of yours.');
  end if;

  if v_row.status in ('accepted', 'already_talking', 'passed', 'signed') then
    return jsonb_build_object('ok', false, 'error', 'locked',
      'message', 'Ella and Ash have already moved this lead on, so it cannot be changed here.');
  end if;

  update public.portal_sc_rows
     set status          = coalesce(p_status, status),
         commission_path = coalesce(p_path, commission_path),
         updated_at      = now()
   where id = p_row_id;

  return jsonb_build_object(
    'ok', true,
    'id', p_row_id,
    'notion', public.portal_sc_notion_payload(array[p_row_id])
  );
end;
$fn$;

comment on function public.portal_sc_connector_update(text, bigint, text, text) is
  'A connector changes the path or the intro status on their OWN lead. Refuses a '
  'row an admin has accepted, parked, passed or signed, with a message to show.';


-- ---------------------------------------------------------------------
-- 8. What an admin may change: the status, the path, or both.
--
--    portal_sc_set_status from 20261215090000 is left exactly as it is, so
--    a Worker that has not been redeployed keeps working.
-- ---------------------------------------------------------------------
create or replace function public.portal_sc_admin_update(
  p_token   text,
  p_row_id  bigint,
  p_status  text default null,
  p_path    text default null
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public
as $fn$
declare
  v_member public.portal_members%rowtype;
  v_done   int;
begin
  v_member := public.portal_sc_member(p_token);
  if not public.portal_admin_allowed(v_member.email) then
    raise exception 'portal_sc_admin_update: admins only' using errcode = '42501';
  end if;

  if p_status is null and p_path is null then
    raise exception 'portal_sc_admin_update: nothing to change' using errcode = '22023';
  end if;
  if p_status is not null and p_status not in ('submitted', 'accepted', 'already_talking',
                                               'passed', 'intro_made', 'call_booked', 'signed') then
    raise exception 'portal_sc_admin_update: unknown status' using errcode = '22023';
  end if;
  if p_path is not null and p_path not in ('team_5', 'connector_10', 'accelerator_20',
                                           'community_20', 'none') then
    raise exception 'portal_sc_admin_update: unknown commission path' using errcode = '22023';
  end if;

  update public.portal_sc_rows
     set status          = coalesce(p_status, status),
         commission_path = coalesce(p_path, commission_path),
         updated_at      = now()
   where id = p_row_id;
  get diagnostics v_done = row_count;

  if v_done = 0 then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;

  return jsonb_build_object(
    'ok', true,
    'id', p_row_id,
    'notion', public.portal_sc_notion_payload(array[p_row_id])
  );
end;
$fn$;

comment on function public.portal_sc_admin_update(text, bigint, text, text) is
  'Admins only. Sets the status, the commission path, or both, on any row.';


-- ---------------------------------------------------------------------
-- 9. Remembering the Notion page.
--
--    Called by the Worker once it has made a page, so the next change
--    updates that page rather than making a second one.
-- ---------------------------------------------------------------------
create or replace function public.portal_sc_set_notion_page(p_row_id bigint, p_page_id text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public
as $fn$
begin
  update public.portal_sc_rows
     set notion_page_id = nullif(btrim(coalesce(p_page_id, '')), '')
   where id = p_row_id;
  return jsonb_build_object('ok', true);
end;
$fn$;

comment on function public.portal_sc_set_notion_page(bigint, text) is
  'Worker-only (service_role). Stores the Notion page a row was written to.';


-- ---------------------------------------------------------------------
-- 10. A connector's own rows, now with the type and the path.
--
--     CARRIED FORWARD FROM 20261215090000 with area, commission_path and
--     the four numbers the "My numbers" strip shows. Still their own rows
--     and nobody else's.
-- ---------------------------------------------------------------------
create or replace function public.portal_sc_my_rows(p_token text)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $fn$
declare
  v_member public.portal_members%rowtype;
  v_rows   jsonb;
  v_ups    jsonb;
begin
  v_member := public.portal_sc_member(p_token);

  select coalesce(jsonb_agg(to_jsonb(x) order by x.created_at desc), '[]'::jsonb)
    into v_rows
    from (
      select r.id,
             r.upload_id,
             r.linkedin_url,
             r.first_name,
             r.last_name,
             r.company,
             r.position,
             r.area,
             r.warmth,
             r.commission_path,
             r.is_lead,
             r.is_duplicate,
             r.status,
             r.created_at
        from public.portal_sc_rows r
       where r.member_id = v_member.id
       order by r.created_at desc
       limit 2000
    ) x;

  select coalesce(jsonb_agg(jsonb_build_object(
           'id', u.id,
           'source', u.source,
           'filename', u.filename,
           'row_count', u.row_count,
           'created_at', u.created_at
         ) order by u.created_at desc), '[]'::jsonb)
    into v_ups
    from public.portal_sc_uploads u
   where u.member_id = v_member.id;

  return jsonb_build_object('ok', true, 'rows', v_rows, 'uploads', v_ups);
end;
$fn$;

comment on function public.portal_sc_my_rows(text) is
  'The signed-in connector''s own rows and uploads, with the type and the '
  'commission path. Never another connector''s.';


-- ---------------------------------------------------------------------
-- 11. The admin table, now with a commission path filter.
--
--     CARRIED FORWARD FROM 20261215090000 with p_path added and
--     commission_path in the select. The old seven-argument version is
--     dropped rather than left beside this one: two overloads reachable
--     by name is how an ambiguous call happens.
-- ---------------------------------------------------------------------
drop function if exists public.portal_sc_admin_rows(text, text, text, text, text, boolean, integer);

create or replace function public.portal_sc_admin_rows(
  p_token      text,
  p_kind       text    default null,   -- 'lead' | 'network'
  p_connector  text    default null,   -- a member id, as text
  p_warmth     text    default null,   -- 'warm' | 'cold'
  p_status     text    default null,
  p_duplicates boolean default null,
  p_limit      integer default 1000,
  p_path       text    default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $fn$
declare
  v_member public.portal_members%rowtype;
  v_rows   jsonb;
  v_people jsonb;
  v_limit  int := least(greatest(coalesce(p_limit, 1000), 1), 5000);
begin
  v_member := public.portal_sc_member(p_token);
  if not public.portal_admin_allowed(v_member.email) then
    raise exception 'portal_sc_admin_rows: admins only' using errcode = '42501';
  end if;

  select coalesce(jsonb_agg(to_jsonb(x) order by x.created_at desc), '[]'::jsonb)
    into v_rows
    from (
      select r.id,
             r.upload_id,
             r.member_id,
             coalesce(nullif(btrim(coalesce(m.full_name, '')), ''), m.email) as connector,
             r.linkedin_url,
             r.first_name,
             r.last_name,
             r.company,
             r.position,
             r.connected_on,
             r.area,
             r.tier,
             r.warmth,
             r.who_reaches,
             r.reason,
             r.is_lead,
             r.is_duplicate,
             r.status,
             r.commission_path,
             r.created_at
        from public.portal_sc_rows r
        join public.portal_members m on m.id = r.member_id
       where (p_kind is null or (p_kind = 'lead') = r.is_lead)
         and (p_connector is null or r.member_id::text = p_connector)
         and (p_warmth is null or r.warmth = p_warmth)
         and (p_status is null or r.status = p_status)
         and (p_duplicates is null or r.is_duplicate = p_duplicates)
         and (p_path is null or r.commission_path = p_path)
       order by r.created_at desc
       limit v_limit
    ) x;

  -- The connector filter's options, so the page never invents a name.
  select coalesce(jsonb_agg(jsonb_build_object('id', t.member_id, 'name', t.connector)
                            order by t.connector), '[]'::jsonb)
    into v_people
    from (
      select distinct r.member_id,
             coalesce(nullif(btrim(coalesce(m.full_name, '')), ''), m.email) as connector
        from public.portal_sc_rows r
        join public.portal_members m on m.id = r.member_id
    ) t;

  return jsonb_build_object('ok', true, 'rows', v_rows, 'connectors', v_people);
end;
$fn$;

comment on function public.portal_sc_admin_rows(text, text, text, text, text, boolean, integer, text) is
  'Every Super Connector row for the admin dashboard, with the commission path. '
  'Raises 42501 for anyone else.';


-- ---------------------------------------------------------------------
-- 12. Deleting an upload, now saying what to archive.
--
--     CARRIED FORWARD FROM 20261215090000, returning the Notion pages the
--     rows it removed were on so the Worker can archive them. A connector
--     can still delete their own; an admin can delete any.
-- ---------------------------------------------------------------------
create or replace function public.portal_sc_delete_upload(p_token text, p_upload_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public
as $fn$
declare
  v_member public.portal_members%rowtype;
  v_admin  boolean;
  v_gone   int;
  v_pages  jsonb;
begin
  v_member := public.portal_sc_member(p_token);
  v_admin  := public.portal_admin_allowed(v_member.email);

  -- Read the pages before the rows go: the cascade takes them with it.
  select coalesce(jsonb_agg(r.notion_page_id), '[]'::jsonb)
    into v_pages
    from public.portal_sc_rows r
    join public.portal_sc_uploads u on u.id = r.upload_id
   where u.id = p_upload_id
     and r.notion_page_id is not null
     and (v_admin or u.member_id = v_member.id);

  delete from public.portal_sc_uploads u
   where u.id = p_upload_id
     and (v_admin or u.member_id = v_member.id);
  get diagnostics v_gone = row_count;

  if v_gone = 0 then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  return jsonb_build_object('ok', true, 'deleted', v_gone, 'notion_pages', v_pages);
end;
$fn$;

comment on function public.portal_sc_delete_upload(text, uuid) is
  'Deletes one upload and its rows, and says which Notion pages to archive. Own '
  'upload for a connector, any for an admin.';


-- ---------------------------------------------------------------------
-- 13. Grants. Same shape as every other portal function: nothing for the
--     browser-facing roles, execute for service_role.
-- ---------------------------------------------------------------------
do $do$
declare
  v_fn text;
  v_fns text[] := array[
    'public.portal_sc_default_path(text, text, text)',
    'public.portal_sc_normalize_path(text)',
    'public.portal_sc_notion_payload(bigint[])',
    'public.portal_sc_connector_update(text, bigint, text, text)',
    'public.portal_sc_admin_update(text, bigint, text, text)',
    'public.portal_sc_set_notion_page(bigint, text)',
    'public.portal_sc_save_rows(text, text, text, text, jsonb)',
    'public.portal_sc_my_rows(text)',
    'public.portal_sc_delete_upload(text, uuid)',
    'public.portal_sc_admin_rows(text, text, text, text, text, boolean, integer, text)'
  ];
begin
  foreach v_fn in array v_fns loop
    execute format('revoke all on function %s from public', v_fn);
    if exists (select 1 from pg_roles where rolname = 'anon') then
      execute format('revoke all on function %s from anon', v_fn);
    end if;
    if exists (select 1 from pg_roles where rolname = 'authenticated') then
      execute format('revoke all on function %s from authenticated', v_fn);
    end if;
    if exists (select 1 from pg_roles where rolname = 'service_role') then
      execute format('grant execute on function %s to service_role', v_fn);
    end if;
  end loop;
end
$do$;

commit;

-- ---------------------------------------------------------------------
-- The paths, for reference, and what the agreement calls them:
--
--   team_5          5% We do the outreach
--   connector_10    10% You bring the deal
--   accelerator_20  20% Founder into the accelerator
--   community_20    20% Founder community
--   none            No path yet
--
-- Moving one row by hand:
--
--   select public.portal_sc_admin_update(
--            '<an admin session token>', 123, 'accepted', 'connector_10');
--
-- The Notion board needs NOTION_SC_LEADS_DATABASE_ID set on the Worker and
-- the same NOTION_TOKEN integration connected to that database, or every
-- write 404s. With either unset the Deal Hub works exactly as before and
-- nothing is synced.
-- ---------------------------------------------------------------------
