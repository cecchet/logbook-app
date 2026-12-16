-- Club Pro covers the whole club: every active technical director AND scrutineer of a body on
-- Club Pro has Club Pro themself (every Pro feature: cloud sync, the advanced AI vision models)
-- while the body's plan runs. (20261218000000_club_pro_people.sql gave it to technical
-- directors only.)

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
     where a.email = lower(p_email) and public.accreditation_active(a)
     order by s.ends_at desc limit 1),
    (select jsonb_build_object('plan', s.plan, 'endsAt', s.ends_at, 'status', s.status, 'id', s.id,
                               'paypal', s.paypal_subscription_id is not null)
     from public.subscriptions s
     where s.account_email = lower(p_email) and s.starts_at <= now() and s.ends_at > now()
     order by public.plan_rank(s.plan) desc, s.ends_at desc limit 1),
    jsonb_build_object('plan', 'free', 'endsAt', null, 'status', 'active', 'id', null, 'paypal', false))
$$;

revoke execute on function plan_of from public, anon, authenticated;
