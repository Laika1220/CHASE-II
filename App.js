import React, { useEffect, useMemo, useRef, useState } from 'react';
import { SafeAreaView, StatusBar, View, Text, TextInput, Pressable, StyleSheet, Alert, ScrollView, AppState, Vibration, ActivityIndicator, Modal, KeyboardAvoidingView, Platform } from 'react-native';
import * as Location from 'expo-location';
import ChaseMap from './ChaseMap';
import { supabase, ROOM_KEY, readJSON, writeJSON, ensureAuth, fetchState, rpc, isRoomGone, flushPending, queuePending, hasPosition, distanceMeters, areaFrom, ageLabel, clockLabel } from './backend';
import { readTrack, localFix, processFix, enableTracking, disableTracking, restoreTracking, syncTracking, stopLocalTracking } from './tracking';

const C={bg:'#0a1220',panel:'#142236',line:'#2b3a4f',text:'#f5f8fc',muted:'#adbdce',teal:'#55d6be',red:'#f16c70',blue:'#6da8ff',amber:'#ffc46c'};
const STEPS=[60,90,120,150,180,240,300,360,420,480,540,600];
const intervalText=s=>`${Number(s)/60} Min`.replace('.',',');
const km=m=>`${(Math.max(0,Number(m)||0)/1000).toFixed(2).replace('.',',')} km`;
const roomDraft=r=>({interval:r.interval_seconds,duration:String(r.duration_minutes),radius:String(r.area_radius||500),area:areaFrom(r),useArea:!!areaFrom(r)});
const clamp=(v,min,max)=>Math.max(min,Math.min(max,v));
function Btn({title,onPress,disabled=false,variant='primary',small=false}){
  return <Pressable accessibilityRole="button" disabled={disabled} onPress={onPress} style={({pressed})=>[s.button,small&&s.smallButton,variant==='secondary'&&s.secondary,variant==='danger'&&s.danger,disabled&&s.disabled,pressed&&{opacity:.76}]}><Text style={[s.buttonText,variant!=='primary'&&{color:C.text},small&&{fontSize:12}]}>{title}</Text></Pressable>;
}
function Info({children,color=C.muted}){return <Text style={[s.info,{color}]}>{children}</Text>}
function Label({children}){return <Text style={s.label}>{children}</Text>}
function Row({children,style}){return <View style={[s.row,style]}>{children}</View>}
function Stepper({value,onChange,min,max,step=1,suffix='',editable=true}){
  return <Row><Btn small variant="secondary" title="−" disabled={value<=min} onPress={()=>onChange(clamp(Number(value||min)-step,min,max))}/><TextInput editable={editable} keyboardType="number-pad" maxLength={5} value={String(value)} onChangeText={t=>onChange(t.replace(/[^0-9]/g,''))} style={s.numberInput} selectTextOnFocus/><Text style={s.info}>{suffix}</Text><Btn small variant="secondary" title="+" disabled={Number(value)>=max} onPress={()=>onChange(clamp(Number(value||min)+step,min,max))}/></Row>;
}
export default function App(){
  const [name,setName]=useState(''),[code,setCode]=useState(''),[snapshot,setSnapshot]=useState(null),[track,setTrack]=useState(null),[own,setOwn]=useState(null),[center,setCenter]=useState(null),[draft,setDraft]=useState(null),[selectArea,setSelectArea]=useState(false),[settings,setSettings]=useState(false),[showRoster,setShowRoster]=useState(false),[busy,setBusy]=useState(true),[error,setError]=useState(''),[now,setNow]=useState(Date.now()),[active,setActive]=useState(AppState.currentState!=='background'),[resumeAvailable,setResumeAvailable]=useState(false);
  const alive=useRef(true), roomRef=useRef(null), snapRef=useRef(null), busyRef=useRef(true), pollRef=useRef(false), seenRef=useRef({}), ownRef=useRef(null), outsideRef=useRef(false), trackRef=useRef(null), lastProcess=useRef(0);
  const room=snapshot?.room, roster=snapshot?.players||[], me=roster.find(p=>p.id===snapshot?.me_id), isHost=!!snapshot?.is_host, running=room?.status==='running', waiting=room?.status==='waiting', finished=room?.status==='finished';
  const serverNow=now+(Number.isFinite(snapshot?._offset)?snapshot._offset:0);
  const remaining=running?Math.max(0,Date.parse(room.ends_at)-serverNow):0;
  const sharing=!!track&&track.roomId===room?.id&&track.roundNo===room?.round_no&&!finished;
  const area=waiting&&isHost&&draft?(draft.useArea?draft.area:null):areaFrom(room);
  const outside=!!area&&hasPosition(own)&&distanceMeters(own,area)>area.radius+Math.max(0,own.accuracy||0);
  function updateTrack(t){trackRef.current=t;if(alive.current)setTrack(t);}
  function clearOwn(){ownRef.current=null;if(alive.current)setOwn(null);}
  function clearRoom(){roomRef.current=null;snapRef.current=null;seenRef.current={};updateTrack(null);clearOwn();setSnapshot(null);setDraft(null);setSettings(false);setSelectArea(false);setShowRoster(false);setCenter(null);}
  function accept(next,notify=true){
    if(!alive.current||roomRef.current!==next.room.id)return false;
    const old=snapRef.current;
    if(old&&old._started>next._started)return false;
    const reset=!old||old.room.round_no!==next.room.round_no||old.room.status!==next.room.status;
    const self=next.players.find(p=>p.id===next.me_id);
    const seen=Object.fromEntries(next.players.filter(p=>p.id!==next.me_id&&self&&p.is_tagger!==self.is_tagger&&p.sharing&&p.updated_at).map(p=>[p.id,p.updated_at]));
    if(notify&&!reset&&next.room.status==='running'&&Object.entries(seen).some(([id,t])=>seenRef.current[id]!==t)) Vibration.vibrate(140);
    if(notify&&!reset&&self?.is_tagger&&!old.players.find(p=>p.id===old.me_id)?.is_tagger) Vibration.vibrate([0,250,100,250]);
    if(old&&old.room.status==='running'&&next.room.status==='finished'&&notify)Vibration.vibrate([0,200,100,200,100,200]);
    seenRef.current=seen;snapRef.current=next;setSnapshot(next);setError('');
    if(reset){setShowRoster(false);setSettings(false);setSelectArea(false);}
    if(reset||old?.is_host!==next.is_host)setDraft(roomDraft(next.room));
    if(next.room.status==='finished'||(old&&old.room.round_no!==next.room.round_no)){updateTrack(null);clearOwn();}
    return true;
  }
  async function refresh(id=roomRef.current){
    if(!id)return null;
    const next=await fetchState(id);
    if(accept(next)){
      const current=await syncTracking(next);
      if(roomRef.current===id&&snapRef.current===next){updateTrack(current);if(!current)clearOwn();}
    }
    return next;
  }
  async function recover(){
    const saved=await readJSON(ROOM_KEY);
    if(!saved?.roomId){await stopLocalTracking();setResumeAvailable(false);return;}
    setName(saved.name||'');setCode(saved.code||'');setResumeAvailable(true);
    await ensureAuth();await flushPending();roomRef.current=saved.roomId;
    try{
      const next=await fetchState(saved.roomId);
      const t=await restoreTracking(next);
      if(accept(next,false)){updateTrack(t);setResumeAvailable(false);}
    }catch(e){
      clearRoom();await stopLocalTracking();
      if(isRoomGone(e.message)){await writeJSON(ROOM_KEY,null);setResumeAvailable(false);}
      throw e;
    }
  }
  async function action(fn){
    if(busyRef.current)return;
    busyRef.current=true;setBusy(true);
    try{await fn();}catch(e){if(alive.current){setError(e.message||'Verbindung fehlgeschlagen');Alert.alert('CHASE',e.message||'Aktion fehlgeschlagen');}}
    finally{busyRef.current=false;if(alive.current)setBusy(false);}
  }
  useEffect(()=>{
    alive.current=true;
    (async()=>{try{await recover();}catch(e){if(alive.current)setError(e.message||'Wiederbeitritt nicht möglich');}finally{busyRef.current=false;if(alive.current)setBusy(false);}})();
    const sub=AppState.addEventListener('change',state=>{setActive(state==='active');if(state==='active')supabase.auth.startAutoRefresh();else supabase.auth.stopAutoRefresh();});
    const ticker=setInterval(()=>{if(alive.current)setNow(Date.now());},1000);
    return()=>{alive.current=false;sub.remove();clearInterval(ticker);};
  },[]);
  useEffect(()=>{
    if(!room?.id||!active)return;
    let cancelled=false;
    const tick=async()=>{
      if(cancelled||pollRef.current||busyRef.current)return;
      pollRef.current=true;
      try{await flushPending();if(!cancelled&&roomRef.current===room.id)await refresh(room.id);}
      catch(e){if(!cancelled&&roomRef.current===room.id){setError(e.message||'Verbindung unterbrochen');if(isRoomGone(e.message)){await stopLocalTracking();await writeJSON(ROOM_KEY,null);clearRoom();}}}
      finally{pollRef.current=false;}
    };
    tick();const timer=setInterval(tick,4000);return()=>{cancelled=true;clearInterval(timer);};
  },[room?.id,active]);
  useEffect(()=>{
    if(!sharing||!active||!room?.id)return;
    let cancelled=false,sub;
    const handle=loc=>{
      if(cancelled||!trackRef.current||roomRef.current!==room.id)return;
      const fix=localFix(loc);if(!hasPosition(fix))return;
      ownRef.current=fix;setOwn(fix);
      if(Date.now()-lastProcess.current>=3000){lastProcess.current=Date.now();processFix(loc).catch(e=>{if(!cancelled)setError(e.message||'GPS-Übertragung fehlgeschlagen');});}
    };
    (async()=>{try{
      const previous=await Location.getLastKnownPositionAsync({maxAge:15000,requiredAccuracy:100});if(previous)handle(previous);
      sub=await Location.watchPositionAsync({accuracy:Location.Accuracy.High,timeInterval:1000,distanceInterval:2},handle);
      if(cancelled)sub.remove();
    }catch(e){if(!cancelled)setError('GPS: '+e.message);}})();
    return()=>{cancelled=true;sub?.remove();};
  },[sharing,active,room?.id,room?.round_no]);
  useEffect(()=>{if(running&&outside&&!outsideRef.current&&active)Vibration.vibrate([0,200,100,200]);outsideRef.current=running&&outside;},[outside,running,active]);
  useEffect(()=>{if(active&&running&&remaining===0&&sharing){stopLocalTracking().then(()=>{updateTrack(null);clearOwn();}).catch(()=>{});}},[active,running,remaining,sharing]);

  function updateDraft(patch){setDraft(d=>({...d,...patch}));}
  async function enter(create){
    const nm=name.trim();if(!nm)throw new Error('Bitte gib einen Spielernamen ein.');
    if(!create&&!code.trim())throw new Error('Bitte gib den Raumcode ein.');
    await ensureAuth();await flushPending();await stopLocalTracking();
    const result=await rpc('chase_enter',{p_code:code.trim(),p_name:nm,p_create:create});
    roomRef.current=result.room_id;const next=await fetchState(result.room_id);
    await writeJSON(ROOM_KEY,{roomId:next.room.id,name:nm,code:next.room.code});
    const t=await restoreTracking(next);accept(next,false);updateTrack(t);setResumeAvailable(false);
  }
  async function setGPS(enabled){
    const current=snapRef.current;if(!current)return;
    if(enabled){const t=await enableTracking(current);updateTrack(t);lastProcess.current=0;}
    else{await disableTracking(current.room.id,current.room.round_no);updateTrack(null);clearOwn();}
    await refresh(current.room.id);
  }
  async function leave(){
    const current=snapRef.current;if(!current)return;
    await stopLocalTracking();updateTrack(null);clearOwn();
    try{await rpc('chase_leave',{p_room_id:current.room.id});}catch(e){if(!isRoomGone(e.message)){await queuePending({type:'leave',roomId:current.room.id});Alert.alert('Offline','Standort auf diesem Gerät beendet. Das Verlassen wird bei der nächsten Verbindung synchronisiert.');}}
    await writeJSON(ROOM_KEY,null);clearRoom();setResumeAvailable(false);setError('');
  }
  function askLeave(){Alert.alert('Spiel verlassen?','Du wirst aus dem Raum entfernt und deine Standortfreigabe wird beendet.',[{text:'Abbrechen',style:'cancel'},{text:'Verlassen',style:'destructive',onPress:()=>action(leave)}]);}
  function validateDraft(){
    const duration=Number(draft.duration),radius=Number(draft.radius);
    if(!Number.isInteger(duration)||duration<1||duration>90)throw new Error('Spieldauer: 1 bis 90 Minuten.');
    if(draft.useArea&&(!hasPosition(draft.area)||!Number.isInteger(radius)||radius<100||radius>10000))throw new Error('Bitte einen Mittelpunkt auf der Karte wählen und einen Radius von 100–10.000 m eingeben.');
    return {duration,area:draft.useArea?{...draft.area,radius}:null};
  }
  async function saveSettings(){
    const {duration,area:a}=validateDraft();
    await rpc('chase_configure',{p_room_id:room.id,p_interval:draft.interval,p_duration:duration,p_area_lat:a?.latitude??null,p_area_lng:a?.longitude??null,p_area_radius:a?.radius??null});
    await refresh(room.id);setSettings(false);setSelectArea(false);
  }
  async function start(){if(isHost&&waiting){await saveSettings();await rpc('chase_start',{p_room_id:room.id});await refresh(room.id);}}
  async function rematch(){await rpc('chase_rematch',{p_room_id:room.id});await refresh(room.id);}
  function catchPlayer(p){Alert.alert('Gefangen?',`${p.display_name} wirklich gefangen?`,[{text:'Abbrechen',style:'cancel'},{text:'Gefangen',onPress:()=>action(async()=>{await rpc('chase_catch',{p_room_id:room.id,p_round:room.round_no,p_target:p.id});await refresh(room.id);})}]);}
  function chooseArea(lat,lng){if(!isHost||!waiting||!selectArea)return;updateDraft({area:{latitude:lat,longitude:lng,radius:clamp(Number(draft.radius)||500,100,10000)},useArea:true});setSelectArea(false);setSettings(true);}
  async function centerMe(){
    let fix=ownRef.current;
    if(!hasPosition(fix)||Date.now()-fix.timestamp>30000){
      const p=await Location.requestForegroundPermissionsAsync();if(p.status!=='granted')throw new Error('Standortzugriff wurde nicht erlaubt.');
      fix=localFix(await Location.getCurrentPositionAsync({accuracy:Location.Accuracy.High}));
    }
    if(!hasPosition(fix))throw new Error('Noch kein GPS-Signal.');
    ownRef.current=fix;setOwn(fix);setCenter({...fix,nonce:Date.now()});
  }
  const mapData=useMemo(()=>({meId:snapshot?.me_id,own:hasPosition(own)&&now-own.timestamp<60000?own:null,area:area&&{...area,radius:waiting&&isHost?clamp(Number(draft?.radius)||500,100,10000):area.radius},players:roster.filter(p=>p.sharing&&hasPosition(p)).map(p=>({...p,ageLabel:ageLabel(p.updated_at,serverNow),stale:serverNow-Date.parse(p.updated_at)>(room?.interval_seconds||150)*1000+30000}))}),[snapshot,own,now,waiting,isHost,draft?.area,draft?.radius,draft?.useArea]);

  if(!room)return <SafeAreaView style={s.safe}><StatusBar barStyle="light-content" backgroundColor={C.bg}/><KeyboardAvoidingView style={{flex:1}} behavior={Platform.OS==='ios'?'padding':undefined}><ScrollView contentContainerStyle={s.home}><Text style={s.logo}>CHASE</Text><Text style={s.kicker}>GPS TAG · CARDIO</Text><Text style={s.headline}>Fangspiel. Neu gedacht.</Text><Info>Bis zu fünf Spieler. Gemeinsame GPS-Karte. Ein Fänger wird zufällig ausgewählt.</Info><Label>SPIELERNAME</Label><TextInput style={s.input} value={name} onChangeText={setName} placeholder="Dein Name" placeholderTextColor={C.muted} maxLength={30}/><Btn title="Neues Spiel erstellen" disabled={busy} onPress={()=>action(()=>enter(true))}/><Label>EINLADUNGSCODE</Label><TextInput style={s.input} value={code} onChangeText={t=>setCode(t.toUpperCase())} placeholder="Raumcode" placeholderTextColor={C.muted} autoCapitalize="characters" maxLength={16}/><Btn title="Spiel beitreten" disabled={busy} variant="secondary" onPress={()=>action(()=>enter(false))}/>{resumeAvailable&&<Btn title="Letzte Runde wieder aufnehmen" disabled={busy} onPress={()=>action(recover)}/>} {busy&&<ActivityIndicator color={C.teal}/>} {!!error&&<Info color={C.red}>{error}</Info>}<Info>Standortfreigabe nur nach Zustimmung. Teile deinen Raumcode ausschließlich mit deiner Spielgruppe. Spiele nur an sicheren, erlaubten Orten.</Info><Info>CHASE 1.1</Info></ScrollView></KeyboardAvoidingView></SafeAreaView>;

  return <SafeAreaView style={s.safe}><StatusBar barStyle="light-content" backgroundColor={C.bg}/>
    <View style={s.topbar}><Row style={{justifyContent:'space-between'}}><View><Text style={s.brand}>CHASE <Text style={s.kicker}>1.1</Text></Text><Info>CODE {room.code} · {roster.length}/5{isHost?' · HOST':''}</Info></View><View style={{alignItems:'flex-end'}}><Text style={s.timer}>{running?clockLabel(remaining):finished?'ENDE':`${room.duration_minutes}:00`}</Text><Text style={[s.role,{color:running?(me?.is_tagger?C.red:C.teal):C.muted}]}>{running?(me?.is_tagger?'FÄNGER':'FLÜCHTIGER'):finished?'ERGEBNIS':'LOBBY'}</Text></View></Row></View>
    <View style={s.mapWrap}>
      <ChaseMap data={mapData} center={center} onTap={chooseArea}/>
      <View style={s.mapControls}><Btn small title="Zentrieren" variant="secondary" disabled={busy} onPress={()=>action(centerMe)}/><Btn small title={`${roster.length}/5 Spieler`} variant="secondary" onPress={()=>setShowRoster(true)}/>{waiting&&isHost&&<Btn small title="Einstellungen" variant="secondary" onPress={()=>setSettings(true)}/>}</View>
      <View style={s.exitControls}><Btn small title={sharing?'GPS stoppen':'GPS teilen'} variant="secondary" disabled={busy||finished} onPress={()=>action(()=>setGPS(!sharing))}/><Btn small title="Verlassen" variant="danger" disabled={busy} onPress={askLeave}/></View>
      {selectArea&&<View style={s.overlayNotice}><Text style={s.strong}>Tippe auf die Mitte des Spielgebiets</Text><Btn small variant="secondary" title="Abbrechen" onPress={()=>{setSelectArea(false);setSettings(true);}}/></View>}
      {running&&outside&&<View style={s.areaNotice}><Text style={[s.strong,{color:C.amber}]}>Außerhalb des Spielgebiets!</Text></View>}
      {finished&&<View style={s.resultsOverlay}><ScrollView contentContainerStyle={{padding:18,gap:12}}><Text style={s.headline}>{room.outcome==='taggers'?'Fänger gewinnen!':room.outcome==='runners'?'Flüchtige gewinnen!':'Runde beendet'}</Text><Info>Spielzeit: {clockLabel(Date.parse(room.finished_at)-Date.parse(room.starts_at))} · Runde {room.round_no}</Info>{(room.results||roster).map(p=><View key={p.id} style={s.resultLine}><Text style={s.strong}>{p.display_name}{p.id===snapshot.me_id?' · Du':''}</Text><Info>{p.is_tagger?'Fänger':'Flüchtiger'} · {p.catches||0} gefangen · {km(p.distance_m)}</Info></View>)}<Info>Strecke ist eine Schätzung aus den freigegebenen GPS-Punkten.</Info>{isHost?<Btn title="Rematch starten" disabled={busy} onPress={()=>action(rematch)}/>:<Info>Warte auf den Rematch des Hosts.</Info>}<Btn title="Spiel verlassen" variant="secondary" disabled={busy} onPress={askLeave}/></ScrollView></View>}
    </View>
    {!finished&&<View style={s.bottom}>
      {!!error&&<Info color={C.amber}>{error}</Info>}
      <Row style={{justifyContent:'space-between',alignItems:'flex-start'}}><View style={{flex:1}}><Text style={s.strong}>{sharing?'GPS aktiv':'GPS nicht freigegeben'}</Text><Info color={sharing?(own&&now-own.timestamp<30000?C.teal:C.amber):C.muted}>{sharing?(own&&now-own.timestamp<30000?`±${Math.round(own.accuracy||0)} m · ${Math.max(0,Math.floor((now-own.timestamp)/1000))}s`:'Warte auf GPS'):'Nur nach Zustimmung'}</Info></View><View style={{alignItems:'flex-end'}}><Text style={s.strong}>{running?'Nächste Freigabe':'GPS-Intervall'}</Text><Info>{running&&sharing?clockLabel(me?.updated_at?Date.parse(me.updated_at)+room.interval_seconds*1000-serverNow:0):intervalText(room.interval_seconds)}</Info></View></Row>
      {sharing&&track?.lastError&&<Info color={C.amber}>Letzte GPS-Übertragung: {track.lastError}</Info>}
      {sharing&&!track?.background&&<Info color={C.amber}>GPS nur bei geöffneter App. Hintergrundfreigabe nicht aktiv.</Info>}
      {waiting&&<Row><View style={{flex:1}}><Info>{room.duration_minutes} Min · {intervalText(room.interval_seconds)} GPS · {roster.filter(p=>p.sharing).length}/{roster.length} GPS bereit</Info></View>{isHost?<Btn small title="Spiel starten" disabled={busy||roster.length<2||!draft} onPress={()=>action(start)}/>:<Info>Warte auf Host</Info>}</Row>}
      {running&&me?.is_tagger&&<ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{gap:6}}>{roster.filter(p=>!p.is_tagger).map(p=><Btn key={p.id} small variant="danger" disabled={busy} title={`${p.display_name} gefangen`} onPress={()=>catchPlayer(p)}/>)}</ScrollView>}
      {running&&!sharing&&<Info color={C.amber}>GPS teilen, damit deine Mitspieler deine Position sehen.</Info>}
    </View>}
    <Modal visible={showRoster} transparent animationType="slide" onRequestClose={()=>setShowRoster(false)}><View style={s.scrim}><View style={s.sheet}><Row style={{justifyContent:'space-between'}}><Text style={s.sectionTitle}>Spieler · {roster.length}/5</Text><Btn small variant="secondary" title="Schließen" onPress={()=>setShowRoster(false)}/></Row><ScrollView>{roster.map(p=><View key={p.id} style={s.resultLine}><Text style={[s.strong,{color:p.is_tagger?C.red:C.teal}]}>{p.display_name}{p.id===snapshot.me_id?' · Du':''}{p.is_host?' · Host':''}</Text><Info>{running?(p.is_tagger?'Fänger':'Flüchtiger'):'Lobby'} · {p.sharing?(p.updated_at?`${ageLabel(p.updated_at,serverNow)} alt${Number.isFinite(p.accuracy)?` · ±${Math.round(p.accuracy)}m`:''}`:'GPS bereit'):'GPS aus'}</Info>{running&&me?.is_tagger&&!p.is_tagger&&<Btn small variant="danger" title="Gefangen" disabled={busy} onPress={()=>catchPlayer(p)}/>}</View>)}</ScrollView></View></View></Modal>
    <Modal visible={settings&&isHost&&waiting&&!!draft} transparent animationType="slide" onRequestClose={()=>setSettings(false)}><View style={s.scrim}><View style={s.sheet}><Row style={{justifyContent:'space-between'}}><Text style={s.sectionTitle}>Rundeneinstellungen</Text><Btn small variant="secondary" title="Schließen" onPress={()=>setSettings(false)}/></Row>{draft&&<ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{gap:10}}><Label>GPS-INTERVALL · FÜR ALLE</Label><View style={s.choices}>{STEPS.map(n=><Pressable key={n} onPress={()=>updateDraft({interval:n})} style={[s.choice,draft.interval===n&&s.choiceOn]}><Text style={[s.strong,draft.interval===n&&{color:C.bg}]}>{n/60}</Text></Pressable>)}</View><Info>Minuten zwischen veröffentlichten Positionen.</Info><Label>SPIELDAUER · 1–90 MIN</Label><Stepper value={draft.duration} min={1} max={90} suffix="Min" onChange={v=>updateDraft({duration:String(v)})}/><Label>SPIELGEBIET</Label><Btn variant="secondary" title={draft.useArea?'Gebiet deaktivieren':'Gebiet aktivieren'} onPress={()=>updateDraft({useArea:!draft.useArea})}/>{draft.useArea&&<><Stepper value={draft.radius} min={100} max={10000} step={100} suffix="m Radius" onChange={v=>updateDraft({radius:String(v)})}/><Info>{hasPosition(draft.area)?'Mittelpunkt gewählt.':'Noch kein Mittelpunkt gewählt.'}</Info><Btn variant="secondary" title="Mittelpunkt auf Karte wählen" onPress={()=>{setSettings(false);setSelectArea(true);}}/>{hasPosition(own)&&<Btn variant="secondary" title="Eigene Position als Mitte" onPress={()=>updateDraft({area:{...own,radius:clamp(Number(draft.radius)||500,100,10000)}})}/>}<Info>Beim Verlassen des Gebiets warnt die App. Keine automatische Disqualifikation.</Info></>}<Btn title="Einstellungen speichern" disabled={busy} onPress={()=>action(saveSettings)}/></ScrollView>}</View></View></Modal>
  </SafeAreaView>;
}
const s=StyleSheet.create({
  safe:{flex:1,backgroundColor:C.bg,paddingTop:Platform.OS==='android'?(StatusBar.currentHeight||0):0},home:{flexGrow:1,padding:25,paddingTop:40,gap:17},logo:{fontSize:48,fontWeight:'900',letterSpacing:8,color:C.text},kicker:{fontSize:12,letterSpacing:2,color:C.teal,fontWeight:'700'},headline:{fontSize:29,lineHeight:34,color:C.text,fontWeight:'900'},label:{fontSize:11,color:C.teal,fontWeight:'800',letterSpacing:1.6,marginTop:8},info:{fontSize:12,lineHeight:18,color:C.muted},strong:{color:C.text,fontSize:13,fontWeight:'700'},input:{padding:16,borderRadius:12,borderColor:C.line,borderWidth:1,color:C.text,backgroundColor:C.panel,fontSize:16},button:{backgroundColor:C.teal,paddingHorizontal:15,paddingVertical:13,borderRadius:10,alignItems:'center',justifyContent:'center',minHeight:45},buttonText:{color:C.bg,fontWeight:'800',fontSize:15},smallButton:{minHeight:38,paddingHorizontal:11,paddingVertical:8},secondary:{backgroundColor:'#172a41',borderWidth:1,borderColor:C.line},danger:{backgroundColor:'#a63f4d'},disabled:{opacity:.4},row:{flexDirection:'row',alignItems:'center',gap:9},topbar:{paddingHorizontal:13,paddingVertical:8,backgroundColor:C.bg,borderBottomWidth:1,borderColor:C.line},brand:{fontSize:22,fontWeight:'900',letterSpacing:3,color:C.text},timer:{fontSize:29,fontVariant:['tabular-nums'],fontWeight:'900',color:C.text},role:{fontSize:11,fontWeight:'900',letterSpacing:1},mapWrap:{flex:1,position:'relative',minHeight:180},mapControls:{position:'absolute',top:9,left:9,gap:6,alignItems:'flex-start'},exitControls:{position:'absolute',bottom:27,left:9,flexDirection:'row',gap:6},bottom:{backgroundColor:C.bg,paddingHorizontal:12,paddingVertical:9,gap:7,borderTopWidth:1,borderColor:C.line},overlayNotice:{position:'absolute',top:135,left:12,right:12,padding:10,gap:7,borderRadius:10,backgroundColor:C.panel},areaNotice:{position:'absolute',top:110,left:10,right:10,padding:10,borderRadius:9,backgroundColor:'#463523'},resultsOverlay:{position:'absolute',top:0,bottom:0,left:0,right:0,backgroundColor:C.bg},resultLine:{paddingVertical:11,borderBottomWidth:1,borderColor:C.line,gap:5},scrim:{flex:1,justifyContent:'flex-end',backgroundColor:'#0009'},sheet:{maxHeight:'87%',backgroundColor:C.bg,padding:16,borderTopLeftRadius:20,borderTopRightRadius:20,gap:14},sectionTitle:{fontSize:19,fontWeight:'800',color:C.text,flex:1},choices:{flexDirection:'row',flexWrap:'wrap',gap:7},choice:{minWidth:47,padding:10,alignItems:'center',backgroundColor:C.panel,borderRadius:8},choiceOn:{backgroundColor:C.teal},numberInput:{color:C.text,borderWidth:1,borderColor:C.line,borderRadius:8,minWidth:74,padding:9,fontSize:17,textAlign:'center',backgroundColor:C.panel}
});
