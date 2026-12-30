import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
// The decoded wallpaper is released between rebuilds and decoded again from
// its file; the same wallpaper must not crossfade or re-upload its backdrop.
const source=await readFile(new URL('../src/js/app.js',import.meta.url),'utf8');
const rebuild=source.slice(source.indexOf('async function rebuildCloud()'),source.indexOf('// ------------------------------------------------------- wallpaper mode'));
class FakeBitmap{constructor(){this.closed=false;}close(){this.closed=true;}}
const make=({wallpaper=true,visible=false}={})=>{
  const timers=new Map();let timerId=0,fetches=0,crossfades=0,pendingBuild=null;const built=[],backdrops=[];
  const config={depthMode:'flat',occludedBackground:false,aiFillThickness:false,pointCount:1000,gapFill:0};
  const context=vm.createContext({currentImage:new FakeBitmap(),currentImageUrl:'app://abs/wallpaper.jpg',isWallpaperWindow:wallpaper,
    rebuildToken:0,activeDepthAbort:null,activeReconstructionAbort:null,awaitingRelay:false,displayedImage:null,displayedKey:null,
    gameMode:false,previewVisible:visible,cloudDeferred:false,ImageBitmap:FakeBitmap,
    setTimeout:fn=>{timers.set(++timerId,fn);return timerId;},clearTimeout:id=>timers.delete(id),
    applyImageOffset(){},get:key=>config[key],getAll:()=>config,depthModelUrl:()=>null,depthTuningKey:()=>'1.00:1.00',previewShowsCloud:()=>visible,
    ui:{setReconstructionStatus(){},setObjectMaskStatus(){}},bridge:{sendDepthGrid(){}},
    fetchBitmap:async()=>{fetches++;return new FakeBitmap();},
    buildCloud:async image=>{assert.equal(image.closed,false,'cloud sampling needs a live image');built.push(image);if(pendingBuild)await pendingBuild;return {};},
    scene:{points:null,beginCrossfade(){crossfades++;},setCloud(){},setBackdrop(_image,_mode,options){backdrops.push(options);},applySettings(){},releaseCloud(){}},
  });
  vm.runInContext(rebuild,context);
  const fire=()=>{const due=[...timers.values()];timers.clear();for(const fn of due)fn();};
  return {context,fire,timers,built,backdrops,fetches:()=>fetches,crossfades:()=>crossfades,hold:()=>{let done;pendingBuild=new Promise(r=>done=r);return ()=>{pendingBuild=null;done();};}};
};

// Wallpaper window: released after the rebuild, decoded again for the next.
const wall=make();const original=wall.context.currentImage;
await wall.context.rebuildCloud();
assert.equal(wall.built[0],original);assert.equal(wall.crossfades(),1,'a new wallpaper crossfades in');
assert.equal(wall.backdrops[0].key,'app://abs/wallpaper.jpg');assert.equal(typeof wall.backdrops[0].load,'function','backdrop can decode the file again');
assert.equal(wall.timers.size,1,'release is scheduled after the rebuild');
wall.fire();
assert.equal(wall.context.currentImage,null,'decoded image is released');assert.ok(original.closed);
await wall.context.rebuildCloud();
assert.equal(wall.fetches(),1,'the next rebuild decodes the file again');
assert.notEqual(wall.built[1],original);assert.equal(wall.crossfades(),1,'the same wallpaper does not crossfade after decoding again');
assert.equal(wall.backdrops[1].key,wall.backdrops[0].key,'the same backdrop key keeps the uploaded texture');
// A rebuild still running keeps the image.
const release=wall.hold();const running=wall.context.rebuildCloud();
await new Promise(r=>setImmediate(r));
wall.fire();assert.ok(wall.context.currentImage && !wall.context.currentImage.closed,'no release during a rebuild');
release();await running;assert.equal(wall.timers.size,1);

// A visible settings window keeps its image for immediate tuning.
const preview=make({wallpaper:false,visible:true});
await preview.context.rebuildCloud();
assert.equal(preview.timers.size,0);assert.ok(preview.context.currentImage);
// Hidden, it releases like the wallpaper window.
const hidden=make({wallpaper:false,visible:false});
await hidden.context.rebuildCloud();hidden.fire();assert.equal(hidden.context.currentImage,null);
// Images without a reloadable file are kept.
const dropped=make();dropped.context.currentImageUrl='blob:dropped';
await dropped.context.rebuildCloud();assert.equal(dropped.timers.size,0);
const procedural=make();procedural.context.currentImage={width:1,height:1,closed:false};procedural.context.currentImageUrl=null;
await procedural.context.rebuildCloud();assert.equal(procedural.timers.size,0);
console.log('PASS: wallpaper images are released between rebuilds, decoded again on demand without a crossfade or new backdrop, kept while rebuilding or shown in settings.');
