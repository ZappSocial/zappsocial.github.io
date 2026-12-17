-- Zapp admin + moderation rules.
-- 1) Put YOUR Zapp sign-in email between the quotes on the next line.
-- 2) Paste everything into Supabase > SQL Editor and press Run.
create or replace function public.zap_is_admin() returns boolean
language sql stable security definer set search_path = public, auth as $$
  select exists (select 1 from auth.users where id = auth.uid()
    and lower(email) = lower('PUT-YOUR-EMAIL-HERE'));
$$;

-- What a member can do in a server (owner, or a role with that permission or Administrator).
create or replace function public.zap_perm(sid text, perm text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from docs s where s.path = 'servers/' || sid and s.data->>'owner' = auth.uid()::text)
  or exists (
    select 1 from docs m
    cross join lateral jsonb_array_elements_text(coalesce(m.data->'roles', '[]'::jsonb)) r(rid)
    join docs ro on ro.path = 'servers/' || sid || '/roles/' || r.rid
    where m.path = 'servers/' || sid || '/members/' || auth.uid()::text
      and (ro.data->'perms'->>'admin' = 'true' or ro.data->'perms'->>perm = 'true'));
$$;

-- Members who were kicked or banned no longer count as members.
create or replace function public.zap_member(sid text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from docs s where s.path = 'servers/' || sid
      and (s.data->>'owner' = auth.uid()::text
        or exists (select 1 from docs m where m.path = 'servers/' || sid || '/members/' || auth.uid()::text
                   and m.data->>'kicked' is null)));
$$;

create or replace function public.zap_muted(sid text) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select (data->>'mute')::bigint from docs
    where path = 'servers/' || sid || '/members/' || auth.uid()::text), 0)
    > (extract(epoch from now()) * 1000)::bigint;
$$;

create or replace function public.zap_pair(p text) returns boolean
language sql stable as $$ select auth.uid() is not null and (split_part(split_part(p, '/', 2), '+', 1) = auth.uid()::text
  or split_part(split_part(p, '/', 2), '+', 2) = auth.uid()::text); $$;

create or replace function public.zap_read(p text, d jsonb) returns boolean
language sql stable as $$ select public.zap_is_admin() or case split_part(p, '/', 1)
  when 'profiles' then true
  when 'emoji' then true
  when 'config' then true
  when 'staff' then true
  when 'appbans' then p = 'appbans/' || auth.uid()::text
  when 'servers' then public.zap_member(split_part(p, '/', 2))
    or p = 'servers/' || split_part(p, '/', 2) || '/members/' || auth.uid()::text
  when 'dms' then public.zap_pair(p)
  when 'friends' then public.zap_pair(p)
  when 'invites' then public.zap_member(d->>'sid')
  else false end; $$;

create or replace function public.zap_write(p text, d jsonb) returns boolean
language sql stable security definer set search_path = public as $$
  select public.zap_is_admin() or (
  not exists (select 1 from docs b where b.path = 'appbans/' || auth.uid()::text)
  and case split_part(p, '/', 1)
  when 'profiles' then p = 'profiles/' || auth.uid()::text
  when 'emoji' then true
  when 'servers' then case
    -- someone's member entry: mods can change it, you can only change your own without undoing a timeout or kick
    when split_part(p, '/', 3) = 'members' and split_part(p, '/', 4) <> '' then
      public.zap_member(split_part(p, '/', 2)) and (
        public.zap_perm(split_part(p, '/', 2), 'roles') or public.zap_perm(split_part(p, '/', 2), 'mute')
        or public.zap_perm(split_part(p, '/', 2), 'kick') or public.zap_perm(split_part(p, '/', 2), 'ban')
        or (split_part(p, '/', 4) = auth.uid()::text
            and coalesce(d->>'mute', '') = coalesce((select x.data->>'mute' from docs x where x.path = p), '')
            and d->>'kicked' is null))
    when split_part(p, '/', 3) = 'bans' then public.zap_perm(split_part(p, '/', 2), 'ban')
    -- timed-out people can't post messages
    when split_part(p, '/', 3) = 'channels' and split_part(p, '/', 5) = 'msgs' then
      public.zap_member(split_part(p, '/', 2)) and not public.zap_muted(split_part(p, '/', 2))
    else public.zap_member(split_part(p, '/', 2))
      or (split_part(p, '/', 3) = '' and d->>'owner' = auth.uid()::text) end
  when 'dms' then public.zap_pair(p)
  when 'friends' then public.zap_pair(p)
  when 'invites' then public.zap_member(d->>'sid')
  else false end); $$;

drop policy if exists "zap read" on public.docs;
drop policy if exists "zap insert" on public.docs;
drop policy if exists "zap update" on public.docs;
drop policy if exists "zap delete" on public.docs;
create policy "zap read" on public.docs for select to authenticated using (public.zap_read(path, data));
create policy "zap insert" on public.docs for insert to authenticated with check (public.zap_write(path, data));
create policy "zap update" on public.docs for update to authenticated
  using (public.zap_write(path, data)) with check (public.zap_write(path, data));
create policy "zap delete" on public.docs for delete to authenticated using (public.zap_write(path, data));

-- Joining checks bans, and lets kicked people come back.
create or replace function public.zap_join(code text) returns text
language plpgsql volatile security definer set search_path = public as $$
declare sid text;
begin
  if auth.uid() is null then raise exception 'Sign in first'; end if;
  if exists (select 1 from docs where path = 'appbans/' || auth.uid()::text) then raise exception 'Your account is banned'; end if;
  select data->>'sid' into sid from docs where path = 'invites/' || lower(code);
  if sid is null or not exists (select 1 from docs where path = 'servers/' || sid) then
    raise exception 'This invite is invalid or the server was deleted'; end if;
  if exists (select 1 from docs where path = 'servers/' || sid || '/bans/' || auth.uid()::text) then
    raise exception 'You are banned from this server'; end if;
  insert into docs(path, parent, data, updated_at)
    values ('servers/' || sid || '/members/' || auth.uid()::text, 'servers/' || sid || '/members', '{"roles":[]}'::jsonb, now())
    on conflict (path) do update set data = '{"roles":[]}'::jsonb, updated_at = now() where docs.data ? 'kicked';
  return sid;
end $$;

revoke all on function public.zap_is_admin(), public.zap_perm(text, text), public.zap_muted(text) from public, anon;
grant execute on function public.zap_is_admin(), public.zap_perm(text, text), public.zap_muted(text), public.zap_join(text) to authenticated;
