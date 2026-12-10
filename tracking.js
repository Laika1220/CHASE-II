import { AppState, Vibration } from 'react-native';
import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';
import { TRACK_KEY, readJSON, writeJSON, rpc, fetchState, areaFrom, hasPosition, distanceMeters, queuePending, flushPending, isRoomGone } from './backend';

// Keep the original task name so an old task can be stopped after upgrading.
export const LOCATION_TASK='CHASE_BACKGROUND_LOCATION';
let jobs=Promise.resolve();
let stopped=false;
const serial=fn=>{const job=jobs.catch(()=>{}).then(fn);jobs=job.catch(()=>{});return job;};
export const readTrack=()=>readJSON(TRACK_KEY);

async function stopNative(){
  try{if(await Location.hasStartedLocationUpdatesAsync(LOCATION_TASK))await Location.stopLocationUpdatesAsync(LOCATION_TASK);}catch{}
}
export async function stopLocalTracking(){
  stopped=true;
  // Stop the OS service immediately; do not wait for a server request.
  await stopNative();
  await serial(()=>writeJSON(TRACK_KEY,null));
}
function opponentTimes(snapshot) {
  const me=snapshot.players.find(p=>p.id===snapshot.me_id);
  if(snapshot.room.status!=='running'||!me)return {};
  return Object.fromEntries(snapshot.players.filter(p=>p.id!==me.id&&p.is_tagger!==me.is_tagger&&p.sharing&&p.updated_at).map(p=>[p.id,p.updated_at]));
}
function mergeTrack(track,snapshot,background=false){
  const r=snapshot.room, me=snapshot.players.find(p=>p.id===snapshot.me_id);
  if(track.roomId!==r.id||track.roundNo!==r.round_no||r.status==='finished'||!me?.sharing)return null;
  const seen=opponentTimes(snapshot);
  if(background&&AppState.currentState!=='active'&&r.status==='running'&&track.status==='running'&&Object.entries(seen).some(([id,t])=>track.seen?.[id]!==t)) Vibration.vibrate(140);
  const next=me.updated_at?Date.parse(me.updated_at)+r.interval_seconds*1000:0;
  return {...track,status:r.status,interval:r.interval_seconds,endsAt:r.ends_at?Date.parse(r.ends_at):null,
    offset:Number.isFinite(snapshot._offset)?snapshot._offset:0,area:areaFrom(r),lastStateCheck:Date.now(),
    nextAt:r.status==='running'?Math.max(track.nextAt||0,next||0):0,seen};
}
export function syncTracking(snapshot){
  return serial(async()=>{
    const track=await readTrack();
    if(!track||stopped)return null;
    if(track.roomId!==snapshot.room.id)return null;
    // An in-flight poll started before a fresh opt-in cannot undo that opt-in.
    if(snapshot._started<track.createdAt)return track;
    const next=mergeTrack(track,snapshot);
    if(!next){stopped=true;await writeJSON(TRACK_KEY,null);await stopNative();return null;}
    await writeJSON(TRACK_KEY,next);return next;
  });
}
export async function enableTracking(snapshot){
  const r=snapshot.room;
  const fg=await Location.requestForegroundPermissionsAsync();
  if(fg.status!=='granted')throw new Error('Bitte erlaube den Standortzugriff.');
  let background=false;
  try{background=(await Location.requestBackgroundPermissionsAsync()).status==='granted';}catch{}
  // A queued opt-out must not accidentally turn a fresh opt-in off later.
  const pending=await flushPending();
  if(pending.some(a=>a.roomId===r.id))throw new Error('Alte Abmeldung konnte noch nicht synchronisiert werden. Bitte erneut versuchen.');
  const ok=await rpc('chase_sharing',{p_room_id:r.id,p_round:r.round_no,p_enabled:true});
  if(!ok)throw new Error('Runde hat sich geändert. Bitte erneut versuchen.');
  return serial(async()=>{
    stopped=false;
    const me=snapshot.players.find(p=>p.id===snapshot.me_id);
    const track={roomId:r.id,roundNo:r.round_no,status:r.status,interval:r.interval_seconds,
      endsAt:r.ends_at?Date.parse(r.ends_at):null,offset:Number.isFinite(snapshot._offset)?snapshot._offset:0,
      area:areaFrom(r),createdAt:Date.now(),lastStateCheck:Date.now(),lastAttempt:0,
      nextAt:me?.updated_at?Date.parse(me.updated_at)+r.interval_seconds*1000:0,seen:opponentTimes(snapshot),background:false,outside:false};
    await writeJSON(TRACK_KEY,track);
    await stopNative();
    if(background){
      try{
        await Location.startLocationUpdatesAsync(LOCATION_TASK,{
          accuracy:Location.Accuracy.High,timeInterval:10000,distanceInterval:0,
          pausesUpdatesAutomatically:false,showsBackgroundLocationIndicator:true,
          foregroundService:{notificationTitle:'CHASE – GPS aktiv',notificationBody:'Standortfreigabe nur während der aktiven Runde. In CHASE jederzeit beenden.',notificationColor:'#55D6BE',killServiceOnDestroy:false}
        });
        track.background=true;
      }catch{track.background=false;}
    }
    await writeJSON(TRACK_KEY,track);
    return track;
  });
}
export async function disableTracking(roomId,roundNo){
  await stopLocalTracking();
  if(!roomId||!roundNo)return true;
  try{await rpc('chase_sharing',{p_room_id:roomId,p_round:roundNo,p_enabled:false});return true;}
  catch(e){if(isRoomGone(e.message))return true;await queuePending({type:'stop',roomId,roundNo});return false;}
}
export async function restoreTracking(snapshot){
  const t=await readTrack();
  if(!t||t.roomId!==snapshot.room.id||t.roundNo!==snapshot.room.round_no||snapshot.room.status==='finished'){
    await stopLocalTracking();
    if(snapshot.players.find(p=>p.id===snapshot.me_id)?.sharing)await disableTracking(snapshot.room.id,snapshot.room.round_no);
    return null;
  }
  stopped=false;
  let fg;
  try{fg=await Location.getForegroundPermissionsAsync();}catch{}
  if(fg?.status!=='granted'){await disableTracking(t.roomId,t.roundNo);return null;}
  let native=false;
  try{native=await Location.hasStartedLocationUpdatesAsync(LOCATION_TASK);}catch{}
  // Restore an existing explicitly enabled foreground-only session. If the OS
  // killed a background service, require a fresh tap to re-enable it.
  if(t.background&&!native){await disableTracking(t.roomId,t.roundNo);return null;}
  return syncTracking(snapshot);
}
function asFix(loc){
  const c=loc?.coords;
  return c?{latitude:c.latitude,longitude:c.longitude,accuracy:Number.isFinite(c.accuracy)?c.accuracy:null,timestamp:Number.isFinite(loc.timestamp)?loc.timestamp:Date.now()}:null;
}
export function localFix(loc){return asFix(loc);}
export function processFix(loc,background=false){
  const fix=asFix(loc);
  if(!hasPosition(fix)||Date.now()-fix.timestamp>60000)return Promise.resolve();
  return serial(async()=>{
    if(stopped||Date.now()-fix.timestamp>60000)return;
    let t=await readTrack();
    if(!t){if(background)await stopNative();return;}
    const now=Date.now();
    if(t.endsAt&&now+t.offset>=t.endsAt){
      stopped=true;await writeJSON(TRACK_KEY,null);await stopNative();
      // Finalize expired rounds without transmitting another coordinate.
      try{await fetchState(t.roomId);}catch{}
      return;
    }
    if(now-(t.lastStateCheck||0)>=15000){
      try{
        const snapshot=await fetchState(t.roomId);
        if(stopped)return;
        const next=mergeTrack(t,snapshot,background);
        if(!next){stopped=true;await writeJSON(TRACK_KEY,null);await stopNative();return;}
        t=next;
      }catch(e){if(isRoomGone(e.message)){stopped=true;await writeJSON(TRACK_KEY,null);await stopNative();return;}t.lastStateCheck=now;}
      if(!stopped)await writeJSON(TRACK_KEY,t);
    }
    if(stopped||t.status!=='running')return;
    const outside=!!t.area&&distanceMeters(fix,t.area)>t.area.radius+Math.max(0,fix.accuracy||0);
    if(outside!==!!t.outside){
      t.outside=outside;
      if(outside&&background&&AppState.currentState!=='active')Vibration.vibrate([0,200,100,200]);
      if(!stopped)await writeJSON(TRACK_KEY,t);
    }
    if(Date.now()+t.offset<(t.nextAt||0)||Date.now()-(t.lastAttempt||0)<8000)return;
    t.lastAttempt=Date.now();
    await writeJSON(TRACK_KEY,t);
    if(stopped)return;
    try{
      const result=await rpc('chase_publish',{p_room_id:t.roomId,p_round:t.roundNo,p_lat:fix.latitude,p_lng:fix.longitude,p_accuracy:fix.accuracy});
      if(stopped)return;
      if(result?.active===false){stopped=true;await writeJSON(TRACK_KEY,null);await stopNative();return;}
      if(result?.next_at)t.nextAt=Date.parse(result.next_at);
      t.lastError=null;
      if(result?.server_now)t.offset=Date.parse(result.server_now)-Date.now();
      await writeJSON(TRACK_KEY,t);
    }catch(e){if(isRoomGone(e.message)){stopped=true;await writeJSON(TRACK_KEY,null);await stopNative();}else if(!stopped){t.lastError=e.message||'Verbindung fehlgeschlagen';await writeJSON(TRACK_KEY,t);} /* retry at the next fresh fix */}
  });
}

TaskManager.defineTask(LOCATION_TASK,async({data,error})=>{
  if(error||!data?.locations?.length)return;
  try{await processFix(data.locations[data.locations.length-1],true);}catch{}
});
