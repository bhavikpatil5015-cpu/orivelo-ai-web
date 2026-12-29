self.webpackChunk_N_E.push([[90001],{},function(r){window.__req=r}]);
try {
 __req(889);
 const Valley=window.__GE.et();
 let ready=false,paused=false,failed=false;
 const frame=document.getElementById('valley');
 const reportFail=(reason)=>{
  if(failed)return;
  failed=true;
  window.__orvPaused=true;
  try{parent.postMessage({type:'orivelo-scene-failed',reason:String(reason||'unknown').slice(0,120)},'*');}catch{}
 };
 const bindContextLoss=()=>{
  const cv=document.querySelector('.js-canvas-container canvas');
  if(!cv||cv.dataset.orvBound)return;
  cv.dataset.orvBound='1';
  cv.addEventListener('webglcontextlost',(ev)=>{
   ev.preventDefault();
   paused=true;
   window.__orvPaused=true;
   reportFail('webglcontextlost');
  },{passive:false});
 };
 const show=()=>{
  if(ready||failed)return;
  ready=true;
  bindContextLoss();
  const ui=document.getElementById('ui');
  if(ui)ui.classList.add('on');
  parent.postMessage({type:'orivelo-scene-ready'},'*');
 };
 const setPaused=(next)=>{
  paused=Boolean(next);
  window.__orvPaused=paused;
  try{
   const vs=valley.valleyScene;
   if(paused){
    if(valley.rafID){window.cancelAnimationFrame(valley.rafID);valley.rafID=0;}
    if(vs&&vs.scroller&&typeof vs.scroller.onPause==='function')vs.scroller.onPause();
   }else if(ready&&!failed){
    if(vs&&vs.scroller&&typeof vs.scroller.onStart==='function')vs.scroller.onStart();
    if(typeof valley.startRender==='function'&&!valley.rafID)valley.startRender();
   }
  }catch{}
 };
 const valley=new Valley(frame,show,show);
 bindContextLoss();
 addEventListener('message',(e)=>{
  if(e.source!==parent||!e.data||typeof e.data!=='object')return;
  if(e.data.type==='orivelo-scene-scroll'&&Number.isFinite(e.data.dy)&&!paused){
   const dy=Math.max(-360,Math.min(360,e.data.dy));
   frame.dispatchEvent(new WheelEvent('wheel',{deltaY:dy,bubbles:true}));
  }
  if(e.data.type==='orivelo-scene-pointer'&&Number.isFinite(e.data.x)&&Number.isFinite(e.data.y)&&!paused){
   const x=Math.max(0,Math.min(1,e.data.x));
   const y=Math.max(0,Math.min(1,e.data.y));
   window.dispatchEvent(new PointerEvent('pointermove',{clientX:x*innerWidth,clientY:y*innerHeight}));
  }
  if(e.data.type==='orivelo-scene-gust'&&typeof window.__orvGust==='function'){
   window.__orvGust(Boolean(e.data.active));
  }
  if(e.data.type==='orivelo-scene-pause')setPaused(true);
  if(e.data.type==='orivelo-scene-resume')setPaused(false);
 });
 addEventListener('error',(e)=>{if(!ready)reportFail(e.message||'script-error');});
 addEventListener('pagehide',()=>{
  setPaused(true);
  if(typeof valley.destroy==='function')valley.destroy();
 },{once:true});
} catch (err) {
 parent.postMessage({type:'orivelo-scene-failed',reason:err&&err.message?String(err.message).slice(0,120):'init-error'},'*');
}
