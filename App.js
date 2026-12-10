import React, { useEffect, useState } from "react";
import { SafeAreaView, View, Text, TextInput, Pressable, StyleSheet, Alert, ScrollView } from "react-native";
import { WebView } from "react-native-webview";
import * as Location from "expo-location";
import * as TaskManager from "expo-task-manager";
import { createClient } from "@supabase/supabase-js";

const SUPABASE_URL = "https://xlaseaxygkphjiccjjir.supabase.co";
const SUPABASE_ANON_KEY = "sb_publishable_O-VBJgAgCHJhM38vvE1mPQ_FiohRw0L";
const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
const LOCATION_TASK = "CHASE_BACKGROUND_LOCATION";

TaskManager.defineTask(LOCATION_TASK, async ({ data, error }) => {
  if (error || !data?.locations?.length) return;
  const loc = data.locations[data.locations.length - 1];
  // Room/player identifiers are stored in Supabase-backed local session in production.
  // This task is registered in the foreground flow; see README for the required native build.
  const session = globalThis.__CHASE_SESSION;
  if (!session?.roomId || !session?.playerId) return;
  await supabase.from("player_locations").upsert({
    room_id: session.roomId,
    player_id: session.playerId,
    latitude: loc.coords.latitude,
    longitude: loc.coords.longitude,
    accuracy: loc.coords.accuracy,
    updated_at: new Date().toISOString()
  }, { onConflict: "room_id,player_id" });
});

const COLORS = ["#55D6BE", "#FFB454", "#8EA7FF", "#F28C8C", "#C79BFF"];

export default function App() {
  const [name, setName] = useState("");
  const [roomCode, setRoomCode] = useState("");
  const [room, setRoom] = useState(null);
  const [playerId, setPlayerId] = useState(null);
  const [players, setPlayers] = useState([]);
  const [minutes, setMinutes] = useState(2.5);
  const [sharing, setSharing] = useState(false);
  const [mapRegion, setMapRegion] = useState(null);

  useEffect(() => {
    let channel;
    if (room?.id) {
      loadPlayers();
      channel = supabase.channel("room-" + room.id)
        .on("postgres_changes", { event: "*", schema: "public", table: "player_locations", filter: "room_id=eq." + room.id }, loadPlayers)
        .subscribe();
      const timer = setInterval(loadPlayers, 10000);
      return () => { clearInterval(timer); supabase.removeChannel(channel); };
    }
  }, [room?.id]);

  async function loadPlayers() {
    if (!room?.id) return;
    const [{ data: locations, error }, { data: roster }] = await Promise.all([
      supabase.from("player_locations").select("*").eq("room_id", room.id),
      supabase.from("game_players").select("id,display_name,is_caught,is_tagger").eq("room_id", room.id)
    ]);
    if (!error && locations) {
      const merged = locations.map(loc => ({
        ...loc,
        ...(roster || []).find(p => p.id === loc.player_id)
      }));
      setPlayers(merged);
    }
    if (locations?.length && !mapRegion) {
      setMapRegion({ latitude: locations[0].latitude, longitude: locations[0].longitude, latitudeDelta: 0.02, longitudeDelta: 0.02 });
    }
  }

  async function enterRoom(createNew) {
    if (!name.trim()) return Alert.alert("Name fehlt", "Bitte gib deinen Spielernamen ein.");
    const { data: auth, error: authError } = await supabase.auth.signInAnonymously();
    if (authError) return Alert.alert("Verbindung fehlgeschlagen", authError.message);
    const uid = auth.user.id;
    let roomData;
    if (createNew) {
      const code = Math.random().toString(36).slice(2, 8).toUpperCase();
      const { data, error } = await supabase.from("game_rooms").insert({ code, host_id: uid }).select().single();
      if (error) return Alert.alert("Raum konnte nicht erstellt werden", error.message);
      roomData = data;
      setRoomCode(code);
    } else {
      const { data, error } = await supabase.from("game_rooms").select("*").eq("code", roomCode.trim().toUpperCase()).eq("active", true).single();
      if (error || !data) return Alert.alert("Raum nicht gefunden", "Prüfe den Einladungscode.");
      roomData = data;
    }
    const { data: player, error: playerError } = await supabase.from("game_players")
      .insert({ room_id: roomData.id, user_id: uid, display_name: name.trim() }).select().single();
    if (playerError) return Alert.alert("Beitritt fehlgeschlagen", playerError.message);
    setPlayerId(player.id);
    globalThis.__CHASE_SESSION = { roomId: roomData.id, playerId: player.id };
    setRoom(roomData);
  }

  async function startSharing() {
    const fg = await Location.requestForegroundPermissionsAsync();
    if (fg.status !== "granted") return Alert.alert("Standort nötig", "Bitte erlaube den Standortzugriff.");
    const bg = await Location.requestBackgroundPermissionsAsync();
    if (bg.status !== "granted") return Alert.alert("Hintergrundzugriff nötig", "Erlaube den Standortzugriff im Hintergrund, damit deine Position bei gesperrtem Bildschirm geteilt werden kann.");
    const current = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High });
    const { error: gpsError } = await supabase.from("player_locations").upsert({
      room_id: room.id, player_id: playerId,
      latitude: current.coords.latitude, longitude: current.coords.longitude,
      accuracy: current.coords.accuracy, updated_at: new Date().toISOString()
    }, { onConflict: "room_id,player_id" });
    if (gpsError) return Alert.alert("GPS-Fehler", gpsError.message);
    await Location.startLocationUpdatesAsync(LOCATION_TASK, {
      accuracy: Location.Accuracy.High,
      timeInterval: Math.round(minutes * 60000),
      distanceInterval: 0,
      pausesUpdatesAutomatically: false,
      showsBackgroundLocationIndicator: true,
      foregroundService: {
        notificationTitle: "CHASE – Spiel läuft",
        notificationBody: "Dein Standort wird mit deiner Spielgruppe geteilt.",
        notificationColor: "#55D6BE"
      }
    });
    setSharing(true);
  }

  async function startGame() {
    const { error } = await supabase.rpc("start_game", { p_room_id: room.id });
    if (error) return Alert.alert("Spielstart fehlgeschlagen", error.message);
    await loadPlayers();
    Alert.alert("CHASE gestartet", "Ein zufälliger Spieler ist jetzt der erste Fänger.");
  }

  async function markCaught(targetPlayerId) {
    const { error } = await supabase.rpc("mark_caught", { p_target_player: targetPlayerId });
    if (error) return Alert.alert("Aktion nicht möglich", error.message);
    await loadPlayers();
    const { data: roomState } = await supabase.from("game_rooms").select("status").eq("id", room.id).single();
    if (roomState?.status === "finished") Alert.alert("GAME OVER", "Alle Spieler wurden gefangen.");
  }

  async function stopSharing() {
    const started = await Location.hasStartedLocationUpdatesAsync(LOCATION_TASK);
    if (started) await Location.stopLocationUpdatesAsync(LOCATION_TASK);
    if (room && playerId) await supabase.from("player_locations").delete().eq("room_id", room.id).eq("player_id", playerId);
    setSharing(false);
  }

  async function leaveRoom() {
    await stopSharing();
    if (room && playerId) await supabase.from("game_players").delete().eq("id", playerId);
    setRoom(null); setPlayers([]); setPlayerId(null);
    globalThis.__CHASE_SESSION = null;
  }

  const me = players.find(p => p.player_id === playerId);
  return (
    <SafeAreaView style={s.safe}>
      <View style={s.header}><Text style={s.logo}>CHASE</Text><Text style={s.sub}>GPS TAG · CARDIO</Text></View>
      {!room ? (
        <ScrollView contentContainerStyle={s.content}>
          <Text style={s.heading}>Fangspiel. Neu gedacht.</Text>
          <Text style={s.muted}>Erstelle eine Runde oder tritt mit einem Einladungscode bei. Bis zu fünf Spieler.</Text>
          <Text style={s.label}>SPIELERNAME</Text>
          <TextInput value={name} onChangeText={setName} placeholder="Dein Name" placeholderTextColor="#718096" style={s.input}/>
          <Pressable style={s.primary} onPress={() => enterRoom(true)}><Text style={s.primaryText}>Spiel erstellen</Text></Pressable>
          <Text style={s.label}>EINLADUNGSCODE</Text>
          <TextInput value={roomCode} onChangeText={setRoomCode} autoCapitalize="characters" placeholder="ABC123" placeholderTextColor="#718096" style={s.input}/>
          <Pressable style={s.secondary} onPress={() => enterRoom(false)}><Text style={s.secondaryText}>Spiel beitreten</Text></Pressable>
          <Text style={s.note}>Standortfreigabe ist freiwillig und kann jederzeit beendet werden. Teile den Code nur mit deiner Spielgruppe.</Text>
        </ScrollView>
      ) : (
        <View style={{flex:1}}>
          <View style={s.roomBar}><View><Text style={s.label}>EINLADUNGSCODE</Text><Text style={s.code}>{room.code}</Text></View><Text style={s.count}>{players.length}/5 Spieler</Text></View>
        {mapRegion ? <WebView style={s.map} originWhitelist={["https://*","about:blank"]} source={{html: `<html><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css"></head><body style="margin:0"><div id="map" style="height:100vh"></div><script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script><script>const map=L.map("map").setView([${mapRegion.latitude},${mapRegion.longitude}],15);L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png",{attribution:"&copy; OpenStreetMap contributors"}).addTo(map);${players.filter(p=>Number.isFinite(p.latitude)&&Number.isFinite(p.longitude)).map(p=>`L.marker([${p.latitude},${p.longitude}]).addTo(map);`).join("")}</script></body></html>`}} /> : <View style={[s.map,s.mapEmpty]}><Text style={s.muted}>Warte auf GPS-Standorte...</Text></View>}
          <View style={s.panel}>
            <Text style={s.label}>FANGSTATUS</Text>
            {players.map((p, i) => <View key={p.player_id} style={s.playerRow}>
              <Text style={s.playerName}>{p.display_name || "Spieler"} {p.is_tagger ? "· FÄNGER" : "· FLÜCHTIGER"}</Text>
              {p.is_caught ? <Text style={s.caught}>GEFANGEN</Text> : null}
              {me?.is_tagger && !p.is_caught && p.player_id !== playerId ?
                <Pressable style={s.catchButton} onPress={() => markCaught(p.player_id)}><Text style={s.catchText}>GEFANGEN</Text></Pressable> : null}
            </View>)}
            {players.length >= 2 && !players.some(p => p.is_tagger) ?
              <Pressable style={s.primary} onPress={startGame}><Text style={s.primaryText}>Zufälligen Fänger bestimmen & starten</Text></Pressable> : null}
            <Text style={s.label}>AKTUALISIERUNG · {minutes} MIN</Text>
            <View style={s.choices}>{[1,2,2.5,3,4,5,6,7,8,9,10].map(v=><Pressable key={v} onPress={()=>setMinutes(v)} style={[s.choice,minutes===v&&s.choiceOn]}><Text style={s.choiceText}>{v}</Text></Pressable>)}</View>
            <Text style={s.muted}>{players.length} Spieler in der Runde · Standort wird nur während aktiver Freigabe geteilt.</Text>
            {!sharing ? <Pressable style={s.primary} onPress={startSharing}><Text style={s.primaryText}>Standort teilen & spielen</Text></Pressable> :
              <Pressable style={s.stop} onPress={stopSharing}><Text style={s.primaryText}>Standortfreigabe beenden</Text></Pressable>}
            <Pressable onPress={leaveRoom} style={s.leave}><Text style={s.muted}>Spiel verlassen</Text></Pressable>
          </View>
        </View>
      )}
    </SafeAreaView>
  );
}

const s = StyleSheet.create({
 safe:{flex:1,backgroundColor:"#0B1220"},header:{padding:22,borderBottomWidth:1,borderColor:"#1E293B"},
 logo:{color:"#F8FAFC",fontSize:28,fontWeight:"900",letterSpacing:4},sub:{color:"#55D6BE",fontSize:10,letterSpacing:3,marginTop:3},
 content:{padding:22},heading:{color:"#F8FAFC",fontSize:28,fontWeight:"800",marginTop:12},muted:{color:"#94A3B8",fontSize:13,lineHeight:20,marginVertical:8},
 label:{color:"#55D6BE",fontSize:10,fontWeight:"800",letterSpacing:1.5,marginTop:18,marginBottom:8},
 input:{backgroundColor:"#172235",borderColor:"#334155",borderWidth:1,borderRadius:12,padding:15,color:"#F8FAFC",fontSize:16},
 primary:{backgroundColor:"#55D6BE",padding:16,borderRadius:12,alignItems:"center",marginTop:14},
 primaryText:{color:"#08131F",fontWeight:"900",fontSize:15},secondary:{borderColor:"#55D6BE",borderWidth:1,padding:16,borderRadius:12,alignItems:"center",marginTop:10},
 secondaryText:{color:"#55D6BE",fontWeight:"800"},note:{color:"#64748B",fontSize:11,lineHeight:17,marginTop:24},
 roomBar:{paddingHorizontal:18,paddingVertical:8,flexDirection:"row",alignItems:"center",justifyContent:"space-between"},
 code:{color:"#F8FAFC",fontSize:24,fontWeight:"900",letterSpacing:3},count:{color:"#CBD5E1",fontWeight:"700"},
 map:{flex:1,minHeight:250},mapEmpty:{alignItems:"center",justifyContent:"center",backgroundColor:"#111C2E"},
 panel:{backgroundColor:"#111C2E",padding:16,borderTopWidth:1,borderColor:"#263449"},
 choices:{flexDirection:"row",flexWrap:"wrap",gap:6},choice:{backgroundColor:"#1E293B",paddingVertical:8,paddingHorizontal:11,borderRadius:8},
 choiceOn:{backgroundColor:"#55D6BE"},choiceText:{color:"#F8FAFC",fontWeight:"700"},stop:{backgroundColor:"#D65D5D",padding:15,borderRadius:12,alignItems:"center",marginTop:12},
 leave:{alignItems:"center",padding:8,marginTop:4},
 playerRow:{flexDirection:"row",alignItems:"center",justifyContent:"space-between",paddingVertical:6,borderBottomWidth:1,borderColor:"#263449"},
 playerName:{color:"#E2E8F0",fontWeight:"700",flex:1},caught:{color:"#F28C8C",fontSize:10,fontWeight:"900"},
 catchButton:{backgroundColor:"#D65D5D",paddingVertical:7,paddingHorizontal:10,borderRadius:8},
 catchText:{color:"#FFF",fontSize:10,fontWeight:"900"}
});
