self.webpackChunk_N_E.push([[90001],{},function(r){window.__req=r}]);
try {
 __req(889);
 const Valley=window.__GE.et();
 let ready=false;
 const frame=document.getElementById('valley');
 const show=()=>{if(ready)return;ready=true;document.getElementById('ui').classList.add('on');parent.postMessage({type:'orivelo-scene-ready'},'*');};
 const valley=new Valley(frame,()=>{},show);
 addEventListener('message',e=>{
  if(e.source!==parent||!e.data||typeof e.data!=='object')return;
  if(e.data.type==='orivelo-scene-scroll'&&Number.isFinite(e.data.dy))frame.dispatchEvent(new WheelEvent('wheel',{deltaY:Math.max(-100,Math.min(100,e.data.dy)),bubbles:true}));
  if(e.data.type==='orivelo-scene-pointer'&&Number.isFinite(e.data.x)&&Number.isFinite(e.data.y))window.dispatchEvent(new PointerEvent('pointermove',{clientX:e.data.x*innerWidth,clientY:e.data.y*innerHeight}));
 });
 addEventListener('pagehide',()=>{if(typeof valley.destroy==='function')valley.destroy();},{once:true});
} catch { parent.postMessage({type:'orivelo-scene-failed'},'*'); }
