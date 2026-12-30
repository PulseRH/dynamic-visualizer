import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {depthTuningKey} from '../src/js/depth-refine.js';
const source=await readFile(new URL('../src/js/app.js',import.meta.url),'utf8');
const rebuild=source.slice(source.indexOf('async function rebuildCloud()'),source.indexOf('// ------------------------------------------------------- wallpaper mode'));
const reconstruction={rgb:new Uint8Array([10,20,30]),count:1};
const make=(ready,result)=>{
 let requested=0,cloudOptions;
 const config={depthMode:'onnx',occludedBackground:true,pointCount:100000,gapFill:0,reconstructionPointLimit:120000,reconstructionWidth:2.5};
 const context=vm.createContext({currentImage:{},currentImageUrl:'test-wallpaper',isWallpaperWindow:true,
  relayedDepth:{key:'test-wallpaper',mode:'onnx',tuningKey:'1.00:1.00',data:new Float32Array([.1,.9]),w:2,h:1,reconstructionReady:ready,reconstruction:result},
  rebuildToken:0,activeDepthAbort:null,activeReconstructionAbort:null,awaitingRelay:false,displayedImage:null,displayedKey:null,
  gameMode:false,previewVisible:false,ImageBitmap:class{},setTimeout,clearTimeout,
  get:key=>config[key],getAll:()=>config,depthModelUrl:()=>null,depthTuningKey,
  estimateDepth:()=>{throw Error('Wallpaper must reuse the preview depth');},
  reconstructBackground:()=>{throw Error('Wallpaper must never load an AI runtime');},
  bridge:{requestDepthGrid:()=>requested++},
  buildCloud:async(_image,_depth,_count,_fill,options)=>{cloudOptions=options;return {count:100};},
  scene:{points:null,beginCrossfade(){},setCloud(){},setBackdrop(){},applySettings(){}},applyImageOffset(){},
 });
 vm.runInContext(rebuild,context);
 return {run:()=>context.rebuildCloud(),requested:()=>requested,options:()=>cloudOptions,context};
};
const completed=make(true,reconstruction);await completed.run();assert.equal(completed.options().reconstruction,reconstruction);
assert.equal(completed.options().reconstructionPointLimit,120000);assert.equal(completed.options().reconstructionWidth,2.5);
const failed=make(true,null);await failed.run();assert.equal(failed.options().reconstruction,null,'failed inference must allow the normal cloud to appear');
const pending=make(false,null);await pending.run();assert.equal(pending.requested(),1);assert.equal(pending.options(),undefined);assert.equal(pending.context.awaitingRelay,true);
pending.context.relayedDepth.reconstructionReady=true;pending.context.relayedDepth.reconstruction=reconstruction;await pending.run();assert.equal(pending.options().reconstruction,reconstruction);
const stale=make(true,reconstruction);stale.context.scene.points={};stale.context.relayedDepth.tuningKey='0.00:2.00';
await stale.run();assert.equal(stale.requested(),1);assert.equal(stale.options(),undefined,'wallpaper must retain its old cloud until matching tuned depth arrives');
stale.context.relayedDepth.tuningKey='1.00:1.00';await stale.run();assert.equal(stale.options().reconstruction,reconstruction);
console.log('PASS: wallpaper reuses the preview asset, requests pending assets, accepts late completion and tolerates failed AI without loading a model.');
