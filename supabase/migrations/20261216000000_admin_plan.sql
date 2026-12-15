-- System admins (the admins table) have Club Pro, with no end date and no subscription: the top
-- plan, so every feature a plan unlocks is theirs. Club Pro ('organization') ranks above
-- Fabricator Pro, which ranks above Pro user.

create or replace function plan_rank(p_plan text) returns int
language sql immutable
set search_path = ''
as $$ select case p_plan when 'organization' then 3 when 'fabricator_pro' then 2 when 'pro_user' then 1 else 0 end $$;

-- A person's plan in force: { plan, endsAt, status, id, paypal, admin } -- Club Pro for a system
-- admin; else their best paid plan running; else Free (no end).
create or replace function plan_of(p_email text) returns jsonb
language sql stable security definer
set search_path = ''
as $$
  select coalesce(
    (select jsonb_build_object('plan', 'organization', 'endsAt', null, 'status', 'active', 'id', null,
                               'paypal', false, 'admin', true)
     from public.admins a where a.email = lower(p_email) limit 1),
    (select jsonb_build_object('plan', s.plan, 'endsAt', s.ends_at, 'status', s.status, 'id', s.id,
                               'paypal', s.paypal_subscription_id is not null)
     from public.subscriptions s
     where s.account_email = lower(p_email) and s.starts_at <= now() and s.ends_at > now()
     order by public.plan_rank(s.plan) desc, s.ends_at desc limit 1),
    jsonb_build_object('plan', 'free', 'endsAt', null, 'status', 'active', 'id', null, 'paypal', false))
$$;

revoke execute on function plan_rank, plan_of from public, anon, authenticated;
