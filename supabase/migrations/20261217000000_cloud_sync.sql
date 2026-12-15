-- Cloud sync for Pro accounts: the Rollcage tool's library and PassTech's My gear (pieces of gear,
-- gear sets) and tech sheet drafts, kept online so they're the same on every device.
--
-- Each synced thing is one JSON file in the private 'cloud-sync' bucket, at
--   <the account's user id>/<kind>/<item id>.json
-- (photos inside, as the apps keep them), and one row in sync_items saying when it last changed
-- and whether it was deleted (a deleted one keeps its row, so other devices delete their copy).
--
-- Writing needs Pro user or better (plan_of: Pro user, Fabricator Pro, Club Pro; system admins
-- have Club Pro). Reading and deleting your own files always works: on Free again, what was
-- synced stays readable and can be removed, it just stops syncing.
-- An account's files are capped (app_settings 'sync_quota_mb', default 1024 MB).

create table if not exists sync_items (
  owner uuid not null default auth.uid() references auth.users(id) on delete cascade,
  kind text not null check (kind in ('rollcage', 'gear_item', 'gear_set', 'tech_sheet')),
  item_id text not null check (item_id ~ '^[A-Za-z0-9_.-]{1,120}$'),
  name text check (length(name) <= 200),
  updated_at timestamptz not null,
  deleted boolean not null default false,
  size bigint not null default 0 check (size >= 0),
  synced_at timestamptz not null default now(),
  primary key (owner, kind, item_id)
);

alter table sync_items enable row level security;

-- Whether the caller's plan includes cloud sync.
create or replace function can_sync() returns boolean
language sql stable security definer
set search_path = ''
as $$ select public.current_email() is not null
          and public.plan_rank(public.plan_of(public.current_email()) ->> 'plan') >= 1 $$;

-- Whether a row's new size keeps the caller under their quota.
create or replace function sync_quota_ok(p_kind text, p_item text, p_size bigint) returns boolean
language sql stable security definer
set search_path = ''
as $$
  select coalesce((select sum(size) from public.sync_items
                   where owner = auth.uid() and not deleted and not (kind = p_kind and item_id = p_item)), 0)
         + p_size <= coalesce(nullif(public.setting('sync_quota_mb', ''), '')::bigint, 1024) * 1024 * 1024
$$;

create policy sync_items_read on sync_items for select to authenticated
  using (owner = auth.uid());
create policy sync_items_add on sync_items for insert to authenticated
  with check (owner = auth.uid() and public.can_sync() and (deleted or public.sync_quota_ok(kind, item_id, size)));
create policy sync_items_change on sync_items for update to authenticated
  using (owner = auth.uid())
  with check (owner = auth.uid() and public.can_sync() and (deleted or public.sync_quota_ok(kind, item_id, size)));

revoke all on sync_items from anon, authenticated;
grant select, insert, update on sync_items to authenticated;

-- What the apps show: { canSync, plan, count, bytes, quotaBytes }.
create or replace function my_sync_status() returns jsonb
language sql stable security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'canSync', public.can_sync(),
    'plan', public.plan_of(public.current_email()) ->> 'plan',
    'count', (select count(*) from public.sync_items where owner = auth.uid() and not deleted),
    'bytes', (select coalesce(sum(size), 0) from public.sync_items where owner = auth.uid() and not deleted),
    'quotaBytes', coalesce(nullif(public.setting('sync_quota_mb', ''), '')::bigint, 1024) * 1024 * 1024)
$$;

-- The files: private, 50 MB at most each, under the owner's own folder.
insert into storage.buckets (id, name, public, file_size_limit) values ('cloud-sync', 'cloud-sync', false, 52428800)
  on conflict (id) do nothing;

create policy cloud_sync_read on storage.objects for select to authenticated
  using (bucket_id = 'cloud-sync' and (storage.foldername(name))[1] = auth.uid()::text);
create policy cloud_sync_upload on storage.objects for insert to authenticated
  with check (bucket_id = 'cloud-sync' and (storage.foldername(name))[1] = auth.uid()::text and public.can_sync());
create policy cloud_sync_replace on storage.objects for update to authenticated
  using (bucket_id = 'cloud-sync' and (storage.foldername(name))[1] = auth.uid()::text)
  with check (bucket_id = 'cloud-sync' and (storage.foldername(name))[1] = auth.uid()::text and public.can_sync());
create policy cloud_sync_remove on storage.objects for delete to authenticated
  using (bucket_id = 'cloud-sync' and (storage.foldername(name))[1] = auth.uid()::text);

revoke execute on function can_sync, sync_quota_ok, my_sync_status from public, anon;
grant execute on function can_sync, sync_quota_ok, my_sync_status to authenticated;
