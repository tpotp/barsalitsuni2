(function(){'use strict';
/* ═══ CONFIG ═══ */
var PW=90,PH=160,axisMode='xy',showDebug=false;
var fpsF=0,fpsT=performance.now(),lastDrawT=performance.now(),loopStarted=false;
var modeExtreme=false,modeDatamosh=false;
/* Global camera-mode distortion boost requested by the user. Keep it
   centralized so preview, recording and MP4 export use the same intensity. */
var CAMERA_DISTORTION_MULTIPLIER=1.5;
var fx={focus:false,glow:false,color:false,glitch:false};
var smoothAmp=0,rawLevel=0,noiseFloor=0;
var isCalib=false,calibSamples=[],calibDone=false;
var analyser,bufLen,dataArr,timeArr,voiceLow,voiceHigh;
var isRecording=false,recFrames=[],recAmpSamples=[],recStartTime=0,recordedDurationSec=0,recordedFrameCount=0,exportCancelled=false,exportWorkers=[],exportRecorder=null,isExporting=false;
var CAMERA_FPS=30,MIN_OUTPUT_FPS=24,cameraStream=null,requestedFacingMode='user',rawRecordingDone=Promise.resolve();
/* Captura de cámara sin MediaRecorder de video: cada frame real se copia a un
   canvas y se guarda como JPEG; el audio se graba aparte (audio-only). */
var CAPTURE_MAX_H=1280,CAPTURE_MAX_PENDING=48;
var captureCanvas=document.createElement('canvas'),captureCtx=null,captureActive=false,captureFrames=[],capturePending=0,captureEncodes=[],captureTimer=null;
var captureProcessorTrack=null,captureProcessorReader=null,captureProcessorToken=0,captureProcessorLastAt=0;
var audioRecorder=null,audioChunks=[],audioRecordingDone=Promise.resolve(null),audioRecordMime='',audioRecordBytes=null;
var micAccess='pending',manualAmp=0.5;
var cameraSession=null,cameraSessionPromise=null,finalSession=null,finalSessionPromise=null;
var cameraOutroAssetPromise=null,extractionRunCount=0;
var _dmBufLive={data:null,w:0,h:0},_pixBuf=null,_pixBufLen=0,liveWorkers=[],livePendingFrame=null,liveFrameSeq=0,liveLastRendered=-1;
var _hwTier='MID',_targetFps=30,_maxSeamV=12,_maxSeamH=6;
var previewSeamV=8,previewSeamH=4,previewFpsCap=30,previewMobile=false,previewMaxQual=70,lastAdaptT=0;
/* Simple vs PRO mode */
var proMode=false;

var vid=document.getElementById('rawVid');
var glCanvas=document.getElementById('glCanvas');
var cvDbg=document.getElementById('seamOverlay');
var ctxDbg=cvDbg.getContext('2d');
var st=document.getElementById('statusBox');
var cvCap=document.createElement('canvas');
cvCap.width=PW;cvCap.height=PH;
var ctxCap=cvCap.getContext('2d',{willReadFrequently:true});

/* ═══ SLIDERS ═══ */
function sl(id,valId,sfx){
  var el=document.getElementById(id),vl=document.getElementById(valId);
  if(!el)return function(){return 50;};
  el.addEventListener('input',function(){if(vl)vl.textContent=el.value+(sfx||'');});
  return function(){return +el.value;};
}
var gFps=sl('sFps','vFps'),gStr=sl('sStr','vStr'),gAud=sl('sAud','vAud');
var gSea=sl('sSea','vSea'),gGate=sl('sGate','vGate');
var gDmB=sl('sDmB','vDmB'),gDmC=sl('sDmC','vDmC'),gDmM=sl('sDmM','vDmM');
var sIntEl=document.getElementById('sIntensity');
if(sIntEl){sIntEl.addEventListener('input',function(){applyIntensityPreset(+sIntEl.value);});}
var manualDistortionEl=document.getElementById('manualDistortion'),manualDistortionValueEl=document.getElementById('manualDistortionValue');
if(manualDistortionEl)manualDistortionEl.addEventListener('input',function(){
  manualAmp=+manualDistortionEl.value/100;
  if(manualDistortionValueEl)manualDistortionValueEl.textContent=manualDistortionEl.value+'%';
});
var sQualEl=document.getElementById('sQual'),vQualEl=document.getElementById('vQual');
function updateQuality(){
  var q=sQualEl?+sQualEl.value:50;if(vQualEl)vQualEl.textContent=q+'%';
  var nw=Math.max(16,Math.floor(180*(q/100))),nh=Math.max(12,Math.floor(320*(q/100)));
  if(nw!==PW||nh!==PH){PW=nw;PH=nh;cvCap.width=PW;cvCap.height=PH;}
}
if(sQualEl)sQualEl.addEventListener('input',updateQuality);
updateQuality();

function applyIntensityPreset(v){
  /* 0-25: Sutil, 26-50: Orgánico, 51-75: Intenso, 76-100: Extremo */
  var label=document.getElementById('intensityLabel');
  var sets;
  if(v<=25){sets={str:30,aud:50,sea:5};if(label)label.textContent='SUTIL';}
  else if(v<=50){sets={str:70,aud:80,sea:12};if(label)label.textContent='ORGÁNICO';}
  else if(v<=75){sets={str:120,aud:140,sea:25};if(label)label.textContent='INTENSO';}
  else{sets={str:200,aud:200,sea:50};if(label)label.textContent='EXTREMO';}
  function setS(id,v2){var e=document.getElementById(id);if(e){e.value=v2;e.dispatchEvent(new Event('input'));}}
  setS('sStr',sets.str);setS('sAud',sets.aud);setS('sSea',sets.sea);
}

/* ═══ EXPORT MODAL SLIDERS ═══ */
var RES_STEPS=[[180,320],[360,640],[720,1280]],RES_LABELS=['Baja','Media','Alta calidad · 720p vertical'],FPS_STEPS=[24,30,60];
var mSlRes=document.getElementById('mSlRes'),mSlFps=document.getElementById('mSlFps');
function updateModal(){
  var ri=(+mSlRes.value)-1;
  document.getElementById('mValRes').textContent=(RES_LABELS[ri]||'Calidad')+' · '+RES_STEPS[ri][0]+'×'+RES_STEPS[ri][1];
  document.getElementById('mValFps').textContent='Hasta 30 fps · adaptativo';
}
if(mSlRes)mSlRes.addEventListener('input',updateModal);
if(mSlFps)mSlFps.addEventListener('input',updateModal);
updateModal();
var cameraSwitchBtn=document.getElementById('cameraSwitch');
if(cameraSwitchBtn)cameraSwitchBtn.addEventListener('click',function(){switchCamera();});
updateCameraSwitchUi();

/* ═══ WEBGL2 ═══ */
var VS_SRC='#version 300 es\nin vec2 a_pos;out vec2 v_uv;\nvoid main(){v_uv=a_pos*.5+.5;v_uv.y=1.-v_uv.y;gl_Position=vec4(a_pos,0.,1.);}';
var FS_SRC=[
'#version 300 es','precision mediump float;',
'in vec2 v_uv;out vec4 outColor;',
'uniform sampler2D u_tex;',
'uniform float u_time,u_amp;uniform vec4 u_fx;',
'float hash(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453);}',
'void main(){vec2 uv=v_uv;float amp=u_amp;',
'if(u_fx.x>.5){vec2 d=uv-.5;uv=d/(1.+amp*.28)+.5;}',
'if(u_fx.w>.5&&amp>.08){',
'float row=floor(uv.y*60.);float r=hash(vec2(row,u_time*.05));',
'if(r>.65)uv.x+=(hash(vec2(row+1.,u_time*.07))-.5)*amp*.12;',
'float ca=amp*.018;',
'vec4 cr=texture(u_tex,uv+vec2(ca,0.));vec4 cg=texture(u_tex,uv);vec4 cb=texture(u_tex,uv-vec2(ca,0.));',
'vec4 base=vec4(cr.r,cg.g,cb.b,1.);',
'if(u_fx.y>.5){vec4 gc=vec4(0.);float ws=0.;float r2=.02+amp*.045;',
'for(int k=-3;k<=3;k++)for(int j=-3;j<=3;j++){float w=exp(-float(k*k+j*j)*.35);gc+=texture(u_tex,uv+vec2(float(k)*r2,float(j)*r2))*w;ws+=w;}',
'gc/=ws;gc.rgb*=vec3(.3,1.4,1.8)*(1.+amp*2.5);base.rgb=1.-(1.-base.rgb)*(1.-gc.rgb*amp*1.1);}',
'if(u_fx.z>.5){float h2=fract(amp*.7+u_time*.003);float cH=cos(h2*6.2832),sH=sin(h2*6.2832);',
'mat3 HM=mat3(.213+cH*.787-sH*.213,.715-cH*.715-sH*.715,.072-cH*.072+sH*.928,',
'.213-cH*.213+sH*.143,.715+cH*.285+sH*.140,.072-cH*.072-sH*.283,',
'.213-cH*.213-sH*.787,.715-cH*.715+sH*.715,.072+cH*.928+sH*.072);',
'base.rgb=(HM*base.rgb)*(1.+amp*4.);}',
'outColor=base;return;}',
'vec4 col=texture(u_tex,uv);',
'if(u_fx.x>.5&&amp>.04){vec4 bc=vec4(0.);float ws=0.;float r2=amp*.02;',
'for(int k=-2;k<=2;k++)for(int j=-2;j<=2;j++){bc+=texture(u_tex,uv+vec2(float(k)*r2,float(j)*r2));ws+=1.;}',
'col=mix(col,bc/ws,amp*.8);}',
'if(u_fx.y>.5){vec4 gc=vec4(0.);float ws=0.;float r2=.016+amp*.05;',
'for(int k=-4;k<=4;k++)for(int j=-4;j<=4;j++){float w=exp(-float(k*k+j*j)*.28);gc+=texture(u_tex,uv+vec2(float(k)*r2,float(j)*r2))*w;ws+=w;}',
'gc/=ws;gc.rgb*=vec3(.3,1.4,1.8)*(1.+amp*2.8);col.rgb=1.-(1.-col.rgb)*(1.-gc.rgb*amp);}',
'if(u_fx.z>.5){float h2=fract(amp*.7+u_time*.003);float cH=cos(h2*6.2832),sH=sin(h2*6.2832);',
'mat3 HM=mat3(.213+cH*.787-sH*.213,.715-cH*.715-sH*.715,.072-cH*.072+sH*.928,',
'.213-cH*.213+sH*.143,.715+cH*.285+sH*.140,.072-cH*.072-sH*.283,',
'.213-cH*.213-sH*.787,.715-cH*.715+sH*.715,.072+cH*.928+sH*.072);',
'col.rgb=HM*col.rgb;col.rgb=mix(vec3(dot(col.rgb,vec3(.299,.587,.114))),col.rgb,1.+amp*5.);col.rgb=(col.rgb-.5)*(1.+amp*2.)+.5;}',
'outColor=col;}'].join('\n');

var glCtx=null;
function buildGL(canvas,preserve){
  var g=canvas.getContext('webgl2',{alpha:false,antialias:false,powerPreference:'high-performance',preserveDrawingBuffer:!!preserve});
  if(!g)return null;
  function mkS(t,src){var s=g.createShader(t);g.shaderSource(s,src);g.compileShader(s);return s;}
  function mkP(vs,fs){var p=g.createProgram();g.attachShader(p,vs);g.attachShader(p,fs);g.linkProgram(p);return p;}
  function mkT(){var t=g.createTexture();g.bindTexture(g.TEXTURE_2D,t);g.texParameteri(g.TEXTURE_2D,g.TEXTURE_MIN_FILTER,g.LINEAR);g.texParameteri(g.TEXTURE_2D,g.TEXTURE_MAG_FILTER,g.LINEAR);g.texParameteri(g.TEXTURE_2D,g.TEXTURE_WRAP_S,g.CLAMP_TO_EDGE);g.texParameteri(g.TEXTURE_2D,g.TEXTURE_WRAP_T,g.CLAMP_TO_EDGE);return t;}
  var vs=mkS(g.VERTEX_SHADER,VS_SRC);
  var prog=mkP(vs,mkS(g.FRAGMENT_SHADER,FS_SRC));
  var u={pos:g.getAttribLocation(prog,'a_pos'),tex:g.getUniformLocation(prog,'u_tex'),time:g.getUniformLocation(prog,'u_time'),amp:g.getUniformLocation(prog,'u_amp'),fx:g.getUniformLocation(prog,'u_fx')};
  var vb=g.createBuffer();g.bindBuffer(g.ARRAY_BUFFER,vb);g.bufferData(g.ARRAY_BUFFER,new Float32Array([-1,-1,1,-1,-1,1,1,1]),g.STATIC_DRAW);
  var tSrc=mkT();
  return{g:g,prog:prog,u:u,vb:vb,tSrc:tSrc,W:0,H:0,time:0};
}
function glDraw(ctx,pixels,srcW,srcH,outW,outH,ampVal,fxArr){
  var g=ctx.g;
  if(outW!==ctx.W||outH!==ctx.H){ctx.W=outW;ctx.H=outH;}
  ctx.time+=1/60;
  g.bindTexture(g.TEXTURE_2D,ctx.tSrc);g.texImage2D(g.TEXTURE_2D,0,g.RGBA,srcW,srcH,0,g.RGBA,g.UNSIGNED_BYTE,pixels);
  g.viewport(0,0,outW,outH);g.useProgram(ctx.prog);
  g.bindBuffer(g.ARRAY_BUFFER,ctx.vb);g.enableVertexAttribArray(ctx.u.pos);g.vertexAttribPointer(ctx.u.pos,2,g.FLOAT,false,0,0);
  g.activeTexture(g.TEXTURE0);g.bindTexture(g.TEXTURE_2D,ctx.tSrc);g.uniform1i(ctx.u.tex,0);
  g.uniform1f(ctx.u.time,ctx.time);var amp=Math.min(1,ampVal*1.4);g.uniform1f(ctx.u.amp,amp);
  g.uniform4f(ctx.u.fx,fxArr[0],fxArr[1],fxArr[2],fxArr[3]);
  g.bindFramebuffer(g.FRAMEBUFFER,null);g.drawArrays(g.TRIANGLE_STRIP,0,4);
}
function initGL(){glCtx=buildGL(glCanvas,false);return!!glCtx;}
function glRender(pixels,curW,curH,ampVal){
  if(!glCtx)return;
  glDraw(glCtx,pixels,curW,curH,glCanvas.width,glCanvas.height,ampVal==null?smoothAmp:ampVal,[fx.focus?1:0,fx.glow?1:0,fx.color?1:0,fx.glitch?1:0]);
}

/* ═══ AUDIO (EXACT ORIGINAL FORMULA) ═══ */
function initAudio(stream){
  var ac=new(window.AudioContext||window.webkitAudioContext)();
  var src=ac.createMediaStreamSource(stream);
  analyser=ac.createAnalyser();analyser.fftSize=512;analyser.smoothingTimeConstant=0;
  bufLen=analyser.frequencyBinCount;dataArr=new Uint8Array(bufLen);src.connect(analyser);
  var binHz=ac.sampleRate/analyser.fftSize;
  voiceLow=Math.max(1,Math.floor(200/binHz));voiceHigh=Math.min(bufLen-1,Math.ceil(4000/binHz));
  timeArr=new Uint8Array(analyser.fftSize);
  /* Music vs Voice detection (80Hz crossover) */
  var binBass=Math.max(1,Math.floor(80/binHz));
  var badge=document.getElementById('audioCtxBadge');
  var isMusic=false;
  var abarEl=document.getElementById('abar'),aFlEl=document.getElementById('aFloor');
  var vRawEl=document.getElementById('vRaw'),vBoostEl=document.getElementById('vBoost');
  var vFlEl=document.getElementById('vFloor'),gInd=document.getElementById('gateIndicator');
  st.className='warn';st.textContent='🔇 Calibrando…';isCalib=true;calibSamples=[];
  var calibEnd=performance.now()+1500;
  (function tick(){
    requestAnimationFrame(tick);
    analyser.getByteFrequencyData(dataArr);
    var timeSum=0;analyser.getByteTimeDomainData(timeArr);
    for(var ti=0;ti<timeArr.length;ti++){var td=(timeArr[ti]-128)/128;timeSum+=td*td;}
    rawLevel=Math.min(1,Math.sqrt(timeSum/timeArr.length)*1.8);
    if(isCalib&&performance.now()<calibEnd){calibSamples.push(rawLevel);}
    else if(isCalib){
      isCalib=false;calibDone=true;
      var n=calibSamples.length,avg=0;for(var k=0;k<n;k++)avg+=calibSamples[k];avg/=n;
      var vc=0;for(var k=0;k<n;k++){var d=calibSamples[k]-avg;vc+=d*d;}
      noiseFloor=avg+Math.sqrt(vc/n)*0.5;
      st.className='';st.textContent='✅ ¡ACTIVO!';
    }
    /* Voice vs Music */
    var eBass=0,eMid=0;
    for(var i=1;i<binBass;i++){var v=dataArr[i]/255;eBass+=v*v;}
    for(var i=binBass;i<=voiceHigh;i++){var v=dataArr[i]/255;eMid+=v*v;}
    var nm=(eBass>0.06&&eBass>eMid*1.8);
    if(nm!==isMusic){isMusic=nm;if(badge){badge.textContent=isMusic?'🎵 MÚSICA':'🗣️ VOZ';badge.className=isMusic?'music':'voice';}}
    /* Exact original gate + quadratic formula */
    var gt=Math.min(0.35,noiseFloor*0.65+gGate()*0.0005);
    var net=rawLevel-gt;if(net<0)net=0;
    var denom=1-gt;if(denom<0.001)denom=0.001;
    var boosted=0;
    if(net>0.001){
      var norm=net/denom;if(norm>1)norm=1;
      var curved=Math.pow(norm,0.65);
      var sens=gAud()*0.01;
      boosted=Math.min(1,0.06+curved*(0.5+sens*3.4));
    }
    smoothAmp=boosted; /* 100% real-time — zero smoothing */
    if(vRawEl)vRawEl.textContent=(rawLevel*100).toFixed(0)+'%';
    if(vBoostEl)vBoostEl.textContent='×'+(1+smoothAmp*35).toFixed(1);
    if(vFlEl)vFlEl.textContent=(noiseFloor*100).toFixed(1)+'%';
    if(abarEl)abarEl.style.width=Math.min(100,boosted*100).toFixed(1)+'%';
    if(aFlEl){var sr=rawLevel||gt;aFlEl.style.width=Math.min(100,(gt/sr)*Math.min(100,rawLevel*100)).toFixed(1)+'%';}
    if(gInd)gInd.className=(net>0.005)?'open':'';
    /* Simple mode audio-VU */
    var simVU=document.getElementById('simVU');
    if(simVU)simVU.style.width=Math.min(100,boosted*100).toFixed(1)+'%';
  })();
}

/* ═══ SEAM CARVING (EXACT ORIGINAL) ═══ */
var seamCore=window.LRSeamCarving;
var getLum=seamCore.getLum;
var findSeamV=seamCore.findSeamV;
var findSeamH=seamCore.findSeamH;
var removeSeamV=seamCore.removeSeamV;
var removeSeamH=seamCore.removeSeamH;
var insertSeamV=seamCore.insertSeamV;
var insertSeamH=seamCore.insertSeamH;
var applyToSize=seamCore.applyToSize;

/* ═══ HARDWARE BENCHMARK ═══ */
function runBenchmark(){
  var W=80,H=60,px=new Uint8ClampedArray(W*H*4);
  for(var i=0;i<px.length;i+=4){px[i]=(i*3)&255;px[i+1]=(i*7)&255;px[i+2]=(i*11)&255;px[i+3]=255;}
  var t0=performance.now(),curW=W;
  for(var it=0;it<6;it++){px=removeSeamV(px,curW,H,findSeamV(getLum(px,curW,H),curW,H));curW--;}
  var ms=(performance.now()-t0)/6;
  if(ms<2){_hwTier='ULTRA';_targetFps=60;_maxSeamV=40;_maxSeamH=20;}
  else if(ms<5){_hwTier='HIGH';_targetFps=60;_maxSeamV=25;_maxSeamH=12;}
  else if(ms<12){_hwTier='MID';_targetFps=30;_maxSeamV=15;_maxSeamH=8;}
  else{_hwTier='LOW';_targetFps=20;_maxSeamV=8;_maxSeamH=4;}
  var tierEl=document.getElementById('hwTier');
  if(tierEl)tierEl.textContent=_hwTier+' ('+ms.toFixed(1)+'ms)';
  /* Auto-set quality */
  var qMap={ULTRA:70,HIGH:55,MID:40,LOW:25};
  var q=qMap[_hwTier]||40;
  if(sQualEl){sQualEl.value=q;updateQuality();}
  var fpsEl=document.getElementById('sFps');
  if(fpsEl){fpsEl.value=_targetFps;fpsEl.dispatchEvent(new Event('input'));}
  console.log('[HW]',_hwTier,ms.toFixed(1)+'ms/seam');
}

/* ═══ RESIZE (aspect ratio preserved) ═══ */
function resize(){
  var wrap=document.getElementById('cvwrap');
  var cw=wrap.clientWidth,ch=wrap.clientHeight;
  var aspect=PW/PH;
  var rw=cw,rh=Math.floor(cw/aspect);
  if(rh>ch){rh=ch;rw=Math.floor(ch*aspect);}
  glCanvas.width=rw;glCanvas.height=rh;
  cvDbg.width=rw;cvDbg.height=rh;
  if(glCtx)glCtx.W=0;
}

function shouldMirrorCamera(){
  var track=cameraStream&&cameraStream.getVideoTracks&&cameraStream.getVideoTracks()[0];
  var facing=track&&track.getSettings?track.getSettings().facingMode:'';
  return facing?facing==='user':requestedFacingMode==='user';
}
function drawCameraImage(ctx,video,sx,sy,sw,sh,dx,dy,dw,dh){
  var mirror=shouldMirrorCamera();
  ctx.save();
  ctx.setTransform(mirror?-1:1,0,0,1,mirror?dx+dw:dx,dy);
  ctx.drawImage(video,sx,sy,sw,sh,0,0,dw,dh);
  ctx.restore();
}
function drawCameraFrame(ctx,video,w,h){
  drawCameraImage(ctx,video,0,0,video.videoWidth,video.videoHeight,0,0,w,h);
}
function drawVideoCover(ctx,video,w,h){
  var srcW=video.videoWidth,srcH=video.videoHeight;
  if(!srcW||!srcH)return;
  var targetRatio=w/h,sourceRatio=srcW/srcH;
  var sx=0,sy=0,sw=srcW,sh=srcH;
  if(sourceRatio>targetRatio){
    sw=Math.round(srcH*targetRatio);
    sx=Math.floor((srcW-sw)/2);
  }else{
    sh=Math.round(srcW/targetRatio);
    sy=Math.floor((srcH-sh)/2);
  }
  /* Front camera behaves like a native selfie; rear camera stays natural. */
  drawCameraImage(ctx,video,sx,sy,sw,sh,0,0,w,h);
}

function cameraTargetSize(ampVal,strVal,nSeam,axis,isInv,w,h,maxV,maxH){
  var nV=0,nH=0;
  strVal=Math.max(0,strVal)*CAMERA_DISTORTION_MULTIPLIER;
  if(!isInv){
    /* Keep camera proportions identical to the upload pipeline. */
    var reactive=Math.max(0,Math.min(1,ampVal));
    var seamScale=Math.max(0,nSeam)/12;
    var deform=Math.min(0.78,Math.max(0,strVal)*(0.12+reactive*0.78)*seamScale);
    if(axis==='x')nV=Math.round(w*deform*0.65);
    else if(axis==='y')nH=Math.round(h*deform*0.65);
    else{nV=Math.round(w*deform*0.55);nH=Math.round(h*deform*0.40);}
    nV=Math.min(nV,w>>1);nH=Math.min(nH,h>>1);
  }else{
    var inv1=1-ampVal,invF=inv1*inv1;
    if(axis!=='y')nV=Math.min(Math.round(nSeam*invF*strVal*1.8),(w*0.48)|0);
    if(axis!=='x')nH=Math.min(Math.round(nSeam*invF*strVal*0.9),(h*0.48)|0);
  }
  if(maxV!=null)nV=Math.min(nV,maxV);
  if(maxH!=null)nH=Math.min(nH,maxH);
  return {w:isInv?w+nV:w-nV,h:isInv?h+nH:h-nH};
}

function previewWorkerCount(){
  var cores=navigator.hardwareConcurrency||2,mem=navigator.deviceMemory||8;
  if(previewMobile||cores<=2||mem<=4)return 1;
  return Math.min(2,cores-1);
}
function configurePreviewPerformance(){
  previewMobile=/Android|iPhone|iPad|Mobile/i.test(navigator.userAgent)||navigator.maxTouchPoints>1;
  var lowMem=(navigator.deviceMemory||8)<=4;
  if(lowMem||_hwTier==='LOW'){
    previewSeamV=4;previewSeamH=3;previewFpsCap=24;previewMaxQual=35;
    if(sQualEl&&+sQualEl.value>35){sQualEl.value=35;updateQuality();}
  }else{
    previewSeamV=Math.min(_maxSeamV,12);previewSeamH=Math.min(_maxSeamH,8);previewFpsCap=30;
    previewMaxQual=_hwTier==='MID'?50:70;
  }
}
function sendPreviewFrame(worker,frame){
  worker.busy=true;
  worker.postMessage({pixels:frame.pixels,width:frame.width,height:frame.height,targetW:frame.targetW,targetH:frame.targetH,index:frame.index},[frame.pixels]);
}
function queuePreviewFrame(frame){
  var worker=liveWorkers.find(function(candidate){return !candidate.busy;});
  if(worker)sendPreviewFrame(worker,frame);
  else livePendingFrame=frame;
}
function startPreviewWorkers(){
  var count=previewWorkerCount();
  for(var i=0;i<count;i++){
    (function(){
      var worker=new Worker('videoWorker.js?v=20261208v2');
      worker.busy=false;
      worker.onmessage=function(e){
        if(!e.data||typeof e.data.index!=='number'||!e.data.processedPixels)return;
        worker.busy=false;
        if(e.data.index>=liveLastRendered){
          liveLastRendered=e.data.index;
          var pixels=new Uint8ClampedArray(e.data.processedPixels);
          var dbgW=document.getElementById('dbgW');if(dbgW)dbgW.textContent=e.data.finalW+'×'+e.data.finalH;
          glRender(pixels,e.data.finalW,e.data.finalH);
        }
        if(livePendingFrame){var next=livePendingFrame;livePendingFrame=null;sendPreviewFrame(worker,next);}
      };
      worker.onerror=function(){
        worker.terminate();
        liveWorkers=liveWorkers.filter(function(candidate){return candidate!==worker;});
        if(!liveWorkers.length){livePendingFrame=null;st.className='warn';st.textContent='⚠️ Preview CPU activa';}
      };
      liveWorkers.push(worker);
    })();
  }
}

/* ═══ MAIN LOOP ═══ */
var lastDrawT2=performance.now(),loopCostMs=0;
function loop(ts){
  requestAnimationFrame(loop);
  if(!vid.videoWidth)return;
  /* Con la pantalla final abierta no se vuelve a dibujar la previsualización. */
  var finalScreenEl=document.getElementById('finalScreen');
  if(finalScreenEl&&finalScreenEl.classList.contains('active'))return;
  var fps=Math.min(gFps?gFps():_targetFps,previewFpsCap);
  /* Mientras se graba, la previsualización cede tiempo al hilo principal:
     así los frames de la cámara se leen y guardan sin perderse en teléfonos
     lentos (la vista previa baja de ritmo; la grabación no). */
  var minGap=isRecording?Math.max(1000/fps,loopCostMs*2):1000/fps;
  if(ts-lastDrawT2<minGap)return;
  lastDrawT2=ts;
  var loopT0=performance.now();
  fpsF++;
  if(ts-fpsT>500){var fpsEl=document.getElementById('fps');if(fpsEl)fpsEl.textContent=Math.round(fpsF*1000/(ts-fpsT));fpsF=0;fpsT=ts;}
  drawVideoCover(ctxCap,vid,PW,PH);
  var imgd=ctxCap.getImageData(0,0,PW,PH);
  var blen=imgd.data.length;
  if(!_pixBuf||_pixBufLen!==blen){_pixBuf=new Uint8ClampedArray(blen);_pixBufLen=blen;}
  _pixBuf.set(imgd.data);
  if(isRecording){
    recordedFrameCount=captureFrames.length;
    var el=((ts-recStartTime)*0.001)|0;
    var mm=(el/60)|0,ss=el%60;
    var rtd=document.getElementById('recTimeDisplay');if(rtd)rtd.textContent=(mm<10?'0':'')+mm+':'+(ss<10?'0':'')+ss;
    var rfc=document.getElementById('recFrameCount');if(rfc)rfc.textContent=recordedFrameCount+' frames';
    if(el>10)recStop();
  }
  var effectAmp=micAccess==='granted'?smoothAmp:manualAmp;
  effectAmp=Math.min(1,Math.max(0,effectAmp)*CAMERA_DISTORTION_MULTIPLIER);
  if(isRecording)recAmpSamples.push(effectAmp);
  var isInv=modeExtreme&&effectAmp<0.008;
  if(!isExporting){
    /* Preview and upload/export now share the same target math and core. */
    var target=cameraTargetSize(effectAmp,gStr()*0.01,gSea()|0,axisMode,isInv,PW,PH);
    var res=applyToSize(_pixBuf,PW,PH,target.w,target.h);
    var dbgW=document.getElementById('dbgW');if(dbgW)dbgW.textContent=res.w+'×'+res.h;
    glRender(res.pixels,res.w,res.h,effectAmp);
  }
  loopCostMs=loopCostMs*0.6+(performance.now()-loopT0)*0.4;
  if(sQualEl&&ts-lastAdaptT>1000){
    lastAdaptT=ts;
    var curQ=+sQualEl.value;
    if(loopCostMs>36&&curQ>20){
      sQualEl.value=Math.max(20,curQ-5);updateQuality();
    }else if(!isRecording&&loopCostMs<14&&curQ<previewMaxQual){
      sQualEl.value=Math.min(previewMaxQual,curQ+5);updateQuality();
    }
  }
}

/* ═══ CAMERA ═══ */
function readStableBlobBytes(blob){
  if(!blob) return Promise.reject(new Error('No hay una grabación disponible'));
  return new Promise(function(resolve,reject){
    var reader=new FileReader();
    reader.onload=function(){
      var buffer=reader.result;
      if(buffer&&buffer.byteLength)resolve(new Uint8Array(buffer));
      else reject(new Error('La grabación está vacía'));
    };
    reader.onerror=function(){reject(reader.error||new Error('No se pudo leer la grabación'))};
    reader.onabort=function(){reject(new Error('La lectura de la grabación fue cancelada'))};
    reader.readAsArrayBuffer(blob);
  });
}
function makeCameraVideoConstraints(){
  return {facingMode:{ideal:requestedFacingMode},width:{ideal:720},height:{ideal:1280},frameRate:{ideal:CAMERA_FPS,max:CAMERA_FPS}};
}
function chooseAudioMime(){
  var types=['audio/webm;codecs=opus','audio/mp4;codecs=mp4a.40.2','audio/mp4','audio/webm','audio/ogg;codecs=opus'];
  for(var i=0;i<types.length;i++)if(window.MediaRecorder&&MediaRecorder.isTypeSupported&&MediaRecorder.isTypeSupported(types[i]))return types[i];
  return '';
}
/* ── Captura de frames ──────────────────────────────────────────────────
   En Chrome Android (Redmi 10C) captureStream(0)+requestFrame() entregaba un
   solo frame y el canvas automático salía irregular. Aquí no hay video
   intermedio: cada frame real de la cámara se dibuja (recorte 9:16 y espejo
   frontal ya aplicados) y se guarda como JPEG. El render offline aplica el
   seam carving sobre esos frames. */
function drawCaptureSource(src,srcW,srcH){
  var w=captureCanvas.width,h=captureCanvas.height;
  if(!captureCtx||!srcW||!srcH||!w||!h)return false;
  var targetRatio=w/h,sourceRatio=srcW/srcH,sx=0,sy=0,sw=srcW,sh=srcH;
  if(sourceRatio>targetRatio){sw=Math.round(srcH*targetRatio);sx=Math.floor((srcW-sw)/2);}
  else{sh=Math.round(srcW/targetRatio);sy=Math.floor((srcH-sh)/2);}
  drawCameraImage(captureCtx,src,sx,sy,sw,sh,0,0,w,h);
  return true;
}
function captureStoreFrame(src,srcW,srcH){
  if(!captureActive||capturePending>=CAPTURE_MAX_PENDING)return false;
  try{if(!drawCaptureSource(src,srcW,srcH))return false;}catch(e){return false;}
  /* toBlob/convertToBlob toman una copia del bitmap en el momento de la
     llamada, así que el canvas se puede reutilizar para el siguiente frame. */
  var index=captureFrames.length;captureFrames.push(null);capturePending++;
  captureEncodes.push(canvasToJpeg(captureCanvas).then(function(blob){captureFrames[index]=blob;}).catch(function(){}).then(function(){capturePending--;}));
  return true;
}
/* Respaldo/ritmo universal: toma el frame actual del <video> oculto a ~30 Hz.
   Solo actúa si el lector de tracks no está entregando frames. */
function captureTimerTick(){
  if(!captureActive)return;
  if(captureProcessorLastAt&&performance.now()-captureProcessorLastAt<350)return;
  if(vid.readyState>=2&&vid.videoWidth&&vid.videoHeight)captureStoreFrame(vid,vid.videoWidth,vid.videoHeight);
}
/* Vía preferida (Chrome/Edge/Android): leer los VideoFrame directamente del
   track de la cámara. No depende del renderizado ni de timers, así que cada
   frame real de la cámara queda capturado aunque el hilo principal esté
   ocupado con la previsualización. */
function startProcessorCapture(){
  captureProcessorToken++;
  var token=captureProcessorToken;
  captureProcessorLastAt=0;
  var source=cameraStream&&cameraStream.getVideoTracks&&cameraStream.getVideoTracks()[0];
  if(!source||typeof MediaStreamTrackProcessor!=='function')return;
  var track=null,reader=null;
  try{
    /* El clon se detiene al terminar sin cerrar la cámara de la vista previa. */
    track=source.clone();
    reader=new MediaStreamTrackProcessor({track:track}).readable.getReader();
  }catch(e){if(track){try{track.stop();}catch(x){}}return;}
  captureProcessorTrack=track;captureProcessorReader=reader;
  (async function(){
    try{
      while(captureActive&&token===captureProcessorToken){
        var result=await reader.read();
        if(result.done)break;
        var frame=result.value;
        try{
          if(captureActive&&token===captureProcessorToken){
            captureProcessorLastAt=performance.now();
            captureStoreFrame(frame,frame.displayWidth||frame.codedWidth,frame.displayHeight||frame.codedHeight);
          }
        }finally{try{frame.close();}catch(e){}}
      }
    }catch(e){}
  })();
}
function stopProcessorCapture(){
  captureProcessorToken++;
  var reader=captureProcessorReader,track=captureProcessorTrack;
  captureProcessorReader=null;captureProcessorTrack=null;
  if(reader){try{reader.cancel();}catch(e){}}
  if(track){try{track.stop();}catch(e){}}
}
function startFrameCapture(){
  stopFrameCapture();
  var sw=vid.videoWidth,sh=vid.videoHeight;
  if(!sw||!sh)return false;
  var target=9/16,cropH=(sw/sh>target)?sh:sw/target;
  var h=Math.max(2,Math.min(CAPTURE_MAX_H,Math.round(cropH)))&~1,w=Math.max(2,Math.round(h*target))&~1;
  captureCanvas.width=w;captureCanvas.height=h;
  captureCtx=captureCanvas.getContext('2d');
  captureFrames=[];captureEncodes=[];capturePending=0;
  captureActive=true;
  startProcessorCapture();
  captureTimer=window.setInterval(captureTimerTick,Math.round(1000/CAMERA_FPS));
  captureTimerTick();
  return true;
}
function stopFrameCapture(){
  captureActive=false;
  if(captureTimer){window.clearInterval(captureTimer);captureTimer=null;}
  stopProcessorCapture();
}
/* El audio se graba en un MediaRecorder propio (audio-only), fiable en
   Android; el video ya no depende de ningún encoder en tiempo real. */
function startAudioRecording(){
  audioRecorder=null;audioChunks=[];audioRecordBytes=null;audioRecordMime='';
  var tracks=cameraStream?cameraStream.getAudioTracks().filter(function(t){return t.readyState==='live';}):[];
  if(!tracks.length||!window.MediaRecorder){audioRecordingDone=Promise.resolve(null);return;}
  var mime=chooseAudioMime(),recorder=null;
  try{recorder=mime?new MediaRecorder(new MediaStream(tracks),{mimeType:mime}):new MediaRecorder(new MediaStream(tracks));}
  catch(e){try{recorder=new MediaRecorder(new MediaStream(tracks));}catch(e2){recorder=null;}}
  if(!recorder){audioRecordingDone=Promise.resolve(null);return;}
  audioRecorder=recorder;
  audioRecordingDone=new Promise(function(resolve){
    recorder.ondataavailable=function(e){if(e.data&&e.data.size)audioChunks.push(e.data);};
    recorder.onerror=function(){audioRecorder=null;resolve(null);};
    recorder.onstop=function(){
      audioRecordMime=recorder.mimeType||mime||'audio/webm';
      var blob=audioChunks.length?new Blob(audioChunks,{type:audioRecordMime}):null;
      audioRecorder=null;
      if(!blob){resolve(null);return;}
      readStableBlobBytes(blob).then(function(bytes){audioRecordBytes=bytes;resolve(bytes);}).catch(function(){audioRecordBytes=null;resolve(null);});
    };
  });
  try{recorder.start(250);}catch(e){audioRecorder=null;audioRecordingDone=Promise.resolve(null);}
}
function startRawRecording(){
  if(!cameraStream||!vid.videoWidth||!vid.videoHeight){st.className='err';st.textContent='❌ La cámara todavía no está lista';return false;}
  if(!startFrameCapture()){st.className='err';st.textContent='❌ No se pudo iniciar la captura de la cámara';return false;}
  startAudioRecording();
  rawRecordingDone=Promise.resolve(null);
  return true;
}
function stopRawRecording(){
  stopFrameCapture();
  if(audioRecorder&&audioRecorder.state!=='inactive'){try{audioRecorder.stop();}catch(e){}}
  /* Listo cuando todos los JPEG terminaron de codificarse y el audio quedó copiado. */
  rawRecordingDone=Promise.all(captureEncodes.concat([audioRecordingDone]));
}
function stopCameraTracks(){
  if(cameraStream){cameraStream.getTracks().forEach(function(track){track.stop();});cameraStream=null;}
}
function updateCameraSwitchUi(){
  var button=document.getElementById('cameraSwitch'),text=document.getElementById('cameraSwitchText');
  var rear=requestedFacingMode==='environment';
  if(button){button.classList.toggle('rear',rear);button.setAttribute('aria-label','Cambiar a cámara '+(rear?'frontal':'trasera'));button.setAttribute('aria-pressed',rear?'true':'false');button.title='Cámara activa: '+(rear?'trasera':'frontal')+'. Toca para cambiar';}
  if(text)text.textContent=rear?'TRASERA':'FRONTAL';
}
function switchCameraDuringRecording(){
  var button=document.getElementById('cameraSwitch'),previousStream=cameraStream,oldVideo=previousStream&&previousStream.getVideoTracks()[0],audioTracks=previousStream?previousStream.getAudioTracks():[];
  if(!previousStream||!navigator.mediaDevices||!navigator.mediaDevices.getUserMedia)return;
  if(button)button.disabled=true;
  st.className='warn';st.textContent='⏺ Cambiando cámara…';
  navigator.mediaDevices.getUserMedia({video:makeCameraVideoConstraints()}).then(function(nextStream){
    var nextVideo=nextStream.getVideoTracks()[0];
    if(!nextVideo)throw new Error('No se encontró la cámara seleccionada');
    /* El audio y los frames se capturan por separado: basta reemplazar el track
       de video (conservando los de audio) y reiniciar el lector de frames. */
    stopProcessorCapture();
    if(oldVideo)oldVideo.stop();
    cameraStream=new MediaStream([nextVideo].concat(audioTracks));
    vid.srcObject=cameraStream;vid.play();
    if(captureActive)startProcessorCapture();
    if(button)button.disabled=false;
    st.className='warn';st.textContent='⏺ Grabando · cámara '+(requestedFacingMode==='environment'?'trasera':'frontal');
  }).catch(function(error){
    requestedFacingMode=requestedFacingMode==='environment'?'user':'environment';
    updateCameraSwitchUi();
    if(button)button.disabled=false;
    st.className='warn';st.textContent='⏺ Grabando · no se pudo cambiar la cámara';
    console.warn('[Camera] switch failed',error);
  });
}
function switchCamera(mode){
  var nextMode=mode||(requestedFacingMode==='user'?'environment':'user');
  requestedFacingMode=nextMode==='environment'?'environment':'user';
  updateCameraSwitchUi();
  if(isRecording){switchCameraDuringRecording();return;}
  stopCameraTracks();
  start(micAccess==='granted');
}
function setMicFallback(active,message){
  var box=document.getElementById('micFallback'),txt=document.getElementById('micFallbackText');
  if(box)box.classList.toggle('active',!!active);
  if(txt&&message)txt.textContent=message;
}
function attachCameraStream(s,hasMic){
  cameraStream=s;
  vid.srcObject=s;vid.play();
  if(hasMic&&s.getAudioTracks().length){
    micAccess='granted';
    setMicFallback(false);
    initAudio(s);
    st.className='';st.textContent='✅ ¡ACTIVO!';
  }else{
    micAccess='denied';smoothAmp=manualAmp;
    setMicFallback(true,'La cámara sigue funcionando. Ajusta manualmente cuánto se deforma mientras grabas.');
    st.className='warn';st.textContent='🎚️ Micrófono no activado · usa la distorsión manual';
  }
  initGL();
  try{runBenchmark();}catch(e){console.warn('[Bench]',e);}
  configurePreviewPerformance();
  /* Preview stays on the exact realtime seam path; workers are reserved for
     export and uploaded-video rendering, where their batching is safe. */
  liveWorkers=[];
  applyIntensityPreset(50);
  resize();window.addEventListener('resize',resize,{passive:true});
  if(!loopStarted){loopStarted=true;requestAnimationFrame(loop);}
}
function start(withMic){
  if(!navigator.mediaDevices||!navigator.mediaDevices.getUserMedia){
    st.className='err';st.textContent='❌ Este navegador no permite usar la cámara';return;
  }
  micAccess=withMic?'requesting':'denied';
  var video=makeCameraVideoConstraints();
  var request=withMic?{video:video,audio:{echoCancellation:false,noiseSuppression:false,autoGainControl:false}}:{video:video};
  navigator.mediaDevices.getUserMedia(request).then(function(s){
    attachCameraStream(s,withMic);
  }).catch(function(e){
    if(withMic){
      micAccess='denied';
      navigator.mediaDevices.getUserMedia({video:video}).then(function(s){
        attachCameraStream(s,false);
      }).catch(function(videoErr){
        st.className='err';st.textContent='❌ '+(videoErr.message||e.message);
      });
    }else{
      st.className='err';st.textContent='❌ '+e.message;
    }
  });
}

/* ═══ RECORDING ═══ */
function recStart(){
  if(isRecording)return;
  var startedAt=performance.now();
  recFrames=[];recAmpSamples=[];recordedFrameCount=0;recordedDurationSec=0;recStartTime=startedAt;
  if(!startRawRecording())return;
  isRecording=true;
  if(cameraSwitchBtn)cameraSwitchBtn.classList.add('recording');
  var els=['recTimeDisplay','recFrameCount'];els.forEach(function(id){var e=document.getElementById(id);if(e)e.classList.add('active');});
  var bRec=document.getElementById('bRec');if(bRec)bRec.classList.add('on');
  var bStop=document.getElementById('bStop');if(bStop)bStop.disabled=false;
  ['perfFps','perfRes','perfFpsControl'].forEach(function(id){var e=document.getElementById(id);if(e)e.style.display='none';});
  var postBar=document.getElementById('postRecordBar');if(postBar)postBar.classList.remove('active');
  var ri=document.getElementById('recIndicator');if(ri)ri.classList.add('active');
  var simRec=document.getElementById('simRecBtn');if(simRec){simRec.textContent='';simRec.setAttribute('aria-label','Detener grabación');simRec.classList.add('recording');}
  st.className='warn';st.textContent='⏺ Grabando…';
  if(navigator.vibrate)navigator.vibrate([50]);
}
function recStop(){
  if(!isRecording)return;
  isRecording=false;
  recordedDurationSec=Math.max(0.05,(performance.now()-recStartTime)*0.001);
  stopRawRecording();
  recordedFrameCount=captureFrames.length;
  if(cameraSwitchBtn)cameraSwitchBtn.classList.remove('recording');
  ['perfFps','perfRes','perfFpsControl'].forEach(function(id){var e=document.getElementById(id);if(e)e.style.display='';});
  var els=['recTimeDisplay','recFrameCount'];els.forEach(function(id){var e=document.getElementById(id);if(e)e.classList.remove('active');});
  var bRec=document.getElementById('bRec');if(bRec)bRec.classList.remove('on');
  var bStop=document.getElementById('bStop');if(bStop)bStop.disabled=true;
  var ri=document.getElementById('recIndicator');if(ri)ri.classList.remove('active');
  var simRec=document.getElementById('simRecBtn');if(simRec){simRec.textContent='';simRec.setAttribute('aria-label','Grabar o detener realtime');simRec.classList.remove('recording');}
  if(recordedFrameCount>0){
    st.textContent='✅ '+recordedFrameCount+' frames capturados · Listo para exportar';
    var postBar=document.getElementById('postRecordBar');if(postBar)postBar.classList.add('active');
    var postMsg=document.getElementById('postRecordMessage');if(postMsg)postMsg.textContent=recordedFrameCount+' frames capturados · exportación adaptativa hasta 30 fps';
    var postMsgFinal=document.getElementById('postRecordMessage');if(postMsgFinal)postMsgFinal.textContent=recordedFrameCount+' frames capturados · exportación adaptativa hasta 30 fps';
  }else{st.textContent='⚠️ Sin frames';}
  if(navigator.vibrate)navigator.vibrate([30,30,30]);
}

/* ═══ EXPORT ═══ */
var renderYoutubeFrame=document.getElementById('realtimeRenderYoutube');
var renderYoutubeFallback=document.getElementById('renderYoutubeFallback');
var renderYoutubePrompt=document.getElementById('renderYoutubePrompt');
var renderYoutubeStarted=false,renderYoutubeFallbackTimer=null,renderYoutubePlaybackTimers=[],renderKeepAliveAudio=null,renderWakeLockSentinel=null;
var renderYoutubePlaying=false,renderYoutubeEverPlaying=false,renderYoutubeApiPromise=null,renderYoutubePlayer=null,renderYoutubeSyncTimer=null;
var renderYoutubeVideoId='hwfsaGEj7PI';
var isFirefoxRenderBrowser=/Firefox\/\d/i.test(navigator.userAgent||'');
function createRenderSilentAudioDataUri(){
  var sampleRate=44100,numSamples=sampleRate,buffer=new ArrayBuffer(44+numSamples*2),view=new DataView(buffer);
  function writeString(offset,string){for(var i=0;i<string.length;i++)view.setUint8(offset+i,string.charCodeAt(i));}
  writeString(0,'RIFF');view.setUint32(4,36+numSamples*2,true);writeString(8,'WAVE');writeString(12,'fmt ');
  view.setUint32(16,16,true);view.setUint16(20,1,true);view.setUint16(22,1,true);view.setUint32(24,sampleRate,true);
  view.setUint32(28,sampleRate*2,true);view.setUint16(32,2,true);view.setUint16(34,16,true);writeString(36,'data');view.setUint32(40,numSamples*2,true);
  return URL.createObjectURL(new Blob([buffer],{type:'audio/wav'}));
}
function buildRenderYoutubeUrl(){
  var params=new URLSearchParams({autoplay:isFirefoxRenderBrowser?'0':'1',loop:'1',playlist:renderYoutubeVideoId,start:'0',rel:'0',modestbranding:'1',playsinline:'1',controls:'1',enablejsapi:'1',mute:'0',origin:window.location.origin});
  return 'https://www.youtube-nocookie.com/embed/'+renderYoutubeVideoId+'?'+params.toString();
}
function onRenderYoutubeIframeLoad(){
  attachRenderYoutubePlayer();
  if(isFirefoxRenderBrowser)return;
  if(isExporting){requestRenderYoutubePlayback();queueRenderYoutubePlayback(650);}
}
function resetRenderYoutubeIframe(){
  var current=document.getElementById('realtimeRenderYoutube');
  if(!current)return;
  var fresh=current.cloneNode(false);
  fresh.src=buildRenderYoutubeUrl();
  fresh.addEventListener('load',onRenderYoutubeIframeLoad);
  current.parentNode.replaceChild(fresh,current);
  renderYoutubeFrame=fresh;renderYoutubeStarted=true;
}
function showRenderYoutubeFallback(show){if(renderYoutubeFallback)renderYoutubeFallback.classList.toggle('active',!!show);}
function showRenderYoutubePrompt(show){if(renderYoutubePrompt)renderYoutubePrompt.classList.toggle('active',!!show);}
function isRestrictedRenderWebView(){return /Instagram|FBAN|FBAV|TikTok|Line\//i.test(navigator.userAgent||'');}
/* A veces el iframe ya está sonando cuando la API termina de adjuntarse, así
   que no llega ningún onStateChange(PLAYING). Consultar el estado real evita
   mostrar el aviso manual cuando el video ya se está escuchando. */
function isRenderYoutubeActuallyPlaying(){
  if(!renderYoutubePlayer||typeof YT==='undefined'||!YT.PlayerState||typeof renderYoutubePlayer.getPlayerState!=='function')return false;
  try{
    var state=renderYoutubePlayer.getPlayerState();
    if(state!==YT.PlayerState.PLAYING&&state!==YT.PlayerState.BUFFERING)return false;
    if(typeof renderYoutubePlayer.isMuted==='function'&&renderYoutubePlayer.isMuted())return false;
    if(typeof renderYoutubePlayer.getVolume==='function'&&renderYoutubePlayer.getVolume()===0)return false;
    return true;
  }catch(e){return false;}
}
function syncRenderYoutubePlaying(){
  if(!isRenderYoutubeActuallyPlaying())return false;
  renderYoutubePlaying=true;renderYoutubeEverPlaying=true;
  showRenderYoutubeFallback(false);
  showRenderYoutubePrompt(false);
  return true;
}
/* El aviso manual solo se muestra cuando la API confirma que no hay sonido.
   Antes se mostraba a los 1.6 s y aparecía aunque YouTube arrancara después. */
function renderYoutubeBlockedState(){
  if(!renderYoutubePlayer||typeof YT==='undefined'||!YT.PlayerState||typeof renderYoutubePlayer.getPlayerState!=='function')return false;
  try{
    var state=renderYoutubePlayer.getPlayerState();
    return state===YT.PlayerState.UNSTARTED||state===YT.PlayerState.PAUSED;
  }catch(e){return false;}
}
function scheduleRenderYoutubeFallback(delay,requireBlockedState){
  if(renderYoutubeFallbackTimer){window.clearTimeout(renderYoutubeFallbackTimer);renderYoutubeFallbackTimer=null;}
  renderYoutubeFallbackTimer=window.setTimeout(function(){
    renderYoutubeFallbackTimer=null;
    if(!isExporting||renderYoutubeEverPlaying||renderYoutubePlaying)return;
    if(syncRenderYoutubePlaying())return;
    if(requireBlockedState&&!renderYoutubeBlockedState())return;
    showRenderYoutubeFallback(true);
  },delay);
}
/* El aviso manual solo debe verse cuando YouTube NO está sonando. La API
   oficial informa del estado real: PLAYING oculta ambos avisos, y
   onAutoplayBlocked los muestra únicamente si el navegador bloqueó el audio. */
function loadRenderYoutubeIframeApi(){
  if(window.YT&&window.YT.Player)return Promise.resolve();
  if(renderYoutubeApiPromise)return renderYoutubeApiPromise;
  renderYoutubeApiPromise=new Promise(function(resolve,reject){
    var previousReady=window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady=function(){
      if(typeof previousReady==='function')previousReady();
      resolve();
    };
    var script=document.createElement('script');
    script.src='https://www.youtube.com/iframe_api';script.async=true;
    script.onerror=function(){reject(new Error('No se pudo cargar el control de YouTube.'));};
    document.head.appendChild(script);
  });
  return renderYoutubeApiPromise;
}
function attachRenderYoutubePlayer(){
  if(!window.YT||!window.YT.Player)return;
  var iframeEl=document.getElementById('realtimeRenderYoutube');
  if(!iframeEl||!iframeEl.src||iframeEl.src==='about:blank')return;
  if(renderYoutubePlayer&&typeof renderYoutubePlayer.getPlayerState==='function')return;
  // No destructurar el player: destroy() saca el iframe del DOM y la
  // siguiente exportación se quedaría sin reproductor.
  renderYoutubePlayer=null;
  try{
    window.__renderYoutubePlayer=renderYoutubePlayer=new YT.Player(iframeEl,{events:{
      onReady:function(event){
        try{event.target.setVolume(100);event.target.unMute();event.target.playVideo();}catch(e){}
        if(!syncRenderYoutubePlaying()&&!isFirefoxRenderBrowser)scheduleRenderYoutubeFallback(2500,true);
      },
      onStateChange:function(event){
        if(event.data===YT.PlayerState.PLAYING||event.data===YT.PlayerState.BUFFERING){
          syncRenderYoutubePlaying();
        }else if(event.data===YT.PlayerState.PAUSED||event.data===YT.PlayerState.UNSTARTED){
          renderYoutubePlaying=false;
          if(!renderYoutubeEverPlaying&&!isFirefoxRenderBrowser)scheduleRenderYoutubeFallback(1200,true);
        }
      },
      onAutoplayBlocked:function(){
        renderYoutubePlaying=false;
        if(!renderYoutubeEverPlaying)showRenderYoutubeFallback(true);
        if(isFirefoxRenderBrowser)showRenderYoutubePrompt(true);
      }
    }});
  }catch(e){console.warn('[YouTube] API:',e);}
}
function postRenderYoutubeCommand(func,args){
  if(!renderYoutubeFrame||!renderYoutubeFrame.contentWindow)return;
  renderYoutubeFrame.contentWindow.postMessage(JSON.stringify({event:'command',func:func,args:args||[]}),'*');
}
function requestRenderYoutubePlayback(){
  postRenderYoutubeCommand('unMute');
  postRenderYoutubeCommand('setVolume',[100]);
  postRenderYoutubeCommand('playVideo');
}
function activateRenderYoutubeSound(){
  if(renderYoutubePlayer&&typeof renderYoutubePlayer.unMute==='function'){
    try{
      renderYoutubePlayer.setVolume(100);
      renderYoutubePlayer.unMute();
      renderYoutubePlayer.playVideo();
    }catch(e){
      postRenderYoutubeCommand('unMute');
      postRenderYoutubeCommand('setVolume',[100]);
      postRenderYoutubeCommand('playVideo');
    }
  }else{
    postRenderYoutubeCommand('unMute');
    postRenderYoutubeCommand('setVolume',[100]);
    postRenderYoutubeCommand('playVideo');
  }
  showRenderYoutubeFallback(false);
  showRenderYoutubePrompt(false);
}
function clearRenderYoutubePlaybackTimers(){renderYoutubePlaybackTimers.forEach(function(timer){window.clearTimeout(timer);});renderYoutubePlaybackTimers=[];}
function queueRenderYoutubePlayback(delay){renderYoutubePlaybackTimers.push(window.setTimeout(requestRenderYoutubePlayback,delay));}
/* Complemento de onStateChange: algunos navegadores no avisan cuando el
   iframe ya venía reproduciéndose antes de adjuntar la API. El sondeo solo
   oculta avisos; nunca los muestra, para no molestar cuando sí hay sonido. */
function scheduleRenderYoutubeSync(attempt){
  if(renderYoutubeSyncTimer){window.clearTimeout(renderYoutubeSyncTimer);renderYoutubeSyncTimer=null;}
  if(!isExporting||renderYoutubePlaying)return;
  if(syncRenderYoutubePlaying())return;
  if(attempt>=24)return;
  renderYoutubeSyncTimer=window.setTimeout(function(){scheduleRenderYoutubeSync(attempt+1);},500);
}
function playerRenderYoutubeReady(){
  return !!(renderYoutubePlayer&&typeof renderYoutubePlayer.getPlayerState==='function');
}
function retryRenderYoutubeAttach(attempt){
  if(!isExporting||renderYoutubeEverPlaying||renderYoutubePlaying)return;
  if(syncRenderYoutubePlaying()||playerRenderYoutubeReady())return;
  if(attempt>=4)return;
  window.setTimeout(function(){
    if(!isExporting||renderYoutubeEverPlaying||renderYoutubePlaying)return;
    if(syncRenderYoutubePlaying()||playerRenderYoutubeReady())return;
    resetRenderYoutubeIframe();
    renderYoutubePlayer=null;
    requestRenderYoutubePlayback();
    retryRenderYoutubeAttach(attempt+1);
  },2500);
}
function startRenderYoutubePlayback(){
  if(!renderYoutubeFrame||renderYoutubePlaying||syncRenderYoutubePlaying())return;
  clearRenderYoutubePlaybackTimers();
  if(!renderYoutubeStarted)resetRenderYoutubeIframe();
  loadRenderYoutubeIframeApi().then(function(){attachRenderYoutubePlayer();retryRenderYoutubeAttach(0);}).catch(function(error){console.warn('[YouTube] API:',error);});
  scheduleRenderYoutubeSync(0);
  if(isFirefoxRenderBrowser){
    showRenderYoutubeFallback(false);
    showRenderYoutubePrompt(true);
    return;
  }
  showRenderYoutubeFallback(false);
  requestRenderYoutubePlayback();
  queueRenderYoutubePlayback(650);
  queueRenderYoutubePlayback(1400);
}
function stopRenderYoutubePlayback(keepVisible){
  clearRenderYoutubePlaybackTimers();
  if(renderYoutubeFallbackTimer)window.clearTimeout(renderYoutubeFallbackTimer);
  renderYoutubeFallbackTimer=null;
  if(renderYoutubeSyncTimer){window.clearTimeout(renderYoutubeSyncTimer);renderYoutubeSyncTimer=null;}
  renderYoutubePlaying=false;renderYoutubeEverPlaying=false;
  // destroy() eliminaría el iframe del DOM; solo se desvincula el objeto.
  renderYoutubePlayer=null;
  if(!isFirefoxRenderBrowser){
    postRenderYoutubeCommand('pauseVideo');
    if(!keepVisible)postRenderYoutubeCommand('stopVideo');
  }
  if(!keepVisible&&renderYoutubeFrame){renderYoutubeFrame.src='about:blank';renderYoutubeStarted=false;}
  showRenderYoutubeFallback(false);
  showRenderYoutubePrompt(false);
  if(renderKeepAliveAudio){try{renderKeepAliveAudio.pause();}catch(e){}}
  if(renderWakeLockSentinel){try{renderWakeLockSentinel.release();}catch(e){}renderWakeLockSentinel=null;}
  if('mediaSession' in navigator){
    try{navigator.mediaSession.playbackState='paused';}catch(e){}
    ['play','pause'].forEach(function(action){try{navigator.mediaSession.setActionHandler(action,null);}catch(e){}});
  }
}
async function startRenderBackgroundKeepAlive(){
  startRenderYoutubePlayback();
  if(!renderKeepAliveAudio){renderKeepAliveAudio=new Audio();renderKeepAliveAudio.src=createRenderSilentAudioDataUri();renderKeepAliveAudio.loop=true;}
  await renderKeepAliveAudio.play().catch(function(){});
  if('mediaSession' in navigator&&typeof MediaMetadata!=='undefined'){
    try{
      navigator.mediaSession.metadata=new MediaMetadata({
        title:'Barsalitsuni (El Gatito del Final)',
        artist:'The Power of the Pudú',
        album:'Video Generator · Render en segundo plano',
        artwork:[{src:'assets/barsalitsuni-poster.jpg',sizes:'640x960',type:'image/jpeg'}]
      });
      navigator.mediaSession.playbackState='playing';
      navigator.mediaSession.setActionHandler('play',function(){if(renderKeepAliveAudio)renderKeepAliveAudio.play().catch(function(){});startRenderYoutubePlayback();});
      navigator.mediaSession.setActionHandler('pause',function(){postRenderYoutubeCommand('pauseVideo');});
    }catch(e){}
  }
  if('wakeLock' in navigator&&navigator.wakeLock.request){try{renderWakeLockSentinel=await navigator.wakeLock.request('screen');}catch(e){}}
}
if(renderYoutubeFrame)renderYoutubeFrame.addEventListener('load',onRenderYoutubeIframeLoad);
if(renderYoutubeFallback)renderYoutubeFallback.addEventListener('click',function(){if(isFirefoxRenderBrowser)return;activateRenderYoutubeSound();});
document.addEventListener('visibilitychange',function(){
  if(document.visibilityState!=='visible'||!isExporting||renderYoutubePlaying||syncRenderYoutubePlaying())return;
  startRenderYoutubePlayback();
  if('wakeLock' in navigator&&navigator.wakeLock.request&&(!renderWakeLockSentinel||renderWakeLockSentinel.released))navigator.wakeLock.request('screen').then(function(sentinel){renderWakeLockSentinel=sentinel;}).catch(function(){});
});
function openExport(){
  if(!recordedFrameCount)return;
  exportCancelled=false;
  ['renderProgress','finalScreen'].forEach(function(id){var e=document.getElementById(id);if(e)e.classList.remove('active');});
  var pf=document.getElementById('progBarFill');if(pf)pf.style.width='0%';
  var pp=document.getElementById('progPct');if(pp)pp.textContent='0%';
  var pe=document.getElementById('progEta');if(pe)pe.textContent='';
  var bg=document.getElementById('btnGo');if(bg)bg.disabled=false;
  var bc=document.getElementById('btnCancel');if(bc){bc.textContent='CANCELAR';bc.disabled=false;}
  var errorBox=document.getElementById('exportError');if(errorBox){errorBox.textContent='';errorBox.classList.remove('active');}
  if(bg)bg.textContent='▶ GO!';
  var dur=recordedDurationSec||recordedFrameCount/CAMERA_FPS;
  var mfi=document.getElementById('mFrameInfo');if(mfi)mfi.textContent=recordedFrameCount+' frames · hasta 30 fps · ~'+dur.toFixed(1)+'s';
  document.getElementById('exportModal').classList.add('open');
}
function stopExportWorkers(){
  exportWorkers.forEach(function(worker){worker.onmessage=null;worker.onerror=null;worker.terminate();});
  exportWorkers=[];
}
function closeExport(){
  exportCancelled=true;
  isExporting=false;
  stopRenderYoutubePlayback();
  stopExportWorkers();
  if(exportRecorder&&exportRecorder.state!=='inactive')try{exportRecorder.stop();}catch(e){}
  document.getElementById('exportModal').classList.remove('open');
}

function renderExportLegacy(){
  if(!recFrames.length)return;
  isExporting=true;
  var ri=(mSlRes?+mSlRes.value:2)-1;
  var fi2=(mSlFps?+mSlFps.value:2)-1;
  var EW=RES_STEPS[ri][0],EH=RES_STEPS[ri][1],EFPS=FPS_STEPS[fi2];
  var snap={str:gStr()*0.01,sea:gSea()|0,axis:axisMode,fxArr:[fx.focus?1:0,fx.glow?1:0,fx.color?1:0,fx.glitch?1:0],isDM:modeDatamosh,isExt:modeExtreme};
  var bg=document.getElementById('btnGo');if(bg)bg.disabled=true;
  var bc=document.getElementById('btnCancel');if(bc)bc.textContent='DETENER';
  var rp=document.getElementById('renderProgress');if(rp)rp.classList.add('active');
  exportCancelled=false;
  var offCV=document.createElement('canvas');offCV.width=EW;offCV.height=EH;
  var offCtx=buildGL(offCV,true);
  if(!offCtx){alert('WebGL2 no disponible.');closeExport();return;}
  var out2D=document.createElement('canvas');out2D.width=EW;out2D.height=EH;
  var ctx2D=out2D.getContext('2d',{willReadFrequently:true});
  var rawCV=document.createElement('canvas'),rawCtx=rawCV.getContext('2d',{willReadFrequently:true});
  var scaleCV=document.createElement('canvas');scaleCV.width=EW;scaleCV.height=EH;
  var scaleCtx=scaleCV.getContext('2d',{willReadFrequently:true});
  var mime='video/webm;codecs=vp9';
  if(!MediaRecorder.isTypeSupported(mime))mime='video/webm;codecs=vp8';
  if(!MediaRecorder.isTypeSupported(mime))mime='video/webm';
  var stream=null,useDirectCanvas=false,chunks=[],mr;
  try{
    if(typeof offCV.captureStream==='function'){stream=offCV.captureStream(0);useDirectCanvas=true;}
  }catch(e){}
  if(!stream)stream=out2D.captureStream(0);
  try{mr=new MediaRecorder(stream,{mimeType:mime,videoBitsPerSecond:10000000});}
  catch(e){
    if(useDirectCanvas){
      stream.getTracks().forEach(function(track){track.stop();});
      stream=out2D.captureStream(0);useDirectCanvas=false;
    }
    mr=new MediaRecorder(stream);
  }
  mr.ondataavailable=function(e){if(e.data&&e.data.size>0)chunks.push(e.data);};
  var total=recFrames.length,dur2=total>1?(recFrames[total-1].t-recFrames[0].t)*0.001:total/30;
  var exportTotal=Math.max(1,Math.round(dur2*EFPS));
  var frameIdxList=new Int32Array(exportTotal);
  for(var ei=0;ei<exportTotal;ei++){var frac=ei/(exportTotal-1||1);frameIdxList[ei]=Math.min(total-1,Math.round(frac*(total-1)));}
  var results=new Array(exportTotal),renderCursor=0,t0=Date.now();
  var pool=null;

  function preparePixels(rec){
    if(rawCV.width!==rec.W||rawCV.height!==rec.H){rawCV.width=rec.W;rawCV.height=rec.H;}
    var tmpImg=rawCtx.createImageData(rec.W,rec.H);tmpImg.data.set(rec.raw);rawCtx.putImageData(tmpImg,0,0);
    scaleCtx.drawImage(rawCV,0,0,EW,EH);
    return new Uint8ClampedArray(scaleCtx.getImageData(0,0,EW,EH).data);
  }
  function updateExportProgress(done){
    var pct=done/exportTotal*100;
    var pf=document.getElementById('progBarFill');if(pf)pf.style.width=pct.toFixed(1)+'%';
    var pp=document.getElementById('progPct');if(pp)pp.textContent=pct.toFixed(0)+'%';
    var elapsed=(Date.now()-t0)*0.001;
    if(done>0&&elapsed>0.3){var spd=done/elapsed,rem=(exportTotal-done)/spd;var pe=document.getElementById('progEta');if(pe)pe.textContent=spd.toFixed(1)+' fps · resta ~'+rem.toFixed(0)+'s';}
  }
  function renderResult(item){
    /* Export frames independently: temporal feedback creates ghost images in video. */
    glDraw(offCtx,item.pixels,item.w,item.h,EW,EH,item.amp,snap.fxArr);
    if(!useDirectCanvas){
      /* Fallback for browsers without WebGL canvas capture. drawImage keeps
         the copy on the graphics path instead of reading 720p into JS. */
      ctx2D.drawImage(offCV,0,0,EW,EH);
    }
    try{stream.getVideoTracks()[0].requestFrame();}catch(e){}
  }
  function failExport(message){
    if(exportCancelled)return;
    exportCancelled=true;stopExportWorkers();
    isExporting=false;
    st.className='err';st.textContent='❌ '+message;
    document.getElementById('exportModal').classList.remove('open');
    if(exportRecorder&&exportRecorder.state!=='inactive')try{exportRecorder.stop();}catch(e){}
  }
  function getTask(task){
    var rec=recFrames[frameIdxList[task]],pixels=preparePixels(rec);
    var isInv2=snap.isExt&&rec.amp<0.008;
    var target=cameraTargetSize(rec.amp,snap.str,snap.sea,snap.axis,isInv2,EW,EH);
    return {pixels:pixels.buffer,width:EW,height:EH,targetW:target.w,targetH:target.h};
  }
  function drain(){
    if(exportCancelled)return;
    while(results[renderCursor]){var item=results[renderCursor];results[renderCursor]=null;renderResult(item);renderCursor++;updateExportProgress(renderCursor);}
    if(renderCursor<exportTotal)setTimeout(drain,0);
    else{
      stopExportWorkers();
      setTimeout(function(){
        mr.onstop=function(){
          if(exportCancelled){exportRecorder=null;isExporting=false;return;}
          var blob=new Blob(chunks,{type:mime}),url=URL.createObjectURL(blob);
          var dl=document.getElementById('btnDownload');
          if(window._lastVideoUrl)URL.revokeObjectURL(window._lastVideoUrl);
          if(dl){dl.href=url;dl.download='procesado por powerpudu.com'+(mime.indexOf('webm')>=0?'.webm':'.mp4');}
          var resultVideo=document.getElementById('cameraResultVideo');
          if(resultVideo){resultVideo.src=url;resultVideo.load();resultVideo.play().catch(function(){});}
          var dli=document.getElementById('dlInfo');if(dli)dli.textContent='✅ '+EW+'×'+EH+' · '+EFPS+'fps · '+(blob.size/1048576).toFixed(1)+' MB';
          var ds=document.getElementById('finalScreen');if(ds)ds.classList.add('active');
          document.getElementById('exportModal').classList.remove('open');
          var pf2=document.getElementById('progBarFill');if(pf2)pf2.style.width='100%';
          var bc2=document.getElementById('btnCancel');if(bc2){bc2.textContent='CERRAR';bc2.disabled=false;}
          var bg2=document.getElementById('btnGo');if(bg2)bg2.disabled=false;
          st.textContent='✅ Video listo '+EW+'×'+EH;
          window._lastVideoBlob=blob;window._lastVideoUrl=url;exportRecorder=null;isExporting=false;
        };
        mr.stop();
      },300);
    }
  }
  exportRecorder=mr;mr.start(200);
  pool=LRExportPool.create({
    total:exportTotal,
    getTask:getTask,
    onResult:function(task,res){results[task]={pixels:res.pixels,w:res.w,h:res.h,amp:recFrames[frameIdxList[task]].amp};},
    consumed:function(){return renderCursor;},
    onError:function(message){failExport(message);}
  });
  exportWorkers=[pool.handle];
  setTimeout(drain,0);
}

/* Igual que en la subida de video: el FS virtual, la copia del archivo y cada
   ffmpeg.run ocurren en un Worker. Antes corrían en el hilo principal y el
   export de cámara podía dejar de responder, cerrar la vista y hacer que
   reapareciera la previsualización en vez del video terminado. */
function cameraCoreConfig(){
  var needsSingleThread=!window.crossOriginIsolated||typeof SharedArrayBuffer==='undefined';
  if(needsSingleThread)return {corePath:'https://unpkg.com/@ffmpeg/core-st@0.11.1/dist/ffmpeg-core.js',mainName:'main'};
  return {corePath:new URL('ffmpeg-core.js',window.location.href).href,mainName:'proxy_main'};
}
function yieldToUI(){
  if(typeof scheduler!=='undefined'&&typeof scheduler.yield==='function')return scheduler.yield();
  return new Promise(function(resolve){setTimeout(resolve,0);});
}
function createCameraFFmpegSession(){
  var cfg=cameraCoreConfig();
  return new Promise(function(resolve,reject){
    var worker=new Worker('ffmpegFinalWorker.js');
    var nextId=0,pending={};
    worker.onmessage=function(event){
      var data=event.data||{},request=pending[data.id];
      if(!request)return;
      delete pending[data.id];
      if(data.type==='error')request.reject(new Error(data.error||'Falló el motor FFmpeg.'));
      else request.resolve(data);
    };
    worker.onerror=function(event){
      var error=new Error((event&&event.message)||'Falló el worker de FFmpeg.');
      Object.keys(pending).forEach(function(id){pending[id].reject(error);});
      pending={};
      reject(error);
    };
    function send(type,payload,transfer){
      return new Promise(function(resolveSend,rejectSend){
        var id=++nextId;
        pending[id]={resolve:resolveSend,reject:rejectSend};
        var message={type:type,id:id};
        Object.keys(payload||{}).forEach(function(key){message[key]=payload[key];});
        worker.postMessage(message,transfer||[]);
      });
    }
    function copyBytes(bytes){
      if(bytes instanceof ArrayBuffer)return new Uint8Array(bytes.slice(0));
      /* Copiar el contenido: transferir el buffer original dejaría "detached"
         los Uint8Array que el render todavía necesita leer (p. ej. el audio). */
      return new Uint8Array(bytes);
    }
    send('init',{corePath:cfg.corePath,mainName:cfg.mainName}).then(function(){resolve({
      writeFile:function(name,bytes){
        var copy=copyBytes(bytes);
        return send('writeFile',{name:name,buffer:copy.buffer},[copy.buffer]);
      },
      beginWrite:function(name,size){return send('beginWrite',{name:name,size:size});},
      writeChunk:function(bytes){
        var copy=copyBytes(bytes);
        return send('writeChunk',{buffer:copy.buffer},[copy.buffer]);
      },
      endWrite:function(){return send('endWrite');},
      readFile:function(name){return send('readFile',{name:name}).then(function(data){return new Uint8Array(data.buffer);});},
      readdir:function(path){return send('readdir',{path:path||'/'}).then(function(data){return data.names||[];});},
      reset:function(keepNames){return send('reset',{keepNames:keepNames||[]});},
      run:function(args,outputName){
        return send('run',{args:args,outputName:outputName}).then(function(data){
          return data.buffer?new Uint8Array(data.buffer):data;
        });
      },
      close:function(){worker.terminate();pending={};}
    });}).catch(reject);
  });
}
function ensureCameraSession(){
  if(cameraSession)return Promise.resolve(cameraSession);
  if(cameraSessionPromise)return cameraSessionPromise;
  cameraSessionPromise=createCameraFFmpegSession().then(function(session){
    cameraSession=session;return session;
  }).catch(function(err){cameraSessionPromise=null;throw err;});
  return cameraSessionPromise;
}
function ensureFinalSession(){
  if(finalSession)return Promise.resolve(finalSession);
  if(finalSessionPromise)return finalSessionPromise;
  finalSessionPromise=createCameraFFmpegSession().then(function(session){
    finalSession=session;return session;
  }).catch(function(err){finalSessionPromise=null;throw err;});
  return finalSessionPromise;
}
async function writeFileChunked(session,name,bytes){
  var chunkSize=4*1024*1024;
  await session.beginWrite(name,bytes.byteLength);
  try{
    var position=0;
    while(position<bytes.byteLength){
      var length=Math.min(chunkSize,bytes.byteLength-position);
      var chunk=new Uint8Array(bytes.subarray(position,position+length));
      await session.writeChunk(chunk);
      position+=length;
      await yieldToUI();
    }
    await session.endWrite();
  }catch(error){
    await session.reset([name]).catch(function(){});
    throw error;
  }
}
/* El core single-thread solo admite un comando por carga. La sesión de
   extracción se reinicia conservando solo el archivo de grabación; el
   ensamblado usa una sesión propia recién cargada. */
async function runExtraction(session,keepNames,args,outputName){
  if(extractionRunCount>0)await session.reset(keepNames||[]);
  extractionRunCount++;
  return session.run(args,outputName);
}
function ensureCameraOutroAsset(session,outroName){
  if(!cameraOutroAssetPromise){
    cameraOutroAssetPromise=fetch('assets/barsalitsuni-outro.webm').then(function(response){
      if(!response.ok)throw new Error('No se pudo cargar el outro Barsalitsuni.');
      return response.arrayBuffer();
    }).then(function(buffer){return new Uint8Array(buffer);});
  }
  return cameraOutroAssetPromise.then(function(bytes){return session.writeFile(outroName,bytes);});
}
function normalizePcmAudio(raw){
  var usableBytes=raw.byteLength-(raw.byteLength%2);
  var source=new Int16Array(raw.buffer,raw.byteOffset,usableBytes/2),peak=0;
  for(var i=0;i<source.length;i++)peak=Math.max(peak,Math.abs(source[i]/32768));
  if(peak<=0)return{data:null,detected:false,gain:1,db:0};
  var gain=Math.min(32768,0.96/peak),normalized=new Int16Array(source.length);
  for(var j=0;j<source.length;j++){
    var value=Math.max(-1,Math.min(1,(source[j]/32768)*gain));
    normalized[j]=Math.round(value*32767);
  }
  return{data:new Uint8Array(normalized.buffer),detected:true,gain:gain,db:20*Math.log10(gain)};
}
function cameraAudioEnvelope(raw,total){
  var samples=new Int16Array(raw.buffer,raw.byteOffset,Math.floor(raw.byteLength/2));
  var per=Math.max(1,samples.length/Math.max(1,total)),levels=[];
  for(var i=0;i<total;i++){
    var start=Math.floor(i*per),end=Math.min(samples.length,Math.max(start+1,Math.floor((i+1)*per))),sum=0,count=0;
    for(var k=start;k<end;k++){var v=samples[k]/32768;sum+=v*v;count++;}
    levels.push(count?Math.sqrt(sum/count):0);
  }
  return seamCore.shapeAudioEnvelope(levels);
}
function canvasToJpeg(canvas){
  if(canvas.convertToBlob)return canvas.convertToBlob({type:'image/jpeg',quality:0.9});
  return new Promise(function(resolve,reject){canvas.toBlob(function(blob){if(blob)resolve(blob);else reject(new Error('No se pudo codificar un frame'));},'image/jpeg',0.9);});
}
var webglReadback={canvas:null,ctx:null,srcCanvas:null,srcCtx:null,pixels:null,imageData:null,srcData:null};
function processedPixelsToJpeg(pixels,sourceW,sourceH,outW,outH){
  /* The seam-carved worker output is the authoritative frame. Encoding this
     path directly avoids stale/black default-framebuffer reads on mobile. */
  if(!webglReadback.canvas)webglReadback.canvas=document.createElement('canvas');
  if(!webglReadback.srcCanvas)webglReadback.srcCanvas=document.createElement('canvas');
  if(webglReadback.canvas.width!==outW||webglReadback.canvas.height!==outH){
    webglReadback.canvas.width=outW;webglReadback.canvas.height=outH;
    webglReadback.ctx=webglReadback.canvas.getContext('2d');
  }
  if(webglReadback.srcCanvas.width!==sourceW||webglReadback.srcCanvas.height!==sourceH){
    webglReadback.srcCanvas.width=sourceW;webglReadback.srcCanvas.height=sourceH;
    webglReadback.srcCtx=webglReadback.srcCanvas.getContext('2d');
  }
  var image=webglReadback.srcCtx.createImageData(sourceW,sourceH);
  image.data.set(pixels);webglReadback.srcCtx.putImageData(image,0,0);
  webglReadback.ctx.clearRect(0,0,outW,outH);
  webglReadback.ctx.drawImage(webglReadback.srcCanvas,0,0,outW,outH);
  return canvasToJpeg(webglReadback.canvas);
}
function webglFrameToJpeg(canvas,glCtx,sourcePixels,sourceW,sourceH){
  var g=glCtx&&glCtx.g;
  if(!g)return canvasToJpeg(canvas);
  try{
    var w=canvas.width,h=canvas.height,row=w*4;
    if(!webglReadback.canvas){
      webglReadback.canvas=document.createElement('canvas');
      webglReadback.srcCanvas=document.createElement('canvas');
    }
    if(webglReadback.canvas.width!==w||webglReadback.canvas.height!==h){
      webglReadback.canvas.width=w;webglReadback.canvas.height=h;
      webglReadback.ctx=webglReadback.canvas.getContext('2d');
      webglReadback.pixels=new Uint8Array(w*h*4);
      webglReadback.imageData=webglReadback.ctx.createImageData(w,h);
    }
    g.finish();
    g.readPixels(0,0,w,h,g.RGBA,g.UNSIGNED_BYTE,webglReadback.pixels);
    var out=webglReadback.imageData.data,renderSum=0,sourceSum=0,renderSamples=0,sourceSamples=0;
    for(var y=0;y<h;y++){
      var srcRow=(h-1-y)*row,dstRow=y*row;
      for(var x=0;x<row;x++){
        var value=webglReadback.pixels[srcRow+x];out[dstRow+x]=value;
      }
    }
    var stepX=Math.max(1,Math.floor(w/16)),stepY=Math.max(1,Math.floor(h/16));
    for(var py=0;py<h;py+=stepY)for(var px=0;px<w;px+=stepX){var pi=(py*w+px)*4;renderSum+=(out[pi]+out[pi+1]+out[pi+2])/3;renderSamples++;}
    if(sourcePixels&&sourceW&&sourceH){
      var sourceStepX=Math.max(1,Math.floor(sourceW/16)),sourceStepY=Math.max(1,Math.floor(sourceH/16));
      for(var sy=0;sy<sourceH;sy+=sourceStepY)for(var sx=0;sx<sourceW;sx+=sourceStepX){var si=(sy*sourceW+sx)*4;sourceSum+=(sourcePixels[si]+sourcePixels[si+1]+sourcePixels[si+2])/3;sourceSamples++;}
    }
    /* Some mobile WebGL drivers report a black default framebuffer even
       though drawArrays succeeded. Keep the seam result visible through a
       2D upload instead of encoding black JPEG frames. */
    var renderMean=renderSum/Math.max(1,renderSamples),sourceMean=sourceSum/Math.max(1,sourceSamples);
    if(renderMean<2&&sourceMean>12&&sourcePixels){
      if(webglReadback.srcCanvas.width!==sourceW||webglReadback.srcCanvas.height!==sourceH){
        webglReadback.srcCanvas.width=sourceW;webglReadback.srcCanvas.height=sourceH;
        webglReadback.srcCtx=webglReadback.srcCanvas.getContext('2d');
      }
      var srcImage=webglReadback.srcCtx.createImageData(sourceW,sourceH);
      srcImage.data.set(sourcePixels);webglReadback.srcCtx.putImageData(srcImage,0,0);
      webglReadback.ctx.clearRect(0,0,w,h);webglReadback.ctx.drawImage(webglReadback.srcCanvas,0,0,w,h);
    }else webglReadback.ctx.putImageData(webglReadback.imageData,0,0);
    return canvasToJpeg(webglReadback.canvas);
  }catch(e){
    /* Preserve the previous path on browsers that do not expose readPixels. */
    return canvasToJpeg(canvas);
  }
}
function createRenderCanvas(w,h){
  if(typeof OffscreenCanvas!=='undefined')return new OffscreenCanvas(w,h);
  var canvas=document.createElement('canvas');canvas.width=w;canvas.height=h;return canvas;
}
function decodeRenderBitmap(bytes,type){
  var blob=new Blob([bytes.buffer],{type:type||'image/jpeg'});
  if(typeof createImageBitmap==='function')return createImageBitmap(blob);
  return new Promise(function(resolve,reject){
    var image=new Image(),url=URL.createObjectURL(blob);
    image.onload=function(){URL.revokeObjectURL(url);resolve(image);};
    image.onerror=function(){URL.revokeObjectURL(url);reject(new Error('No se pudo decodificar un frame'));};
    image.src=url;
  });
}
async function repairBlackSourceFrames(readFrame,frameNames){
  /* Mobile camera/MediaRecorder can occasionally emit one empty frame in the
     middle of an otherwise valid recording. Inspect small thumbnails once and
     replace only short black runs with a neighboring real frame. This keeps
     the frame count, timestamps and audio alignment unchanged. */
  var inspectCount=frameNames.length,canvas=createRenderCanvas(24,24),ctx;
  try{ctx=canvas.getContext('2d',{willReadFrequently:true});}catch(e){ctx=null;}
  if(!ctx)return 0;
  var blackFrames=new Array(inspectCount);
  for(var i=0;i<inspectCount;i++){
    try{
      var bitmap=await decodeRenderBitmap(await readFrame(frameNames[i]),'image/jpeg');
      ctx.clearRect(0,0,24,24);ctx.drawImage(bitmap,0,0,24,24);if(bitmap.close)bitmap.close();
      var pixels=ctx.getImageData(0,0,24,24).data,sum=0,bright=0;
      for(var p=0;p<pixels.length;p+=4){
        var luminance=pixels[p]*0.2126+pixels[p+1]*0.7152+pixels[p+2]*0.0722;
        sum+=luminance;if(luminance>8)bright++;
      }
      blackFrames[i]=sum/576<=2.5&&bright<=4;
    }catch(e){blackFrames[i]=false;}
  }
  var repaired=0,runStart=0;
  while(runStart<inspectCount){
    if(!blackFrames[runStart]){runStart++;continue;}
    var runEnd=runStart;
    while(runEnd+1<inspectCount&&blackFrames[runEnd+1])runEnd++;
    var runLength=runEnd-runStart+1,replacement=runStart>0?runStart-1:runEnd+1;
    /* A short run is a dropped/empty capture; longer runs may be intentional
       black content and are left untouched. */
    if(runLength<=3&&replacement<inspectCount&&!blackFrames[replacement]){
      for(var bad=runStart;bad<=runEnd;bad++){frameNames[bad]=frameNames[replacement];repaired++;}
    }
    runStart=runEnd+1;
  }
  return repaired;
}
function pixelsAreNearlyBlack(pixels){
  if(!pixels||pixels.length<4)return true;
  var count=Math.floor(pixels.length/4),step=Math.max(1,Math.floor(count/1024)),sum=0,bright=0,samples=0;
  for(var i=0;i<count;i+=step){
    var p=i*4,luminance=pixels[p]*0.2126+pixels[p+1]*0.7152+pixels[p+2]*0.0722;
    sum+=luminance;if(luminance>8)bright++;samples++;
  }
  return sum/Math.max(1,samples)<=2.5&&bright<=4;
}
async function renderExportMp4(){
  if(!recordedFrameCount)return;
  if(isExporting)return;
  isExporting=true;exportCancelled=false;
  if(window._lastVideoUrl){URL.revokeObjectURL(window._lastVideoUrl);window._lastVideoUrl=null;window._lastVideoBlob=null;}
  var previousResultVideo=document.getElementById('cameraResultVideo');
  var bg=document.getElementById('btnGo');if(bg){bg.disabled=true;bg.textContent='RENDERIZANDO…';}
  var errBox=document.getElementById('exportError');if(errBox)errBox.classList.remove('active');
  if(previousResultVideo){previousResultVideo.pause();previousResultVideo.removeAttribute('src');previousResultVideo.load();}
  var ri=(mSlRes?+mSlRes.value:2)-1;
  var EW=RES_STEPS[ri][0],EH=RES_STEPS[ri][1],EFPS=CAMERA_FPS;
  var snap={str:gStr()*0.01,aud:gAud()*0.01,sea:gSea()|0,axis:axisMode,fxArr:[fx.focus?1:0,fx.glow?1:0,fx.color?1:0,fx.glitch?1:0],isExt:modeExtreme};
  var bg=document.getElementById('btnGo');if(bg)bg.disabled=true;
  var bc=document.getElementById('btnCancel');if(bc)bc.textContent='DETENER';
  var rp=document.getElementById('renderProgress');if(rp)rp.classList.add('active');
  renderYoutubeEverPlaying=false;
  renderYoutubePlayer=null;
  resetRenderYoutubeIframe();
  startRenderBackgroundKeepAlive().catch(function(){});
  var pf=document.getElementById('progBarFill');if(pf)pf.style.width='0%';
  var pp=document.getElementById('progPct');if(pp)pp.textContent='0%';
  var pe=document.getElementById('progEta');if(pe)pe.textContent='';
  var session=null;
  var job='cam_'+Date.now()+'_'+Math.random().toString(36).slice(2,8),inputName=job+'_audio_in.webm',audioName=job+'_audio.raw',outPrefix=job+'_out_',outroName=job+'_outro.webm',outputName=job+'_final.mp4';
  extractionRunCount=0;
  function cleanupJob(){
    if(session){session.close();session=null;cameraSession=null;cameraSessionPromise=null;}
    if(finalSession){finalSession.close();finalSession=null;finalSessionPromise=null;}
  }
  function showExportError(message){
    var box=document.getElementById('exportError');
    if(box){box.textContent='❌ '+message;box.classList.add('active');}
    var rp2=document.getElementById('renderProgress');if(rp2)rp2.classList.remove('active');
  }
  function fail(message){
    if(exportCancelled)return;
    exportCancelled=true;stopExportWorkers();cleanupJob();isExporting=false;
    stopRenderYoutubePlayback();
    st.className='err';st.textContent='❌ '+message;
    showExportError(message);
    if(bg){bg.disabled=false;bg.textContent='REINTENTAR';}
    if(bc){bc.textContent='CANCELAR';bc.disabled=false;}
  }
  try{
    await rawRecordingDone;
    /* sourceFrames guarda índices de frames JPEG capturados. Si un JPEG falló al
       codificarse se repite el anterior para no romper la duración ni el audio. */
    var sourceFrames=[],lastValidFrame=-1;
    for(var fi=0;fi<captureFrames.length;fi++){
      if(captureFrames[fi]){lastValidFrame=fi;sourceFrames.push(fi);}
      else if(lastValidFrame>=0)sourceFrames.push(lastValidFrame);
    }
    if(!sourceFrames.length)throw new Error('No se capturó ningún frame de la cámara');
    function readSourceFrame(index){return readStableBlobBytes(captureFrames[index]);}
    st.className='warn';st.textContent='Cargando motor MP4...';
    session=await ensureCameraSession();
    var repairedBlackFrames=await repairBlackSourceFrames(readSourceFrame,sourceFrames);
    if(repairedBlackFrames)st.textContent='Corrigiendo '+repairedBlackFrames+' frame(s) vacío(s) de cámara...';
    /* Use the cadence actually delivered by this device. A slow phone keeps
       every captured frame and its duration; a better phone reaches 30 fps. */
    var captureDuration=Math.max(0.05,recordedDurationSec||sourceFrames.length/CAMERA_FPS);
    var sourceFrameRate=Math.max(1,Math.min(CAMERA_FPS,sourceFrames.length/captureDuration));
    sourceFrameRate=Math.round(sourceFrameRate*100)/100;
    var captureInfo=document.getElementById('mFrameInfo');
    if(captureInfo)captureInfo.textContent=sourceFrames.length+' frames capturados · '+sourceFrameRate+' fps · ~'+captureDuration.toFixed(1)+'s';
    var cameraAudioData=null;
    var cameraAudioInfo={data:null,detected:false,gain:1,db:0};
    try{
      var audioBytes=audioRecordBytes||await audioRecordingDone;
      if(audioBytes&&audioBytes.byteLength){
        await writeFileChunked(session,inputName,audioBytes);
        await runExtraction(session,[inputName],['-threads','0','-i',inputName,'-vn','-ar','44100','-ac','1','-f','s16le',audioName]);
        var audioEntries=await session.readdir('/');
        if(audioEntries.indexOf(audioName)>=0){
          var candidateAudio=await session.readFile(audioName);
          if(candidateAudio&&candidateAudio.byteLength>=2){
            cameraAudioInfo=normalizePcmAudio(candidateAudio);
            if(cameraAudioInfo.detected){
              cameraAudioData=cameraAudioInfo.data;
              await session.writeFile(audioName,cameraAudioData);
            }
          }
        }
      }
    }catch(audioErr){console.warn('Audio de cámara no disponible, usando silencio:',audioErr);}
    var audioNotice='';
    if(!cameraAudioData){
      var silentCameraAudio=new Uint8Array(Math.ceil(captureDuration*44100)*2);
      await session.writeFile(audioName,silentCameraAudio);cameraAudioData=silentCameraAudio;
      audioNotice='⚠️ No se detectó audio; se usará silencio.';
    }else{
      audioNotice='🔊 Audio detectado y normalizado (+'+cameraAudioInfo.db.toFixed(1)+' dB).';
    }
    st.className=cameraAudioData&&cameraAudioInfo.detected?'':'warn';
    st.textContent=audioNotice;
    var audioLevels=cameraAudioEnvelope(cameraAudioData,sourceFrames.length);
    var offCV=document.createElement('canvas');offCV.width=EW;offCV.height=EH;
    var offCtx=buildGL(offCV,true);if(!offCtx)throw new Error('WebGL2 no disponible para exportar');
    var total=sourceFrames.length,results=new Array(total),renderCursor=0,draining=false,finalizing=false,t0=Date.now(),lastGoodFrame=null;
    var pool=null,engineLabel='';
    var previewAmpSamples=recAmpSamples.slice();
    function audioAmp(index){
      if(!cameraAudioInfo.detected&&previewAmpSamples.length){
        var previewIndex=Math.min(previewAmpSamples.length-1,Math.round(index*(previewAmpSamples.length-1)/Math.max(1,total-1)));
        return Math.max(0,Math.min(1,previewAmpSamples[previewIndex]||0));
      }
      var norm=audioLevels[index]||0,boost=Math.pow(norm,0.72)*(0.22+snap.aud*1.8);
      return Math.min(1,boost*CAMERA_DISTORTION_MULTIPLIER);
    }
    function updateProgress(done){
      var pct=done/total*100;if(pf)pf.style.width=pct.toFixed(1)+'%';if(pp)pp.textContent=pct.toFixed(0)+'%';
      var elapsed=(Date.now()-t0)*0.001;if(done&&elapsed>0.3){var speed=done/elapsed,remain=(total-done)/speed;if(pe)pe.textContent=speed.toFixed(1)+' fps · resta ~'+remain.toFixed(0)+'s';}
      st.textContent=audioNotice+' Renderizando MP4: '+done+'/'+total+' frames a '+sourceFrameRate+' fps'+(engineLabel?' · '+engineLabel:'');
    }
    async function getTask(task){
      var bytes=await readSourceFrame(sourceFrames[task]);
      try{
        var bitmap=await decodeRenderBitmap(bytes,'image/jpeg');
        if(exportCancelled){if(bitmap.close)bitmap.close();return;}
        var canvas=createRenderCanvas(EW,EH),ctx=canvas.getContext('2d');ctx.drawImage(bitmap,0,0,EW,EH);if(bitmap.close)bitmap.close();
        var img=ctx.getImageData(0,0,EW,EH),amp=audioAmp(task),isInv=snap.isExt&&amp<0.008;
        var target=cameraTargetSize(amp,snap.str,snap.sea,snap.axis,isInv,EW,EH);
        return {pixels:img.data.buffer,width:EW,height:EH,targetW:target.w,targetH:target.h};
      }catch(err){fail(err.message||'No se pudo preparar un frame');}
    }
    async function renderResult(item,index){
      /* Do not carry the previous frame into the exported video. The default
         export is encoded from the actual worker output, not from a mobile
         WebGL framebuffer that may be stale. Optional shader effects keep the
         old GPU route. */
      var frame={pixels:item.pixels,w:item.w,h:item.h,amp:item.amp};
      if(pixelsAreNearlyBlack(frame.pixels)&&lastGoodFrame)frame=lastGoodFrame;
      else if(!pixelsAreNearlyBlack(frame.pixels))lastGoodFrame={pixels:new Uint8ClampedArray(frame.pixels),w:frame.w,h:frame.h,amp:frame.amp};
      var hasFx=snap.fxArr[0]||snap.fxArr[1]||snap.fxArr[2]||snap.fxArr[3],blob;
      if(hasFx){
        glDraw(offCtx,frame.pixels,frame.w,frame.h,EW,EH,frame.amp,snap.fxArr);
        blob=await webglFrameToJpeg(offCV,offCtx,frame.pixels,frame.w,frame.h);
      }else blob=await processedPixelsToJpeg(frame.pixels,frame.w,frame.h,EW,EH);
      var name=outPrefix+(index+1).toString().padStart(5,'0')+'.jpg';
      if(!finalSession)finalSession=await ensureFinalSession();
      await finalSession.writeFile(name,new Uint8Array(await blob.arrayBuffer()));
      await yieldToUI();
    }
    async function finalize(){
      if(finalizing||exportCancelled)return;finalizing=true;stopExportWorkers();
      st.textContent='Ensamblando MP4 con audio AAC...';
      if(!finalSession)finalSession=await ensureFinalSession();
      await finalSession.writeFile(audioName,await session.readFile(audioName));
      await ensureCameraOutroAsset(finalSession,outroName);
      var errorBox=document.getElementById('exportError');if(errorBox)errorBox.classList.remove('active');
      var outroDuration=8.5;
      var mainDuration=total/sourceFrameRate;
      var transitionDuration=Math.min(0.65,Math.max(0.1,mainDuration/2));
      var transitionOffset=Math.max(0,mainDuration-transitionDuration);
      var outroHoldDuration=Math.max(0,outroDuration-transitionDuration);
      /* Los frames se leen a la cadencia real del dispositivo (-framerate), pero
         el MP4 sale al menos a 24 fps para que el último frame retenido y el
         outro no se vean entrecortados en teléfonos que capturan a pocos fps. */
      var outputFps=Math.max(MIN_OUTPUT_FPS,sourceFrameRate);
      var mainDurationText=mainDuration.toFixed(3);
      var outroFilter=[
        '[0:v]setpts=PTS-STARTPTS,fps='+outputFps+',settb=AVTB,tpad=stop_mode=clone:stop_duration='+outroHoldDuration+'[mainv]',
        // El asset tiene fondo negro opaco; convertirlo a alfa integra el outro
        // sobre el último fotograma en vez de pegar una pantalla negra.
        '[2:v]format=rgba,colorkey=0x000000:0.18:0.08,fps='+outputFps+',scale='+EW+':'+EH+':force_original_aspect_ratio=decrease,pad='+EW+':'+EH+':(ow-iw)/2:(oh-ih)/2:color=black@0,fade=t=in:st=0:d='+transitionDuration+':alpha=1,setpts=PTS-STARTPTS+'+transitionOffset+'/TB[outroLayer]',
        '[mainv][outroLayer]overlay=x=0:y=0:format=auto:eof_action=pass:repeatlast=0[v]',
        // El audio se graba aparte: se ajusta a la duración exacta del video para
        // que el crossfade caiga justo donde entra el outro.
        '[1:a]aresample=async=1:first_pts=0,apad=whole_dur='+mainDurationText+',atrim=0:'+mainDurationText+',asetpts=PTS-STARTPTS[maina]',
        '[2:a]aresample=async=1:first_pts=0[outroa]',
        '[maina][outroa]acrossfade=d='+transitionDuration+':c1=tri:c2=tri[a]'
      ].join(';');
      var bytes=await finalSession.run(['-threads','0','-framerate',String(sourceFrameRate),'-i',outPrefix+'%05d.jpg','-f','s16le','-ar','44100','-ac','1','-i',audioName,'-c:v','libvpx-vp9','-i',outroName,'-filter_complex',outroFilter,'-map','[v]','-map','[a]','-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p','-r',String(outputFps),'-c:a','aac','-b:a','192k','-shortest','-movflags','+faststart',outputName],outputName);
      var blob=new Blob([bytes],{type:'video/mp4'}),url=URL.createObjectURL(blob),dl=document.getElementById('btnDownload');
      if(window._lastVideoUrl)URL.revokeObjectURL(window._lastVideoUrl);
      if(dl){dl.href=url;dl.download='procesado por powerpudu.com.mp4';}
      var resultVideo=document.getElementById('cameraResultVideo');
      if(resultVideo){
        resultVideo.controls=true;resultVideo.muted=false;resultVideo.preload='auto';resultVideo.src=url;resultVideo.load();
        resultVideo.addEventListener('loadedmetadata',function(){try{resultVideo.currentTime=0;}catch(e){}},{once:true});
        resultVideo.play().catch(function(){try{resultVideo.currentTime=0;}catch(e){}});
      }
      var dli=document.getElementById('dlInfo');if(dli)dli.textContent='✅ '+EW+'×'+EH+' · '+sourceFrameRate+' fps · MP4 + audio · '+(blob.size/1048576).toFixed(1)+' MB';
      var ds=document.getElementById('finalScreen');if(ds)ds.classList.add('active');
      document.getElementById('exportModal').classList.remove('open');
      if(pf)pf.style.width='100%';if(pp)pp.textContent='100%';
      if(bc){bc.textContent='CERRAR';bc.disabled=false;}if(bg)bg.disabled=false;
      st.textContent='✅ MP4 listo '+EW+'×'+EH+' · '+sourceFrameRate+' fps';window._lastVideoBlob=blob;window._lastVideoUrl=url;isExporting=false;stopRenderYoutubePlayback(true);cleanupJob();
    }
    async function drain(){
      if(draining||exportCancelled)return;draining=true;
      try{
        while(results[renderCursor]){var item=results[renderCursor];results[renderCursor]=null;await renderResult(item,renderCursor);renderCursor++;updateProgress(renderCursor);}
      }catch(err){fail(err.message||'Falló el render de un frame');}
      draining=false;if(exportCancelled)return;
      if(renderCursor<total)setTimeout(function(){drain();},0);else finalize().catch(function(err){fail(err.message||'Falló el ensamblado MP4');});
    }
    pool=LRExportPool.create({
      total:total,
      getTask:getTask,
      onResult:function(task,res){results[task]={pixels:res.pixels,w:res.w,h:res.h,amp:audioAmp(task)};},
      consumed:function(){return renderCursor;},
      onStatus:function(text){engineLabel=text;},
      onError:function(message){fail(message);}
    });
    exportWorkers=[pool.handle];
    drain();
  }catch(err){fail(err.message||'No se pudo exportar el MP4');}
}

function shareNative(){
  var blob=window._lastVideoBlob;
  if(!blob){var dl=document.getElementById('btnDownload');if(dl&&dl.href&&dl.href!=='#'){window.open(dl.href);}return;}
  if(navigator.share&&navigator.canShare&&navigator.canShare({files:[new File([blob],'Barsalitsuni Video Generator.mp4',{type:'video/mp4'})]})){
    navigator.share({title:'Barsalitsuni Video Generator',text:'Video hecho con Barsalitsuni Video Generator. Escucha a The Power Of The Pudú: https://open.spotify.com/search/The%20Power%20of%20the%20Pud%C3%BA',files:[new File([blob],'Barsalitsuni Video Generator.mp4',{type:'video/mp4'})]}).catch(function(){});
  }else if(navigator.share){
    navigator.share({title:'Barsalitsuni Video Generator',text:'Video hecho con Barsalitsuni Video Generator. Escucha a The Power Of The Pudú: https://open.spotify.com/search/The%20Power%20of%20the%20Pud%C3%BA',url:window.location.href}).catch(function(){});
  }else{var dl=document.getElementById('btnDownload');if(dl)dl.click();}
}

/* ═══ PUBLIC API ═══ */
window.LR={
  axis:function(m){axisMode=m;['x','y','xy'].forEach(function(k){var b=document.getElementById('b'+k.toUpperCase());if(b)b.classList.toggle('on',k===m);});},
  toggleFx:function(name){fx[name]=!fx[name];var b=document.getElementById('bFx'+name.charAt(0).toUpperCase()+name.slice(1));if(b)b.classList.toggle('on',fx[name]);},
  toggleMode:function(name){
    if(name==='extreme'){modeExtreme=!modeExtreme;var b=document.getElementById('bExtreme');if(b)b.classList.toggle('on',modeExtreme);var eb=document.getElementById('extremeBar');if(eb)eb.classList.toggle('active',modeExtreme);}
    else if(name==='datamosh'){modeDatamosh=!modeDatamosh;var b=document.getElementById('bDatamosh');if(b)b.classList.toggle('on',modeDatamosh);var db=document.getElementById('dmBox');if(db)db.style.display=modeDatamosh?'block':'none';}
  },
  togglePro:function(){
    proMode=!proMode;
    var sb=document.getElementById('sidebar');if(sb)sb.style.display=proMode?'flex':'none';
    var si=document.getElementById('simpleOverlay');if(si)si.style.display=proMode?'none':'flex';
    var pb=document.getElementById('proToggle');
    if(pb){pb.classList.toggle('on',proMode);pb.textContent=proMode?'FÁCIL ↩':'PRO ⚙️';pb.setAttribute('aria-label',proMode?'Volver al modo fácil':'Abrir controles avanzados');pb.setAttribute('aria-pressed',String(proMode));}
    resize();
  },
  debug:function(){showDebug=!showDebug;var b=document.getElementById('bDbg');if(b){b.classList.toggle('on',showDebug);b.textContent='SEAMS: '+(showDebug?'ON':'OFF');}},
  recalibrate:function(){
    if(!analyser)return;
    calibDone=false;isCalib=true;calibSamples=[];noiseFloor=0;
    st.className='warn';st.textContent='🔇 Calibrando…';
    setTimeout(function(){
      isCalib=false;calibDone=true;
      var n=Math.max(1,calibSamples.length),avg=0;for(var k=0;k<n;k++)avg+=calibSamples[k];avg/=n;
      var vc=0;for(var k=0;k<n;k++){var d=calibSamples[k]-avg;vc+=d*d;}
      noiseFloor=avg+Math.sqrt(vc/n)*0.5;
      st.className='';st.textContent='✅ ¡ACTIVO!';
    },1500);
  },
  simRec:function(){if(isRecording)recStop();else recStart();},
  recStart:recStart,recStop:recStop,openExport:openExport,closeExport:closeExport,renderExport:renderExportMp4,shareNative:shareNative,
  setAFxLevel:function(){},downloadVideo:function(){var dl=document.getElementById('btnDownload');if(dl)dl.click();}
};
var cameraPermission=document.getElementById('cameraPermission');
var micStartBtn=document.getElementById('micStartBtn'),micOnlyBtn=document.getElementById('micOnlyBtn');
var camFrontChoice=document.getElementById('camFrontChoice'),camRearChoice=document.getElementById('camRearChoice');
function selectCameraChoice(mode){
  requestedFacingMode=mode==='environment'?'environment':'user';
  var front=requestedFacingMode==='user',rear=!front;
  if(camFrontChoice){camFrontChoice.classList.toggle('active',front);camFrontChoice.setAttribute('aria-pressed',front?'true':'false');}
  if(camRearChoice){camRearChoice.classList.toggle('active',rear);camRearChoice.setAttribute('aria-pressed',rear?'true':'false');}
  updateCameraSwitchUi();
}
if(camFrontChoice)camFrontChoice.addEventListener('click',function(){selectCameraChoice('user');});
if(camRearChoice)camRearChoice.addEventListener('click',function(){selectCameraChoice('environment');});
selectCameraChoice(requestedFacingMode);
function beginCamera(withMic){
  if(cameraPermission)cameraPermission.classList.remove('open');
  start(withMic);
}
if(micStartBtn)micStartBtn.addEventListener('click',function(){beginCamera(true);});
if(micOnlyBtn)micOnlyBtn.addEventListener('click',function(){beginCamera(false);});
})();
