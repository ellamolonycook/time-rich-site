-- =====================================================================
-- Super Connector Club: the agreement link.
--
-- Step 1 of the five on the Deal Hub is "Sign the agreement", and until
-- there is somewhere to send a member the step reads "Link coming soon"
-- rather than pointing nowhere. This adds the setting that holds the
-- address and the one payload key that carries it to the page.
--
-- WHY THIS IS ITS OWN FILE. 20261215090000_super_connector_club.sql has
-- already been applied to the live database. An applied migration is
-- history and is never edited, so the change lives here instead.
--
-- THE PAYLOAD FUNCTION BELOW IS THE 20261215090000 VERSION, COPIED
-- VERBATIM, with exactly three lines added: the v_agreement local, the
-- select that fills it, and the super_connector_agreement_url key. Every
-- other line -- member.setup, the progress object with items, crossed and
-- sessions, the id on every session, the empty weeks and sessions for a
-- connector-only member, the Slack URL -- is byte for byte what it was.
--
-- IF YOU EXTEND THIS FUNCTION AGAIN: grep the migrations for
-- 'function public.portal_payload' and copy the NEWEST body, which is the
-- one in this file, not an older one. Rebuilding from the wrong version
-- is how member.setup and the whole progress object were once dropped.
--
-- Safe to run more than once: the function is create-or-replace and the
-- setting is inserted on conflict do nothing, so a re-run never wipes a
-- link that has been set.
-- =====================================================================

begin;

-- ---------------------------------------------------------------------
-- 1. The setting. Empty to start with; Ella fills it in when the
--    agreement has somewhere to live.
--
--      update public.portal_settings
--         set value = to_jsonb('https://...'::text)
--       where key = 'super_connector_agreement_url';
--
--    portal_settings is already service_role only, with RLS on and no
--    policies, from 20261008120000_portal_directory.sql. A row needs no
--    grants of its own.
-- ---------------------------------------------------------------------
insert into public.portal_settings (key, value)
values ('super_connector_agreement_url', '""'::jsonb)
on conflict (key) do nothing;


-- ---------------------------------------------------------------------
-- 2. portal_payload carries it to the page.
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
  v_agreement   text;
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

  -- The agreement, step 1 of the five on the Deal Hub. Read for EVERY
  -- signed-in member, not only the allowlisted ones: somebody who has not
  -- signed one yet is exactly who needs the link. Null until Ella pastes one
  -- in, and the step reads "Link coming soon" until then.
  select nullif(btrim(coalesce(s.value #>> '{}', '')), '')
    into v_agreement
    from public.portal_settings s
   where s.key = 'super_connector_agreement_url';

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
    'super_connector_slack_url', v_slack,
    'super_connector_agreement_url', v_agreement
  );
end;
$fn$;

comment on function public.portal_payload(public.portal_members) is
  'The portal payload for one member. Shared by portal_get, portal_login and '
  'portal_get_by_token. A member whose only role is super_connector gets no weeks '
  'and no sessions: that is where the accelerator content is withheld. Everything '
  'else -- member.setup, progress.items/crossed/sessions, the session id -- is '
  'exactly what 20261026150000_portal_progress_crossed.sql returned, and '
  'super_connector_agreement_url is the only key this migration adds.';

commit;
