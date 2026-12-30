// Skipped rows must never contain a point that would touch the screen: random
// settings, cameras, loudness and phases, checked against the CPU copy of the
// vertex shader's motion.
import assert from 'node:assert/strict';
import * as THREE from '../src/vendor/three.module.js';
import {animatedSample} from '../src/js/framing-motion.js';
import {RowRange,visibleRows} from '../src/js/visible-rows.js';

let state=12345;
const rand=()=>{state^=state<<13;state^=state>>>17;state^=state<<5;return (state>>>0)/4294967296;};
const pick=(lo,hi)=>lo+(hi-lo)*rand(),maybe=(lo,hi)=>rand()<.4 ? 0:pick(lo,hi);
const value=v=>({value:v}),out=new Float64Array(3),p=new THREE.Vector4();
let culled=0,tested=0,tightest=Infinity,nulls=0;

for(let round=0;round<1500;round++){
  const bands=8,data=new Uint8Array(bands*4),loud=rand();
  for(let b=0;b<bands;b++)data[b*4]=Math.floor(rand()*loud*256);
  const aspect=pick(.5,2.4),screen=pick(.5,3.6),height=pick(300,2200),spread=rand()<.5;
  const u={
    uAspect:value(aspect),uBandMap:value(Math.floor(rand()*4)),uBandCount:value(bands),uBandDistribution:value(pick(.5,2)),uInvert:value(rand()<.5 ? 1:0),
    uLayers:value(new THREE.Vector4(maybe(0,1),maybe(0,1),maybe(0,1),maybe(0,1))),
    uExtraLayers:value(new THREE.Vector4(maybe(0,1),maybe(0,1),maybe(0,1),maybe(0,1))),
    uBandDrift:value(maybe(0,1)),uWaveTime:value(pick(0,500)),uXYTime:value(pick(0,500)),
    uIntensity:value(pick(0,2.5)),uDyn:value(pick(0,1.6)),uZMove:value(pick(0,2)),uXYMove:value(pick(0,2)),
    uCentered:value(rand()<.5 ? 1:0),uEqualDepthMovement:value(rand()<.5 ? 1:0),
    uDepthScale:value(maybe(0,1)),uDepthShape:value(pick(-1,1)),uDepthShapeMotion:value(rand()<.5 ? 1:0),
    uCurvature:value(maybe(-.65,.65)),uCursor:value(new THREE.Vector3(pick(-1,1),pick(-1,1),maybe(0,1))),
    uVis:value(1),uExitPush:value(0),
  };
  const camera=new THREE.PerspectiveCamera(pick(25,60),screen,.05,40);
  const halfH=Math.min(.5,aspect/2/screen); // cover fit
  camera.position.set(pick(-.15,.15),pick(-.15,.15),halfH/Math.tan(THREE.MathUtils.degToRad(camera.fov/2)));
  camera.lookAt(0,0,.1);camera.zoom=pick(.95,1.3);camera.updateProjectionMatrix();
  camera.projectionMatrix.elements[8]=maybe(-.2,.2);camera.projectionMatrix.elements[9]=maybe(-.2,.2);
  camera.updateMatrixWorld();
  const rows=visibleRows(camera,u,data,height);
  if(!rows){nulls++;continue;}
  for(let i=0;i<400;i++){
    const x=(spread ? Math.sign(rand()-.5)*.5:rand()-.5)*aspect,y=rand()-.5,near=rand()<.3 ? Math.round(rand()):rand();
    tested++;
    animatedSample(x,y,near,rand(),u,data,out,0);
    p.set(out[0],out[1],out[2],1).applyMatrix4(camera.matrixWorldInverse).applyMatrix4(camera.projectionMatrix);
    const touches=p.w>0 && Math.abs(p.y)<=p.w*(1+24/height);
    const skipped=y<rows[0] || y>rows[1];
    if(skipped)culled++;
    assert.ok(!(skipped && touches),`round ${round}: skipped a visible point at y=${y}, rows ${rows}`);
    if(touches)tightest=Math.min(tightest,y-rows[0],rows[1]-y);
  }
}
assert.ok(culled>tested*.05,`cropped rows are actually skipped (${culled} of ${tested})`);
assert.ok(nulls<20,`limits are normally known (${nulls} unknown)`);

// Ranges: contiguous, complete, and whole when no limit is known.
const count=5000,positions=new Float32Array(count*3);
for(let i=0;i<count;i++)positions[i*3+1]=.5-i/count+(rand()-.5)*.01;
const range=new RowRange(positions);
for(const rows of [[-.2,.2],[.45,.6],[-1,1],[.7,.9]]){
  const [start,n]=range.select(rows);
  for(let i=0;i<count;i++)if(positions[i*3+1]>=rows[0] && positions[i*3+1]<=rows[1])assert.ok(i>=start && i<start+n,'every matching item is inside the range');
}
assert.deepEqual(range.select([.7,.9]),[0,0]);
assert.deepEqual(range.select(null),[0,count]);
assert.ok(range.select([-.1,.1])[1]<count*.45,'unrelated rows are left out');
// A triangle counts everywhere between its corners.
const tri=new RowRange(new Float32Array([0,.4,0, 1,.1,0, 0,-.4,0]),new Uint32Array([0,1,2]));
for(const rows of [[.35,.5],[-.5,-.35],[-.05,.05]])assert.deepEqual(tri.select(rows),[0,1]);
assert.deepEqual(new RowRange(new Float32Array(0)).select([0,1]),[0,0]);
console.log(`PASS: ${tested} random points, ${(culled/tested*100).toFixed(0)}% skipped, none of them visible (closest margin ${tightest.toFixed(4)}).`);
