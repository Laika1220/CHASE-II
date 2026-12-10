-- CHASE 1.1: migration for the existing CHASE MVP database.
-- Run the ENTIRE file once in Supabase SQL Editor (postgres).
-- Safe to run again. Old rooms remain stored but are not accessible to v1.1.
-- The old APK will no longer be able to access the three game tables.
BEGIN;

ALTER TABLE public.game_rooms
  ADD COLUMN IF NOT EXISTS protocol_version smallint NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS interval_seconds integer NOT NULL DEFAULT 150,
  ADD COLUMN IF NOT EXISTS duration_minutes integer NOT NULL DEFAULT 15,
  ADD COLUMN IF NOT EXISTS round_no integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS starts_at timestamptz,
  ADD COLUMN IF NOT EXISTS ends_at timestamptz,
  ADD COLUMN IF NOT EXISTS finished_at timestamptz,
  ADD COLUMN IF NOT EXISTS area_lat double precision,
  ADD COLUMN IF NOT EXISTS area_lng double precision,
  ADD COLUMN IF NOT EXISTS area_radius integer,
  ADD COLUMN IF NOT EXISTS outcome text,
  ADD COLUMN IF NOT EXISTS results jsonb;

ALTER TABLE public.game_players
  ADD COLUMN IF NOT EXISTS sharing_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS last_shared_at timestamptz,
  ADD COLUMN IF NOT EXISTS distance_m double precision NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS catches integer NOT NULL DEFAULT 0;

ALTER TABLE public.game_rooms ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.game_players ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.player_locations ENABLE ROW LEVEL SECURITY;

-- All client access goes through the narrowly scoped RPCs below.
-- This also removes the original permissive read policies and dangerous
-- table privileges such as TRUNCATE. Do not grant direct table access again.
REVOKE ALL ON TABLE public.game_rooms, public.game_players, public.player_locations
  FROM PUBLIC, anon, authenticated;
DO $$
DECLARE pol record;
BEGIN
  FOR pol IN SELECT tablename, policyname FROM pg_catalog.pg_policies
    WHERE schemaname = 'public'
      AND tablename IN ('game_rooms', 'game_players', 'player_locations')
  LOOP
    EXECUTE format('DROP POLICY %I ON public.%I', pol.policyname, pol.tablename);
  END LOOP;
END $$;
REVOKE EXECUTE ON FUNCTION public.start_game(uuid), public.mark_caught(uuid)
  FROM PUBLIC, anon, authenticated;

-- Internal helper: serialize room transitions and verify membership.
CREATE OR REPLACE FUNCTION public.chase_lock_room(p_room_id uuid)
RETURNS public.game_rooms LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE r public.game_rooms%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Anmeldung erforderlich'; END IF;
  SELECT * INTO r FROM public.game_rooms
    WHERE id = p_room_id AND active AND protocol_version = 2 FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (
    SELECT 1 FROM public.game_players WHERE room_id = p_room_id AND user_id = auth.uid()
  ) THEN RAISE EXCEPTION 'Runde nicht verfügbar oder kein Mitglied'; END IF;
  RETURN r;
END $$;

CREATE OR REPLACE FUNCTION public.chase_finish_internal(p_room_id uuid, p_outcome text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  UPDATE public.game_rooms r SET
    status = 'finished', outcome = p_outcome,
    finished_at = LEAST(clock_timestamp(), COALESCE(r.ends_at, clock_timestamp())),
    results = COALESCE((SELECT jsonb_agg(jsonb_build_object(
      'id', p.id, 'display_name', p.display_name, 'is_tagger', p.is_tagger,
      'is_caught', p.is_caught, 'distance_m', round(p.distance_m::numeric), 'catches', p.catches
    ) ORDER BY p.joined_at, p.id) FROM public.game_players p WHERE p.room_id = p_room_id), '[]'::jsonb)
  WHERE r.id = p_room_id AND r.status = 'running';
  IF FOUND THEN
    UPDATE public.game_players SET sharing_enabled = false WHERE room_id = p_room_id;
    DELETE FROM public.player_locations WHERE room_id = p_room_id;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.chase_expire_internal(p_room_id uuid)
RETURNS public.game_rooms LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE r public.game_rooms%ROWTYPE;
BEGIN
  SELECT * INTO r FROM public.game_rooms WHERE id = p_room_id FOR UPDATE;
  IF r.status = 'running' AND r.ends_at <= clock_timestamp() THEN
    PERFORM public.chase_finish_internal(r.id, CASE WHEN EXISTS (
      SELECT 1 FROM public.game_players WHERE room_id = r.id AND NOT is_tagger
    ) THEN 'runners' ELSE 'taggers' END);
    SELECT * INTO r FROM public.game_rooms WHERE id = p_room_id;
  END IF;
  RETURN r;
END $$;

-- Create/join: room code is a capability, never list other rooms.
-- An existing member can return even during a running round.
CREATE OR REPLACE FUNCTION public.chase_enter(p_code text, p_name text, p_create boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE uid uuid := auth.uid(); r public.game_rooms%ROWTYPE;
  p public.game_players%ROWTYPE; nm text := btrim(COALESCE(p_name,''));
BEGIN
  IF uid IS NULL THEN RAISE EXCEPTION 'Anmeldung erforderlich'; END IF;
  IF char_length(nm) NOT BETWEEN 1 AND 30 THEN RAISE EXCEPTION 'Name: 1 bis 30 Zeichen'; END IF;
  IF p_create IS TRUE THEN
    INSERT INTO public.game_rooms(code,host_id,protocol_version)
      VALUES(upper(substr(replace(gen_random_uuid()::text,'-',''),1,10)),uid,2)
      RETURNING * INTO r;
  ELSE
    SELECT * INTO r FROM public.game_rooms WHERE code = upper(btrim(COALESCE(p_code,'')))
      AND active AND protocol_version = 2 FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Raum nicht gefunden'; END IF;
    r := public.chase_expire_internal(r.id);
  END IF;
  SELECT * INTO p FROM public.game_players WHERE room_id = r.id AND user_id = uid;
  IF NOT FOUND THEN
    IF r.status <> 'waiting' THEN RAISE EXCEPTION 'Runde läuft bereits. Warte auf einen Rematch.'; END IF;
    IF (SELECT count(*) FROM public.game_players WHERE room_id = r.id) >= 5 THEN
      RAISE EXCEPTION 'Der Raum ist voll (5/5)';
    END IF;
    INSERT INTO public.game_players(room_id,user_id,display_name) VALUES(r.id,uid,nm) RETURNING * INTO p;
  END IF;
  RETURN jsonb_build_object('room_id',r.id,'player_id',p.id);
END $$;

CREATE OR REPLACE FUNCTION public.chase_state(p_room_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE r public.game_rooms%ROWTYPE; roster jsonb; me uuid; t timestamptz;
BEGIN
  r := public.chase_lock_room(p_room_id);
  r := public.chase_expire_internal(p_room_id);
  t := clock_timestamp();
  SELECT id INTO me FROM public.game_players WHERE room_id = r.id AND user_id = auth.uid();
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id',p.id,'display_name',p.display_name,'is_tagger',p.is_tagger,'is_caught',p.is_caught,
    'is_host',p.user_id = r.host_id,'sharing',p.sharing_enabled,'catches',p.catches,
    'distance_m',round(p.distance_m::numeric),'updated_at',p.last_shared_at,
    'latitude',CASE WHEN l.updated_at >= t - make_interval(secs => 2*r.interval_seconds+30) THEN l.latitude END,
    'longitude',CASE WHEN l.updated_at >= t - make_interval(secs => 2*r.interval_seconds+30) THEN l.longitude END,
    'accuracy',l.accuracy
  ) ORDER BY p.joined_at,p.id),'[]'::jsonb) INTO roster
  FROM public.game_players p LEFT JOIN public.player_locations l
    ON l.player_id=p.id AND l.room_id=r.id AND p.sharing_enabled AND r.status='running'
  WHERE p.room_id=r.id;
  RETURN jsonb_build_object('room',jsonb_build_object(
    'id',r.id,'code',r.code,'status',r.status,'round_no',r.round_no,
    'interval_seconds',r.interval_seconds,'duration_minutes',r.duration_minutes,
    'starts_at',r.starts_at,'ends_at',r.ends_at,'finished_at',r.finished_at,
    'area_lat',r.area_lat,'area_lng',r.area_lng,'area_radius',r.area_radius,
    'outcome',r.outcome,'results',r.results
  ),'players',roster,'me_id',me,'is_host',r.host_id=auth.uid(),'server_now',t);
END $$;

CREATE OR REPLACE FUNCTION public.chase_configure(p_room_id uuid, p_interval integer,
 p_duration integer, p_area_lat double precision, p_area_lng double precision, p_area_radius integer)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE r public.game_rooms%ROWTYPE;
BEGIN
  r := public.chase_lock_room(p_room_id);
  IF r.host_id <> auth.uid() THEN RAISE EXCEPTION 'Nur der Host darf Einstellungen ändern'; END IF;
  IF r.status <> 'waiting' THEN RAISE EXCEPTION 'Einstellungen nur in der Lobby änderbar'; END IF;
  IF p_interval IS NULL OR p_interval NOT BETWEEN 60 AND 600 OR p_duration IS NULL
    OR p_duration NOT BETWEEN 1 AND 90 THEN RAISE EXCEPTION 'Ungültiges Intervall oder Spieldauer'; END IF;
  IF p_area_lat IS NULL AND p_area_lng IS NULL AND p_area_radius IS NULL THEN NULL;
  ELSIF p_area_lat IS NULL OR p_area_lng IS NULL OR p_area_radius IS NULL
    OR p_area_lat NOT BETWEEN -85 AND 85 OR p_area_lng NOT BETWEEN -180 AND 180
    OR p_area_radius NOT BETWEEN 100 AND 10000 THEN RAISE EXCEPTION 'Ungültiges Spielgebiet'; END IF;
  UPDATE public.game_rooms SET interval_seconds=p_interval,duration_minutes=p_duration,
    area_lat=p_area_lat,area_lng=p_area_lng,area_radius=p_area_radius WHERE id=r.id;
END $$;

CREATE OR REPLACE FUNCTION public.chase_start(p_room_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE r public.game_rooms%ROWTYPE; chosen uuid; t timestamptz;
BEGIN
  r := public.chase_lock_room(p_room_id);
  IF r.host_id <> auth.uid() THEN RAISE EXCEPTION 'Nur der Host startet die Runde'; END IF;
  IF r.status <> 'waiting' THEN RAISE EXCEPTION 'Runde nicht in der Lobby'; END IF;
  IF (SELECT count(*) FROM public.game_players WHERE room_id=r.id) NOT BETWEEN 2 AND 5
    THEN RAISE EXCEPTION '2 bis 5 Spieler erforderlich'; END IF;
  SELECT id INTO chosen FROM public.game_players WHERE room_id=r.id ORDER BY random() LIMIT 1;
  DELETE FROM public.player_locations WHERE room_id=r.id;
  UPDATE public.game_players SET is_caught=false,is_tagger=(id=chosen),catches=0,distance_m=0,
    last_shared_at=NULL WHERE room_id=r.id;
  t := clock_timestamp();
  UPDATE public.game_rooms SET status='running',starts_at=t,
    ends_at=t+make_interval(mins=>r.duration_minutes),finished_at=NULL,outcome=NULL,results=NULL WHERE id=r.id;
END $$;

CREATE OR REPLACE FUNCTION public.chase_sharing(p_room_id uuid,p_round integer,p_enabled boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE r public.game_rooms%ROWTYPE; pid uuid;
BEGIN
  r := public.chase_lock_room(p_room_id);
  r := public.chase_expire_internal(p_room_id);
  IF p_round IS DISTINCT FROM r.round_no THEN RETURN false; END IF;
  IF p_enabled IS TRUE AND r.status NOT IN ('waiting','running') THEN RETURN false; END IF;
  UPDATE public.game_players SET sharing_enabled=(p_enabled IS TRUE)
    WHERE room_id=r.id AND user_id=auth.uid() RETURNING id INTO pid;
  IF p_enabled IS NOT TRUE THEN DELETE FROM public.player_locations WHERE room_id=r.id AND player_id=pid; END IF;
  RETURN true;
END $$;

-- Coordinates are accepted only from the actual member, during the correct
-- round, after opt-in and at the server-enforced publication interval.
CREATE OR REPLACE FUNCTION public.chase_publish(p_room_id uuid,p_round integer,
 p_lat double precision,p_lng double precision,p_accuracy double precision)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE r public.game_rooms%ROWTYPE; p public.game_players%ROWTYPE;
 oldloc public.player_locations%ROWTYPE; t timestamptz; due timestamptz; d double precision := 0;
BEGIN
  r := public.chase_lock_room(p_room_id);
  r := public.chase_expire_internal(p_room_id);
  t := clock_timestamp();
  SELECT * INTO p FROM public.game_players WHERE room_id=r.id AND user_id=auth.uid();
  IF p_round IS DISTINCT FROM r.round_no OR NOT p.sharing_enabled OR r.status <> 'running' THEN
    RETURN jsonb_build_object('accepted',false,'status',r.status,'active',false,'server_now',t);
  END IF;
  due := p.last_shared_at + make_interval(secs=>r.interval_seconds);
  IF due > t THEN RETURN jsonb_build_object('accepted',false,'active',true,'status',r.status,'next_at',due,'server_now',t); END IF;
  IF p_lat IS NULL OR p_lng IS NULL OR p_lat NOT BETWEEN -90 AND 90 OR p_lng NOT BETWEEN -180 AND 180
    OR (p_accuracy IS NOT NULL AND p_accuracy NOT BETWEEN 0 AND 10000) THEN RAISE EXCEPTION 'Ungültige GPS-Koordinaten'; END IF;
  SELECT * INTO oldloc FROM public.player_locations WHERE room_id=r.id AND player_id=p.id;
  IF FOUND AND COALESCE(oldloc.accuracy,1000)<=100 AND COALESCE(p_accuracy,1000)<=100 THEN
    d := 12742000*asin(sqrt(LEAST(1.0,GREATEST(0.0,
      power(sin(radians(p_lat-oldloc.latitude)/2),2)+cos(radians(oldloc.latitude))*cos(radians(p_lat))*power(sin(radians(p_lng-oldloc.longitude)/2),2)))));
    IF d < GREATEST(5, LEAST(30,COALESCE(p_accuracy,10))) OR d > GREATEST(30,12*extract(epoch FROM t-oldloc.updated_at)) THEN d := 0; END IF;
  END IF;
  INSERT INTO public.player_locations(room_id,player_id,latitude,longitude,accuracy,updated_at)
    VALUES(r.id,p.id,p_lat,p_lng,p_accuracy,t)
    ON CONFLICT(room_id,player_id) DO UPDATE SET latitude=EXCLUDED.latitude,longitude=EXCLUDED.longitude,
      accuracy=EXCLUDED.accuracy,updated_at=EXCLUDED.updated_at;
  UPDATE public.game_players SET last_shared_at=t,distance_m=distance_m+d WHERE id=p.id;
  RETURN jsonb_build_object('accepted',true,'active',true,'status',r.status,'next_at',t+make_interval(secs=>r.interval_seconds),'server_now',t);
END $$;

CREATE OR REPLACE FUNCTION public.chase_catch(p_room_id uuid,p_round integer,p_target uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE r public.game_rooms%ROWTYPE; actor uuid;
BEGIN
  r := public.chase_lock_room(p_room_id);
  r := public.chase_expire_internal(p_room_id);
  IF r.status <> 'running' OR p_round IS DISTINCT FROM r.round_no THEN RETURN false; END IF;
  SELECT id INTO actor FROM public.game_players WHERE room_id=r.id AND user_id=auth.uid() AND is_tagger;
  IF actor IS NULL THEN RAISE EXCEPTION 'Nur Fänger können Spieler fangen'; END IF;
  UPDATE public.game_players SET is_caught=true,is_tagger=true
    WHERE id=p_target AND room_id=r.id AND NOT is_tagger;
  IF NOT FOUND THEN RAISE EXCEPTION 'Spieler nicht verfügbar oder schon gefangen'; END IF;
  UPDATE public.game_players SET catches=catches+1 WHERE id=actor;
  IF NOT EXISTS(SELECT 1 FROM public.game_players WHERE room_id=r.id AND NOT is_tagger) THEN
    PERFORM public.chase_finish_internal(r.id,'taggers');
  END IF;
  RETURN true;
END $$;

CREATE OR REPLACE FUNCTION public.chase_rematch(p_room_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE r public.game_rooms%ROWTYPE;
BEGIN
  r := public.chase_lock_room(p_room_id);
  IF r.host_id <> auth.uid() THEN RAISE EXCEPTION 'Nur der Host kann einen Rematch starten'; END IF;
  IF r.status <> 'finished' THEN RAISE EXCEPTION 'Runde noch nicht beendet'; END IF;
  DELETE FROM public.player_locations WHERE room_id=r.id;
  UPDATE public.game_players SET is_caught=false,is_tagger=false,sharing_enabled=false,
    last_shared_at=NULL,distance_m=0,catches=0 WHERE room_id=r.id;
  UPDATE public.game_rooms SET status='waiting',round_no=round_no+1,starts_at=NULL,ends_at=NULL,
    finished_at=NULL,outcome=NULL,results=NULL WHERE id=r.id;
END $$;

CREATE OR REPLACE FUNCTION public.chase_leave(p_room_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE r public.game_rooms%ROWTYPE; newhost uuid; n integer;
BEGIN
  r := public.chase_lock_room(p_room_id);
  r := public.chase_expire_internal(p_room_id);
  DELETE FROM public.game_players WHERE room_id=r.id AND user_id=auth.uid();
  SELECT count(*) INTO n FROM public.game_players WHERE room_id=r.id;
  IF n=0 THEN
    IF r.status='running' THEN PERFORM public.chase_finish_internal(r.id,'aborted'); END IF;
    UPDATE public.game_rooms SET active=false WHERE id=r.id;
    DELETE FROM public.player_locations WHERE room_id=r.id;
    RETURN;
  END IF;
  IF r.host_id=auth.uid() THEN
    SELECT user_id INTO newhost FROM public.game_players WHERE room_id=r.id ORDER BY joined_at,id LIMIT 1;
    UPDATE public.game_rooms SET host_id=newhost WHERE id=r.id;
  END IF;
  IF r.status='running' THEN
    IF n<2 THEN PERFORM public.chase_finish_internal(r.id,'aborted');
    ELSIF NOT EXISTS(SELECT 1 FROM public.game_players WHERE room_id=r.id AND NOT is_tagger) THEN
      PERFORM public.chase_finish_internal(r.id,'taggers');
    ELSIF NOT EXISTS(SELECT 1 FROM public.game_players WHERE room_id=r.id AND is_tagger) THEN
      PERFORM public.chase_finish_internal(r.id,'runners');
    END IF;
  END IF;
END $$;

-- Supabase grants EXECUTE by default to PUBLIC and sometimes anon.
-- Internal helpers must never be directly callable by clients.
REVOKE ALL ON FUNCTION public.chase_lock_room(uuid),public.chase_finish_internal(uuid,text),
 public.chase_expire_internal(uuid) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.chase_enter(text,text,boolean),public.chase_state(uuid),
 public.chase_configure(uuid,integer,integer,double precision,double precision,integer),
 public.chase_start(uuid),public.chase_sharing(uuid,integer,boolean),
 public.chase_publish(uuid,integer,double precision,double precision,double precision),
 public.chase_catch(uuid,integer,uuid),public.chase_rematch(uuid),public.chase_leave(uuid)
 FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.chase_enter(text,text,boolean),public.chase_state(uuid),
 public.chase_configure(uuid,integer,integer,double precision,double precision,integer),
 public.chase_start(uuid),public.chase_sharing(uuid,integer,boolean),
 public.chase_publish(uuid,integer,double precision,double precision,double precision),
 public.chase_catch(uuid,integer,uuid),public.chase_rematch(uuid),public.chase_leave(uuid)
 TO authenticated;
NOTIFY pgrst,'reload schema';
COMMIT;
