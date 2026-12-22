-- ---------------------------------------------------------------------
-- UNDO for 20261221_cohort2_onboarding.sql.
--
-- Reverses that migration and nothing else. Every statement is guarded
-- with "if exists", so running this against a database the migration
-- never reached is a no-op rather than an error.
--
-- WARNING: dropping member_cohorts and portal_onboarding_answers throws
-- away every answer and every cohort membership. If anyone has started
-- onboarding, dump both tables first:
--
--   \copy public.member_cohorts            to 'member_cohorts.csv'            csv header
--   \copy public.portal_onboarding_answers to 'portal_onboarding_answers.csv' csv header
--
-- The two added columns are dropped too. Nothing reads them except
-- portal_session_read_v2, which this file removes first, so dropping
-- them cannot break the live Cohort 1 portal: portal_payload never
-- referenced either one.
-- ---------------------------------------------------------------------

begin;

-- ---- 1. Functions ----------------------------------------------------
-- portal_session_read_v2 goes first: it is the only function that reads
-- the columns dropped below.
drop function if exists public.portal_session_read_v2(text, integer, boolean);
drop function if exists public.portal_cohort_deactivate_by_order(text, integer);
drop function if exists public.portal_onboarding_whatsapp_click(text, integer);
drop function if exists public.portal_onboarding_add_plus_one(text, integer, text, text);
drop function if exists public.portal_onboarding_status(text, integer);
drop function if exists public.portal_onboarding_save_step(text, integer, integer, integer, jsonb, jsonb);
drop function if exists public.portal_cohort_upsert_member(text, integer, text, text, text, boolean);
-- Last of the functions: the other eight call it.
drop function if exists public.portal_onboarding_member(text);

-- ---- 2. Added columns ------------------------------------------------
drop index if exists public.portal_weeks_cohort_idx;
alter table public.portal_items drop column if exists tracks;
alter table public.portal_weeks drop column if exists cohort;

-- ---- 3. Tables -------------------------------------------------------
-- The indexes and constraints go with the tables.
drop table if exists public.portal_onboarding_answers;
drop table if exists public.member_cohorts;

commit;
