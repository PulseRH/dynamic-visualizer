// Converts an image (+ optional nearness grid) into a packed point cloud:
// jittered grid sampling so coverage is even, colors in linear space,
// z = nearness (0..1; the shader scales it and the audio drives displacement).

import {cleanDepthEdges,crossesCleanDepthEdge} from './depth-edges.js';
import {buildSurfaceMotion} from './surface-motion.js';
import {sampleOcclusion} from './occlusion.js';
import {depthHistogram,depthBandLookup,DEPTH_BINS} from './depth-bands.js';

export function sampleImageToCloud(bitmap, depth, count, gapFill=0, mapping={}) {
  const cleaned=mapping.cleanDepthEdges && depth ? cleanDepthEdges(depth,mapping.reconstruction,mapping.objectMasks):null;
  if(cleaned)depth=cleaned.depth;
  const W = bitmap.width, H = bitmap.height;
  const canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(W, H) : document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0);
  const px = ctx.getImageData(0, 0, W, H).data;

  const aspect = W / H;
  // Snap world positions back to the exact image pixel the base sampling
  // used. Recomputing x/aspect+.5 drifts by a rounding error, and where a
  // pixel sits exactly on a depth-cell boundary (1 in 15 for a 3840 image
  // over a 512 grid) the lookup flipped to the neighbouring cell: across a
  // sharp cleaned edge that rejected the seam and left a small gap unfilled.
  const pixelU=x=>Math.min(W-1,Math.max(0,Math.round((x/aspect+.5)*W)))/W;
  const pixelV=y=>Math.min(H-1,Math.max(0,Math.round((.5-y)*H)))/H;
  const depthCellAt=(x,y)=>Math.min(depth.h-1,Math.max(0,Math.floor(pixelV(y)*depth.h)))*depth.w+Math.min(depth.w-1,Math.max(0,Math.floor(pixelU(x)*depth.w)));
  const cell = Math.sqrt((W * H) / count);
  const cols = Math.max(1, Math.floor(W / cell));
  const rows = Math.max(1, Math.floor(H / cell));
  const n = cols * rows;
  const fill=Math.max(0,Math.min(1,Number.isFinite(gapFill) ? gapFill:0));
  const depthLimit=Math.max(.01,Math.min(.3,mapping.gapFillDepthLimit ?? .06));
  const pointLimit=Math.max(0,Math.min(600000,Number.isFinite(mapping.gapFillPointLimit) ? Math.round(mapping.gapFillPointLimit):180000));
  const extraCapacity=Math.floor(Math.min(n*1.5,pointLimit)*fill);
  const capacity=n+extraCapacity;
  // The grid also defines the Surface occlusion mesh, so keep it whenever a
  // hidden background exists, even with Gap fill off.
  const grid=extraCapacity || mapping.reconstruction ? new Int32Array(n).fill(-1):null;

  const positions = new Float32Array(capacity * 3);
  const colors = new Float32Array(capacity * 3);
  const rands = new Float32Array(capacity);
  const fillStarts=extraCapacity ? new Float32Array(extraCapacity*4):null;
  const fillEnds=extraCapacity ? new Float32Array(extraCapacity*4):null;
  const fillFractions=extraCapacity ? new Float32Array(extraCapacity):null;
  // Local world thickness and outline influence, prepared with reconstruction.
  // Bias changes live without another model, rebuild or draw pass.
  const reconstruction=mapping.reconstruction;
  const fillThickness=extraCapacity && (reconstruction?.thickness || cleaned?.edgePixels) ? new Float32Array(extraCapacity*3):null;
  // RGB and endpoint ownership for foreground sidewalls. Kept separate from
  // midpoint colours so ordinary interior seams preserve their image samples.
  const fillForeground=fillThickness ? new Float32Array(extraCapacity*4):null;
  // Bind reconstructed side occlusion to a real, emitted wall row, including
  // its endpoint depths/random phases. This lookup is worker-only.
  // Legacy per-edge occlusion data only when that method is selected.
  const legacyOcclusion=mapping.occlusionMethod==='legacy';
  const sideWalls=legacyOcclusion && reconstruction && fillThickness ? {
    front:new Float32Array(reconstruction.w*reconstruction.h*4),
    rear:new Float32Array(reconstruction.w*reconstruction.h*4),
    thickness:new Float32Array(reconstruction.w*reconstruction.h*3),
    score:new Float32Array(reconstruction.w*reconstruction.h).fill(Infinity),
  }:null;
  const sideMask=sideWalls ? {starts:[],ends:[],t:[],thickness:[],foreground:[],indices:[]}:null;
  const histogram=depthHistogram(depth);
  const lookup=mapping.smartDepthBands ? depthBandLookup(histogram,mapping.bands||64,mapping.bandDistribution||0):null;
  const bandOfNear=near=>{
    if(lookup){const band=lookup[Math.max(0,Math.min(DEPTH_BINS-1,Math.floor(near*DEPTH_BINS)))];return mapping.invertBands ? (mapping.bands||64)-1-band:band;}
    let t=Math.max(0,near)**(4**(mapping.bandDistribution || 0));if(mapping.invertBands)t=1-t;
    return Math.max(0,Math.min((mapping.bands || 64)-1,Math.floor(t*(mapping.bands || 64))));
  };
  const bandAt=i=>{
    const x=positions[i*3]/aspect+.5,y=positions[i*3+1]+.5,near=positions[i*3+2];
    const mode=mapping.bandMap || 'depth';
    if(mode==='depth'&&lookup){const band=lookup[Math.max(0,Math.min(DEPTH_BINS-1,Math.floor(near*DEPTH_BINS)))];return mapping.invertBands ? (mapping.bands||64)-1-band:band;}
    let t=mode==='depth' ? near**(4**(mapping.bandDistribution || 0)):mode==='radial' ? Math.min(1,Math.hypot(x-.5,y-.5)*1.25):mode==='vertical' ? 1-y:x;
    if(mapping.invertBands)t=1-t;
    return Math.max(0,Math.min((mapping.bands || 64)-1,Math.floor(t*(mapping.bands || 64))));
  };

  let used = 0;
  let rngState = 0x12345678;
  const rand = () => {
    // xorshift for deterministic jitter
    rngState ^= rngState << 13; rngState ^= rngState >>> 17; rngState ^= rngState << 5;
    return ((rngState >>> 0) / 4294967296);
  };

  for (let ry = 0; ry < rows; ry++) {
    for (let rx = 0; rx < cols; rx++) {
      const sx = Math.min(W - 1, ((rx + rand()) * cell) | 0);
      const sy = Math.min(H - 1, ((ry + rand()) * cell) | 0);
      const i = (sy * W + sx) * 4;
      const a = px[i + 3];
      if (a < 24) continue;

      const x = (sx / W - 0.5) * aspect;
      const y = 0.5 - sy / H;
      const near = depth ? sampleGrid(depth, sx / W, sy / H) : 0.5;

      const p = used * 3;
      positions[p] = x;
      positions[p + 1] = y;
      positions[p + 2] = near;
      // keep display-space colors: our ShaderMaterials write raw to the
      // framebuffer (no output encoding), so linear conversion would darken
      colors[p] = px[i] / 255;
      colors[p + 1] = px[i + 1] / 255;
      colors[p + 2] = px[i + 2] / 255;
      rands[used] = rand();
      if(grid) grid[ry*cols+rx]=used;
      used++;
    }
  }
  const baseCount=used;
  // Keep surfaces together moves a confident surface by its anchor band, not
  // each point's own band. Gap fill and occlusion faces must split where the
  // motion differs, or same-band neighbours drift apart with nothing bridging
  // them (a dark crack along the edge of a cohesive surface).
  const surfaceMotion=mapping.surfaceCohesion===0 ? null:buildSurfaceMotion(depth,mapping.objectMasks);
  const cohesive=!!surfaceMotion && (mapping.bandMap || 'depth')==='depth' && mapping.surfaceCohesion>0;
  // Effective band: own band blended toward the surface's anchor band by the
  // cohesion weight, as the shader blends their amplitudes. Neighbours move
  // together only when it matches: a fully cohesive surface sharing one
  // anchor, or the same own band. Partial weights still separate (a loud
  // band can move far even at a fraction of a band), so they stay split.
  const motionBand=new Float32Array(baseCount);
  for(let i=0;i<baseCount;i++){
    const own=bandAt(i);motionBand[i]=own;
    if(!cohesive)continue;
    const cell=depthCellAt(positions[i*3],positions[i*3+1])*4,near=positions[i*3+2];
    const weight=Math.abs(near-surfaceMotion.data[cell+2])<=.025 ? surfaceMotion.data[cell+1]*Math.min(1,mapping.surfaceCohesion):0;
    if(weight>0)motionBand[i]=own+weight*(bandOfNear(surfaceMotion.data[cell])-own);
  }
  const sameMotion=(a,b)=>Math.abs(motionBand[a]-motionBand[b])<.15;
  // First fill row per neighbour pair, so occluder walls match visible walls.
  const emittedRow=grid ? new Int32Array(n*4).fill(-1):null;
  // How many band seams exist versus how many the point budget fills.
  let seamCount=0,seamsFilled=0,seamBudget=0;const rejected={frame:0,cleanEdge:0,transparent:0,depth:0,emptyRow:0};
  if(grid && extraCapacity && baseCount>1){
    // Rank neighbour gaps with a small histogram, rather than sorting hundreds
    // of thousands of JS objects. Temporary arrays live only in the worker.
    const keys=new Int32Array(n*4), scores=new Uint8Array(n*4), histogram=new Uint32Array(256);
    const neighbours=[1,cols,cols+1,cols-1];
    const spacing2=(cell/H)**2;
    let candidates=0;
    for(let slot=0;slot<n;slot++){
      const a=grid[slot];if(a<0)continue;
      for(let axis=0;axis<4;axis++){
        if((axis!==0 && slot+cols>=n) || ((axis===0||axis===2) && slot%cols===cols-1) || (axis===3 && slot%cols===0))continue;
        const b=grid[slot+neighbours[axis]];if(b<0)continue;
        const ai=a*3,bi=b*3;
        const cleanSide=cleaned && crossesCleanDepthEdge(cleaned,depthCellAt(positions[ai],positions[ai+1]),depthCellAt(positions[bi],positions[bi+1]));
        // Cleaning replaces a ramp with a full depth jump. Only these known
        // silhouettes may cross the ordinary depth limit to form a sidewall.
        if(!cleanSide && Math.abs(positions[ai+2]-positions[bi+2])>depthLimit)continue;
        const x=(positions[ai]+positions[bi])*.5, y=(positions[ai+1]+positions[bi+1])*.5;
        const u=x/aspect+.5,v=.5-y;
        const midNear=depth ? sampleGrid(depth,u,v):.5;
        if(!cleanSide && (Math.abs(midNear-positions[ai+2])>depthLimit || Math.abs(midNear-positions[bi+2])>depthLimit))continue;
        const sx=Math.min(W-1,Math.max(0,Math.floor(u*W))),sy=Math.min(H-1,Math.max(0,Math.floor(v*H)));
        if(px[(sy*W+sx)*4+3]<24)continue;
        const distance2=(positions[ai]-positions[bi])**2+(positions[ai+1]-positions[bi+1])**2;
        const ratio=distance2/(spacing2*(axis>=2 ? 2:1));
        // A seam is where neighbours move apart: their (cohesion-blended)
        // bands differ. Without Keep surfaces together that is simply the band.
        const seam=cleanSide || !sameMotion(a,b);
        if(seam)seamCount++;
        if(!seam && ratio<=1)continue;
        // Only open gaps fades fill in as neighbours separate; same-band
        // neighbours never do, so their density fill could never be seen.
        if(!seam && mapping.gapFillOnlyOpen)continue;
        // Band seams take precedence over density gaps. Unlike ordinary
        // particles, the generated points will interpolate both endpoints.
        // Seams whose sides move apart most come first when the budget is short.
        const score=seam ? 192+Math.min(63,Math.floor(Math.abs(motionBand[a]-motionBand[b])*6+ratio*6)):Math.min(127,Math.floor((ratio-1)*32));
        keys[candidates]=slot*4+axis;scores[candidates]=score;histogram[score]++;candidates++;
      }
    }
    const pointBudget=Math.floor(Math.min(baseCount*1.5,pointLimit)*fill);
    // More fill increases both the number of bridges and their density.
    // Ordinary point sizes are retained even when animated bands pull apart.
    const samplesPerEdge=Math.max(3,Math.min(24,Math.round(mapping.gapFillDensity ?? 12)));
    const fillRows=Math.max(1,Math.min(7,Math.round(mapping.gapFillRows ?? 3)));
    const spread=Math.max(.2,Math.min(2,mapping.gapFillSpread ?? .8));
    // Reveal central points first, then fill the widest remaining intervals.
    // This progressive order spreads even a small active count across a row.
    const sampleOrder=[],selected=[0,samplesPerEdge+1];
    while(sampleOrder.length<samplesPerEdge){
      let best=0,bestDistance=-1;
      for(let i=1;i<=samplesPerEdge;i++){
        const distance=Math.min(...selected.map(j=>Math.abs(i-j)));
        if(distance>bestDistance){best=i;bestDistance=distance;}
      }
      sampleOrder.push(best);selected.push(best);
    }
    const budget=Math.min(candidates,Math.floor(pointBudget/(samplesPerEdge*fillRows)));
    seamBudget=Math.floor(pointBudget/(samplesPerEdge*fillRows));
    let threshold=255,above=0;
    while(threshold>0 && above+histogram[threshold]<budget){above+=histogram[threshold];threshold--;}
    const ties=budget-above;
    let tieSeen=0,tieSelected=0;
    const validEndpoint=(x,y,near)=>{
      if(x/aspect+.5<0||x/aspect+.5>=1||.5-y<0||.5-y>=1){rejected.frame++;return false;}
      const u=pixelU(x),v=pixelV(y);
      if(cleaned?.edgePixels?.[depthCellAt(x,y)] && Math.abs(sampleGrid(depth,u,v)-near)>.04){rejected.cleanEdge++;return false;}
      if(px[(Math.floor(v*H)*W+Math.floor(u*W))*4+3]<24){rejected.transparent++;return false;}
      if(depth&&Math.abs(sampleGrid(depth,u,v)-near)>depthLimit){rejected.depth++;return false;}
      return true;
    };
    let edges=0;
    for(let c=0;c<candidates && edges<budget;c++){
      if(scores[c]<threshold)continue;
      if(scores[c]===threshold){
        const target=Math.floor(++tieSeen*ties/histogram[threshold]);
        if(target===tieSelected)continue;
        tieSelected=target;
      }
      const slot=keys[c]>>2, axis=keys[c]&3;
      const ai=grid[slot]*3,bi=grid[slot+neighbours[axis]]*3;
      edges++;
      const dx=positions[bi]-positions[ai],dy=positions[bi+1]-positions[ai+1];
      const length=Math.hypot(dx,dy);
      if(length===0)continue;
      for(let row=0;row<fillRows;row++){
        // Spread neighbouring rows perpendicular to the bridge. Stagger the
        // samples so the fill reads as a surface rather than aligned strings.
        const offset=(fillRows===1 ? 0:row/(fillRows-1)-.5)*spread*cell/H;
        const ox=-dy/length*offset,oy=dx/length*offset;
        const ax=positions[ai]+ox,ay=positions[ai+1]+oy,bx=positions[bi]+ox,by=positions[bi+1]+oy;
        if(!validEndpoint(ax,ay,positions[ai+2])||!validEndpoint(bx,by,positions[bi+2]))continue;
        const cleanSide=cleaned && crossesCleanDepthEdge(cleaned,depthCellAt(ax,ay),depthCellAt(bx,by));
        // One estimate/owner for the whole row, sampled at its foreground
        // endpoint. Per-point estimates can alternate between full and cut
        // fill as a jittered row crosses the low-resolution edge field.
        const front=positions[ai+2]>=positions[bi+2] ? ai:bi;
        let thicknessIndex=0;
        if(reconstruction){
          const fu=(front===ai ? ax:bx)/aspect+.5,fv=.5-(front===ai ? ay:by);
          thicknessIndex=Math.max(0,Math.min(reconstruction.h-1,Math.floor(fv*reconstruction.h)))*reconstruction.w
            +Math.max(0,Math.min(reconstruction.w-1,Math.floor(fu*reconstruction.w)));
        }
        if(cleanSide && reconstruction){
          const owner=cleaned.edgeOwners[depthCellAt(front===ai ? ax:bx,front===ai ? ay:by)];
          if(owner>=0)thicknessIndex=owner;
        }
        const rowStart=used;
        for(let sample=1;sample<=samplesPerEdge;sample++){
          const t=(sampleOrder[sample-1]+(rand()-.5)*.6)/(samplesPerEdge+1);
          const x=ax*(1-t)+bx*t,y=ay*(1-t)+by*t,u=x/aspect+.5,v=.5-y;
          const sx=Math.min(W-1,Math.max(0,Math.floor(u*W))),sy=Math.min(H-1,Math.max(0,Math.floor(v*H))),i=(sy*W+sx)*4,p=used*3;
          const near=depth ? sampleGrid(depth,u,v):.5;
          if(px[i+3]<24 || (!cleanSide && (Math.abs(near-positions[ai+2])>depthLimit || Math.abs(near-positions[bi+2])>depthLimit)))continue;
          positions[p]=x;positions[p+1]=y;positions[p+2]=near;
          colors[p]=px[i]/255;colors[p+1]=px[i+1]/255;colors[p+2]=px[i+2]/255;
          const f=used-baseCount;
          fillStarts.set([ax,ay,positions[ai+2],rands[ai/3]],f*4);
          fillEnds.set([bx,by,positions[bi+2],rands[bi/3]],f*4);
          fillFractions[f]=t;rands[used]=(sample-1)/samplesPerEdge;used++;
          if(fillThickness){
            // Side fraction, outline influence, size relative to the image's
            // typical object (live Size balance). No estimate keeps full sides.
            fillThickness[f*3]=reconstruction?.thickness?.[thicknessIndex] ?? 1;
            // A seam whose own endpoints barely differ in depth lies on one
            // continuous surface: fill it fully, whatever the outline field
            // says nearby. Noisy detailed depth otherwise turned surface
            // bumps into shortened sidewalls, leaving dark cracks.
            const seamStep=Math.abs(positions[ai+2]-positions[bi+2]),realStep=Math.min(1,Math.max(0,(seamStep-.02)/.03));
            fillThickness[f*3+1]=cleanSide ? 1:(reconstruction?.edgeWeight?.[thicknessIndex] ?? 0)*realStep*realStep*(3-2*realStep);
            fillThickness[f*3+2]=reconstruction?.sizeRatio?.[thicknessIndex] || 1;
            if(fillThickness[f*3+1]>0){
              fillForeground.set([colors[front],colors[front+1],colors[front+2],(front===ai ? 1:-1)*(cleanSide ? 2:1)],f*4);
            }
          }
        }
        if(used>rowStart && emittedRow[keys[c]]<0){emittedRow[keys[c]]=rowStart-baseCount;if(scores[c]>=192)seamsFilled++;}
        else if(used===rowStart)rejected.emptyRow++;
        if(sideWalls && used>rowStart){
          const f=rowStart-baseCount,owner=reconstruction.owner[thicknessIndex];
          if(fillThickness[f*3+1]>0 && Math.abs(positions[ai+2]-positions[bi+2])>.08){
            // A narrow quad covers the actual emitted row's surface. It
            // ends at the same live thickness fraction as the fill shader.
            const halfWidth=Math.max(.25,fillRows>1 ? spread/(fillRows-1):1)*cell/H*.5;
            const mx=-dy/length*halfWidth,my=dx/length*halfWidth,index=sideMask.t.length;
            for(const [offset,t] of [[-1,0],[-1,1],[1,0],[1,1]]){
              sideMask.starts.push(ax+mx*offset,ay+my*offset,positions[ai+2],rands[ai/3]);
              sideMask.ends.push(bx+mx*offset,by+my*offset,positions[bi+2],rands[bi/3]);
              sideMask.t.push(t);
              sideMask.thickness.push(...fillThickness.subarray(f*3,f*3+3));
              sideMask.foreground.push(...fillForeground.subarray(f*4,f*4+4));
            }
            sideMask.indices.push(index,index+1,index+2,index+2,index+1,index+3);
          }
          if(owner>=0 && fillThickness[f*3+1]>0){
            const start=front===ai ? fillStarts:fillEnds,end=front===ai ? fillEnds:fillStarts;
            const ex=((owner%reconstruction.w+.5)/reconstruction.w-.5)*aspect;
            const ey=.5-(Math.floor(owner/reconstruction.w)+.5)/reconstruction.h;
            const score=(start[f*4]-ex)**2+(start[f*4+1]-ey)**2;
            if(score<sideWalls.score[owner]){
              sideWalls.score[owner]=score;
              sideWalls.front.set(start.subarray(f*4,f*4+4),owner*4);
              sideWalls.rear.set(end.subarray(f*4,f*4+4),owner*4);
              sideWalls.thickness.set(fillThickness.subarray(f*3,f*3+3),owner*3);
            }
          }
        }
      }
    }
  }

  const surface=grid && mapping.reconstruction && baseCount>2 ? occlusionSurface():null;
  // The hidden grid is coarser than the point grid: drop hidden points whose
  // nearest visible point is background. They duplicate visible background
  // between the silhouette and that point, where no surface covers them.
  function onForegroundSide(hidden){
    if(!hidden?.rands.length||!grid)return hidden;
    const keep=new Uint8Array(hidden.rands.length);let kept=0;
    for(let j=0;j<keep.length;j++){
      const x=hidden.positions[j*3],y=hidden.positions[j*3+1],back=hidden.positions[j*3+2],front=hidden.occluders[j*4+2];
      const rx=Math.floor((x/aspect+.5)*W/cell),ry=Math.floor((.5-y)*H/cell);let nearest=-1,best=Infinity;
      for(let yy=Math.max(0,ry-1);yy<=Math.min(rows-1,ry+1);yy++)for(let xx=Math.max(0,rx-1);xx<=Math.min(cols-1,rx+1);xx++){
        const i=grid[yy*cols+xx];if(i<0)continue;
        const distance=(positions[i*3]-x)**2+(positions[i*3+1]-y)**2;if(distance<best){best=distance;nearest=i;}
      }
      if(nearest<0||positions[nearest*3+2]>=back+(front-back)*.5){keep[j]=1;kept++;}
    }
    if(kept===keep.length)return hidden;
    const result={};
    for(const [key,array] of Object.entries(hidden)){
      if(!ArrayBuffer.isView(array)){result[key]=array;continue;}
      const stride=array.length/keep.length,out=new array.constructor(kept*stride);let o=0;
      for(let j=0;j<keep.length;j++)if(keep[j]){out.set(array.subarray(j*stride,j*stride+stride),o*stride);o++;}
      result[key]=out;
    }
    return result;
  }
  function occlusionSurface(){
    // Surface occlusion: faces over the jittered grid within one audio band
    // (bands move apart, and a stretched face would be an invisible wall),
    // never across an object outline or a step too steep to fill. Every
    // outline pair gets a wall where a fill row exists (ending at the same
    // live thickness) or a flat lip out to the silhouette midway between
    // points; band seams with a fill row get a wall shown only with that fill.
    const reconstruction=mapping.reconstruction,z=i=>positions[i*3+2];
    const cellOf=i=>{
      const u=positions[i*3]/aspect+.5,v=.5-positions[i*3+1];
      return Math.max(0,Math.min(reconstruction.h-1,Math.floor(v*reconstruction.h)))*reconstruction.w
        +Math.max(0,Math.min(reconstruction.w-1,Math.floor(u*reconstruction.w)));
    };
    const outline=(a,b)=>{
      const step=Math.abs(z(a)-z(b));
      if(step>depthLimit)return true;
      if(cleaned&&crossesCleanDepthEdge(cleaned,depthCellAt(positions[a*3],positions[a*3+1]),depthCellAt(positions[b*3],positions[b*3+1])))return true;
      return step>=.02&&(reconstruction.edgeWeight?.[cellOf(z(a)>=z(b) ? a:b)]>0);
    };
    const connected=(a,b)=>a>=0&&b>=0&&sameMotion(a,b)&&!outline(a,b);
    const faces=new Uint32Array(n*6);let faceCount=0;
    for(let y=0;y<rows-1;y++)for(let x=0;x<cols-1;x++){
      const slot=y*cols+x,a=grid[slot],b=grid[slot+1],c=grid[slot+cols],d=grid[slot+cols+1];
      if(a<0||b<0||c<0||d<0)continue;
      // Split along the diagonal that follows the surface.
      const pairs=Math.abs(z(a)-z(d))<=Math.abs(z(b)-z(c)) ? [[a,b,d],[a,d,c]]:[[a,b,c],[b,d,c]];
      for(const [p,q,r] of pairs)if(connected(p,q)&&connected(q,r)&&connected(p,r)){faces[faceCount++]=p;faces[faceCount++]=q;faces[faceCount++]=r;}
    }
    const walls={starts:[],ends:[],t:[],thickness:[],foreground:[],lip:[],indices:[]};
    const halfWidth=cell/H*.5;
    const step=[1,cols,cols+1,cols-1];
    for(let slot=0;slot<n;slot++)for(let axis=0;axis<4;axis++){
      if((axis!==0&&slot+cols>=n)||((axis===0||axis===2)&&slot%cols===cols-1)||(axis===3&&slot%cols===0))continue;
      const a=grid[slot],b=grid[slot+step[axis]];
      if(a<0||b<0)continue;
      const row=emittedRow[slot*4+axis],edge=outline(a,b);
      // Kind: 0 outline wall, 1 outline lip, 2 band seam shown with its fill.
      const kind=edge ? (row>=0 ? 0:1):(!sameMotion(a,b)&&row>=0 ? 2:-1);
      if(kind<0)continue;
      const frontFirst=z(a)>=z(b),cellIndex=cellOf(frontFirst ? a:b);
      const shell=kind===2 ? [1,0,1]:row>=0&&fillThickness ? Array.from(fillThickness.subarray(row*3,row*3+3)):
        [reconstruction.thickness?.[cellIndex] ?? 1,1,reconstruction.sizeRatio?.[cellIndex] || 1];
      if(kind!==2)shell[1]=Math.max(shell[1],1e-3);
      const ax=positions[a*3],ay=positions[a*3+1],bx=positions[b*3],by=positions[b*3+1];
      const length=Math.hypot(bx-ax,by-ay)||1,mx=-(by-ay)/length*halfWidth,my=(bx-ax)/length*halfWidth,index=walls.t.length;
      for(const [offset,t] of [[-1,0],[-1,1],[1,0],[1,1]]){
        walls.starts.push(ax+mx*offset,ay+my*offset,z(a),rands[a]);
        walls.ends.push(bx+mx*offset,by+my*offset,z(b),rands[b]);
        walls.t.push(t);walls.thickness.push(...shell);
        walls.foreground.push(0,0,0,frontFirst ? 1:-1);walls.lip.push(kind);
      }
      walls.indices.push(index,index+1,index+2,index+2,index+1,index+3);
    }
    return {faces:faces.slice(0,faceCount),walls:walls.t.length ? Object.fromEntries(Object.entries(walls).map(([key,value])=>[key,key==='indices' ? new Uint32Array(value):new Float32Array(value)])):null};
  }

  return {
    gapFillStats:{seams:seamCount,filled:seamsFilled,budget:seamBudget,rejected},
    occlusionFaces:surface?.faces || null,
    occlusionWalls:surface?.walls || null,
    positions: positions.subarray(0, used * 3),
    colors: colors.subarray(0, used * 3),
    rands: rands.subarray(0, used),
    count: used,
    baseCount,
    depthHistogram:histogram,
    cleanedEdgePixels:cleaned?.changed||0,
    surfaceMotion,
    reconstruction: mapping.reconstruction ? onForegroundSide(sampleOcclusion(mapping.reconstruction,aspect,baseCount,{...mapping,sideWalls,fillSpacing:cell/H,occlusionLegacy:legacyOcclusion})):null,
    sideMask:sideMask?.t.length ? Object.fromEntries(Object.entries(sideMask).map(([key,value])=>[key,key==='indices' ? new Uint32Array(value):new Float32Array(value)])):null,
    fillStarts:fillStarts?.subarray(0,(used-baseCount)*4),
    fillEnds:fillEnds?.subarray(0,(used-baseCount)*4),
    fillFractions:fillFractions?.subarray(0,used-baseCount),
    fillThickness:fillThickness?.subarray(0,(used-baseCount)*3),
    fillForeground:fillForeground?.subarray(0,(used-baseCount)*4),
    aspect,
  };
}

function sampleGrid(depth, u, v) {
  const { data, w, h } = depth;
  const x = Math.min(w - 1, Math.max(0, (u * w) | 0));
  const y = Math.min(h - 1, Math.max(0, (v * h) | 0));
  return data[y * w + x];
}

/** Procedural fallback image so there is always something to visualize. */
export function makeProceduralImage(width = 1600, height = 900) {
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  const ctx = canvas.getContext('2d');

  const sky = ctx.createLinearGradient(0, 0, 0, height);
  sky.addColorStop(0, '#0b1026');
  sky.addColorStop(0.45, '#232a5c');
  sky.addColorStop(0.75, '#5a3d8a');
  sky.addColorStop(1, '#c4527a');
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, width, height);

  // stars
  for (let i = 0; i < 260; i++) {
    const x = Math.random() * width, y = Math.random() * height * 0.55;
    ctx.fillStyle = `rgba(255,255,255,${0.25 + Math.random() * 0.6})`;
    ctx.fillRect(x, y, Math.random() < 0.1 ? 2 : 1, 1);
  }

  // sun
  const sunY = height * 0.62;
  const sun = ctx.createRadialGradient(width * 0.5, sunY, 10, width * 0.5, sunY, height * 0.42);
  sun.addColorStop(0, 'rgba(255,214,130,0.95)');
  sun.addColorStop(0.35, 'rgba(255,140,105,0.55)');
  sun.addColorStop(1, 'rgba(255,120,90,0)');
  ctx.fillStyle = sun;
  ctx.fillRect(0, 0, width, height);

  // mountains, three parallax layers
  const layers = [
    { base: 0.68, amp: 0.10, color: '#2b2150' },
    { base: 0.78, amp: 0.08, color: '#1d1740' },
    { base: 0.88, amp: 0.05, color: '#120e2c' },
  ];
  layers.forEach((L, li) => {
    ctx.beginPath();
    ctx.moveTo(0, height);
    const steps = 24;
    for (let s = 0; s <= steps; s++) {
      const x = (s / steps) * width;
      const y = height * L.base - Math.abs(Math.sin(s * (1.7 + li * 0.9) + li * 3)) * height * L.amp;
      ctx.lineTo(x, y);
    }
    ctx.lineTo(width, height);
    ctx.closePath();
    ctx.fillStyle = L.color;
    ctx.fill();
  });

  // haze band
  const haze = ctx.createLinearGradient(0, height * 0.55, 0, height * 0.85);
  haze.addColorStop(0, 'rgba(255,170,140,0)');
  haze.addColorStop(0.5, 'rgba(255,170,140,0.25)');
  haze.addColorStop(1, 'rgba(255,170,140,0)');
  ctx.fillStyle = haze;
  ctx.fillRect(0, height * 0.55, width, height * 0.3);

  return canvas;
}
