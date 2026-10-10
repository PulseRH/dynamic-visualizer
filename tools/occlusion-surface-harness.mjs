import assert from 'node:assert/strict';
import {prepareOcclusion,occlusionPointLimit} from '../src/js/occlusion.js';
import {estimateFillThickness} from '../src/js/fill-thickness.js';
import {sampleImageToCloud} from '../src/js/sampler.js';
let pixels;
globalThis.OffscreenCanvas=class {getContext(){return {drawImage(){},getImageData(){return {data:pixels};}};}};
const image={width:400,height:240};pixels=new Uint8ClampedArray(image.width*image.height*4).fill(255);
const prepare=depth=>{const r=prepareOcclusion(depth,2.5);r.rgb=new Uint8Array(depth.w*depth.h*3).fill(100);delete r.mask;return Object.assign(r,estimateFillThickness(depth,r));};

// A foreground square on a background plane.
const square={w:100,h:60,data:new Float32Array(6000).fill(.3)};
for(let y=20;y<40;y++)for(let x=40;x<60;x++)square.data[y*100+x]=.8;
const reconstruction=prepare(square);
const cloud=sampleImageToCloud(image,square,12000,1,{bands:8,reconstruction});
const z=i=>cloud.positions[i*3+2];
assert.ok(cloud.occlusionFaces?.length>0,'Surface occlusion needs faces');
let spanning=0;
for(let t=0;t<cloud.occlusionFaces.length;t+=3){
  const zs=[0,1,2].map(k=>z(cloud.occlusionFaces[t+k]));
  if(Math.max(...zs)-Math.min(...zs)>.06)spanning++;
}
assert.equal(spanning,0,'faces never connect across an object outline');
// Nearly every grid cell is covered on both sides of the outline.
const cells=cloud.baseCount;
assert.ok(cloud.occlusionFaces.length/3>cells*1.7,'faces cover the surfaces themselves');
const walls=cloud.occlusionWalls;
assert.ok(walls?.t.length>0,'every outline pair gets an occluder');
for(let v=0;v<walls.t.length;v++){
  const startFront=walls.starts[v*4+2]>=walls.ends[v*4+2];
  assert.equal(walls.foreground[v*4+3],startFront ? 1:-1,'wall owner is the nearer point');
}
// With the default 0.06 depth limit the 0.5 step has no fill rows: lips only.
assert.ok(walls.lip.every(v=>v===1||v===2),'outline pairs without fill rows are lips');
assert.ok(walls.lip.some(v=>v===1),'the square outline has lips');
// Allowing fill across a 0.25 step (within the 0.3 cap) turns emitted
// rows into thickness walls.
const lower={w:100,h:60,data:square.data.map(v=>v>.5 ? .55:v)};
const filled=sampleImageToCloud(image,lower,12000,1,{bands:8,reconstruction:prepare(lower),gapFillDepthLimit:.3});
assert.ok(filled.occlusionWalls.lip.some(v=>v===0),'emitted outline rows become walls');
for(let v=0;v<filled.occlusionWalls.t.length;v++){
  const kind=filled.occlusionWalls.lip[v];
  if(kind===0)assert.ok(filled.occlusionWalls.thickness[v*3+1]>0,'outline walls keep a sidewall weight');
  if(kind===2)assert.equal(filled.occlusionWalls.thickness[v*3+1],0,'band seam walls are full, not thickness-limited');
}

// A gradual ramp crosses every band but has no outline. Faces stay within
// a band (bands move apart); seams get walls shown only with their fill.
const ramp={w:100,h:60,data:Float32Array.from({length:6000},(_,i)=>.2+.6*(i%100)/99)};
const smooth=sampleImageToCloud(image,ramp,12000,1,{bands:8,reconstruction:prepare(ramp)});
const quads=smooth.baseCount;
assert.ok(smooth.occlusionFaces.length/3>quads*1.8,'each band surface stays connected');
const zs=i=>smooth.positions[i*3+2],bandOf=v=>Math.floor(v*8);
for(let t=0;t<smooth.occlusionFaces.length;t+=3){
  const b=[0,1,2].map(k=>bandOf(zs(smooth.occlusionFaces[t+k])));
  assert.ok(b[0]===b[1]&&b[1]===b[2],'no face stretches across a band seam');
}
assert.ok(smooth.occlusionWalls?.lip.length>0&&smooth.occlusionWalls.lip.every(v=>v===2),'a smooth surface has only band seam walls');

// Faces exist with Gap fill off, and only when a hidden background exists.
assert.ok(sampleImageToCloud(image,square,12000,0,{bands:8,reconstruction}).occlusionFaces.length>0,'Gap fill off keeps faces');
assert.equal(sampleImageToCloud(image,square,12000,1,{bands:8}).occlusionFaces,null,'no hidden background, no occlusion surface');
// Existing geometry is unchanged by the occlusion surface.
const plain=sampleImageToCloud(image,square,12000,1,{bands:8});
for(const key of ['positions','colors','rands','fillStarts','fillEnds','fillFractions'])assert.deepEqual(cloud[key],sampleImageToCloud(image,square,12000,1,{bands:8,reconstruction})[key]);
assert.deepEqual(plain.positions,cloud.positions);
assert.equal(occlusionPointLimit(500000),400000,'Revealed points allow up to 400k');
assert.equal(occlusionPointLimit(350000),350000);
console.log('PASS: faces break only at outlines, ramps stay connected, every outline gets a wall or lip owned by its near side, faces survive Gap fill off, geometry unchanged.');
