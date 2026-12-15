-- PassTech Pro accounts, plans and logbook credits.
--
-- Accounts: everyone signs in with an email and a password (Supabase Auth); account_profiles
-- holds their first and last name, and the plan they asked for when signing up.
--
-- Plans: Free is the default -- no record, no end date. A paid plan is a row of `subscriptions`:
-- a person's (Pro user, Fabricator Pro) or an organization's (a body), running until ends_at.
-- PayPal renewals move ends_at on; cancelling stops the renewals and the plan runs to ends_at.
-- Once ends_at has passed the account is back on Free: the plan in force is worked out from the
-- dates whenever it's read (plan_of), so nothing has to run, and nothing is deleted.
--
-- Credits: one credit pays for one logbook endorsement. A person or an organization buys them
-- (or Frog Racing grants them); `credits` is the ledger -- each row adds or uses some, and a use
-- names the logbook and body it paid for, so each endorsement leads to its payment and back
-- (logbook_numbers.credit_id). Endorsing uses one when app_settings 'credits_required' is 'true':
-- the car owner's for a PassTech endorsement, the body's own for the body's.
--
-- Payments: what PayPal confirmed, recorded by the app's server (api/paypal.js) with the shared
-- secret app_settings 'payment_secret' (Vercel: PAYMENT_SECRET) -- no service key. Once:
--   insert into app_settings (key, value) values ('payment_secret', encode(extensions.gen_random_bytes(24), 'hex'));
--   select value from app_settings where key = 'payment_secret';   -- then into Vercel, PAYMENT_SECRET

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

create table if not exists account_profiles (
  email text primary key check (email = lower(email)),
  first_name text,
  last_name text,
  -- The plan they picked when signing up (what to offer them), not the plan in force.
  wanted_plan text not null default 'free' check (wanted_plan in ('free', 'pro_user', 'fabricator_pro')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists payments (
  id uuid primary key default gen_random_uuid(),
  provider text not null check (provider in ('paypal', 'manual')),
  -- PayPal's capture id or subscription payment id: each is recorded once.
  provider_ref text unique,
  kind text not null check (kind in ('subscription', 'credits')),
  account_email text check (account_email = lower(account_email)),
  body_id text references bodies(id),
  amount numeric(10, 2),
  currency text,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create table if not exists subscriptions (
  id uuid primary key default gen_random_uuid(),
  -- A person's plan, or an organization's.
  account_email text check (account_email = lower(account_email)),
  body_id text references bodies(id),
  plan text not null check (plan in ('pro_user', 'fabricator_pro', 'organization')),
  -- active: renews; cancelled: no more renewals, runs to ends_at.
  status text not null default 'active' check (status in ('active', 'cancelled')),
  starts_at timestamptz not null default now(),
  ends_at timestamptz not null,
  paypal_subscription_id text unique,
  note text,
  created_by text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((account_email is null) <> (body_id is null)),
  check ((plan = 'organization') = (body_id is not null))
);
create index if not exists subscriptions_email on subscriptions (account_email);
create index if not exists subscriptions_body on subscriptions (body_id);

create table if not exists credits (
  id uuid primary key default gen_random_uuid(),
  account_email text check (account_email = lower(account_email)),
  body_id text references bodies(id),
  delta int not null check (delta <> 0),
  reason text not null check (reason in ('purchase', 'grant', 'plan', 'use', 'refund', 'adjust')),
  payment_id uuid references payments(id),
  -- A use: the endorsement it paid for.
  logbook_id uuid references logbooks(id),
  endorsement_body text references bodies(id),
  note text,
  created_by text not null,
  created_at timestamptz not null default now(),
  check ((account_email is null) <> (body_id is null))
);
create index if not exists credits_email on credits (account_email);
create index if not exists credits_body on credits (body_id);

alter table logbook_numbers add column if not exists credit_id uuid references credits(id);

alter table account_profiles enable row level security;
alter table payments enable row level security;
alter table subscriptions enable row level security;
alter table credits enable row level security;
revoke all on account_profiles, payments, subscriptions, credits from anon, authenticated;
-- (Read and written only through the functions below.)

-- ---------------------------------------------------------------------------
-- Plans in force, credit balances
-- ---------------------------------------------------------------------------

create or replace function plan_rank(p_plan text) returns int
language sql immutable
set search_path = ''
as $$ select case p_plan when 'fabricator_pro' then 2 when 'pro_user' then 1 else 0 end $$;

-- A person's plan in force: { plan, endsAt, status, id } -- Free (no end) when no paid plan runs.
create or replace function plan_of(p_email text) returns jsonb
language sql stable security definer
set search_path = ''
as $$
  select coalesce(
    (select jsonb_build_object('plan', s.plan, 'endsAt', s.ends_at, 'status', s.status, 'id', s.id,
                               'paypal', s.paypal_subscription_id is not null)
     from public.subscriptions s
     where s.account_email = lower(p_email) and s.starts_at <= now() and s.ends_at > now()
     order by public.plan_rank(s.plan) desc, s.ends_at desc limit 1),
    jsonb_build_object('plan', 'free', 'endsAt', null, 'status', 'active', 'id', null, 'paypal', false))
$$;

create or replace function body_plan_of(p_body text) returns jsonb
language sql stable security definer
set search_path = ''
as $$
  select coalesce(
    (select jsonb_build_object('plan', s.plan, 'endsAt', s.ends_at, 'status', s.status, 'id', s.id,
                               'paypal', s.paypal_subscription_id is not null)
     from public.subscriptions s
     where s.body_id = p_body and s.starts_at <= now() and s.ends_at > now()
     order by s.ends_at desc limit 1),
    jsonb_build_object('plan', 'free', 'endsAt', null, 'status', 'active', 'id', null, 'paypal', false))
$$;

create or replace function credit_balance(p_email text, p_body text) returns int
language sql stable security definer
set search_path = ''
as $$
  select coalesce(sum(c.delta), 0)::int from public.credits c
  where (p_email is not null and c.account_email = lower(p_email)) or (p_body is not null and c.body_id = p_body)
$$;

create or replace function credit_history(p_email text, p_body text) returns jsonb
language sql stable security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', c.id, 'delta', c.delta, 'reason', c.reason, 'at', c.created_at, 'note', c.note,
    'logbook', l.digital_number, 'body', c.endorsement_body,
    'payment', case when p.id is null then null else jsonb_build_object('provider', p.provider, 'ref', p.provider_ref, 'amount', p.amount, 'currency', p.currency) end)
    order by c.created_at desc), '[]'::jsonb)
  from (select * from public.credits c0
        where (p_email is not null and c0.account_email = lower(p_email)) or (p_body is not null and c0.body_id = p_body)
        order by c0.created_at desc limit 100) c
  left join public.logbooks l on l.id = c.logbook_id
  left join public.payments p on p.id = c.payment_id
$$;

-- ---------------------------------------------------------------------------
-- The signed-in person's account
-- ---------------------------------------------------------------------------

-- After signing up (or to change their name): their name and the plan they asked for.
create or replace function save_my_profile(p_first text, p_last text, p_wanted text default null) returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare me text := public.current_email();
begin
  if me is null or me = '' then raise exception 'not signed in'; end if;
  if p_wanted is not null and p_wanted not in ('free', 'pro_user', 'fabricator_pro') then raise exception 'plan: free, pro_user or fabricator_pro'; end if;
  insert into public.account_profiles (email, first_name, last_name, wanted_plan)
  values (me, nullif(trim(p_first), ''), nullif(trim(p_last), ''), coalesce(p_wanted, 'free'))
  on conflict (email) do update set first_name = excluded.first_name, last_name = excluded.last_name,
    wanted_plan = coalesce(p_wanted, account_profiles.wanted_plan), updated_at = now();
  return public.my_account();
end $$;

-- { email, firstName, lastName, wantedPlan, hasProfile, plan, credits, creditHistory,
--   subscriptions (theirs, newest first), creditsRequired, bodies: [{ body, plan, credits }] (as
--   technical director) }.
create or replace function my_account() returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  me text := public.current_email();
  pr public.account_profiles;
begin
  if me is null or me = '' then raise exception 'not signed in'; end if;
  select * into pr from public.account_profiles where email = me;
  return jsonb_build_object(
    'email', me, 'firstName', pr.first_name, 'lastName', pr.last_name, 'wantedPlan', coalesce(pr.wanted_plan, 'free'),
    'hasProfile', pr.email is not null,
    'plan', public.plan_of(me),
    'credits', public.credit_balance(me, null),
    'creditHistory', public.credit_history(me, null),
    'subscriptions', (select coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'plan', s.plan, 'status', s.status, 'startsAt', s.starts_at,
        'endsAt', s.ends_at, 'paypal', s.paypal_subscription_id is not null, 'note', s.note) order by s.ends_at desc), '[]'::jsonb)
      from public.subscriptions s where s.account_email = me),
    'creditsRequired', public.setting('credits_required', 'false') = 'true',
    'bodies', (select coalesce(jsonb_agg(jsonb_build_object('body', a.body_id, 'plan', public.body_plan_of(a.body_id),
        'credits', public.credit_balance(null, a.body_id))), '[]'::jsonb)
      from (select distinct body_id from public.accreditations a
            where a.email = me and a.role = 'technical_director' and public.accreditation_active(a)) a));
end $$;

-- A body's plan and credits, for its technical director (or Frog Racing).
create or replace function body_account(p_body text) returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
begin
  if not (public.is_admin() or public.is_technical_director(p_body)) then raise exception 'not allowed'; end if;
  return jsonb_build_object('body', p_body, 'plan', public.body_plan_of(p_body),
    'credits', public.credit_balance(null, p_body), 'creditHistory', public.credit_history(null, p_body),
    'subscriptions', (select coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'plan', s.plan, 'status', s.status, 'startsAt', s.starts_at,
        'endsAt', s.ends_at, 'paypal', s.paypal_subscription_id is not null, 'note', s.note) order by s.ends_at desc), '[]'::jsonb)
      from public.subscriptions s where s.body_id = p_body));
end $$;

-- ---------------------------------------------------------------------------
-- Frog Racing: every paid plan, and granting plans and credits by hand
-- ---------------------------------------------------------------------------

-- Every paid plan still running or ended in the last 90 days, the soonest end first.
create or replace function admin_subscriptions() returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
begin
  if not public.is_admin() then raise exception 'not allowed'; end if;
  return (select coalesce(jsonb_agg(jsonb_build_object(
      'id', s.id, 'email', s.account_email, 'body', s.body_id, 'bodyName', b.name,
      'name', nullif(trim(coalesce(p.first_name, '') || ' ' || coalesce(p.last_name, '')), ''),
      'plan', s.plan, 'status', s.status, 'startsAt', s.starts_at, 'endsAt', s.ends_at,
      'paypal', s.paypal_subscription_id, 'note', s.note,
      'credits', public.credit_balance(s.account_email, s.body_id)) order by s.ends_at), '[]'::jsonb)
    from public.subscriptions s
    left join public.account_profiles p on p.email = s.account_email
    left join public.bodies b on b.id = s.body_id
    where s.ends_at > now() - interval '90 days');
end $$;

-- Accounts that asked for a paid plan when signing up but have none running: whom to follow up.
create or replace function admin_wanted_plans() returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
begin
  if not public.is_admin() then raise exception 'not allowed'; end if;
  return (select coalesce(jsonb_agg(jsonb_build_object('email', p.email,
      'name', nullif(trim(coalesce(p.first_name, '') || ' ' || coalesce(p.last_name, '')), ''),
      'wantedPlan', p.wanted_plan, 'since', p.created_at) order by p.created_at desc), '[]'::jsonb)
    from public.account_profiles p
    where p.wanted_plan <> 'free' and (public.plan_of(p.email) ->> 'plan') = 'free');
end $$;

-- A plan granted (or extended) by hand: p = { email | body, plan, endsAt, note }. Extending an
-- existing one (p.id) moves its end date.
create or replace function admin_save_subscription(p jsonb) returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  em text := lower(nullif(trim(coalesce(p ->> 'email', '')), ''));
  bd text := nullif(p ->> 'body', '');
  ends timestamptz := (p ->> 'endsAt')::timestamptz;
  s public.subscriptions;
begin
  if not public.is_admin() then raise exception 'not allowed'; end if;
  if ends is null then raise exception 'the end date is needed'; end if;
  if nullif(p ->> 'id', '') is not null then
    update public.subscriptions set ends_at = ends, status = coalesce(nullif(p ->> 'status', ''), status),
      note = coalesce(nullif(p ->> 'note', ''), note), updated_at = now()
    where id = (p ->> 'id')::uuid returning * into s;
    if s.id is null then raise exception 'no such subscription'; end if;
  else
    if (em is null) = (bd is null) then raise exception 'a person''s email or a body'; end if;
    insert into public.subscriptions (account_email, body_id, plan, starts_at, ends_at, note, created_by)
    values (em, bd, case when bd is not null then 'organization' else coalesce(nullif(p ->> 'plan', ''), 'pro_user') end,
            now(), ends, nullif(p ->> 'note', ''), public.current_email())
    returning * into s;
  end if;
  return to_jsonb(s);
end $$;

-- Credits granted (or taken back, negative) by hand, to a person or a body.
create or replace function admin_grant_credits(p_email text, p_body text, p_count int, p_note text) returns int
language plpgsql security definer
set search_path = ''
as $$
begin
  if not public.is_admin() then raise exception 'not allowed'; end if;
  if (nullif(trim(coalesce(p_email, '')), '') is null) = (nullif(p_body, '') is null) then raise exception 'a person''s email or a body'; end if;
  if coalesce(p_count, 0) = 0 then raise exception 'how many credits?'; end if;
  insert into public.credits (account_email, body_id, delta, reason, note, created_by)
  values (lower(nullif(trim(coalesce(p_email, '')), '')), nullif(p_body, ''), p_count,
          case when p_count > 0 then 'grant' else 'adjust' end, nullif(p_note, ''), public.current_email());
  return public.credit_balance(lower(nullif(trim(coalesce(p_email, '')), '')), nullif(p_body, ''));
end $$;

-- ---------------------------------------------------------------------------
-- Payments confirmed by PayPal (api/paypal.js, with the payment secret)
-- ---------------------------------------------------------------------------

create or replace function payment_secret_ok(p_secret text) returns boolean
language sql stable security definer
set search_path = ''
as $$
  select coalesce(length(s.value) >= 16 and s.value = p_secret, false)
  from (select (select value from public.app_settings where key = 'payment_secret') as value) s
$$;

-- Credits bought: p = { ref (PayPal capture id), email | body, count, amount, currency, details }.
-- Recorded once per capture: a second call returns the same.
create or replace function record_credit_purchase(p_secret text, p jsonb) returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  pay public.payments;
  em text := lower(nullif(trim(coalesce(p ->> 'email', '')), ''));
  bd text := nullif(p ->> 'body', '');
  n int := coalesce((p ->> 'count')::int, 0);
begin
  if not public.payment_secret_ok(p_secret) then raise exception 'not allowed'; end if;
  if n <= 0 then raise exception 'count'; end if;
  if (em is null) = (bd is null) then raise exception 'a person''s email or a body'; end if;
  select * into pay from public.payments where provider_ref = p ->> 'ref';
  if pay.id is not null then return jsonb_build_object('payment', pay.id, 'already', true, 'credits', public.credit_balance(em, bd)); end if;
  insert into public.payments (provider, provider_ref, kind, account_email, body_id, amount, currency, details)
  values ('paypal', p ->> 'ref', 'credits', em, bd, (p ->> 'amount')::numeric, p ->> 'currency', coalesce(p -> 'details', '{}'::jsonb))
  returning * into pay;
  insert into public.credits (account_email, body_id, delta, reason, payment_id, note, created_by)
  values (em, bd, n, 'purchase', pay.id, n || ' credit' || case when n = 1 then '' else 's' end || ' bought', coalesce(em, 'paypal'));
  return jsonb_build_object('payment', pay.id, 'already', false, 'credits', public.credit_balance(em, bd));
end $$;

-- A PayPal subscription's state: p = { subscriptionId, email | body, plan, status (active |
-- cancelled), endsAt, payment: { ref, amount, currency } (a renewal paid) }. Creates the plan on
-- its first call, then keeps it in step with PayPal.
create or replace function record_subscription(p_secret text, p jsonb) returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  s public.subscriptions;
  em text := lower(nullif(trim(coalesce(p ->> 'email', '')), ''));
  bd text := nullif(p ->> 'body', '');
  ends timestamptz := (p ->> 'endsAt')::timestamptz;
  st text := coalesce(nullif(p ->> 'status', ''), 'active');
begin
  if not public.payment_secret_ok(p_secret) then raise exception 'not allowed'; end if;
  if coalesce(p ->> 'subscriptionId', '') = '' then raise exception 'subscriptionId'; end if;
  if st not in ('active', 'cancelled') then raise exception 'status'; end if;
  select * into s from public.subscriptions where paypal_subscription_id = p ->> 'subscriptionId';
  if s.id is null then
    if (em is null) = (bd is null) then raise exception 'a person''s email or a body'; end if;
    if ends is null then raise exception 'endsAt'; end if;
    insert into public.subscriptions (account_email, body_id, plan, status, starts_at, ends_at, paypal_subscription_id, created_by)
    values (em, bd, case when bd is not null then 'organization' else coalesce(nullif(p ->> 'plan', ''), 'pro_user') end,
            st, now(), ends, p ->> 'subscriptionId', 'paypal')
    returning * into s;
  else
    update public.subscriptions set status = st, ends_at = greatest(ends_at, coalesce(ends, ends_at)), updated_at = now()
    where id = s.id returning * into s;
  end if;
  if coalesce(p #>> '{payment,ref}', '') <> '' then
    insert into public.payments (provider, provider_ref, kind, account_email, body_id, amount, currency, details)
    values ('paypal', p #>> '{payment,ref}', 'subscription', s.account_email, s.body_id, (p #>> '{payment,amount}')::numeric,
            p #>> '{payment,currency}', jsonb_build_object('subscription', s.id))
    on conflict (provider_ref) do nothing;
  end if;
  return to_jsonb(s);
end $$;

-- ---------------------------------------------------------------------------
-- Endorsing uses a credit (when app_settings 'credits_required' is 'true')
-- ---------------------------------------------------------------------------

-- Uses one credit for an endorsement: the car owner's for PassTech's, else the body's own.
-- Returns the credit's id, or null when none was needed and none was available.
create or replace function use_endorsement_credit(p_logbook uuid, p_body text) returns uuid
language plpgsql security definer
set search_path = ''
as $$
declare
  owner text := (select owner_email from public.logbooks where id = p_logbook);
  passtech boolean := exists (select 1 from public.bodies b where b.id = p_body and b.name ilike 'passtech%');
  em text := case when passtech then owner end;
  bd text := case when passtech then null else p_body end;
  required boolean := public.setting('credits_required', 'false') = 'true';
  cid uuid;
begin
  if public.credit_balance(em, bd) < 1 then
    if required then
      raise exception '%', case when passtech then 'no logbook credit: the car owner (' || owner || ') buys one in PassTech Pro, under My account'
                                else (select name from public.bodies where id = p_body) || ' has no logbook credit left: its technical director buys more under My account' end;
    end if;
    return null;
  end if;
  insert into public.credits (account_email, body_id, delta, reason, logbook_id, endorsement_body, note, created_by)
  values (em, bd, -1, 'use', p_logbook, p_body, 'Endorsement', public.current_email())
  returning id into cid;
  return cid;
end $$;

-- endorse_logbook / issue_logbook: as in 20261214000000_endorsements.sql, plus the credit.
create or replace function credit_endorsement() returns trigger
language plpgsql security definer
set search_path = ''
as $$
begin
  if new.status = 'active' and new.credit_id is null and (tg_op = 'INSERT' or old.status is distinct from 'active' or old.record_id is distinct from new.record_id) then
    new.credit_id := public.use_endorsement_credit(new.logbook_id, new.body_id);
  end if;
  return new;
end $$;
drop trigger if exists logbook_numbers_credit on logbook_numbers;
create trigger logbook_numbers_credit before insert or update on logbook_numbers
  for each row execute function credit_endorsement();

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------

revoke execute on function plan_rank, plan_of, body_plan_of, credit_balance, credit_history, use_endorsement_credit,
  credit_endorsement, payment_secret_ok from public, anon, authenticated;
revoke execute on function save_my_profile, my_account, body_account, admin_subscriptions, admin_wanted_plans,
  admin_save_subscription, admin_grant_credits from public, anon;
grant execute on function save_my_profile, my_account, body_account, admin_subscriptions, admin_wanted_plans,
  admin_save_subscription, admin_grant_credits to authenticated;
-- The server's calls (api/paypal.js) come with the public key and the payment secret.
revoke execute on function record_credit_purchase, record_subscription from public;
grant execute on function record_credit_purchase, record_subscription to anon, authenticated;
