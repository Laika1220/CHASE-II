import "react-native-url-polyfill/auto";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { createClient } from "@supabase/supabase-js";

const SUPABASE_URL = "https://xlaseaxygkphjiccjjir.supabase.co";
const SUPABASE_ANON_KEY = "sb_publishable_O-VBJgAgCHJhM38vvE1mPQ_FiohRw0L";
export const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: { storage: AsyncStorage, autoRefreshToken: true, persistSession: true, detectSessionInUrl: false }
});
export const ROOM_KEY = 'chase:room:v2';
export const TRACK_KEY = 'chase:track:v2';
const PENDING_KEY = 'chase:pending:v2';
export async function readJSON(key) {
  const value = await AsyncStorage.getItem(key);
  return value ? JSON.parse(value) : null;
}
export async function writeJSON(key, value) {
  if (value == null) await AsyncStorage.removeItem(key);
  else await AsyncStorage.setItem(key, JSON.stringify(value));
}
export async function rpc(name, args) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const { data, error } = await supabase.rpc(name, args).abortSignal(controller.signal);
    if (error) throw new Error(error.message || 'Verbindung fehlgeschlagen');
    return data;
  } finally { clearTimeout(timer); }
}
let authJob;
export async function ensureAuth() {
  if (authJob) return authJob;
  authJob = (async()=>{
    const { data, error } = await supabase.auth.getSession();
    if (error) throw new Error(error.message);
    if (data.session?.user) return data.session.user;
    const response = await supabase.auth.signInAnonymously();
    if (response.error || !response.data?.user) throw new Error(response.error?.message || 'Anmeldung fehlgeschlagen');
    return response.data.user;
  })();
  try { return await authJob; } finally { authJob = null; }
}
export async function fetchState(id) {
  const started = Date.now();
  const snapshot = await rpc('chase_state', {p_room_id:id});
  const received = Date.now();
  if (!snapshot?.room || !Array.isArray(snapshot.players)) throw new Error('Ungültiger Spielstand');
  return {...snapshot, _started:started, _offset: Date.parse(snapshot.server_now) - Math.round((started + received)/2)};
}
export function isRoomGone(message) {
  return /Runde nicht verfügbar|kein Mitglied|Anmeldung erforderlich/.test(message || '');
}
export function hasPosition(p) {
  return !!p && Number.isFinite(p.latitude) && Number.isFinite(p.longitude) && Math.abs(p.latitude)<=90 && Math.abs(p.longitude)<=180;
}
export function distanceMeters(a,b) {
  const rad=x=>x*Math.PI/180;
  const dLat=rad(b.latitude-a.latitude), dLng=rad(b.longitude-a.longitude);
  const h=Math.sin(dLat/2)**2 + Math.cos(rad(a.latitude))*Math.cos(rad(b.latitude))*Math.sin(dLng/2)**2;
  return 12742000*Math.asin(Math.sqrt(Math.max(0,Math.min(1,h))));
}
export function areaFrom(room) {
  if (room && Number.isFinite(room.area_lat) && Number.isFinite(room.area_lng) && Number.isFinite(room.area_radius)) return {latitude:room.area_lat,longitude:room.area_lng,radius:room.area_radius};
  return null;
}
export function ageLabel(t,now) {
  if (!t) return 'kein GPS';
  const seconds=Math.max(0,Math.floor((now-Date.parse(t))/1000));
  if (!Number.isFinite(seconds)) return 'kein GPS';
  return seconds<60 ? `${seconds}s` : `${Math.floor(seconds/60)}m ${seconds%60}s`;
}
export function clockLabel(ms) {
  const seconds=Math.max(0,Math.ceil((Number.isFinite(ms)?ms:0)/1000));
  return `${Math.floor(seconds/60)}:${String(seconds%60).padStart(2,'0')}`;
}
// Queue a stop/leave operation if the device has no connection. It is retried
// on foreground/rejoin; stopping local GPS never depends on internet access.
let pendingLock=Promise.resolve();
function pendingSerial(fn){const job=pendingLock.catch(()=>{}).then(fn);pendingLock=job.catch(()=>{});return job;}
export function queuePending(action) {
  return pendingSerial(async()=>{
    const list=await readJSON(PENDING_KEY)||[];
    const keep=list.filter(a=>!(a.roomId===action.roomId&&(action.type==='leave'||(a.type===action.type&&a.roundNo===action.roundNo))));
    if (!keep.some(a=>a.roomId===action.roomId&&a.type==='leave')) keep.push(action);
    await writeJSON(PENDING_KEY,keep);
  });
}
export function flushPending() {
  return pendingSerial(async()=>{
    const list=await readJSON(PENDING_KEY)||[];
    const remaining=[];
    for (const a of list) {
      try {
        if(a.type==='leave') await rpc('chase_leave',{p_room_id:a.roomId});
        else await rpc('chase_sharing',{p_room_id:a.roomId,p_round:a.roundNo,p_enabled:false});
      } catch(e) { if(!isRoomGone(e.message)) remaining.push(a); }
    }
    await writeJSON(PENDING_KEY,remaining.length?remaining:null);
    return remaining;
  });
}
