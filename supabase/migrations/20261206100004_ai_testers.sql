-- Enable the AI capabilities for named testers only (approved by Kin, Dec 6, 2026).
-- Global switches stay off. Accounts are matched by SHA-256 of the canonical
-- account key so raw identity keys never appear in this public repository.
-- Testers: Kin (two Google accounts), Tanya, Cinthia. A hash matching no
-- account selects nothing, so this is safe on any database.
with testers(h) as (values
  ('a500e7a7fa85e25c7001a6a996ab462f068cd28b97cb81d27e81905f745a38c4'),
  ('dd6c1ef9d52f4de109f13c79f15391af632ea744e7674e7bbe252f00068e759f'),
  ('2d6f79ff75c07a1ccce6a74f88622aa624840093e4fcc5a1a744bbaf2e4c8e31'),
  ('150bbea8e9093a1322f7fbb94e3bb7e7e3c05a34740db70433dff123914472c8')
), accounts as (
  select distinct a from (
    select owner as a from public.meal_plans
    union select account from public.meal_plan_members
    union select account from public.meal_calendar_profiles
    union select account from public.meal_remembered_sessions
  ) known
  where encode(sha256(convert_to(a,'UTF8')),'hex') in (select h from testers)
)
update public.ai_feature_flags f
  set allowed_accounts=array(select distinct x from unnest(f.allowed_accounts||array(select a from accounts)) x order by x)
  where f.name in ('ai_signals','ai_recommend','ai_group_summary','ai_explanations');
