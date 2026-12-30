// Skip point-cloud rows cropped above and below the screen. A wallpaper taller
// than the display is cover-fitted, so much of its cloud never reaches the
// screen, yet every submitted point still costs vertex and sprite-expansion
// work. The sampler emits each buffer top to bottom, so the rows that could be
// visible are one contiguous range: only that range is drawn. The limits are
// conservative (the farthest any setting and the loudest band could move a
// point), so nothing that would touch a pixel is ever skipped.

const CHUNK=512;
const MARGIN=1e-3;   // world units: float32 shader maths versus these doubles
const EDGE_PAD=.05;  // slack for rows at the very edge of the image frame
const MAX_POINT=24;  // gl_PointSize upper clamp in the vertex shader

/** Resting vertical extent of every CHUNK consecutive items of one buffer.
 *  An item is a point, or with `indices` a triangle of points. */
export class RowRange {
  constructor(positions,indices=null,count=indices ? indices.length/3:positions.length/3) {
    this.count=count;
    const chunks=Math.ceil(count/CHUNK),stride=indices ? 3:1;
    this.low=new Float32Array(chunks);this.high=new Float32Array(chunks);
    for(let c=0;c<chunks;c++){
      let low=Infinity,high=-Infinity;
      for(let i=c*CHUNK*stride,end=Math.min(count,(c+1)*CHUNK)*stride;i<end;i++){
        const y=positions[(indices ? indices[i]:i)*3+1];
        if(y<low)low=y;
        if(y>high)high=y;
      }
      this.low[c]=low;this.high[c]=high;
    }
  }
  /** Smallest contiguous [start,count] holding every item touching the rows. */
  select(rows) {
    if(!rows)return [0,this.count];
    let first=0,last=this.low.length-1;
    const outside=c=>this.high[c]<rows[0] || this.low[c]>rows[1];
    while(first<=last && outside(first))first++;
    while(last>=first && outside(last))last--;
    if(first>last)return [0,0];
    const start=first*CHUNK;
    return [start,Math.min(this.count,(last+1)*CHUNK)-start];
  }
}

/** Resting rows [minY,maxY] that could reach the screen this frame, or null
 *  when no safe limit is known. `levels` holds band levels in every 4th byte;
 *  camera matrices must be the ones the frame is drawn with. */
export function visibleRows(camera,u,levels,heightPx) {
  const v=name=>u[name]?.value ?? 0;
  const aspect=v('uAspect'),shape=v('uDepthShape'),scale=v('uDepthScale');
  // Outside this range the depth curve is not monotonic; draw everything.
  if(!(Math.abs(shape)<=1) || !(scale>=0) || !(heightPx>0))return null;
  let peak=0;
  for(let i=0;i<levels.length;i+=4)if(levels[i]>peak)peak=levels[i];
  peak/=255;
  const layers=u.uLayers.value,extra=u.uExtraLayers.value;
  const intensity=v('uIntensity')*v('uDyn'),drive=peak*Math.abs(intensity);
  const layerDrive=peak*Math.min(Math.abs(intensity),1.5),cursor=Math.abs(u.uCursor.value.z);

  // Farthest sideways movement, every layer at its extreme at once.
  const radius=Math.hypot(aspect/2+EDGE_PAD,.5+EDGE_PAD);
  const swirl=radius*Math.abs(extra.x)*layerDrive*.112;
  const breathe=radius*Math.abs(extra.y)*layerDrive*.2;
  let shift=drive*Math.abs(v('uXYMove'))*.006+swirl+breathe
    +extra.w*extra.w*peak*layerDrive*.045+Math.abs(v('uBandDrift'))*layerDrive*.05;
  shift+=cursor*.0108; // max of r*exp(-4r^2)*.05

  // Depth range: resting depth plus the largest push either way.
  const weights=[layers.x,layers.y,layers.z,layers.w,extra.z].map(Math.abs),total=weights.reduce((a,b)=>a+b,0);
  const style=total/Math.max(1,total)*.65,centred=v('uCentered');
  const push=drive*Math.abs(v('uZMove'))*.11;
  let far=Math.min(0,1-1.8*centred-style)*push,near=(Math.max(1,1+.2*centred)+style)*push;
  if(v('uDepthShapeMotion')>.5){
    const reference=scale>0 ? scale:.33,t0=far/reference,t1=(scale+near)/reference;
    const curve=t=>t+shape*t*(t-1);
    far=t0*Math.max(.05,1-shape)*reference;
    near=(curve(Math.min(1,t1))+Math.max(0,t1-1)*(1+shape))*reference;
  }else near+=scale; // shaped depth runs from 0 to 1 for |shape| <= 1
  const exit=(1-v('uVis'))*v('uExitPush'),bend=v('uCurvature')*(2*(.5+EDGE_PAD)**2);
  far+=Math.min(0,exit)+Math.min(0,bend);
  near+=Math.max(0,exit)+Math.max(0,bend)+cursor*.1;

  // A point is off screen when |clip.y| exceeds clip.w by more than its own
  // radius. Both limits are planes, so over the box of possible x and depth
  // the loosest limit lies at a corner.
  const m=camera.matrixWorldInverse.elements,p=camera.projectionMatrix.elements;
  const row=(r,c)=>p[r]*m[c*4]+p[r+4]*m[c*4+1]+p[r+8]*m[c*4+2]+p[r+12]*m[c*4+3];
  const grow=1+MAX_POINT/heightPx,x=aspect/2+EDGE_PAD+shift;
  let low=Infinity,high=-Infinity;
  for(const side of [1,-1]){
    // side*clip.y <= grow*clip.w, written as a*x+b*y+c*z+d >= 0
    const [a,b,c,d]=[0,1,2,3].map(k=>grow*row(3,k)-side*row(1,k));
    if(!(b*side<0))return null; // camera not facing the image upright
    const best=Math.abs(a)*x+Math.max(c*far,c*near)+d;
    if(side>0)high=best/-b;else low=-best/b;
  }
  low-=shift+MARGIN;high+=shift+MARGIN;
  return Number.isFinite(low) && Number.isFinite(high) ? [low,high]:null;
}
