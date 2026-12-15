-- Digital logbooks: one logbook per car, endorsed by each body that accepts it.
--
-- A car has one logbook, whatever bodies it races with. It usually starts
-- as a PassTech logbook (issued by scrutineers Frog Racing accredits for the
-- PassTech body), and each sanctioning body that accepts the car adds its
-- own endorsement: its own logbook number, the scrutineer who signed it,
-- and the evidence it rests on:
--   paper      -- a copy of an existing paper logbook, plus a few cage photos:
--                 tube sizes and distances as the paper says, unchecked;
--   documented -- a cage submitted from the Rollcage tool with a photo of
--                 every element, checked against the design by a scrutineer;
--   verified   -- inspected in person.
-- Each body sets the least evidence it endorses on (bodies.logbook_min_level).
-- In-person checks are recorded as 'verification' records, element by
-- element, with what was checked (tube diameter, wall thickness, distances,
-- welds, mounting plates, padding).
--
-- logbook_numbers becomes the endorsements table (it already held each
-- body's number for the car); logbooks.issuing_body stays as the first
-- endorsing body. Logbook QR stickers can now be a body's own (stickers.body_id),
-- all opening the same logbook.
--
-- Nothing had been issued for real before this migration (internal testing),
-- so existing test logbooks are simply recorded as endorsed, verified, by
-- their issuing body.

-- ---------------------------------------------------------------------------
-- Schema
-- ---------------------------------------------------------------------------

alter table bodies add column if not exists logbook_min_level text not null default 'paper'
  check (logbook_min_level in ('paper', 'documented', 'verified'));

alter table logbook_numbers alter column number drop not null;
alter table logbook_numbers
  add column if not exists level text check (level in ('paper', 'documented', 'verified')),
  add column if not exists accreditation_id uuid references accreditations(id),
  add column if not exists record_id uuid references records(id),
  add column if not exists endorsed_by text,
  add column if not exists status text not null default 'active' check (status in ('active', 'withdrawn')),
  add column if not exists withdrawn_at timestamptz,
  add column if not exists withdrawn_reason text;

-- Existing test logbooks: endorsed, verified, by their issuing body.
insert into logbook_numbers (logbook_id, body_id, number, added_at)
select l.id, l.issuing_body, null, l.issued_at from logbooks l
where not exists (select 1 from logbook_numbers n where n.logbook_id = l.id and n.body_id = l.issuing_body);
update logbook_numbers n set level = 'verified', endorsed_by = l.issued_by,
  record_id = (select r.id from records r where r.logbook_id = l.id and r.kind = 'issue' limit 1),
  accreditation_id = (select r.accreditation_id from records r where r.logbook_id = l.id and r.kind = 'issue' limit 1)
from logbooks l where l.id = n.logbook_id and n.level is null;

alter table records drop constraint if exists records_kind_check;
alter table records add constraint records_kind_check
  check (kind in ('issue', 'amendment', 'transfer', 'correction', 'note', 'inspection', 'post_event', 'dnf', 'endorsement', 'verification'));

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------

create or replace function logbook_level_rank(p_level text) returns int
language sql immutable
set search_path = ''
as $$ select case p_level when 'paper' then 1 when 'documented' then 2 when 'verified' then 3 else 0 end $$;

-- A logbook's endorsements, first first: [{ body, bodyName, number, level,
-- by, byName, at, status, withdrawnAt, withdrawnReason }].
create or replace function logbook_endorsements(p_logbook uuid) returns jsonb
language sql stable security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'body', n.body_id, 'bodyName', b.name, 'number', n.number, 'level', coalesce(n.level, 'verified'),
    'by', n.endorsed_by, 'byName', a.name, 'at', n.added_at, 'status', n.status,
    'withdrawnAt', n.withdrawn_at, 'withdrawnReason', n.withdrawn_reason) order by n.added_at), '[]'::jsonb)
  from public.logbook_numbers n
  join public.bodies b on b.id = n.body_id
  left join public.accreditations a on a.id = n.accreditation_id
  where n.logbook_id = p_logbook
$$;

-- What a body endorses on, and its technical director (or Frog Racing) sets it.
create or replace function set_body_logbook_level(p_body text, p_level text) returns void
language plpgsql security definer
set search_path = ''
as $$
begin
  if not (public.is_admin() or public.is_technical_director(p_body)) then raise exception 'not allowed'; end if;
  if public.logbook_level_rank(p_level) = 0 then raise exception 'level: paper, documented or verified'; end if;
  update public.bodies set logbook_min_level = p_level where id = p_body;
end $$;

-- ---------------------------------------------------------------------------
-- Issuing: the logbook and its first endorsement
-- ---------------------------------------------------------------------------

-- p = { vin, body (the endorsing body), level, ownerEmail, ownerName,
-- bodyNumber, vehicle, allowDuplicate, record }.
create or replace function issue_logbook(p jsonb) returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  acc public.accreditations;
  lb public.logbooks;
  bd public.bodies;
  v text := nullif(upper(regexp_replace(coalesce(p ->> 'vin', ''), '\s', '', 'g')), '');
  is_vin boolean;
  owner text := lower(trim(coalesce(p ->> 'ownerEmail', '')));
  lvl text := coalesce(nullif(p ->> 'level', ''), 'verified');
  matches text;
  rid uuid;
begin
  acc := public.my_accreditation(p ->> 'body');
  if acc.id is null then raise exception 'not an active scrutineer of %', p ->> 'body'; end if;
  if not public.accreditation_can(acc, 'issue_logbooks') then raise exception 'you aren''t allowed to issue logbooks -- ask your technical director'; end if;
  select * into bd from public.bodies where id = acc.body_id;
  if public.logbook_level_rank(lvl) = 0 then raise exception 'evidence: paper, documented or verified'; end if;
  if public.logbook_level_rank(lvl) < public.logbook_level_rank(bd.logbook_min_level) then
    raise exception '% endorses logbooks on % evidence or better', bd.name, bd.logbook_min_level;
  end if;
  if owner !~ '^[^@\s]+@[^@\s]+$' then raise exception 'the owner''s email is needed'; end if;
  is_vin := coalesce(v ~ '^[A-HJ-NPR-Z0-9]{17}$', false);
  if is_vin and exists (select 1 from public.logbooks where vin = v and has_vin and status <> 'closed') then
    raise exception 'this car (VIN %) already has a logbook: endorse that one instead', v;
  end if;
  if not coalesce((p ->> 'allowDuplicate')::boolean, false) then
    select string_agg(digital_number, ', ') into matches from public.logbooks l
    where l.status <> 'closed' and not is_vin and (
      (v is not null and l.vin = v)
      or (l.owner_email = owner and lower(coalesce(l.make, '')) = lower(coalesce(p #>> '{vehicle,make}', ''))
          and lower(coalesce(l.model, '')) = lower(coalesce(p #>> '{vehicle,model}', ''))
          and coalesce(l.year, '') = coalesce(p #>> '{vehicle,year}', '')));
    if matches is not null then raise exception 'possible duplicate of %', matches; end if;
  end if;
  insert into public.logbooks (digital_number, vin, has_vin, issuing_body, owner_email, owner_name, make, model, year, car_name, issued_by)
  values (public.new_digital_number(), v, is_vin, acc.body_id, owner, nullif(p ->> 'ownerName', ''),
          nullif(p #>> '{vehicle,make}', ''), nullif(p #>> '{vehicle,model}', ''), nullif(p #>> '{vehicle,year}', ''),
          nullif(p #>> '{vehicle,name}', ''), acc.email)
  returning * into lb;
  insert into public.records (logbook_id, kind, body, author_email, accreditation_id, seq, hash)
  values (lb.id, 'issue', coalesce(p -> 'record', '{}'::jsonb) || jsonb_build_object('endorsement',
            jsonb_build_object('body', acc.body_id, 'number', nullif(p ->> 'bodyNumber', ''), 'level', lvl)),
          acc.email, acc.id, 0, '')
  returning id into rid;
  insert into public.logbook_numbers (logbook_id, body_id, number, level, accreditation_id, record_id, endorsed_by)
  values (lb.id, acc.body_id, nullif(p ->> 'bodyNumber', ''), lvl, acc.id, rid, acc.email);
  return jsonb_build_object('id', lb.id, 'digitalNumber', lb.digital_number, 'publicToken', lb.public_token);
end $$;

-- ---------------------------------------------------------------------------
-- Endorsing an existing logbook, and withdrawing an endorsement
-- ---------------------------------------------------------------------------

create or replace function endorse_logbook(p_logbook uuid, p_body text, p_number text, p_level text, p_note text default null)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  acc public.accreditations;
  lb public.logbooks;
  bd public.bodies;
  num text := nullif(trim(coalesce(p_number, '')), '');
  rid uuid;
begin
  acc := public.my_accreditation(p_body);
  if acc.id is null then raise exception 'not an active scrutineer of %', p_body; end if;
  if not public.accreditation_can(acc, 'issue_logbooks') then raise exception 'you aren''t allowed to endorse logbooks -- ask your technical director'; end if;
  select * into bd from public.bodies where id = acc.body_id;
  select * into lb from public.logbooks where id = p_logbook;
  if lb.id is null then raise exception 'no such logbook'; end if;
  if lb.status <> 'active' then raise exception 'this logbook is %', lb.status; end if;
  if exists (select 1 from public.logbook_numbers where logbook_id = lb.id and body_id = acc.body_id and status = 'active') then
    raise exception '% has already endorsed this logbook', bd.name;
  end if;
  if public.logbook_level_rank(p_level) = 0 then raise exception 'evidence: paper, documented or verified'; end if;
  if public.logbook_level_rank(p_level) < public.logbook_level_rank(bd.logbook_min_level) then
    raise exception '% endorses logbooks on % evidence or better', bd.name, bd.logbook_min_level;
  end if;
  if num is not null and exists (select 1 from public.logbook_numbers where body_id = acc.body_id and number = num and logbook_id <> lb.id) then
    raise exception '% logbook number % is already used', bd.name, num;
  end if;
  insert into public.records (logbook_id, kind, body, author_email, accreditation_id, seq, hash)
  values (lb.id, 'endorsement', jsonb_build_object('body', acc.body_id, 'number', num, 'level', p_level, 'note', nullif(p_note, '')),
          acc.email, acc.id, 0, '')
  returning id into rid;
  insert into public.logbook_numbers (logbook_id, body_id, number, level, accreditation_id, record_id, endorsed_by, added_at, status, withdrawn_at, withdrawn_reason)
  values (lb.id, acc.body_id, num, p_level, acc.id, rid, acc.email, now(), 'active', null, null)
  on conflict (logbook_id, body_id) do update set number = excluded.number, level = excluded.level, accreditation_id = excluded.accreditation_id,
    record_id = excluded.record_id, endorsed_by = excluded.endorsed_by, added_at = excluded.added_at,
    status = 'active', withdrawn_at = null, withdrawn_reason = null;
  return public.logbook_endorsements(lb.id);
end $$;

-- A body takes its endorsement back (its technical director, or Frog Racing):
-- recorded as a note on the logbook, which stays.
create or replace function withdraw_endorsement(p_logbook uuid, p_body text, p_reason text) returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  acc public.accreditations;
begin
  if not (public.is_admin() or public.is_technical_director(p_body)) then raise exception 'only the body''s technical director withdraws its endorsement'; end if;
  if coalesce(trim(p_reason), '') = '' then raise exception 'say why'; end if;
  if not exists (select 1 from public.logbook_numbers where logbook_id = p_logbook and body_id = p_body and status = 'active') then
    raise exception 'that body hasn''t endorsed this logbook';
  end if;
  acc := public.my_accreditation(p_body);
  if acc.id is null then
    select a.* into acc from public.accreditations a where a.email = public.current_email() and public.accreditation_active(a) order by a.granted_at limit 1;
  end if;
  if acc.id is null then raise exception 'a record needs an accreditation to sign it'; end if;
  insert into public.records (logbook_id, kind, body, author_email, accreditation_id, seq, hash)
  values (p_logbook, 'note', jsonb_build_object('withdrawnEndorsement', p_body, 'note', 'Endorsement withdrawn: ' || p_reason), acc.email, acc.id, 0, '');
  update public.logbook_numbers set status = 'withdrawn', withdrawn_at = now(), withdrawn_reason = p_reason
  where logbook_id = p_logbook and body_id = p_body;
  return public.logbook_endorsements(p_logbook);
end $$;

-- ---------------------------------------------------------------------------
-- Verification in person, element by element
-- ---------------------------------------------------------------------------

-- p_items = [{ element, name, checks: [...], ok, note }]; checks among
-- diameter, wall, distances, welds, mounts, padding. A verification by a
-- scrutineer of any body that endorsed the logbook (or of PassTech).
create or replace function add_verification(p_logbook uuid, p_body text, p_items jsonb, p_note text default null)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  acc public.accreditations;
  lb public.logbooks;
  rec public.records;
  bad text;
begin
  acc := public.my_accreditation(p_body);
  if acc.id is null then raise exception 'not an active scrutineer of %', p_body; end if;
  if not public.accreditation_can(acc, 'add_logbook_entries') then raise exception 'you aren''t allowed to add logbook entries -- ask your technical director'; end if;
  select * into lb from public.logbooks where id = p_logbook;
  if lb.id is null then raise exception 'no such logbook'; end if;
  if lb.status = 'closed' then raise exception 'this logbook is closed'; end if;
  if jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then raise exception 'tick at least one element you checked'; end if;
  select c into bad from jsonb_array_elements(p_items) i, jsonb_array_elements_text(coalesce(i -> 'checks', '[]'::jsonb)) c
  where c not in ('diameter', 'wall', 'distances', 'welds', 'mounts', 'padding') limit 1;
  if bad is not null then raise exception 'unknown check %', bad; end if;
  if exists (select 1 from jsonb_array_elements(p_items) i where coalesce(i ->> 'element', '') = ''
             or jsonb_array_length(coalesce(i -> 'checks', '[]'::jsonb)) = 0) then
    raise exception 'each element needs what was checked';
  end if;
  insert into public.records (logbook_id, kind, body, author_email, accreditation_id, seq, hash)
  values (p_logbook, 'verification', jsonb_build_object('items', p_items, 'note', nullif(p_note, '')), acc.email, acc.id, 0, '')
  returning * into rec;
  return jsonb_build_object('id', rec.id, 'seq', rec.seq, 'hash', rec.hash);
end $$;

-- ---------------------------------------------------------------------------
-- Reading: endorsements everywhere a logbook shows
-- ---------------------------------------------------------------------------

create or replace function logbook_full(p_id uuid) returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  lb public.logbooks;
begin
  select * into lb from public.logbooks where id = p_id;
  if lb.id is null or not public.can_read_logbook(lb.id) then raise exception 'no such logbook'; end if;
  return jsonb_build_object(
    'logbook', to_jsonb(lb) - case when lb.owner_email = public.current_email() then '' else 'public_token' end,
    'bodyNumbers', (select coalesce(jsonb_object_agg(n.body_id, n.number), '{}'::jsonb) from public.logbook_numbers n where n.logbook_id = lb.id and n.number is not null),
    'endorsements', public.logbook_endorsements(lb.id),
    'records', (select coalesce(jsonb_agg(jsonb_build_object(
        'id', r.id, 'seq', r.seq, 'kind', r.kind, 'body', r.body, 'createdAt', r.created_at, 'corrects', r.corrects,
        'authorEmail', r.author_email, 'authorName', a.name, 'license', a.license_number, 'authorBody', a.body_id,
        'eventId', r.event_id, 'eventName', e.name, 'eventStartsOn', e.starts_on,
        'hash', r.hash, 'prevHash', r.prev_hash) order by r.seq), '[]'::jsonb)
      from public.records r
      join public.accreditations a on a.id = r.accreditation_id
      left join public.events e on e.id = r.event_id
      where r.logbook_id = lb.id));
end $$;

create or replace function my_garage() returns jsonb
language sql stable security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', l.id, 'digitalNumber', l.digital_number, 'vin', l.vin, 'body', l.issuing_body, 'status', l.status,
    'publicToken', l.public_token, 'publicEnabled', l.public_enabled, 'privacy', public.privacy_norm(l.privacy),
    'bodyNumbers', (select coalesce(jsonb_object_agg(n.body_id, n.number), '{}'::jsonb) from public.logbook_numbers n where n.logbook_id = l.id and n.number is not null),
    'endorsements', public.logbook_endorsements(l.id),
    'vehicle', (select r.body -> 'vehicle' from public.records r where r.logbook_id = l.id and r.kind = 'issue')
  ) order by l.issued_at), '[]'::jsonb)
  from public.logbooks l where l.owner_email = public.current_email()
$$;

-- The public view lists every endorsement (not who signed it: a scrutineer's
-- name shows on the records, as before).
create or replace function public_logbook(p_token text) returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  lb public.logbooks;
  pv jsonb;
  shown_vin text;
begin
  select * into lb from public.logbooks where public_token = p_token and public_enabled;
  if lb.id is null then return null; end if;
  pv := public.privacy_norm(lb.privacy);
  shown_vin := case pv ->> 'vin' when 'full' then lb.vin
                    when 'partial' then repeat('*', greatest(length(lb.vin) - 6, 0)) || right(lb.vin, 6) end;
  return jsonb_build_object(
    'digitalNumber', lb.digital_number,
    'vin', shown_vin,
    'body', lb.issuing_body,
    'bodyName', (select name from public.bodies where id = lb.issuing_body),
    'status', lb.status,
    'issuedAt', lb.issued_at,
    'shows', jsonb_build_object('model3d', pv -> 'model_3d', 'tubing', pv -> 'tubing'),
    'bodyNumbers', (select coalesce(jsonb_object_agg(n.body_id, n.number), '{}'::jsonb) from public.logbook_numbers n where n.logbook_id = lb.id and n.number is not null and n.status = 'active'),
    'endorsements', (select coalesce(jsonb_agg(e - 'by' - 'byName'), '[]'::jsonb) from jsonb_array_elements(public.logbook_endorsements(lb.id)) e),
    'records', (select coalesce(jsonb_agg(jsonb_build_object(
        'seq', r.seq, 'kind', r.kind, 'createdAt', r.created_at, 'author', a.name, 'license', a.license_number,
        'authorBody', a.body_id, 'hash', r.hash, 'prevHash', r.prev_hash,
        'body', public.public_record_body(r.body, pv)) order by r.seq), '[]'::jsonb)
      from public.records r join public.accreditations a on a.id = r.accreditation_id
      where r.logbook_id = lb.id));
end $$;

-- Search: a body filter finds every logbook that body endorsed.
create or replace function search_logbooks(f jsonb) returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  t text := '%' || coalesce(nullif(trim(f ->> 'text'), ''), '') || '%';
  has_text boolean := coalesce(nullif(trim(f ->> 'text'), ''), '') <> '';
  issuer text := '%' || coalesce(nullif(trim(f ->> 'issuer'), ''), '') || '%';
  has_issuer boolean := coalesce(nullif(trim(f ->> 'issuer'), ''), '') <> '';
  mine boolean := coalesce((f ->> 'mine')::boolean, false);
begin
  if not (public.is_admin() or public.is_scrutineer()) then raise exception 'not allowed'; end if;
  return coalesce((select jsonb_agg(x order by x ->> 'issuedAt' desc) from (
    select jsonb_build_object(
      'id', l.id, 'digitalNumber', l.digital_number, 'vin', l.vin, 'hasVin', l.has_vin, 'body', l.issuing_body,
      'status', l.status, 'make', l.make, 'model', l.model, 'year', l.year, 'carName', l.car_name,
      'ownerName', l.owner_name, 'ownerEmail', l.owner_email, 'issuedAt', l.issued_at,
      'issuedBy', jsonb_build_object('name', a.name, 'email', ir.author_email),
      'publicToken', l.public_token, 'publicEnabled', l.public_enabled,
      'photo', coalesce(
        (select coalesce(r.body -> 'vehiclePhotos' -> 'front' ->> 'sha256', r.body -> 'vehiclePhotos' -> 'rear' ->> 'sha256')
          from public.records r
          where r.logbook_id = l.id and jsonb_typeof(r.body -> 'vehiclePhotos') = 'object'
            and coalesce(r.body -> 'vehiclePhotos' -> 'front' ->> 'sha256', r.body -> 'vehiclePhotos' -> 'rear' ->> 'sha256') is not null
          order by r.seq desc limit 1),
        (select p ->> 'sha256'
          from public.records r, jsonb_array_elements(case when jsonb_typeof(r.body -> 'pictures') = 'array' then r.body -> 'pictures' else '[]' end) p
          where r.logbook_id = l.id and p ->> 'sha256' is not null
          order by r.seq desc, (p ->> 'category' = 'overview') desc nulls last limit 1)),
      'bodyNumbers', (select coalesce(jsonb_object_agg(n.body_id, n.number), '{}'::jsonb) from public.logbook_numbers n where n.logbook_id = l.id and n.number is not null),
      'endorsements', public.logbook_endorsements(l.id)) as x
    from public.logbooks l
    left join public.records ir on ir.logbook_id = l.id and ir.kind = 'issue'
    left join public.accreditations a on a.id = ir.accreditation_id
    where (not has_text or l.digital_number ilike t or l.vin ilike t or l.car_name ilike t or l.make ilike t
           or l.model ilike t or l.owner_name ilike t or l.owner_email ilike t
           or exists (select 1 from public.logbook_numbers n where n.logbook_id = l.id and n.number ilike t))
      and (coalesce(f ->> 'body', '') = '' or exists (select 1 from public.logbook_numbers n where n.logbook_id = l.id and n.body_id = f ->> 'body' and n.status = 'active'))
      and (coalesce(f ->> 'make', '') = '' or l.make ilike '%' || (f ->> 'make') || '%')
      and (coalesce(f ->> 'model', '') = '' or l.model ilike '%' || (f ->> 'model') || '%')
      and (coalesce(f ->> 'year', '') = '' or l.year = f ->> 'year')
      and (coalesce(f ->> 'owner', '') = '' or l.owner_name ilike '%' || (f ->> 'owner') || '%' or l.owner_email ilike '%' || (f ->> 'owner') || '%')
      and (coalesce(f ->> 'status', '') = '' or l.status = f ->> 'status')
      and (not has_issuer or a.name ilike issuer or ir.author_email ilike issuer)
      and (not mine or ir.author_email = public.current_email()
           or exists (select 1 from public.logbook_numbers n where n.logbook_id = l.id and n.endorsed_by = public.current_email()))
    order by l.issued_at desc limit 50) s), '[]'::jsonb);
end $$;

-- ---------------------------------------------------------------------------
-- Stickers: a logbook's QR sticker can be a body's own (p.body), for a body
-- that endorsed it; every one opens the same logbook.
-- ---------------------------------------------------------------------------

create or replace function issue_sticker(p jsonb) returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  k text := p ->> 'kind';
  annual boolean := coalesce((p ->> 'annual')::boolean, false);
  lb public.logbooks;
  sh public.tech_sheets;
  ev public.events;
  acc public.accreditations;
  s public.stickers;
  app public.sticker_applications;
  r public.sticker_code_reservations;
  key text := p ->> 'item';
  rcode text := nullif(public.sticker_code(p ->> 'code'), '');
  t timestamptz := public.offline_time(p);
  it jsonb;
  dec jsonb;
  gear jsonb;
  photos jsonb;
  snap jsonb;
  body text;
  disc text;
  yr int;
begin
  if rcode is not null and not ((k = 'gear' and not annual) or k = 'car') then
    raise exception 'a reserved sticker code is only for an event''s gear and car stickers';
  end if;
  if k = 'logbook' then
    select * into lb from public.logbooks where id = (p ->> 'logbook')::uuid;
    if lb.id is null then raise exception 'no such logbook'; end if;
    if not public.is_scrutineer() then raise exception 'only scrutineers issue stickers'; end if;
    if lb.status <> 'active' then raise exception 'this logbook is %', lb.status; end if;
    -- The car's own sticker (its first endorsing body), or a body's own
    -- sticker -- a body that endorsed the logbook; all open the same logbook.
    body := coalesce(nullif(p ->> 'body', ''), lb.issuing_body);
    if not exists (select 1 from public.logbook_numbers n where n.logbook_id = lb.id and n.body_id = body and n.status = 'active') then
      raise exception 'that body hasn''t endorsed this logbook';
    end if;
    if nullif(p ->> 'body', '') is not null and (public.my_accreditation(body)).id is null and not public.is_admin() then
      raise exception 'only its own scrutineers issue a body''s stickers';
    end if;
    snap := jsonb_build_object('digitalNumber', lb.digital_number, 'make', lb.make, 'model', lb.model, 'year', lb.year);
  elsif k = 'gear' and annual then
    body := nullif(p ->> 'body', '');
    disc := nullif(p ->> 'discipline', '');
    if body is null or not exists (select 1 from public.bodies b where b.id = body and b.disabled_at is null and b.deleted_at is null) then
      raise exception 'pick the sanctioning body';
    end if;
    if (public.my_accreditation(body)).id is null and not public.is_admin() then raise exception 'only its own scrutineers issue a body''s stickers'; end if;
    if not public.has_permission_in(body, disc, 'issue_annual_stickers') then raise exception 'you aren''t allowed to issue annual stickers'; end if;
    yr := coalesce(nullif(p ->> 'season', '')::int, extract(year from now())::int);
    if disc is null and exists (select 1 from public.body_disciplines d where d.body_id = body and d.archived_at is null) then raise exception 'pick the discipline'; end if;
    if disc is not null and not exists (select 1 from public.body_disciplines d where d.body_id = body and d.id = disc) then raise exception 'no such discipline'; end if;
    gear := p -> 'gear';
    if gear is null or not public.sticker_gear(gear ->> 'category') then
      raise exception 'stickers go on helmets, HANS devices, seats, fire extinguishers and fire suppression systems';
    end if;
    photos := public.sticker_photo_list(p -> 'photos');
    if not public.sticker_photos_ok(photos) then raise exception 'a gear sticker needs a photo of the item and one of its tag or label'; end if;
    if p ? 'application' then
      select * into app from public.sticker_applications where id = (p ->> 'application')::uuid;
      if app.id is null or app.body_id <> body or app.status <> 'pending' then raise exception 'that application isn''t pending for this body'; end if;
    end if;
    snap := jsonb_build_object('category', gear ->> 'category', 'label', nullif(p ->> 'label', ''), 'occupant', null,
      'gear', gear - 'photoDataUrls' - 'key' - 'stickerCode', 'photos', photos, 'driver', coalesce(nullif(p ->> 'owner', ''), app.owner_name));
  elsif k in ('gear', 'car') then
    if nullif(p ->> 'techSheet', '') is not null then
      select * into sh from public.tech_sheets where id = (p ->> 'techSheet')::uuid;
    elsif nullif(p ->> 'event', '') is not null and trim(coalesce(p ->> 'carNumber', '')) <> '' then
      -- A sheet created offline: the device knows its event and car number, not its id.
      select * into sh from public.tech_sheets where event_id = (p ->> 'event')::uuid and car_number = trim(p ->> 'carNumber');
    end if;
    if sh.id is null then raise exception 'save the tech sheet first'; end if;
    select * into ev from public.events where id = sh.event_id;
    if public.event_role(ev.id) is null and not public.is_admin() then raise exception 'only the event''s staff issue its stickers'; end if;
    -- A reserved code: issued once; sending the same sticker again (a retried sync) returns it unchanged.
    if rcode is not null then
      select * into s from public.stickers where stickers.code = rcode;
      if s.code is not null then
        if s.issued_by = public.current_email() and s.kind = k and s.tech_sheet_id = sh.id
           and (k = 'car' or s.item_key = key) then
          return public.sticker_json(s);
        end if;
        raise exception 'sticker code % is already on another sticker', rcode;
      end if;
      select * into r from public.sticker_code_reservations where sticker_code_reservations.code = rcode;
      if r.code is null or r.reserved_by <> public.current_email() or r.event_id <> ev.id then
        raise exception 'sticker code % isn''t one you reserved for this event', rcode;
      end if;
      if r.used_at is not null then raise exception 'sticker code % is already used', rcode; end if;
    end if;
    body := ev.body_id;
    disc := ev.discipline;
    yr := extract(year from ev.starts_on)::int;
    if k = 'gear' then
      it := sh.inspection -> 'items' -> key;
      dec := sh.competitor -> 'items' -> key;
      if coalesce(it ->> 'result', '') <> 'pass' then raise exception 'mark this line Pass and save the sheet first'; end if;
      gear := coalesce(it -> 'gear', dec -> 'gear');
      if gear is null or not public.sticker_gear(gear ->> 'category') then
        raise exception 'stickers go on helmets, HANS devices, seats, fire extinguishers and fire suppression systems';
      end if;
      select public.sticker_photo_list(coalesce(jsonb_agg(x), '[]'::jsonb)) into photos
      from jsonb_array_elements(coalesce(dec -> 'photos', '[]'::jsonb) || coalesce(it -> 'photos', '[]'::jsonb)) x
      -- (Not a team photo the scrutineer removed from the line.)
      where not coalesce(it -> 'removedPhotos', '[]'::jsonb) ? (x ->> 'sha256');
      if not public.sticker_photos_ok(photos) then raise exception 'a gear sticker needs a photo of the item and one of its tag or label'; end if;
      snap := jsonb_build_object('category', gear ->> 'category', 'label', coalesce(nullif(p ->> 'label', ''), key),
        'occupant', case when key like '%.codriver' then 'codriver' when key like '%.driver' then 'driver' else null end,
        'gear', gear - 'photoDataUrls' - 'key' - 'stickerCode', 'photos', photos, 'carNumber', sh.car_number,
        'driver', case when key like '%.codriver' then sh.header ->> 'codriver' else sh.header ->> 'driver' end);
    else
      if sh.status <> 'passed' then raise exception 'the car must pass tech first'; end if;
      select coalesce(jsonb_agg(jsonb_build_object('sha256', x ->> 'sha256', 'kind', 'car')), '[]'::jsonb) into photos
      from jsonb_array_elements(coalesce(sh.competitor -> 'pictures' -> 'car', '[]'::jsonb) || coalesce(sh.inspection -> 'pictures' -> 'car', '[]'::jsonb)) x
      where x ->> 'sha256' ~ '^[0-9a-f]{64}$';
      snap := jsonb_build_object('carNumber', sh.car_number, 'class', sh.header ->> 'class',
        'make', sh.header ->> 'make', 'model', sh.header ->> 'model', 'year', sh.header ->> 'year',
        'driver', sh.header ->> 'driver', 'codriver', sh.header ->> 'codriver', 'photos', photos);
    end if;
  else
    raise exception 'kind: logbook, gear or car';
  end if;

  acc := public.my_accreditation_for(body, disc);
  if acc.id is null then
    select a.* into acc from public.accreditations a
    where a.email = public.current_email() and public.accreditation_active(a) order by a.granted_at limit 1;
  end if;
  if acc.id is null and not public.is_admin() then raise exception 'not an active scrutineer'; end if;

  insert into public.stickers (code, kind, logbook_id, tech_sheet_id, event_id, body_id, discipline, item_key, snapshot, issued_by, accreditation_id, season, issued_at)
  values (coalesce(rcode, public.new_sticker_code()), k, lb.id, sh.id, ev.id, body, disc, case when k = 'gear' and not annual then key end, snap,
          public.current_email(), acc.id, case when k = 'gear' then yr end, t)
  returning * into s;
  if rcode is not null then
    update public.sticker_code_reservations set used_at = now() where sticker_code_reservations.code = s.code;
  end if;
  insert into public.sticker_photos (code, sha256, kind)
  select s.code, x ->> 'sha256', x ->> 'kind' from jsonb_array_elements(coalesce(snap -> 'photos', '[]'::jsonb)) x
  on conflict do nothing;

  update public.stickers set voided_at = now(), voided_by = public.current_email(), void_reason = 'replaced', replaced_by = s.code
  where stickers.code <> s.code and voided_at is null and (
    (k = 'gear' and not annual and kind = 'gear' and tech_sheet_id = sh.id and item_key = key)
    or (k = 'gear' and annual and kind = 'gear' and stickers.code = public.sticker_code(p ->> 'replaces') and body_id = body and discipline is not distinct from disc and (season = yr or public.sticker_seasonless(body)))
    or (k = 'car' and kind = 'car' and tech_sheet_id = sh.id)
    or (k = 'logbook' and kind = 'logbook' and logbook_id = lb.id and body_id is not distinct from body and coalesce((p ->> 'replace')::boolean, false)));
  if app.id is not null then
    update public.sticker_applications set status = 'issued', sticker_code = s.code, handled_by = public.current_email(), handled_at = now()
    where id = app.id;
  end if;
  return public.sticker_json(s);
end $$;

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------

revoke execute on function logbook_level_rank, logbook_endorsements, set_body_logbook_level, endorse_logbook,
  withdraw_endorsement, add_verification from public, anon;
grant execute on function logbook_level_rank, logbook_endorsements, set_body_logbook_level, endorse_logbook,
  withdraw_endorsement, add_verification to authenticated;
