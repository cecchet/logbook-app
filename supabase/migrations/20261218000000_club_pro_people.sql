-- Club Pro for people:
--   - signing up, a person can ask for Club Pro (for their club) as well as Free, Pro user or
--     Fabricator Pro;
--   - the technical director of a body on Club Pro has Club Pro themself (every Pro feature:
--     cloud sync, the stronger photo reader), for as long as the body's plan runs;
--   - every active scrutineer of a body on Club Pro gets the stronger photo reader
--     (my_sync_status().proReader; PassTech's photo readers check it).

alter table account_profiles drop constraint if exists account_profiles_wanted_plan_check;
alter table account_profiles add constraint account_profiles_wanted_plan_check
  check (wanted_plan in ('free', 'pro_user', 'fabricator_pro', 'organization'));

create or replace function save_my_profile(p_first text, p_last text, p_wanted text default null) returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare me text := public.current_email();
begin
  if me is null or me = '' then raise exception 'not signed in'; end if;
  if p_wanted is not null and p_wanted not in ('free', 'pro_user', 'fabricator_pro', 'organization') then
    raise exception 'plan: free, pro_user, fabricator_pro or organization';
  end if;
  insert into public.account_profiles (email, first_name, last_name, wanted_plan)
  values (me, nullif(trim(p_first), ''), nullif(trim(p_last), ''), coalesce(p_wanted, 'free'))
  on conflict (email) do update set first_name = excluded.first_name, last_name = excluded.last_name,
    wanted_plan = coalesce(p_wanted, account_profiles.wanted_plan), updated_at = now();
  return public.my_account();
end $$;

-- A person's plan in force: { plan, endsAt, status, id, paypal, admin?, body? } -- Club Pro for a
-- system admin (no end) or for the technical director of a body on Club Pro (its end); else their
-- best paid plan running; else Free (no end).
create or replace function plan_of(p_email text) returns jsonb
language sql stable security definer
set search_path = ''
as $$
  select coalesce(
    (select jsonb_build_object('plan', 'organization', 'endsAt', null, 'status', 'active', 'id', null,
                               'paypal', false, 'admin', true)
     from public.admins a where a.email = lower(p_email) limit 1),
    (select jsonb_build_object('plan', 'organization', 'endsAt', s.ends_at, 'status', s.status, 'id', s.id,
                               'paypal', s.paypal_subscription_id is not null, 'body', s.body_id)
     from public.accreditations a
     join public.subscriptions s on s.body_id = a.body_id and s.starts_at <= now() and s.ends_at > now()
     where a.email = lower(p_email) and a.role = 'technical_director' and public.accreditation_active(a)
     order by s.ends_at desc limit 1),
    (select jsonb_build_object('plan', s.plan, 'endsAt', s.ends_at, 'status', s.status, 'id', s.id,
                               'paypal', s.paypal_subscription_id is not null)
     from public.subscriptions s
     where s.account_email = lower(p_email) and s.starts_at <= now() and s.ends_at > now()
     order by public.plan_rank(s.plan) desc, s.ends_at desc limit 1),
    jsonb_build_object('plan', 'free', 'endsAt', null, 'status', 'active', 'id', null, 'paypal', false))
$$;

-- The stronger photo reader: a Pro plan, or an active scrutineer of a body on Club Pro.
create or replace function pro_reader() returns boolean
language sql stable security definer
set search_path = ''
as $$
  select public.can_sync() or exists (
    select 1 from public.accreditations a
    join public.subscriptions s on s.body_id = a.body_id and s.starts_at <= now() and s.ends_at > now()
    where a.email = public.current_email() and public.accreditation_active(a))
$$;

create or replace function my_sync_status() returns jsonb
language sql stable security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'canSync', public.can_sync(),
    'proReader', public.pro_reader(),
    'plan', public.plan_of(public.current_email()) ->> 'plan',
    'count', (select count(*) from public.sync_items where owner = auth.uid() and not deleted),
    'bytes', (select coalesce(sum(size), 0) from public.sync_items where owner = auth.uid() and not deleted),
    'quotaBytes', coalesce(nullif(public.setting('sync_quota_mb', ''), '')::bigint, 1024) * 1024 * 1024)
$$;

revoke execute on function plan_of from public, anon, authenticated;
revoke execute on function pro_reader from public, anon;
grant execute on function pro_reader to authenticated;
