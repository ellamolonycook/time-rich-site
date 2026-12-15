-- =====================================================================
-- Super Connector Club: Warm and Cold count leads, not every row.
--
-- The #sc-leads post said how many of an upload were Warm and how many
-- Cold, counted over EVERY row in it. A connections file is mostly
-- Network -- the whole point of the sorting prompt -- so a 600-row upload
-- with four leads in it announced hundreds of warm contacts. Five rows
-- with three leads should say Warm 2, Cold 1.
--
-- WHY THIS IS ITS OWN FILE. 20261215090000_super_connector_club.sql has
-- already been applied to the live database, and an applied migration is
-- history, so the change lives here.
--
-- THE FUNCTION BELOW IS THE 20261215090000 VERSION, COPIED VERBATIM, with
-- the one counting line wrapped in `if v_lead then`. Nothing else moves:
-- `saved`, `leads`, `network`, `skipped` and `duplicates` are counted
-- exactly as they were, the rows written are the same rows, and the
-- duplicate rule and its silence about who are untouched.
--
-- Nothing stored changes, so there is nothing to backfill: this is only
-- what two numbers in a Slack message mean.
--
-- Safe to run more than once.
-- =====================================================================

begin;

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
  v_saved   int := 0;
  v_skipped int := 0;
  v_leads   int := 0;
  v_warm_n  int := 0;
  v_cold_n  int := 0;
  v_dupes   int := 0;
  v_is_dupe boolean;
  v_lead_at timestamptz;
  v_max     constant int := 20000;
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
      is_lead, is_duplicate, lead_at
    )
    values (
      v_upload, v_member.id, v_url,
      left(nullif(btrim(coalesce(v_row ->> 'first_name', '')), ''), 200),
      left(nullif(btrim(coalesce(v_row ->> 'last_name', '')), ''), 200),
      left(nullif(btrim(coalesce(v_row ->> 'company', '')), ''), 300),
      left(nullif(btrim(coalesce(v_row ->> 'position', '')), ''), 300),
      left(nullif(btrim(coalesce(v_row ->> 'connected_on', '')), ''), 60),
      left(nullif(btrim(coalesce(v_row ->> 'area', '')), ''), 120),
      left(nullif(btrim(coalesce(v_row ->> 'tier', '')), ''), 120),
      v_warm,
      left(nullif(btrim(coalesce(v_row ->> 'who_reaches', '')), ''), 200),
      left(nullif(btrim(coalesce(v_row ->> 'reason', '')), ''), 2000),
      v_lead, v_is_dupe,
      case when v_lead then now() else null end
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
           updated_at   = now();

    v_saved := v_saved + 1;
    if v_lead then v_leads := v_leads + 1; end if;
    if v_is_dupe then v_dupes := v_dupes + 1; end if;
    -- Warm and Cold count LEADS, not every row. A connections file is
    -- mostly Network, so counting all of it made the Slack post read as
    -- hundreds of warm contacts when three people were being put forward.
    if v_lead then
      if v_warm = 'warm' then v_warm_n := v_warm_n + 1; else v_cold_n := v_cold_n + 1; end if;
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
    'connector_name', nullif(btrim(coalesce(v_member.full_name, '')), '')
  );
end;
$fn$;

comment on function public.portal_sc_save_rows(text, text, text, text, jsonb) is
  'Saves one upload for the signed-in Super Connector. Returns counts only: the '
  'duplicate count never says who shared the person first, and warm/cold count '
  'the LEADS in the upload rather than every row in it.';

commit;
