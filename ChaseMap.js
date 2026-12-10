import React, { useEffect, useRef, useState } from 'react';
import { View, StyleSheet, Text, Linking } from 'react-native';
import { WebView } from 'react-native-webview';
import { LEAFLET_JS, LEAFLET_CSS } from './mapBundle';

// Only the map tiles are fetched from the internet. Player names and exact
// coordinates stay inside the local WebView; no remote script has access.
const MAP_HTML = `<!doctype html><html lang="de"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src https://tile.openstreetmap.org data:; connect-src 'none'; object-src 'none'; base-uri 'none'">
<style>${LEAFLET_CSS}
html,body,#map{height:100%;width:100%;margin:0;background:#172235;overflow:hidden}
.leaflet-tooltip.chase-label{border:0;background:#0b1220;color:#fff;box-shadow:0 2px 6px #0005;font:600 11px system-ui;padding:4px 7px;border-radius:6px;white-space:nowrap}
.leaflet-tooltip.chase-label:before{display:none}.leaflet-control-attribution{font-size:10px!important}
#notice{position:absolute;z-index:1000;top:8px;left:8px;right:60px;color:#fff;background:#142238ee;border-radius:7px;padding:8px;font:12px system-ui;display:none;pointer-events:none}
</style></head><body><div id="map"></div><div id="notice"></div><script>${LEAFLET_JS}</script><script>
(function(){
  const send=(o)=>{try{window.ReactNativeWebView.postMessage(JSON.stringify(o));}catch(e){}};
  const notice=document.getElementById('notice');
  function note(t){notice.textContent=t;notice.style.display=t?'block':'none';}
  if(typeof L==='undefined'){note('Kartenmodul nicht geladen');send({type:'error',message:'Leaflet fehlt'});return;}
  const map=L.map('map',{zoomControl:false,attributionControl:true,maxZoom:19,minZoom:3,worldCopyJump:true}).setView([51,10],5);
  map.attributionControl.setPrefix(false);
  L.control.zoom({position:'topright'}).addTo(map);
  const tiles=L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png',{maxZoom:19,attribution:'&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>'}).addTo(map);
  tiles.on('tileerror',()=>note('Kartendaten teilweise nicht erreichbar'));
  tiles.on('tileload',()=>note(''));
  let markers=new Map(), own=null, ownAccuracy=null, boundary=null, centered=false;
  const finite=(v)=>typeof v==='number'&&Number.isFinite(v);
  const pos=(p)=>p&&finite(p.latitude)&&finite(p.longitude)&&Math.abs(p.latitude)<=90&&Math.abs(p.longitude)<=180;
  const label=(marker,text)=>{const span=document.createElement('span');span.textContent=text; if(marker.getTooltip())marker.setTooltipContent(span);else marker.bindTooltip(span,{permanent:true,direction:'top',offset:[0,-9],className:'chase-label'});};
  window.chaseUpdate=function(data){
    const keep=new Set();
    for(const p of (data.players||[])){
      if(!pos(p)||p.id===data.meId)continue;
      keep.add(p.id);let marker=markers.get(p.id);
      const color=p.is_tagger?'#ef5350':'#00bfa5';
      const style={radius:9,color:'#fff',weight:2,fillColor:color,fillOpacity:p.stale?0.35:0.95};
      if(!marker){marker=L.circleMarker([p.latitude,p.longitude],style).addTo(map);markers.set(p.id,marker);}else{marker.setLatLng([p.latitude,p.longitude]);marker.setStyle(style);}
      label(marker,String(p.display_name||'Spieler')+' · '+String(p.ageLabel||'GPS'));
    }
    markers.forEach((m,k)=>{if(!keep.has(k)){map.removeLayer(m);markers.delete(k);}});
    if(pos(data.own)){
      const ll=[data.own.latitude,data.own.longitude];
      if(!own){own=L.circleMarker(ll,{radius:9,color:'#fff',weight:3,fillColor:'#2979ff',fillOpacity:1}).addTo(map);label(own,'Du');}else own.setLatLng(ll);
      if(finite(data.own.accuracy)&&data.own.accuracy>=0&&data.own.accuracy<1000){
        if(!ownAccuracy)ownAccuracy=L.circle(ll,{radius:data.own.accuracy,color:'#2979ff',weight:1,fillOpacity:0.10,interactive:false}).addTo(map);
        else{ownAccuracy.setLatLng(ll);ownAccuracy.setRadius(data.own.accuracy);}own.bringToFront();
      }else if(ownAccuracy){map.removeLayer(ownAccuracy);ownAccuracy=null;}
    }else{if(own){map.removeLayer(own);own=null;}if(ownAccuracy){map.removeLayer(ownAccuracy);ownAccuracy=null;}}
    const a=data.area;
    if(a&&finite(a.latitude)&&finite(a.longitude)&&finite(a.radius)&&a.radius>0){
      if(!boundary)boundary=L.circle([a.latitude,a.longitude],{radius:a.radius,color:'#f59e0b',weight:2,dashArray:'8 5',fillColor:'#fbbf24',fillOpacity:0.08,interactive:false}).addTo(map);
      else{boundary.setLatLng([a.latitude,a.longitude]);boundary.setRadius(a.radius);}boundary.bringToBack();
    }else if(boundary){map.removeLayer(boundary);boundary=null;}
    if(!centered){const first=pos(data.own)?data.own:(data.players||[]).find(pos);if(first){map.setView([first.latitude,first.longitude],15);centered=true;}else if(boundary){map.fitBounds(boundary.getBounds(),{padding:[30,30],maxZoom:15});centered=true;}}
  };
  window.chaseCenter=function(lat,lng){if(finite(lat)&&finite(lng)){centered=true;map.setView([lat,lng],Math.max(map.getZoom(),15),{animate:true});}};
  map.on('dragstart zoomstart',()=>{centered=true;});
  map.on('click',e=>send({type:'tap',latitude:e.latlng.lat,longitude:e.latlng.lng}));
  window.addEventListener('resize',()=>map.invalidateSize());
  send({type:'ready'});
})();
</script></body></html>`;
const SOURCE={html:MAP_HTML};
const encode=(value)=>JSON.stringify(value).replace(/\u2028/g,'\\u2028').replace(/\u2029/g,'\\u2029');

export default function ChaseMap({ data, center, onTap }) {
  const web=useRef(null);
  const [ready,setReady]=useState(false);
  const [failed,setFailed]=useState(false);
  useEffect(()=>{
    if(ready)web.current?.injectJavaScript(`if(window.chaseUpdate)window.chaseUpdate(${encode(data)});true;`);
  },[data,ready]);
  useEffect(()=>{
    if(ready&&center&&Number.isFinite(center.latitude)&&Number.isFinite(center.longitude)){
      web.current?.injectJavaScript(`if(window.chaseCenter)window.chaseCenter(${center.latitude},${center.longitude});true;`);
    }
  },[center,ready]);
  return <View style={styles.container}>
    <WebView ref={web} style={styles.web} source={SOURCE} javaScriptEnabled
      domStorageEnabled={false} cacheEnabled mixedContentMode="never" allowFileAccess={false}
      originWhitelist={['*']} applicationNameForUserAgent="CHASE/1.1 (com.laika1220.chasegpstag)"
      onShouldStartLoadWithRequest={request=>{
        if(request.url==='about:blank'||request.url.startsWith('data:text/html'))return true;
        if(request.url==='https://www.openstreetmap.org/copyright'){Linking.openURL(request.url).catch(()=>{});}
        return false;
      }}
      onMessage={event=>{try{const m=JSON.parse(event.nativeEvent.data);if(m.type==='ready'){setFailed(false);setReady(true);}else if(m.type==='error'){setFailed(true);}else if(m.type==='tap'&&Number.isFinite(m.latitude)&&Number.isFinite(m.longitude)){onTap?.(m.latitude,m.longitude);}}catch{}}}
      onError={()=>setFailed(true)} onRenderProcessGone={()=>{setFailed(true);setReady(false);}}
    />
    {failed&&<View style={styles.error}><Text style={styles.errorText}>Karte konnte nicht geladen werden. Spiel verlassen und erneut beitreten.</Text></View>}
  </View>;
}
const styles=StyleSheet.create({container:{flex:1,minHeight:180,backgroundColor:'#172235'},web:{flex:1,backgroundColor:'#172235'},error:{position:'absolute',top:20,left:10,right:10,padding:12,backgroundColor:'#142238',borderRadius:8},errorText:{color:'#fff'}});
