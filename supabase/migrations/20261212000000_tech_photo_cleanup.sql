-- Event tech sheet photos are deleted some days after the event (app_settings 'tech_photo_days',
-- default 30). The sheets themselves stay (results, notes, signatures: small); only their photos go,
-- and the sheet records when (tech_sheets.photos_purged_at). A photo is kept while anything still
-- uses it:
--  - a tech sheet of an event not past its retention yet, or an annual inspection (no event);
--  - a tech sheet whose inspection went into a car's digital logbook, unless app_settings
--    'tech_photo_keep_logbook' is 'false';
--  - a gear sticker or an annual car sticker (they show their photos; an event's car sticker
--    expires with the event, so it doesn't keep them), or an annual sticker application.
--
-- The cleanup is api/cleanup-tech-photos.js, a daily Vercel cron job: expired_tech_photos() lists
-- what may go (with the cron secret, app_settings 'digest_secret' -- the same as the digest's), it
-- deletes those files through the Storage API, then finish_tech_photo_cleanup() marks the sheets.
-- No service key: the storage policies below let anyone delete (and see) only a photo that is due
-- to go -- which is exactly what the job does.

alter table tech_sheets add column if not exists photos_purged_at timestamptz;

create or replace function setting(p_key text, p_default text) returns text
language sql stable security definer
set search_path = ''
as $$ select coalesce((select s.value from public.app_settings s where s.key = p_key), p_default) $$;

-- The event tech sheets past their photo retention, and not kept for a logbook.
create or replace function tech_sheet_photos_due(s public.tech_sheets) returns boolean
language sql stable security definer
set search_path = ''
as $$
  select s.event_id is not null
    and exists (select 1 from public.events e where e.id = s.event_id
                and e.ends_on + make_interval(days => public.setting('tech_photo_days', '30')::int) < current_date)
    and not (public.setting('tech_photo_keep_logbook', 'true') = 'true' and exists (
      select 1 from public.records r where r.kind = 'inspection' and r.body ->> 'techSheet' = s.id::text))
$$;

-- Whether a stored tech sheet photo is due to go: some sheet past retention holds it, and nothing
-- that keeps photos does.
create or replace function tech_photo_expired(p_name text) returns boolean
language sql stable security definer
set search_path = ''
as $$
  select p_name ~ '^[0-9a-f]{64}$'
    and exists (select 1 from public.tech_sheets s
                where strpos(coalesce(s.competitor::text, '') || coalesce(s.inspection::text, ''), p_name) > 0 and public.tech_sheet_photos_due(s))
    and not exists (select 1 from public.tech_sheets s
                where strpos(coalesce(s.competitor::text, '') || coalesce(s.inspection::text, ''), p_name) > 0 and not public.tech_sheet_photos_due(s))
    and not exists (select 1 from public.sticker_photos sp join public.stickers st on st.code = sp.code
                where sp.sha256 = p_name and (st.kind <> 'car' or st.event_id is null))
    and not exists (select 1 from public.sticker_applications a where strpos(a.photos::text, p_name) > 0)
$$;

-- What the cleanup may delete now (at most p_limit names).
create or replace function expired_tech_photos(p_secret text, p_limit int default 1000) returns text[]
language plpgsql stable security definer
set search_path = ''
as $$
declare secret text := (select s.value from public.app_settings s where s.key = 'digest_secret');
begin
  if secret is null or length(secret) < 16 or p_secret is distinct from secret then raise exception 'not allowed'; end if;
  return array(select o.name from storage.objects o
               where o.bucket_id = 'tech-sheet-photos' and public.tech_photo_expired(o.name)
               order by o.created_at limit greatest(1, least(coalesce(p_limit, 1000), 5000)));
end $$;

-- After deleting: marks the sheets past retention with no photo left to delete (one still used by a
-- sticker stays, and doesn't hold the mark back). Returns how many.
create or replace function finish_tech_photo_cleanup(p_secret text) returns int
language plpgsql security definer
set search_path = ''
as $$
declare
  secret text := (select s.value from public.app_settings s where s.key = 'digest_secret');
  n int;
begin
  if secret is null or length(secret) < 16 or p_secret is distinct from secret then raise exception 'not allowed'; end if;
  update public.tech_sheets s set photos_purged_at = now()
  where s.photos_purged_at is null and public.tech_sheet_photos_due(s)
    and not exists (select 1 from storage.objects o where o.bucket_id = 'tech-sheet-photos'
                    and strpos(coalesce(s.competitor::text, '') || coalesce(s.inspection::text, ''), o.name) > 0
                    and public.tech_photo_expired(o.name));
  get diagnostics n = row_count;
  return n;
end $$;

drop policy if exists tech_sheet_photos_expired_read on storage.objects;
create policy tech_sheet_photos_expired_read on storage.objects for select to anon, authenticated
  using (bucket_id = 'tech-sheet-photos' and public.tech_photo_expired(name));
drop policy if exists tech_sheet_photos_expired_delete on storage.objects;
create policy tech_sheet_photos_expired_delete on storage.objects for delete to anon, authenticated
  using (bucket_id = 'tech-sheet-photos' and public.tech_photo_expired(name));

-- A sheet says when its photos were removed.
create or replace function tech_sheet_json(s public.tech_sheets) returns jsonb
language sql stable
set search_path = ''
as $$
  select jsonb_build_object('id', s.id, 'event', s.event_id, 'carNumber', s.car_number, 'entry', s.entry_id,
    'templateId', s.template_id, 'template', s.template, 'variant', s.variant, 'header', s.header,
    'competitor', s.competitor, 'inspection', s.inspection, 'status', s.status,
    'submittedBy', s.submitted_by, 'submittedAt', s.submitted_at, 'inspectedBy', s.inspected_by,
    'inspectedAt', s.inspected_at, 'updatedAt', s.updated_at,
    'lockedBy', case when s.locked_until > now() then s.locked_by end,
    'photosPurgedAt', s.photos_purged_at)
$$;

revoke execute on function setting, tech_sheet_photos_due from public, anon, authenticated;
revoke execute on function tech_photo_expired from public;
grant execute on function tech_photo_expired to anon, authenticated;
revoke execute on function expired_tech_photos, finish_tech_photo_cleanup from public, authenticated;
grant execute on function expired_tech_photos, finish_tech_photo_cleanup to anon;
