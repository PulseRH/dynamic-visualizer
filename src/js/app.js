// App bootstrap + render loop. Owns the image → depth → cloud pipeline and
// the performance policy:
//   • FPS cap (default 30 — plenty for ambient waves, halves GPU energy)
//   • adaptive pixel-ratio when frame time runs over budget
//   • full sleep when music is silent and the window is hidden

import { VisualScene } from './scene.js';
import { AudioEngine } from './audio.js';
import { AudioActivity } from './audio-activity.js';
import { makeProceduralImage } from './sampler.js';
import { buildCloud } from './cloud-builder.js';
import { estimateDepth, depthModelUrl, identifyDepthImage, depthImageIdentity } from './depth.js';
import {depthTuningKey} from './depth-refine.js';
import { reconstructBackground } from './reconstruction.js';
import {prepareObjectThickness} from './object-thickness.js';
import { copySpectrumBands } from './spectrum-relay.js';
import { UI } from './ui.js';
import { bridge, platform } from './bridge.js';
import { get, set, getAll, onChange } from './settings.js';
import { advanceFrameClock } from './frame-pacing.js';
import {WallpaperBands} from './wallpaper-bands.js';
import {WallpaperFraming, FRAMING_STORAGE_KEY} from './wallpaper-framing.js';

const canvas = document.getElementById('gl');
const scene = new VisualScene(canvas);
const audio = new AudioEngine();

const wallpaperBands=new WallpaperBands();
const wallpaperFraming=new WallpaperFraming();
let framingKey=null; // content identity of the current image
let loadingFraming=false; // a new image's saved offset is going into the sliders

let currentImage = null;      // canvas or ImageBitmap currently visualized
let currentImageUrl = null;   // for the thumbnail
let displayedImage = null;
let displayedKey = null;     // image URL (or object) the scene shows
let cycleEntries = [];
let cycleBusy = false;
let cycleElapsed = 0;
let relayedDepth = null;      // depth grid received from the preview window
let awaitingRelay = false;
let lastDepthGrid = null;     // this window's last computed grid (preview: for re-sends)
let activeReconstructionAbort = null;
let gameMode = false;    // true: a game/app owns the screen — pause rendering
let previewVisible = false; // native visibility; document.hidden stays false in Electron
let rebuildToken = 0;
let activeDepthAbort = null;
let idleVis = 1;
let idleTarget = 1;
let lastIdleT = 0;
let qualityTimer = 0;
let statTimer = 0;
let frameEMA = 16;
let quietSince = 0;
const audioActivity = new AudioActivity();
let calibration = null;

function finishCalibration(cancelled = false) {
  if (!calibration) return;
  clearTimeout(calibration.timer);
  const peak = calibration.peak;
  calibration = null;
  document.getElementById('calibrateEnergy').disabled = false;
  if (!cancelled && peak > 0.005) set({ loudReference: peak });
  document.getElementById('calibrationStatus').textContent = cancelled
    ? 'Calibration cancelled because the audio settings changed. Try again when ready.'
    : peak > 0.005
      ? 'Full energy reference saved. Recalibrate after changing source, volume, or audio tuning.'
      : 'No usable audio detected. Play an energetic section and try again; your reference is unchanged.';
}

function calibrateEnergy() {
  if (calibration || isWallpaperWindow) return;
  document.getElementById('calibrateEnergy').disabled = true;
  document.getElementById('calibrationStatus').textContent = 'Listening for 10 seconds — keep the energetic section playing…';
  calibration = { peak: 0, timer: setTimeout(() => finishCalibration(), 10000) };
}

const ui = new UI({
  onImagePicked: (source) => handleImagePick(source),
  onAudioMode: (mode, opts) => switchAudio(mode, opts),
  onWallpaperToggle: () => toggleWallpaper(),
  pickAudioFile: async () => {
    const picked = await bridge.chooseAudioFile();
    return picked;
  },
  onCalibrateEnergy: calibrateEnergy,
  onNextWallpaper: () => nextWallpaper(),
});

ui.setAbout(`Dynamic Visualizer · ${platform} · Electron/WebGL2`);

// --------------------------------------------------------------- image flow

async function fetchBitmap(url) {
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`image load failed (${resp.status})`);
  const blob = await resp.blob();
  const bitmap = await createImageBitmap(blob);
  await identifyDepthImage(bitmap, blob);
  return bitmap;
}

async function loadFromUrl(url) {
  const bitmap = await fetchBitmap(url);
  setMainImage(bitmap, url);
}

function setMainImage(imageLike, urlForThumb) {
  framingKey=depthImageIdentity(imageLike)||urlForThumb||null;
  if(!isWallpaperWindow){
    const savedBands=wallpaperBands.activate(framingKey,getAll());
    if(savedBands)set(savedBands);
    // Sliders show this image's offset; the scene takes it with the new cloud.
    loadingFraming=true;
    try{set(wallpaperFraming.activate(framingKey,getAll()));}finally{loadingFraming=false;}
  }
  currentImage = imageLike;
  currentImageUrl = urlForThumb;
  if (!isWallpaperWindow) ui.setThumb(urlForThumb || '');
  if (!isWallpaperWindow) ui.setImageAccent(imageLike);
  if (!isWallpaperWindow && urlForThumb?.startsWith('app://')) {
    const thumb = document.createElement('canvas');
    thumb.width = 160; thumb.height = Math.max(1, Math.round(160 * imageLike.height / imageLike.width));
    // Bound unusually tall images too.
    if (thumb.height > 90) { thumb.width = Math.max(1, Math.round(160 * 90 / thumb.height)); thumb.height = 90; }
    thumb.getContext('2d').drawImage(imageLike, 0, 0, thumb.width, thumb.height);
    const thumbnail = thumb.toDataURL('image/jpeg', .75);
    ui.setThumb(thumbnail);
    bridge.rememberImage(urlForThumb, thumbnail).then(entries => ui.setRecentImages(entries, currentImageUrl)).catch(console.warn);
  }
  rebuildCloud();
}

async function handleImagePick({ kind, file, url, cycling = false }) {
  if(!cycling){cycleEntries=[];cycleElapsed=0;}
  try {
    if (kind === 'recent') {
      await loadFromUrl(url);
      lastSyncedImageUrl = url;
      set({ imageUrl: url });
    } else if (kind === 'wallpaper') {
      const res = await bridge.getWallpaper();
      if (res.ok) {
        lastSyncedImageUrl = null;
        set({ imageUrl: null }); // follow the OS wallpaper
        await loadFromUrl(res.url);
        ui.toast('Loaded your desktop wallpaper');
      } else {
        ui.toast('Could not detect the wallpaper — upload an image instead', 'err');
      }
    } else if (kind === 'upload') {
      const picked = await bridge.chooseImage();
      if (picked) {
        lastSyncedImageUrl = picked.url;
        set({ imageUrl: picked.url });
        await loadFromUrl(picked.url);
      }
    } else if (kind === 'blob') {
      // persist the dropped image so every window (and future sessions) can use it
      let saved = null;
      try {
        const dataUrl = await new Promise((res, rej) => {
          const fr = new FileReader();
          fr.onload = () => res(fr.result);
          fr.onerror = rej;
          fr.readAsDataURL(file);
        });
        saved = await bridge.saveImage(dataUrl);
      } catch {}
      if (saved) {
        lastSyncedImageUrl = saved.url;
        set({ imageUrl: saved.url });
        await loadFromUrl(saved.url);
      } else {
        const bitmap = await createImageBitmap(file);
        await identifyDepthImage(bitmap,file);
        set({ imageUrl: null });
        setMainImage(bitmap, URL.createObjectURL(file));
      }
    }
  } catch (err) {
    console.error(err);
    ui.toast(`Image error: ${err.message}`, 'err');
  }
}

async function nextWallpaper() {
  if(isWallpaperWindow || cycleBusy) return;
  cycleBusy=true;
  try {
    if(!cycleEntries.length) cycleEntries=await bridge.recentImages();
    if(cycleEntries.length<2){ui.toast('Use at least two wallpapers to start cycling');cycleElapsed=0;return;}
    const index=cycleEntries.findIndex(e=>e.url===currentImageUrl || e.sourceUrl===currentImageUrl);
    const next=cycleEntries[(index+1)%cycleEntries.length];
    await handleImagePick({kind:'recent',url:next.url,cycling:true});
    cycleElapsed=0;
  } finally {cycleBusy=false;}
}

async function loadInitialImage() {
  if (!isWallpaperWindow) bridge.recentImages().then(entries => ui.setRecentImages(entries, currentImageUrl)).catch(console.warn);
  // 1. persisted explicit image (works if it's an app:// URL; blob URLs die)
  const saved = get('imageUrl');
  if (saved && !saved.startsWith('blob:')) {
    try { await loadFromUrl(saved); return; } catch {}
  }
  // 2. OS wallpaper
  try {
    const res = await bridge.getWallpaper();
    if (res.ok) { await loadFromUrl(res.url); return; }
  } catch {}
  // 3. procedural fallback
  setMainImage(makeProceduralImage(), null);
  ui.toast('No wallpaper detected — showing a built-in scene. Upload any image!');
}

// ------------------------------------------------------------- cloud rebuild

// Settings window: hold a point cloud only while the preview shows it. Hiding
// releases it after a short delay (quick show/hide does not rebuild).
let cloudDeferred=false,cloudReleaseTimer=0;
function previewShowsCloud(){
  return !gameMode && previewVisible && !get('previewPaused') && !document.body.classList.contains('settings-only');
}
function syncPreviewCloud(){
  if(isWallpaperWindow)return;
  if(previewShowsCloud()){
    clearTimeout(cloudReleaseTimer);cloudReleaseTimer=0;
    if(cloudDeferred){cloudDeferred=false;rebuildCloud();}
  }else if(!cloudDeferred && !cloudReleaseTimer){
    cloudReleaseTimer=setTimeout(()=>{cloudReleaseTimer=0;if(!previewShowsCloud()){cloudDeferred=true;scene.releaseCloud();scheduleMemoryTrim();}},20000);
  }
  if(!previewVisible)scheduleImageRelease();
}

async function rebuildCloud() {
  if (!currentImage && !currentImageUrl) return;
  const token = ++rebuildToken;
  activeDepthAbort?.abort();
  activeReconstructionAbort?.abort();
  activeReconstructionAbort=null;
  activeDepthAbort = null;
  clearTimeout(imageReleaseTimer);
  rebuildsRunning++;
  try{
    if(!currentImage){
      try{await reloadCurrentImage();}catch(error){console.warn('Wallpaper reload failed',error);return;}
      if(token!==rebuildToken || !currentImage)return;
    }
    await rebuildCloudNow(token);
  }finally{
    rebuildsRunning--;
    scheduleImageRelease();
    scheduleMemoryTrim();
  }
}

// The decoded wallpaper (32 MB at 4K) is only read while a cloud is
// prepared. Between rebuilds it is released and decoded again from its file;
// the settings window keeps it while visible so tuning stays immediate.
let imageReleaseTimer=0,rebuildsRunning=0;
function imageReleasable(){
  return typeof ImageBitmap!=='undefined' && currentImage instanceof ImageBitmap && !!currentImageUrl && !currentImageUrl.startsWith('blob:')
    && !rebuildsRunning && (isWallpaperWindow || !previewVisible);
}
function scheduleImageRelease(){
  clearTimeout(imageReleaseTimer);
  if(!imageReleasable())return;
  imageReleaseTimer=setTimeout(()=>{
    if(!imageReleasable())return;
    if(displayedImage===currentImage)displayedImage=null;
    currentImage.close();currentImage=null;
  },15000);
}
// Preparing a cloud leaves large dead buffers (grids, relay copies, vertex
// staging: 25-130 MB). An idle window allocates too little for V8 to collect
// them on its own, so collect once after the image release above. The gc
// function comes from the desktop app (--expose-gc); browsers skip this.
let memoryTrimTimer=0;
function scheduleMemoryTrim(){
  if(typeof globalThis.gc!=='function')return;
  clearTimeout(memoryTrimTimer);
  memoryTrimTimer=setTimeout(()=>{
    if(!rebuildsRunning)globalThis.gc({type:'major',execution:'async'}); // else: rescheduled when it ends
  },16000);
}
async function reloadCurrentImage(){
  const url=currentImageUrl,bitmap=await fetchBitmap(url);
  if(url!==currentImageUrl || currentImage){bitmap.close();return;}
  currentImage=bitmap;
}
function decodeImage(url){
  return async()=>createImageBitmap(await (await fetch(url)).blob());
}

async function rebuildCloudNow(token) {
  const depthMode = get('depthMode');
  const depthTuning={depthSmoothing:get('depthSmoothing'),depthSpikeCleanup:get('depthSpikeCleanup')};
  const tuningKey=depthTuningKey(depthMode,depthTuning);
  const imageKey = currentImageUrl || 'procedural';
  const aiModelUrl = depthModelUrl(depthMode);
  const wantReconstruction=get('occludedBackground') && depthMode!=='flat';
  let reconstruction=null, objectMasks=null;
  const wantMasks=get('aiFillThickness') && depthMode!=='flat' && (get('cleanDepthEdges') || (get('surfaceCohesion')>0 && get('bandMap')==='depth') || (wantReconstruction && get('gapFillForegroundLimit')));

  let depth = null;
  if (depthMode !== 'flat') {
    // wallpaper windows reuse the depth grid computed by the preview window
    if (isWallpaperWindow && relayedDepth?.key === imageKey && relayedDepth.mode === depthMode && relayedDepth.tuningKey===tuningKey) {
      depth = { data: relayedDepth.data, w: relayedDepth.w, h: relayedDepth.h };
    } else if (isWallpaperWindow) {
      // relay hasn't arrived yet: show the fast heuristic now, upgrade when
      // the preview broadcasts the real grid
      awaitingRelay = true;
      bridge.requestDepthGrid(); // ask the preview to re-send its grid
      // Retain the old scene until matching shared depth arrives, including
      // during tuning. Avoid a temporary heuristic cloud between adjustments.
      if(scene.points) return;
      depth = await estimateDepth(currentImage, 'auto');
      if (token !== rebuildToken) return;
    } else {
      let ranDepthModel=false;
      const controller = aiModelUrl ? new AbortController() : null;
      activeDepthAbort = controller;
      try {
        depth = await estimateDepth(currentImage, depthMode, aiModelUrl, (s) => {
          if(s==='running AI model…') ranDepthModel=true;
          if (aiModelUrl && s!=='using saved depth…' && token === rebuildToken) ui.toast(`Depth: ${s}`, '', 2500);
        }, controller?.signal,depthTuning);
        if (token !== rebuildToken) return;
        if (ranDepthModel) ui.toast('AI depth ready', '', 2000);
      } catch (err) {
        if (controller?.signal.aborted || token !== rebuildToken) return;
        console.warn('depth failed', err);
        ui.toast(`AI depth unavailable (${err.message}) — using heuristic`, 'err', 5000);
        depth = await estimateDepth(currentImage, 'auto');
      }
      if (activeDepthAbort === controller) activeDepthAbort = null;
    }
  }
  if (token !== rebuildToken) return; // superseded

  if(wantReconstruction && depth){
    if(isWallpaperWindow){
      if(relayedDepth?.key===imageKey && relayedDepth.mode===depthMode && relayedDepth.tuningKey===tuningKey && relayedDepth.reconstructionReady){
        reconstruction=relayedDepth.reconstruction;
      }else{
        awaitingRelay=true;bridge.requestDepthGrid();
        // A completed payload includes a null result on errors/no edges, so
        // wallpaper windows never run AI or wait forever for failed inference.
        return;
      }
    }else{
      const controller=new AbortController();activeReconstructionAbort=controller;
      ui.setReconstructionStatus('Preparing background behind objects…');
      try{
        reconstruction=await reconstructBackground(currentImage,depth,status=>{if(token===rebuildToken)ui.setReconstructionStatus(status);},controller.signal);
        if(token!==rebuildToken)return;
        ui.setReconstructionStatus(reconstruction ? 'Background behind objects ready':'No distinct foreground edges found');
      }catch(err){
        if(controller.signal.aborted||token!==rebuildToken)return;
        console.warn('Hidden background failed',err);
        ui.setReconstructionStatus(`Background behind objects unavailable: ${err.message}. Toggle off/on to retry.`);
      }finally{if(activeReconstructionAbort===controller)activeReconstructionAbort=null;}
    }
  }else if(!isWallpaperWindow){
    ui.setReconstructionStatus(get('occludedBackground') ? 'Choose a depth mode to reconstruct foreground edges':'');
  }
  if(token!==rebuildToken)return;
  if(wantMasks && depth){
    if(isWallpaperWindow){
      if(relayedDepth?.key===imageKey && relayedDepth.mode===depthMode && relayedDepth.tuningKey===tuningKey && relayedDepth.objectMasksReady){
        objectMasks=relayedDepth.objectMasks;
      }else{awaitingRelay=true;bridge.requestDepthGrid();return;}
    }else{
      const controller=new AbortController();activeReconstructionAbort=controller;
      try{
        ui.setObjectMaskStatus('Preparing AI object masks…');
        const objects=await prepareObjectThickness(currentImage,depth,reconstruction,status=>{if(token===rebuildToken)ui.setObjectMaskStatus(status);},controller.signal);
        if(token!==rebuildToken)return;
        objectMasks={labels:objects.labels,count:objects.count};
        if(reconstruction && get('gapFillForegroundLimit'))reconstruction={...reconstruction,thickness:objects.thickness,edgeWeight:objects.edgeWeight,sizeRatio:objects.sizeRatio};
      }catch(error){
        if(controller.signal.aborted||token!==rebuildToken)return;
        console.warn('Object masks unavailable',error);
        ui.setObjectMaskStatus('AI masks unavailable — independent bands and depth-only thickness');
      }finally{if(activeReconstructionAbort===controller)activeReconstructionAbort=null;}
    }
  }else if(!isWallpaperWindow){
    ui.setObjectMaskStatus(!get('aiFillThickness') ? 'AI masks off — surfaces move independently':depthMode==='flat' ? 'Choose a depth mode to use AI masks':'AI masks need Clean object edges, Keep surfaces together on Depth bands, or Auto thickness with reconstruction');
  }
  if(token!==rebuildToken)return;
  // Relay the completed asset once, including to multiple monitors. Only
  // the preview prepares it; no model is loaded in wallpaper windows.
  if(depth && !isWallpaperWindow){
    lastDepthGrid={key:imageKey,mode:depthMode,tuningKey,data:depth.data,w:depth.w,h:depth.h,
      reconstructionReady:!!wantReconstruction,reconstruction,objectMasksReady:!!wantMasks,objectMasks};
    bridge.sendDepthGrid(lastDepthGrid);
  }

  // The settings window only needs its own point cloud while its preview is
  // shown: wallpaper windows build theirs from the relayed preparation.
  if(!isWallpaperWindow && !previewShowsCloud()){
    cloudDeferred=true;scene.releaseCloud();
    if(objectMasks)ui.setObjectMaskStatus(`${objectMasks.count} AI masks ready · details appear with the preview`);
    if(displayedImage instanceof ImageBitmap && displayedImage!==currentImage)displayedImage.close();
    displayedImage=null;displayedKey=null;
    return;
  }
  cloudDeferred=false;
  const cloud = await buildCloud(currentImage, depth, get('pointCount'),get('gapFill'),{
    bandMap:get('bandMap'),bandDistribution:get('bandDistribution'),smartDepthBands:get('smartDepthBands'),bands:get('bands'),invertBands:get('invertBands'),
    gapFillDensity:get('gapFillDensity'),gapFillRows:get('gapFillRows'),gapFillSpread:get('gapFillSpread'),
    gapFillDepthLimit:get('gapFillDepthLimit'),
    reconstruction,objectMasks,cleanDepthEdges:get('cleanDepthEdges'),surfaceCohesion:get('surfaceCohesion'),gapFillPointLimit:get('gapFillPointLimit'),
    reconstructionPointLimit:get('reconstructionPointLimit'),reconstructionWidth:get('reconstructionWidth'),
    occlusionMethod:get('occlusionMethod'),gapFillOnlyOpen:get('gapFillOnlyOpen'),
  });
  if (token !== rebuildToken) return;
  if(!isWallpaperWindow && objectMasks){
    const surfaces=cloud.surfaceMotion;
    const coverage=surfaces ? Math.round(surfaces.covered/(surfaces.w*surfaces.h)*100):0;
    const uses=[];
    if(get('cleanDepthEdges'))uses.push(`${cloud.cleanedEdgePixels} depth-edge pixels corrected`);
    if(get('bandMap')==='depth' && get('surfaceCohesion')>0)uses.push(`${surfaces?.surfaceCount||0} coherent surfaces (${coverage}% coverage)`);
    if(reconstruction && get('gapFillForegroundLimit'))uses.push(get('gapFill')>0 ? 'guiding Auto thickness':'Auto thickness ready; Gap fill is off');
    ui.setObjectMaskStatus(`${objectMasks.count} AI masks ready · ${uses.join(' · ')}`);
  }
  const previousImage=displayedImage;
  const shownKey=currentImageUrl || currentImage;
  if(shownKey!==displayedKey) {
    const visible=isWallpaperWindow ? !gameMode:previewShowsCloud();
    scene.beginCrossfade(visible ? get('wallpaperCrossfade') : 0);
  }
  scene.setCloud(cloud);
  applyImageOffset();
  scene.setBackdrop(currentImage, 'dim',currentImageUrl && !currentImageUrl.startsWith('blob:') ? {key:currentImageUrl,load:decodeImage(currentImageUrl)}:{});
  scene.applySettings(getAll());
  displayedImage=currentImage;displayedKey=shownKey;
  if(previousImage instanceof ImageBitmap && previousImage!==currentImage) previousImage.close();
}


// ------------------------------------------------------- wallpaper mode

const wallParams = new URLSearchParams(location.search);
const isWallpaperWindow = wallParams.get('wallpaper') === '1';
/** The preview follows its sliders; wallpaper windows read the saved offset
 *  for the image they show, so a setting for the next image never moves the
 *  current one. */
function applyImageOffset(){
  const offset=isWallpaperWindow ? wallpaperFraming.lookup(framingKey):{imageOffsetX:get('imageOffsetX'),imageOffsetY:get('imageOffsetY')};
  scene.setImageOffset(offset.imageOffsetX,offset.imageOffsetY);
}
// The preview saved a new offset for the image shown here.
if(isWallpaperWindow)window.addEventListener('storage',e=>{if(e.key===FRAMING_STORAGE_KEY && displayedKey)applyImageOffset();});
const isPrimaryWallpaper = isWallpaperWindow && wallParams.get('primary') === '1';
// The preview window is the single audio capture source; wallpaper windows
// render from the spectrum it broadcasts (secondary loopback captures come
// back silent on Windows, so per-window capture is not viable).
const remoteAnalyzer = {
  bands: new Float32Array(get('bands')),
  energy: 0,
  level: 0,
  loud: 0,
  lastUpdate: 0,
};
let wallpaperAudioActive = false;
if (isWallpaperWindow) {
  document.body.classList.add('wallpaper');
  // wallpaper windows are click-through: the main process feeds us the global
  // cursor so the wallpaper still parallaxes with the mouse
  bridge.onCursor(({ nx, ny }) => scene.setExternalPointer(nx, ny));
  bridge.onSpectrum((bands, energy, loud) => {
    copySpectrumBands(remoteAnalyzer, bands);
    remoteAnalyzer.energy = energy;
    remoteAnalyzer.level = energy;
    remoteAnalyzer.loud = loud;
    remoteAnalyzer.lastUpdate = performance.now();
  });
  // depth grids are computed once in the preview and relayed here — this
  // window never loads the AI runtime
  bridge.onDepthGrid((payload) => {
    if (!payload || !payload.data) return;
    relayedDepth = { key: payload.key, mode: payload.mode,tuningKey:payload.tuningKey, data: new Float32Array(payload.data), w: payload.w, h: payload.h,
      reconstructionReady:payload.reconstructionReady,reconstruction:payload.reconstruction,
      objectMasksReady:payload.objectMasksReady,objectMasks:payload.objectMasks };
    scheduleMemoryTrim(); // the previous relay is dead now
    if (awaitingRelay && payload.mode === get('depthMode') && payload.key === (currentImageUrl || 'procedural') && payload.tuningKey===depthTuningKey(get('depthMode'),{depthSmoothing:get('depthSmoothing'),depthSpikeCleanup:get('depthSpikeCleanup')})) {
      awaitingRelay = false;
      clearTimeout(countTimer);
      countTimer = setTimeout(() => rebuildCloud(), 120);
    }
  });
}

// a freshly-enabled wallpaper window asks for the current grid (it booted
// after the preview estimated, so the original broadcast missed it)
bridge.onDepthGridRequest(() => {
  if (!isWallpaperWindow && lastDepthGrid) bridge.sendDepthGrid(lastDepthGrid);
});

async function toggleWallpaper() {
  if (isWallpaperWindow) return;
  const active = await bridge.isWallpaperActive();
  try {
    if (active) {
      await bridge.disableWallpaper();
      ui.setWallpaperActive(false);
      ui.toast('Wallpaper mode stopped');
    } else {
      await bridge.enableWallpaper();
      ui.setWallpaperActive(true);
      ui.toast('Wallpaper mode on — look at your desktop! Exit via the tray icon or here.', '', 6000);
    }
  } catch (err) {
    console.warn(err);
    ui.toast(`Wallpaper mode: ${err.message}`, 'err', 6000);
  }
}

bridge.onWallpaperState((on) => {
  wallpaperAudioActive = on;
  ui.setWallpaperActive(on);
});

// ------------------------------------------------------------- audio flow

audio.onStatus = (status, kind, appState) => { ui.setAudioStatus(status, kind); ui.setAppState(appState); };

async function switchAudio(mode, opts = {}) {
  finishCalibration(true);
  if (mode === 'app' && !opts.app) opts = { ...opts, app: get('audioApp') };
  try {
    await audio.setMode(mode, opts);
    ui.setAudioStatus(audio.status, mode === 'none' ? '' : 'live');
  } catch (err) {
    console.warn('audio error', err);
    ui.setAudioStatus(audio.status, 'err');
    ui.toast(`Audio: ${err.message}`, 'err', 5000);
    if (mode !== 'demo') {
      set({ audioSource: 'demo' });
      await audio.setMode('demo');
      ui.setAudioStatus(audio.status, 'live');
    }
  }
}

// ------------------------------------------------------------------ the loop

// point-count / depth-mode changes rebuild the cloud (debounced); every other
// setting (glow, intensity, modes, …) applies live to the scene
let lastCount = get('pointCount');
let lastGapFill = get('gapFill');
let lastReconstruction=get('occludedBackground');
let lastDepthMode = get('depthMode');
let lastBands = get('bands');
let lastSyncedImageUrl = get('imageUrl');
let imageSyncTimer = null;
let countTimer = null;
function applyAudioResponse() {
  const a = audio.analyzer;
  if (!a) return;
  a.sensitivity = get('sensGain');
  a.floor = get('sensFloor');
  a.curve = get('sensCurve');
  a.eq = get('eqCurve');
  a.loudReference = get('loudReference');
  a.tiltEQ = get('tiltEQ');
  a.highBoost = get('highBoost');
  a.tiltPivot = get('tiltPivot');
  a.stickyIn = get('stickyIn');
  a.stickyOut = get('stickyOut');
  a.easeInShape = get('easeInShape');
  a.easeOutShape = get('easeOutShape');
  for(const key of ['easeInStyle','easeOutStyle','easeInSlope','easeOutSlope','easeInPosition','easeOutPosition','easeInBezier','easeOutBezier']) a[key]=get(key);
}

onChange((all, patch) => {
  if('previewPaused' in patch || 'settingsOnly' in patch)setTimeout(syncPreviewCloud,0);
  if(!isWallpaperWindow && ('bands' in patch || 'invertBands' in patch))wallpaperBands.remember(all);
  if(!isWallpaperWindow && !loadingFraming && ('imageOffsetX' in patch || 'imageOffsetY' in patch)){wallpaperFraming.remember(all);applyImageOffset();}
  if('wallpaperCycle' in patch || 'wallpaperCycleMinutes' in patch){cycleElapsed=0;cycleEntries=[];}
  if (calibration && ['audioSource', 'audioFileUrl', 'eqCurve', 'tiltEQ', 'tiltPivot', 'bands'].some((key) => key in patch)) finishCalibration(true);
  scene.applySettings(all);
  applyAudioResponse();
  if (get('bands') !== lastBands) {
    lastBands = get('bands');
    audio.setBandCount(lastBands); // recreate the analyzer, no rebuild needed
    applyAudioResponse();
  }
  // image switched in another window (e.g. preview while wallpaper runs)
  if (get('imageUrl') !== lastSyncedImageUrl) {
    lastSyncedImageUrl = get('imageUrl');
    clearTimeout(imageSyncTimer);
    imageSyncTimer = setTimeout(async () => {
      const url = get('imageUrl');
      try {
        if (url) {
          await loadFromUrl(url);
        } else {
          const res = await bridge.getWallpaper();
          if (res.ok) await loadFromUrl(res.url);
        }
      } catch (err) {
        console.warn('image sync failed', err);
      }
    }, 350);
  }
  if (get('pointCount') !== lastCount || get('depthMode') !== lastDepthMode || get('gapFill') !== lastGapFill || get('occludedBackground')!==lastReconstruction) {
    lastCount = get('pointCount');
    lastGapFill=get('gapFill');
    lastReconstruction=get('occludedBackground');
    lastDepthMode = get('depthMode');
    clearTimeout(countTimer);
    countTimer = setTimeout(() => rebuildCloud(), 350);
  }
  // Keep surfaces together decides which neighbours move apart, so its
  // strength also decides where seams are filled.
  // Legacy occlusion data and never-visible density fill are only built when
  // these settings need them, so changing them rebuilds the cloud.
  else if((get('occludedBackground') && 'occlusionMethod' in patch) || (get('gapFill')>0 && 'gapFillOnlyOpen' in patch)
    || ((get('gapFill')>0 || get('occludedBackground')) && 'surfaceCohesion' in patch && get('bandMap')==='depth')
    || (get('gapFill')>0 && ['bands','bandMap','bandDistribution','smartDepthBands','invertBands','gapFillPointLimit','gapFillDensity','gapFillRows','gapFillSpread','gapFillDepthLimit'].some(key=>key in patch))
    || (get('occludedBackground') && ['reconstructionPointLimit','reconstructionWidth','gapFillForegroundLimit'].some(key=>key in patch))
    // Surface occlusion faces are split by audio band.
    || (get('occludedBackground') && ['bands','bandDistribution','smartDepthBands','invertBands'].some(key=>key in patch))
    || ['aiFillThickness','bandMap','cleanDepthEdges'].some(key=>key in patch)
    || (depthModelUrl(get('depthMode')) && ['depthSmoothing','depthSpikeCleanup'].some(key=>key in patch))
    || ('surfaceCohesion' in patch && get('surfaceCohesion')>0 && !scene.surfaceMotion?.surfaceCount)){
    clearTimeout(countTimer);countTimer=setTimeout(()=>rebuildCloud(),['depthSmoothing','depthSpikeCleanup'].some(key=>key in patch) ? 800:350);
  }
});

let lastRender = 0;
let lastFrame = 0;
// Analysis ticker (preview only): a timer instead of rAF, so minimized or
// covered states never stall the spectrum feed or the idle envelope for the
// wallpaper windows.
function advanceIdle(a, dtMs, now) {
  const active = audioActivity.update(a.loud, a.energy, dtMs);
  const silent = get('audioSource') !== 'demo' && get('idleSleep') && !active;
  let target = 1;
  if (silent) {
    if (!quietSince) quietSince = now;
    target = now - quietSince > 150 ? 0 : 1;
  } else {
    quietSince = 0;
  }
  const tau = target === 0 ? 150 : 250; // points clear in ~0.6s
  idleVis += (target - idleVis) * (1 - Math.exp(-Math.max(1, dtMs) / tau));
  // snap the endpoints so the faded state is exactly the plain wallpaper at
  // full brightness (asymptotic easing would never quite get there)
  if (target === 0 && idleVis < 0.02) idleVis = 0;
  if (target === 1 && idleVis > 0.98) idleVis = 1;
  idleTarget = target;
  scene.setIdleVis(idleVis, dtMs);
}

if (!isWallpaperWindow) {
  let lastCycle=performance.now();
  setInterval(()=>{
    const now=performance.now(), elapsed=Math.min(2000,now-lastCycle);lastCycle=now;
    if(!get('wallpaperCycle') || !wallpaperAudioActive || gameMode || cycleBusy)return;
    cycleElapsed+=elapsed;
    if(cycleElapsed>=Math.max(1,get('wallpaperCycleMinutes'))*60000)nextWallpaper().catch(console.warn);
  },1000);
  let lastA = performance.now();
  setInterval(() => {
    const now = performance.now();
    // minimized with wallpaper mode off: nothing is watching, skip the work
    if (!previewVisible && !wallpaperAudioActive) { lastA = now; return; }
    const dt = Math.min(50, now - lastA);
    lastA = now;
    const a = audio.frame();
    if (calibration && audio.mode !== 'none' && Number.isFinite(a.rms)) calibration.peak = Math.max(calibration.peak, a.rms);
    advanceIdle(a, dt, now);
    if (wallpaperAudioActive) bridge.sendSpectrum(a.bands, a.energy, a.loud);
  }, 33);
}

function loop(now) {
  requestAnimationFrame(loop);
  const analyzer = isWallpaperWindow ? remoteAnalyzer : audio.analyzer;
  if (gameMode) return;
  // preview window paused: hold the last frame (wallpaper windows ignore it)
  if (!isWallpaperWindow && (!previewVisible || get('previewPaused') || document.body.classList.contains('settings-only'))) return;

  if (document.hidden) return;

  // wallpaper windows advance their own envelope from the relayed spectrum
  if (isWallpaperWindow) {
    const spaced = Math.min(50, now - (lastIdleT || now - 16));
    lastIdleT = now;
    advanceIdle(analyzer, spaced, now);
  }

  const cap = get('fpsCap');
  // wallpaper mode on: the preview is just a control mirror — throttle it
  // hard, unless Full quality preview is on
  let effectiveCap = cap;
  if (!isWallpaperWindow && wallpaperAudioActive && !get('previewFullQuality')) {
    effectiveCap = effectiveCap>0 ? Math.min(effectiveCap, 15) : 15;
  }
  const interval = effectiveCap > 0 ? 1000 / effectiveCap : 0;
  const nextClock = advanceFrameClock(now, lastRender, interval);
  if (nextClock === null) return;
  const spaced = Math.max(0, now - lastFrame);
  lastRender = nextClock;
  lastFrame = now;

  // Show the plain wallpaper at full display resolution before sleeping, even
  // if adaptive quality reduced the canvas while the music was playing.
  let restoredIdleQuality = false;
  if (idleTarget === 0 && idleVis === 0 && scene.quality < 1) {
    scene.setQuality(1);
    restoredIdleQuality = true;
  }
  if (idleTarget === 0 && idleVis === 0 && scene.backdropSettled() && !restoredIdleQuality && !scene.crossfade) return;

  scene.render(analyzer, get('parallax'));
  ui.setLevel(analyzer.level);

  // adaptive quality: keep frame time inside the budget by stepping resolution
  frameEMA = frameEMA * 0.92 + spaced * 0.08;
  qualityTimer += spaced;
  if (get('autoQuality') && idleTarget !== 0 && qualityTimer > 2500) {
    qualityTimer = 0;
    const budget = cap > 0 ? 1000 / cap : 16.7;
    if (frameEMA > budget * 1.35 && scene.quality > 0.55) scene.setQuality(scene.quality - 0.15);
    else if (frameEMA < budget * 0.6 && scene.quality < 1) scene.setQuality(Math.min(1, scene.quality + 0.1));
  }

  statTimer += spaced;
  if (statTimer > 500) {
    statTimer = 0;
    const pointTotal=(scene.points?.geometry.attributes.position.count || 0)+(scene.fillPoints?.geometry.attributes.position.count || 0);
    ui.setStats(`${Math.round(1000 / Math.max(frameEMA, 0.1))} fps · ${(pointTotal / 1000).toFixed(0)}k pts${scene.quality < 1 ? ` · q${scene.quality.toFixed(2)}` : ''}`);
    if (audio.mode !== 'none' && !audio.error) ui.setAudioStatus(audio.status, analyzer.energy > 0.02 ? 'live' : 'warn');
  }
}

// --------------------------------------------------------------------- boot

window.__dv = { audio, scene, get, set, loadUrl: (u) => loadFromUrl(u), rebuild: () => rebuildCloud() }; // debug/testing handle
(async function boot() {
  audio.setBandCount(get('bands'));
  applyAudioResponse();
  // game mode (manual hotkey or auto-fullscreen): every window stops rendering
  bridge.onGameMode((on) => { gameMode = on; syncPreviewCloud(); });
  scene.onNeedsRebuild = () => rebuildCloud();
  gameMode = await bridge.isVisualizerPaused();
  bridge.onWindowVisibility(visible => {
    previewVisible=visible;
    if(!visible && !isWallpaperWindow) scene.endCrossfade();
    syncPreviewCloud();
  });
  previewVisible=await bridge.isWindowVisible();
  // wallpaper mode may have been restored before this window existed — the
  // broadcast was missed, so pick up the current state directly
  bridge.isWallpaperActive().then((on) => {
    wallpaperAudioActive = on;
    ui.setWallpaperActive(on);
  });
  try {
    await loadInitialImage();
  } catch (err) {
    console.error(err);
    currentImage = makeProceduralImage();
    setMainImage(currentImage, null);
  }
  if (!isWallpaperWindow || isPrimaryWallpaper) {
    await switchAudio(get('audioSource'), { fileUrl: get('audioFileUrl') });
  }
  requestAnimationFrame(loop);
})();
