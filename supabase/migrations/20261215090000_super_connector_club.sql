-- =====================================================================
-- Super Connector Club: the Deal Hub.
--
-- Super Connectors make warm intros to brands, founders and founder
-- communities and earn commission. They sign in to the portal with the
-- same email-only sign-in every other member uses, see a Deal Hub page,
-- upload their sorted LinkedIn connections, and Ella and Ash review
-- every lead in an admin table.
--
-- EVERYTHING HERE IS ADDITIVE. No existing table loses a column, no
-- existing function changes behaviour for a buyer, a second seat, team
-- or an ambassador. The one function that is replaced, portal_payload,
-- gains keys and takes nothing away.
--
-- THE SECURITY POINT, same as the ambassador allowlist. Sign-in is email
-- only, so "I am a Super Connector" can never be something a person
-- asserts: access comes from portal_super_connectors, which only the
-- team can write. Admin rights come from portal_admins, same idea.
--
-- Safe to run more than once.
-- =====================================================================

begin;

-- ---------------------------------------------------------------------
-- 1. 'super_connector' becomes a role.
--
--    A Super Connector who has NOT bought a seat gets this role. They
--    see Deal Hub and the Super Connector Prompts page and nothing else.
--    A Super Connector who IS a buyer keeps role 'buyer' and gains Deal
--    Hub on top, which is why access is read from the allowlist rather
--    than from the role.
--
--    The constraint is found by definition, the way the ambassador
--    migration does it, so an older copy under another name is replaced
--    rather than left behind.
-- ---------------------------------------------------------------------
do $$
declare
  v_name text;
begin
  select con.conname
    into v_name
    from pg_constraint con
    join pg_class rel on rel.oid = con.conrelid
    join pg_namespace nsp on nsp.oid = rel.relnamespace
   where nsp.nspname = 'public'
     and rel.relname = 'portal_members'
     and con.contype = 'c'
     and pg_get_constraintdef(con.oid) ilike '%role%'
   limit 1;

  if v_name is not null then
    execute format('alter table public.portal_members drop constraint %I', v_name);
  end if;
end
$$;

alter table public.portal_members
  add constraint portal_members_role_check
  check (role in ('buyer', 'second_seat', 'team', 'ambassador', 'super_connector'));

comment on column public.portal_members.role is
  'buyer | second_seat | team | ambassador | super_connector. An ambassador sees '
  'what a buyer sees. A super_connector sees ONLY the Deal Hub and the Super '
  'Connector Prompts page: no curriculum, sessions, replays, resources or prompt '
  'library. Someone who is both a buyer and a Super Connector stays a buyer here '
  'and is let into the Deal Hub by the allowlist below.';


-- ---------------------------------------------------------------------
-- 2. The two allowlists.
--
--    portal_super_connectors  - who may open the Deal Hub.
--    portal_admins            - who may review every lead.
--
--    Both are RLS-on with no policies and service_role only, the same
--    shape as portal_ambassador_allowlist.
-- ---------------------------------------------------------------------
create table if not exists public.portal_super_connectors (
  email     text        primary key,
  name      text,
  added_at  timestamptz not null default now()
);

create table if not exists public.portal_admins (
  email     text        primary key,
  name      text,
  added_at  timestamptz not null default now()
);

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'portal_super_connectors_email_normalized'
       and conrelid = 'public.portal_super_connectors'::regclass
  ) then
    alter table public.portal_super_connectors
      add constraint portal_super_connectors_email_normalized
      check (email = lower(btrim(email)) and email <> '');
  end if;

  if not exists (
    select 1 from pg_constraint
     where conname = 'portal_admins_email_normalized'
       and conrelid = 'public.portal_admins'::regclass
  ) then
    alter table public.portal_admins
      add constraint portal_admins_email_normalized
      check (email = lower(btrim(email)) and email <> '');
  end if;
end
$$;

alter table public.portal_super_connectors enable row level security;
alter table public.portal_admins           enable row level security;

comment on table public.portal_super_connectors is
  'Super Connectors the team has approved. RLS on with no policies: reachable '
  'only through the functions below, which are service_role only.';
comment on table public.portal_admins is
  'Who may review every Super Connector lead. Seeded with Ella, Ash and Gideon '
  'so the list can be changed without a deploy.';

-- Ella, Ash and Gideon. "do nothing" so a re-run never overwrites a name
-- or puts back an address the team has taken off the list.
insert into public.portal_admins (email, name)
values ('emc@timerich.ai',       'Ella Molony Cook'),
       ('ashtonereed@gmail.com', 'Ash'),
       ('emc@timerichclub.com',  'Ella Molony Cook')
on conflict (email) do nothing;


-- ---------------------------------------------------------------------
-- 3. Normalising a LinkedIn URL.
--
--    The same person has to match however the URL was copied, so every
--    stored URL is reduced to exactly one form:
--
--      https://www.linkedin.com/in/<slug>
--      https://www.linkedin.com/company/<slug>
--
--    Lowercased, no query, no hash, no trailing slash, nothing after the
--    slug (/in/jane/detail/recent-activity is still Jane), and any
--    country or mobile subdomain folded into www.
--
--    NULL means "this is not a LinkedIn profile or company URL", which
--    is what the Worker turns into the message the member sees.
--
--    Immutable, so it can carry a unique index.
-- ---------------------------------------------------------------------
create or replace function public.portal_sc_normalize_linkedin(p_url text)
returns text
language plpgsql
immutable
set search_path = pg_catalog, public
as $fn$
declare
  v_raw   text := lower(btrim(coalesce(p_url, '')));
  v_host  text;
  v_parts text[];
  v_kind  text;
  v_slug  text;
begin
  if v_raw = '' then
    return null;
  end if;

  -- Protocol off, then everything from the first ? or # on, then any
  -- trailing slashes. A pasted "@https://..." loses the @ too.
  v_raw := btrim(v_raw, '@ ');
  v_raw := regexp_replace(v_raw, '^[a-z][a-z0-9+.-]*://', '');
  v_raw := split_part(split_part(v_raw, '?', 1), '#', 1);
  v_raw := regexp_replace(v_raw, '/+$', '');

  if v_raw ~ '\s' then
    return null;
  end if;

  v_host := split_part(v_raw, '/', 1);
  -- www.linkedin.com, uk.linkedin.com, m.linkedin.com and bare
  -- linkedin.com are all the same site. Nothing else is.
  if v_host !~ '^([a-z0-9-]+\.)*linkedin\.com$' then
    return null;
  end if;

  v_parts := string_to_array(v_raw, '/');
  if coalesce(array_length(v_parts, 1), 0) < 3 then
    return null;
  end if;

  v_kind := v_parts[2];
  v_slug := v_parts[3];

  if v_kind not in ('in', 'company') then
    return null;
  end if;
  if v_slug is null or v_slug = '' or length(v_slug) > 200 then
    return null;
  end if;

  return 'https://www.linkedin.com/' || v_kind || '/' || v_slug;
end;
$fn$;

comment on function public.portal_sc_normalize_linkedin(text) is
  'One canonical form per LinkedIn person or company, so the same person always '
  'matches. Null when the input is not a LinkedIn /in/ or /company/ URL.';


-- ---------------------------------------------------------------------
-- 4. The Deal Hub tables.
--
--    One upload row per spreadsheet or single add, and one row per
--    connection. Both service_role only, like every other portal table.
--
--    NO EMAIL ADDRESSES AND NO PHONE NUMBERS. There is deliberately no
--    column for either: the connections file holds other people's
--    details, and the Worker drops those columns before this is called,
--    so there is nowhere for one to land even by accident.
-- ---------------------------------------------------------------------
create table if not exists public.portal_sc_uploads (
  id          uuid        primary key default gen_random_uuid(),
  member_id   uuid        not null references public.portal_members(id) on delete cascade,
  source      text        not null check (source in ('file', 'single')),
  filename    text,
  linkedin    text,
  row_count   integer     not null default 0,
  created_at  timestamptz not null default now()
);

create index if not exists portal_sc_uploads_member_idx
  on public.portal_sc_uploads (member_id, created_at desc);

create table if not exists public.portal_sc_rows (
  id             bigint      generated always as identity primary key,
  upload_id      uuid        not null references public.portal_sc_uploads(id) on delete cascade,
  member_id      uuid        not null references public.portal_members(id) on delete cascade,
  linkedin_url   text        not null,
  first_name     text,
  last_name      text,
  company        text,
  position       text,
  connected_on   text,
  area           text,
  tier           text,
  warmth         text        not null default 'cold' check (warmth in ('warm', 'cold')),
  who_reaches    text,
  reason         text,
  is_lead        boolean     not null default false,
  is_duplicate   boolean     not null default false,
  status         text        not null default 'submitted'
                   check (status in ('submitted', 'accepted', 'already_talking',
                                     'passed', 'intro_made', 'call_booked', 'signed')),
  -- Stamped the moment the row is uploaded, and never moved by a
  -- re-upload: the earlier time stamp is what keeps the credit.
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  -- When this row first became a lead. Null while it is only Network.
  lead_at        timestamptz
);

-- The same connector re-uploading the same person updates their row
-- rather than making a second one. This index is what makes that an
-- upsert instead of a duplicate.
create unique index if not exists portal_sc_rows_member_url_idx
  on public.portal_sc_rows (member_id, linkedin_url);

create index if not exists portal_sc_rows_url_idx
  on public.portal_sc_rows (linkedin_url);
create index if not exists portal_sc_rows_created_idx
  on public.portal_sc_rows (created_at desc);

alter table public.portal_sc_uploads enable row level security;
alter table public.portal_sc_rows    enable row level security;

comment on table public.portal_sc_uploads is
  'One row per spreadsheet upload or single add. Service role only.';
comment on table public.portal_sc_rows is
  'One row per connection a Super Connector shared. is_lead false means Network, '
  'which only admins ever see. Holds no email addresses and no phone numbers.';
comment on column public.portal_sc_rows.is_duplicate is
  'True when another Super Connector claimed this person as a lead first. The row '
  'is still saved; the earlier lead_at keeps the credit. The connector is told '
  'someone already shared this person and never who.';


-- ---------------------------------------------------------------------
-- 5. Who is who.
--
--    Both answer only yes or no, so neither list ever leaves the
--    database.
-- ---------------------------------------------------------------------
create or replace function public.portal_super_connector_allowed(p_email text)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, public
as $fn$
  select exists (
    select 1
      from public.portal_super_connectors s
     where s.email = public.portal_normalize_email(p_email)
  );
$fn$;

create or replace function public.portal_admin_allowed(p_email text)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, public
as $fn$
  select exists (
    select 1
      from public.portal_admins a
     where a.email = public.portal_normalize_email(p_email)
  );
$fn$;

comment on function public.portal_super_connector_allowed(text) is
  'True when this email may open the Deal Hub. Service role only.';
comment on function public.portal_admin_allowed(text) is
  'True when this email may review every lead. Service role only.';


-- ---------------------------------------------------------------------
-- 6. add_super_connector(email, name)
--
--    Gideon's one line. Puts the address on the allowlist AND creates or
--    updates the member row, so it works whether or not the person has
--    ever signed in.
--
--    It never demotes: run it on a Cohort 1 buyer and the allowlist row
--    is added while the member row stays a buyer, which is exactly the
--    case where somebody is both.
-- ---------------------------------------------------------------------
create or replace function public.add_super_connector(p_email text, p_name text default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public
as $fn$
declare
  v_email  text := public.portal_normalize_email(p_email);
  v_name   text := nullif(btrim(coalesce(p_name, '')), '');
  v_added  boolean;
  v_member jsonb;
begin
  if v_email is null or v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'add_super_connector: invalid email' using errcode = '22023';
  end if;

  insert into public.portal_super_connectors (email, name)
  values (v_email, v_name)
  on conflict (email) do update
     set name = coalesce(excluded.name, public.portal_super_connectors.name)
  returning (xmax = 0) into v_added;

  v_member := public.portal_upsert_member(v_email, v_name, 'super_connector', null);

  return jsonb_build_object(
    'ok', true,
    'email', v_email,
    'allowlisted', v_added,
    'member', v_member
  );
end;
$fn$;

comment on function public.add_super_connector(text, text) is
  'Team only (service_role). Allowlists a Super Connector and gives them Deal Hub '
  'access in one step. Never demotes an existing buyer, second seat, team row or '
  'ambassador.';

create or replace function public.add_portal_admin(p_email text, p_name text default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public
as $fn$
declare
  v_email text := public.portal_normalize_email(p_email);
  v_added boolean;
begin
  if v_email is null or v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'add_portal_admin: invalid email' using errcode = '22023';
  end if;

  insert into public.portal_admins (email, name)
  values (v_email, nullif(btrim(coalesce(p_name, '')), ''))
  on conflict (email) do update
     set name = coalesce(excluded.name, public.portal_admins.name)
  returning (xmax = 0) into v_added;

  return jsonb_build_object('ok', true, 'email', v_email, 'added', v_added);
end;
$fn$;

comment on function public.add_portal_admin(text, text) is
  'Team only (service_role). Adds a Deal Hub admin without a deploy.';


-- ---------------------------------------------------------------------
-- 7. portal_upsert_member learns the new role.
--
--    Precedence, highest first:
--      team > buyer > second_seat > ambassador > super_connector
--
--    A super_connector upsert on a row that is anything else leaves that
--    row completely alone, so a Cohort 1 member who joins the Club is
--    never demoted out of the accelerator. Going the other way still
--    works: a buyer upsert on a super_connector row upgrades it.
--
--    Everything else is unchanged from the ambassador migration:
--    passcodes are never read or written, and active is never touched.
-- ---------------------------------------------------------------------
create or replace function public.portal_upsert_member(
  p_email     text,
  p_full_name text,
  p_role      text,
  p_order_id  text
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public
as $fn$
declare
  v_email   text := nullif(lower(btrim(coalesce(p_email, ''))), '');
  v_name    text := nullif(btrim(coalesce(p_full_name, '')), '');
  v_order   text := nullif(btrim(coalesce(p_order_id, '')), '');
  v_id      uuid;
  v_created boolean;
  -- Lower is stronger. Used on both sides of the comparison below, so the
  -- rule is written once rather than as a ladder of special cases.
  v_rank    jsonb := '{"team":0,"buyer":1,"second_seat":2,"ambassador":3,"super_connector":4}'::jsonb;
begin
  if v_email is null or v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'portal_upsert_member: invalid email' using errcode = '22023';
  end if;
  if p_role is null or p_role not in ('buyer', 'second_seat', 'ambassador', 'super_connector') then
    raise exception 'portal_upsert_member: role must be buyer, second_seat, ambassador or super_connector' using errcode = '22023';
  end if;

  insert into public.portal_members as m (email, full_name, role, order_id)
  values (v_email, left(v_name, 200), p_role, left(v_order, 100))
  on conflict (email) do update
     set full_name = coalesce(excluded.full_name, m.full_name),
         role      = case
                       when (v_rank ->> m.role)::int <= (v_rank ->> excluded.role)::int
                         then m.role
                       else excluded.role
                     end,
         -- STRICTLY stronger, not "at least as strong". A buyer who buys
         -- again comes in with the same rank and must get the NEW order id,
         -- which is what the function did before this migration. Only a
         -- genuinely stronger existing row keeps the one it has: a team row
         -- when a purchase lands, or a buyer when add_super_connector runs.
         order_id  = case
                       when (v_rank ->> m.role)::int < (v_rank ->> excluded.role)::int
                         then m.order_id
                       else coalesce(excluded.order_id, m.order_id)
                     end
  returning m.id, (m.xmax = 0) into v_id, v_created;

  return jsonb_build_object('ok', true, 'id', v_id, 'created', v_created);
end;
$fn$;

comment on function public.portal_upsert_member(text, text, text, text) is
  'Worker-only (service_role). Adds or updates a portal member by email. Never '
  'touches passcodes. Never downgrades: team > buyer > second_seat > ambassador > '
  'super_connector.';


-- ---------------------------------------------------------------------
-- 8. portal_payload gains the Super Connector keys, and stops handing
--    accelerator content to a connector who has not bought a seat.
--
--    REBUILT FROM 20261026150000_portal_progress_crossed.sql, which is the
--    newest definition of this function before this migration. Everything
--    in that body is carried over unchanged -- member.setup, the progress
--    object with items, crossed and sessions, and the id on every session.
--    An earlier version of this migration was rebuilt from the 10 Oct one
--    by mistake and silently dropped all four, which would have taken the
--    dashboard, every tick and every Join link away from every member.
--
--    IF YOU EXTEND THIS FUNCTION AGAIN: grep the migrations for
--    'function public.portal_payload' and copy the newest body, not this
--    comment's word for it.
--
--    THIS IS THE ENFORCEMENT. A connector-only member's payload carries
--    no weeks and no sessions at all, so there is nothing to show even
--    if every accelerator address were typed in by hand. The pages read
--    member.accelerator, which is the server's word, not the browser's.
--
--    Everything a buyer, second seat, team row or ambassador gets is
--    exactly what it was, with extra keys alongside.
-- ---------------------------------------------------------------------
create or replace function public.portal_payload(p_member public.portal_members)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $fn$
declare
  v_weeks       jsonb;
  v_sessions    jsonb;
  v_progress    jsonb;
  v_connector   boolean;
  v_admin       boolean;
  v_accelerator boolean;
  v_slack       text;
begin
  v_connector   := public.portal_super_connector_allowed(p_member.email)
                   or p_member.role = 'super_connector';
  v_admin       := public.portal_admin_allowed(p_member.email);
  -- Everyone who was already in the accelerator still is. Only the new
  -- connector-only role is kept out.
  v_accelerator := p_member.role in ('buyer', 'second_seat', 'team', 'ambassador');

  if v_accelerator then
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
                           and i.published),
                       '[]'::jsonb)
                   else
                     '[]'::jsonb
                   end
               )
               order by w.id
             ),
             '[]'::jsonb)
      into v_weeks
      from public.portal_weeks w;

    select coalesce(
             jsonb_agg(
               jsonb_build_object(
                 'id',            s.id,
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
      from public.portal_sessions s;
  else
    v_weeks    := '[]'::jsonb;
    v_sessions := '[]'::jsonb;
  end if;

  -- Progress is read for everybody, exactly as it was. A connector-only
  -- member has nothing to tick, so this is an empty shape for them rather
  -- than a missing key -- and a member who is both keeps every tick they
  -- have made.
  select jsonb_build_object(
           'items', coalesce(jsonb_agg(p.item_id) filter (where p.item_id is not null), '[]'::jsonb),
           'crossed', coalesce(jsonb_agg(p.item_id) filter (where p.item_id is not null and p.crossed), '[]'::jsonb),
           'sessions', coalesce(jsonb_agg(p.session_id) filter (where p.session_id is not null), '[]'::jsonb)
         )
    into v_progress
    from public.portal_member_progress p
   where p.member_id = p_member.id;

  -- The Slack invite for #super-connector-club, kept in portal_settings so
  -- Ella can change it without a deploy. Sent only to the people who may
  -- see the Deal Hub, and the page hides the link while it is empty.
  if v_connector or v_admin then
    select nullif(btrim(coalesce(s.value #>> '{}', '')), '')
      into v_slack
      from public.portal_settings s
     where s.key = 'super_connector_slack_url';
  end if;

  return jsonb_build_object(
    'ok', true,
    'member', jsonb_build_object(
      'first_name', nullif(split_part(btrim(coalesce(p_member.full_name, '')), ' ', 1), ''),
      'role',       p_member.role,
      'setup',      p_member.setup,
      -- Prefill for the Deal Hub's "Your details". The address is what the
      -- member signed in with, so this tells them nothing they did not type.
      'full_name',  nullif(btrim(coalesce(p_member.full_name, '')), ''),
      'email',      p_member.email,
      'super_connector', v_connector,
      'admin',           v_admin,
      'accelerator',     v_accelerator
    ),
    'weeks',    v_weeks,
    'sessions', v_sessions,
    'progress', v_progress,
    'super_connector_slack_url', v_slack
  );
end;
$fn$;

comment on function public.portal_payload(public.portal_members) is
  'The portal payload for one member. Shared by portal_get, portal_login and '
  'portal_get_by_token. A member whose only role is super_connector gets no weeks '
  'and no sessions: that is where the accelerator content is withheld. Everything '
  'else -- member.setup, progress.items/crossed/sessions, the session id -- is '
  'exactly what 20261026150000_portal_progress_crossed.sql returned.';

-- The Slack channel link, empty until Ella pastes one in. "do nothing" so a
-- re-run never wipes a link that has been set.
insert into public.portal_settings (key, value)
values ('super_connector_slack_url', '""'::jsonb)
on conflict (key) do nothing;


-- ---------------------------------------------------------------------
-- 9. Resolving a session token to a Deal Hub member.
--
--    Every function below starts here, so "is this person allowed" is
--    written once. Returns the member row, or raises.
-- ---------------------------------------------------------------------
create or replace function public.portal_sc_member(p_token text)
returns public.portal_members
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $fn$
declare
  v_member public.portal_members%rowtype;
begin
  select m.* into v_member
    from public.portal_login_sessions s
    join public.portal_members m on m.id = s.member_id
   where s.token = nullif(btrim(coalesce(p_token, '')), '')
     and s.expires_at > now()
     and m.active
   limit 1;

  if not found then
    raise exception 'portal_sc: no session' using errcode = '28000';
  end if;

  if not (public.portal_super_connector_allowed(v_member.email)
          or v_member.role = 'super_connector'
          or public.portal_admin_allowed(v_member.email)) then
    raise exception 'portal_sc: not a super connector' using errcode = '42501';
  end if;

  return v_member;
end;
$fn$;


-- ---------------------------------------------------------------------
-- 10. Saving an upload.
--
--     p_rows is the spreadsheet, already parsed in the browser and with
--     any email or phone column dropped on the way through the Worker.
--     Each element may carry: linkedin_url, first_name, last_name,
--     company, position, connected_on, area, tier, warmth, who_reaches,
--     reason, is_lead.
--
--     Only linkedin_url is required. A row whose URL is not a LinkedIn
--     URL is counted in "skipped" and nothing else: a short or messy
--     file still goes in.
--
--     Returns
--       { ok, upload_id, saved, skipped, leads, network, warm, cold,
--         duplicates }
--     where duplicates is a COUNT. Who claimed the person first is never
--     returned, because the page could then show it.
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
    if v_warm = 'warm' then v_warm_n := v_warm_n + 1; else v_cold_n := v_cold_n + 1; end if;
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
  'duplicate count never says who shared the person first.';


-- ---------------------------------------------------------------------
-- 11. A connector's own rows. Theirs only, never anyone else's.
--
--     "My leads" on the page shows the leads; the Network rows come back
--     too so the page can say how many were filed, but a connector only
--     ever sees rows whose member_id is their own.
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
             r.warmth,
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
  'The signed-in connector''s own rows and uploads. Never another connector''s.';


-- ---------------------------------------------------------------------
-- 12. Deleting an upload.
--
--     A connector can delete their own; an admin can delete any. The
--     connections file holds other people's details, so this has to be
--     possible from the page.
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
begin
  v_member := public.portal_sc_member(p_token);
  v_admin  := public.portal_admin_allowed(v_member.email);

  delete from public.portal_sc_uploads u
   where u.id = p_upload_id
     and (v_admin or u.member_id = v_member.id);
  get diagnostics v_gone = row_count;

  if v_gone = 0 then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  return jsonb_build_object('ok', true, 'deleted', v_gone);
end;
$fn$;

comment on function public.portal_sc_delete_upload(text, uuid) is
  'Deletes one upload and its rows. Own upload for a connector, any for an admin.';


-- ---------------------------------------------------------------------
-- 13. The admin table. Admins only.
--
--     All rows, newest first, with the connector's name beside each.
--     Every filter is optional and null means "do not filter".
-- ---------------------------------------------------------------------
create or replace function public.portal_sc_admin_rows(
  p_token      text,
  p_kind       text    default null,   -- 'lead' | 'network'
  p_connector  text    default null,   -- a member id, as text
  p_warmth     text    default null,   -- 'warm' | 'cold'
  p_status     text    default null,
  p_duplicates boolean default null,
  p_limit      integer default 1000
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
             r.created_at
        from public.portal_sc_rows r
        join public.portal_members m on m.id = r.member_id
       where (p_kind is null or (p_kind = 'lead') = r.is_lead)
         and (p_connector is null or r.member_id::text = p_connector)
         and (p_warmth is null or r.warmth = p_warmth)
         and (p_status is null or r.status = p_status)
         and (p_duplicates is null or r.is_duplicate = p_duplicates)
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

comment on function public.portal_sc_admin_rows(text, text, text, text, text, boolean, integer) is
  'Every Super Connector row for the admin table. Raises 42501 for anyone else.';


-- ---------------------------------------------------------------------
-- 14. Setting a lead's status. Admins only.
-- ---------------------------------------------------------------------
create or replace function public.portal_sc_set_status(p_token text, p_row_id bigint, p_status text)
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
    raise exception 'portal_sc_set_status: admins only' using errcode = '42501';
  end if;
  if p_status is null or p_status not in ('submitted', 'accepted', 'already_talking',
                                          'passed', 'intro_made', 'call_booked', 'signed') then
    raise exception 'portal_sc_set_status: unknown status' using errcode = '22023';
  end if;

  update public.portal_sc_rows
     set status = p_status, updated_at = now()
   where id = p_row_id;
  get diagnostics v_done = row_count;

  if v_done = 0 then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  return jsonb_build_object('ok', true, 'id', p_row_id, 'status', p_status);
end;
$fn$;

comment on function public.portal_sc_set_status(text, bigint, text) is
  'Admins only. Submitted | Accepted | Already talking | Passed | Intro made | '
  'Call booked | Signed.';


-- ---------------------------------------------------------------------
-- 15. Grants. Same shape as every other portal function: nothing for the
--     browser-facing roles, execute for service_role.
-- ---------------------------------------------------------------------
do $do$
declare
  v_fn text;
  v_fns text[] := array[
    'public.portal_sc_normalize_linkedin(text)',
    'public.portal_super_connector_allowed(text)',
    'public.portal_admin_allowed(text)',
    'public.add_super_connector(text, text)',
    'public.add_portal_admin(text, text)',
    'public.portal_sc_member(text)',
    'public.portal_sc_save_rows(text, text, text, text, jsonb)',
    'public.portal_sc_my_rows(text)',
    'public.portal_sc_delete_upload(text, uuid)',
    'public.portal_sc_admin_rows(text, text, text, text, text, boolean, integer)',
    'public.portal_sc_set_status(text, bigint, text)'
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

revoke all on table public.portal_super_connectors from public;
revoke all on table public.portal_admins           from public;
revoke all on table public.portal_sc_uploads       from public;
revoke all on table public.portal_sc_rows          from public;

do $do$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on table public.portal_super_connectors, public.portal_admins,
                               public.portal_sc_uploads, public.portal_sc_rows from anon';
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'revoke all on table public.portal_super_connectors, public.portal_admins,
                               public.portal_sc_uploads, public.portal_sc_rows from authenticated';
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'grant select, insert, update, delete
               on public.portal_super_connectors, public.portal_admins,
                  public.portal_sc_uploads, public.portal_sc_rows
               to service_role';
  end if;
end
$do$;

commit;

-- ---------------------------------------------------------------------
-- Adding a Super Connector (run by hand, not part of the seed)
--
--   select public.add_super_connector('jane@example.com', 'Jane Doe');
--
-- Adding an admin:
--
--   select public.add_portal_admin('someone@example.com', 'Their Name');
--
-- The Slack channel link, once the channel exists:
--
--   update public.portal_settings
--      set value = to_jsonb('https://join.slack.com/...'::text)
--    where key = 'super_connector_slack_url';
--
-- Taking Deal Hub access away:
--
--   delete from public.portal_super_connectors where email = 'jane@example.com';
--   update public.portal_members set active = false
--    where email = 'jane@example.com' and role = 'super_connector';
--
-- The delete alone closes the Deal Hub; the member row keeps working
-- until it is switched off, which matters for someone who is also a buyer.
-- ---------------------------------------------------------------------
