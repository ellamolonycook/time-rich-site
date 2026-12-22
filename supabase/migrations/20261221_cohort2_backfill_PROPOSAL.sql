-- ---------------------------------------------------------------------
-- PROPOSAL ONLY. DO NOT RUN AS A MIGRATION.
--
-- This file contains SELECTs and nothing else. There is no insert, no
-- update and no transaction, so pasting it into the SQL editor cannot
-- change a row. It exists to answer one question before anybody writes
-- a backfill: which portal_members rows look like Cohort 2 buyers?
--
-- Why a proposal and not an insert: portal_members has no cohort and no
-- purchase date. created_at is the only time signal, and it is the time
-- the row was created, which for a hand-added member is not the time
-- they bought. So any backfill is a judgement call, and it should be
-- made by a person looking at this output, not by a migration.
--
-- Run query A, eyeball it, then hand the list back and the insert can be
-- written against those exact addresses.
-- ---------------------------------------------------------------------


-- ---- A. The candidates ----------------------------------------------
--
-- How each row was decided, in the "why" column:
--
--   after_cohort1_cutoff  created_at is after Cohort 1's last live
--                         session (Friday 20 November 2026). Cohort 1
--                         selling had finished, so a member row created
--                         after it is most likely a Cohort 2 buyer.
--   no_cohort1_progress   the member has no portal_member_progress row
--                         at all. Someone who worked through Cohort 1
--                         has ticks; someone who never saw it does not.
--   not_in_member_cohorts they do not already have a Cohort 2 row, so
--                         the webhook has not already caught them.
--
-- The three are reported separately rather than ANDed into a verdict:
-- a member can be a real Cohort 2 buyer and still fail one of them (a
-- buyer who was added by hand in October, say), and that is exactly the
-- sort of row a person should look at rather than a query decide.
with cutoff as (
  select timestamptz '2026-11-20 23:59:59+00' as cohort1_end
),
candidates as (
  select
    m.id,
    m.email,
    m.full_name,
    m.role,
    m.order_id,
    m.active,
    m.created_at,
    m.last_seen_at,
    (m.created_at > c.cohort1_end)                      as after_cohort1_cutoff,
    not exists (select 1 from public.portal_member_progress p
                 where p.member_id = m.id)              as no_cohort1_progress,
    not exists (select 1 from public.member_cohorts mc
                 where mc.email = lower(m.email) and mc.cohort = 2)
                                                        as not_in_member_cohorts
  from public.portal_members m
  cross join cutoff c
  where m.email is not null
    and m.role in ('buyer', 'second_seat')      -- 'team' is never a buyer
)
select
  email,
  full_name,
  role,
  order_id,
  active,
  created_at,
  last_seen_at,
  after_cohort1_cutoff,
  no_cohort1_progress,
  not_in_member_cohorts,
  case
    when after_cohort1_cutoff and no_cohort1_progress and not_in_member_cohorts
      then 'likely Cohort 2'
    when not not_in_member_cohorts
      then 'already has a Cohort 2 row, skip'
    when after_cohort1_cutoff
      then 'created after Cohort 1 ended but has progress, check by hand'
    else 'looks like Cohort 1, skip'
  end as verdict
from candidates
order by after_cohort1_cutoff desc, created_at desc;


-- ---- B. How big is each bucket --------------------------------------
-- Sanity check before anyone writes an insert. If "likely Cohort 2" is
-- far off the number of Cohort 2 orders ThriveCart reports, the cutoff
-- in query A is wrong and the backfill should not be written from it.
with cutoff as (
  select timestamptz '2026-11-20 23:59:59+00' as cohort1_end
)
select
  count(*) filter (where m.created_at >  c.cohort1_end) as created_after_cohort1,
  count(*) filter (where m.created_at <= c.cohort1_end) as created_during_cohort1,
  count(*) filter (
    where m.created_at > c.cohort1_end
      and not exists (select 1 from public.portal_member_progress p
                       where p.member_id = m.id)
  )                                                     as after_and_no_progress,
  count(*)                                              as all_buyer_rows
from public.portal_members m
cross join cutoff c
where m.email is not null
  and m.role in ('buyer', 'second_seat');


-- ---- C. Addresses the webhook has already covered --------------------
-- Everyone who already has a Cohort 2 row, so the list from query A can
-- be checked against it. Expected to be empty until the Worker has been
-- deployed and a real order has come through.
select mc.email, mc.role, mc.order_id, mc.is_test, mc.active, mc.created_at
  from public.member_cohorts mc
 where mc.cohort = 2
 order by mc.created_at desc;


-- ---- D. The Cohort 2 content blocker ---------------------------------
-- Not a backfill question, but it belongs in the same conversation.
--
-- portal_weeks.id is "integer primary key check (id between 0 and 4)"
-- (supabase/portal_schema.sql:121) and Cohort 1 already holds 0 to 4.
-- Adding portal_weeks.cohort does NOT make room for a Cohort 2 week 1:
-- the id is still the primary key, so Cohort 2 cannot have its own
-- week 0 to 4, and the check forbids 5 and up.
--
-- So Phase 1 ships with portal_session_read_v2 returning zero weeks for
-- cohort 2, which is correct and harmless. Seeding Cohort 2 content
-- needs one of these, and all three change a table Cohort 1 uses, so
-- none of them is in the additive migration:
--
--   1. Widen the check to "id between 0 and 99" (drop and re-add the
--      constraint). One line, but it is a DDL change to a live table.
--   2. Replace the primary key with (id, cohort). Correct, bigger, and
--      every foreign key into portal_weeks has to follow.
--   3. Give Cohort 2 its own week ids 10 to 14 under option 1's wider
--      check, and leave the primary key alone. Cheapest real option.
--
-- This query shows what is in the way.
select w.id, w.cohort, w.title, w.release_at,
       (select count(*) from public.portal_items i where i.week_id = w.id) as items
  from public.portal_weeks w
 order by w.id;
