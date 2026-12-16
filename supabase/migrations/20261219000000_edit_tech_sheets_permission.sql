-- A permission to add and edit a body's tech sheets: edit_tech_sheets.
--  - Technical directors hold it (all_permissions), as before; it isn't one of the standard
--    scrutineer ones, so a scrutineer gets it only when someone allowed to edit permissions grants it.
--  - Saving a body's tech sheet (save_tech_sheet_template) takes organizing the body (a System
--    admin or its technical director) or this permission.

create or replace function all_permissions() returns text[]
language sql immutable
set search_path = ''
as $$ select array['add_scrutineers', 'renew_licenses', 'edit_permissions', 'delete_scrutineers',
  'issue_annual_stickers', 'issue_annual_car_stickers', 'void_stickers', 'sign_off_tech_sheets', 'issue_logbooks', 'add_logbook_entries',
  'edit_tech_sheets'] $$;

create or replace function save_tech_sheet_template(p jsonb) returns uuid
language plpgsql security definer
set search_path = ''
as $$
declare
  body text := nullif(p ->> 'body', '');
  result uuid;
begin
  if body is null and not public.is_admin() then raise exception 'not allowed'; end if;
  if body is not null and not (public.can_organize(body) or public.has_permission(body, 'edit_tech_sheets')) then
    raise exception 'you aren''t allowed to edit this body''s tech sheets';
  end if;
  if coalesce(p ->> 'key', '') = '' or coalesce(p ->> 'title', '') = '' or jsonb_typeof(p -> 'definition') <> 'object' then
    raise exception 'a template needs a key, a title and its definition';
  end if;
  update public.tech_sheet_templates set title = p ->> 'title', definition = p -> 'definition',
    active = coalesce((p ->> 'active')::boolean, active), version = version + 1,
    public = body is not null and coalesce((p ->> 'public')::boolean, public),
    updated_by = public.current_email(), updated_at = now()
  where coalesce(body_id, '') = coalesce(body, '')
    and (id = nullif(p ->> 'id', '')::uuid or (p ->> 'id' is null and key = p ->> 'key'))
  returning id into result;
  if result is null then
    insert into public.tech_sheet_templates (body_id, key, title, definition, active, public, updated_by)
    values (body, p ->> 'key', p ->> 'title', p -> 'definition', coalesce((p ->> 'active')::boolean, true),
            body is not null and coalesce((p ->> 'public')::boolean, false), public.current_email())
    returning id into result;
  end if;
  return result;
end $$;
