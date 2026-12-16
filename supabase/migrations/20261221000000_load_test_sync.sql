-- Cloud sync of the Rollcage tool's load test library (the user's own load tests, simulations and
-- the library's sections), for Fabricator Pro and Club Pro (plan_rank 2 or more; system admins have
-- Club Pro). One file per account: <user id>/load_tests/library.json, and its sync_items row
-- (kind 'load_tests'). Reading and deleting stay open to the owner, as for the other kinds.

alter table sync_items drop constraint if exists sync_items_kind_check;
alter table sync_items add constraint sync_items_kind_check
  check (kind in ('rollcage', 'gear_item', 'gear_set', 'tech_sheet', 'load_tests'));

-- Whether the caller's plan lets them write this kind: cloud sync, and for the load test library
-- Fabricator Pro or better.
create or replace function can_sync_kind(p_kind text) returns boolean
language sql stable security definer
set search_path = ''
as $$ select public.can_sync()
          and (p_kind is distinct from 'load_tests'
               or public.plan_rank(public.plan_of(public.current_email()) ->> 'plan') >= 2) $$;

drop policy if exists sync_items_add on sync_items;
drop policy if exists sync_items_change on sync_items;
create policy sync_items_add on sync_items for insert to authenticated
  with check (owner = auth.uid() and public.can_sync_kind(kind) and (deleted or public.sync_quota_ok(kind, item_id, size)));
create policy sync_items_change on sync_items for update to authenticated
  using (owner = auth.uid())
  with check (owner = auth.uid() and public.can_sync_kind(kind) and (deleted or public.sync_quota_ok(kind, item_id, size)));

-- The files: the kind is the second folder of the path.
drop policy if exists cloud_sync_upload on storage.objects;
drop policy if exists cloud_sync_replace on storage.objects;
create policy cloud_sync_upload on storage.objects for insert to authenticated
  with check (bucket_id = 'cloud-sync' and (storage.foldername(name))[1] = auth.uid()::text
              and public.can_sync_kind((storage.foldername(name))[2]));
create policy cloud_sync_replace on storage.objects for update to authenticated
  using (bucket_id = 'cloud-sync' and (storage.foldername(name))[1] = auth.uid()::text)
  with check (bucket_id = 'cloud-sync' and (storage.foldername(name))[1] = auth.uid()::text
              and public.can_sync_kind((storage.foldername(name))[2]));

revoke execute on function can_sync_kind from public, anon;
grant execute on function can_sync_kind to authenticated;
