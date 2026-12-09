-- CHASE MVP schema with infection/tagging mode.
create table if not exists public.game_rooms (
  id uuid primary key default gen_random_uuid(),
  code text unique not null,
  host_id uuid not null,
  active boolean not null default true,
  status text not null default 'waiting' check (status in ('waiting','running','finished')),
  created_at timestamptz not null default now()
);

create table if not exists public.game_players (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.game_rooms(id) on delete cascade,
  user_id uuid not null,
  display_name text not null,
  is_caught boolean not null default false,
  is_tagger boolean not null default false,
  joined_at timestamptz not null default now(),
  unique(room_id, user_id)
);

create table if not exists public.player_locations (
  room_id uuid not null references public.game_rooms(id) on delete cascade,
  player_id uuid not null references public.game_players(id) on delete cascade,
  latitude double precision not null,
  longitude double precision not null,
  accuracy double precision,
  updated_at timestamptz not null default now(),
  primary key(room_id, player_id)
);

alter table public.game_rooms enable row level security;
alter table public.game_players enable row level security;
alter table public.player_locations enable row level security;

-- Development-only permissive policies. Replace with strict room-membership policies before real use.
create policy "read active rooms" on public.game_rooms for select to authenticated using (active = true);
create policy "create rooms" on public.game_rooms for insert to authenticated with check (host_id = auth.uid());
create policy "read players" on public.game_players for select to authenticated using (true);
create policy "join as self" on public.game_players for insert to authenticated with check (user_id = auth.uid());
create policy "leave own player" on public.game_players for delete to authenticated using (user_id = auth.uid());
create policy "read locations" on public.player_locations for select to authenticated using (true);
create policy "write own location" on public.player_locations for insert to authenticated
  with check (exists(select 1 from public.game_players p where p.id = player_id and p.user_id = auth.uid() and p.room_id = room_id));
create policy "update own location" on public.player_locations for update to authenticated
  using (exists(select 1 from public.game_players p where p.id = player_id and p.user_id = auth.uid() and p.room_id = room_id))
  with check (exists(select 1 from public.game_players p where p.id = player_id and p.user_id = auth.uid() and p.room_id = room_id));
create policy "delete own location" on public.player_locations for delete to authenticated
  using (exists(select 1 from public.game_players p where p.id = player_id and p.user_id = auth.uid()));

create or replace function public.start_game(p_room_id uuid)
returns void language plpgsql security definer set search_path = public as $$
declare chosen uuid;
begin
  if not exists(select 1 from game_players where room_id=p_room_id and user_id=auth.uid()) then
    raise exception 'Du bist nicht Teil dieser Runde';
  end if;
  if (select count(*) from game_players where room_id=p_room_id) < 2 or
     (select count(*) from game_players where room_id=p_room_id) > 5 then
    raise exception 'Eine Runde benötigt 2 bis 5 Spieler';
  end if;
  select id into chosen from game_players where room_id=p_room_id order by random() limit 1;
  update game_players set is_caught=false, is_tagger=(id=chosen) where room_id=p_room_id;
  update game_rooms set status='running' where id=p_room_id;
end; $$;

create or replace function public.mark_caught(p_target_player uuid)
returns void language plpgsql security definer set search_path = public as $$
declare current_room uuid;
begin
  select room_id into current_room from game_players
    where user_id=auth.uid() and is_tagger=true and room_id=(
      select room_id from game_players where id=p_target_player
    ) limit 1;
  if current_room is null then raise exception 'Nur ein aktiver Fänger kann jemanden fangen'; end if;
  if (select status from game_rooms where id=current_room) <> 'running' then raise exception 'Das Spiel läuft nicht'; end if;
  update game_players set is_caught=true, is_tagger=true
    where id=p_target_player and room_id=current_room and is_caught=false;
  if not found then raise exception 'Spieler ist bereits gefangen oder gehört nicht zur Runde'; end if;
  if not exists(select 1 from game_players where room_id=current_room and is_caught=false) then
    update game_rooms set status='finished' where id=current_room;
  end if;
end; $$;

grant execute on function public.start_game(uuid) to authenticated;
grant execute on function public.mark_caught(uuid) to authenticated;
alter publication supabase_realtime add table public.player_locations;
