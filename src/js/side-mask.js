import * as THREE from '../vendor/three.module.js';
import {buildFaceSurface,selectFaceTriangles} from './face-surface.js';
import {RowRange} from './visible-rows.js';
import {vertexTextureShader,packVertexTextures,emptyVertexTextures,disposeVertexTextures} from './vertex-textures.js';

// Geometry never changes after creation: once on the GPU, drop the CPU copy.
// three.js sorts transparent objects by bounding sphere, computed from the
// positions on first use, so every geometry gets a fixed sphere up front.
// Tests that edit attribute arrays after rendering keep the copies.
export const geometryMemory={keepCpuCopies:false};
export function dropArray(){this.array=null;}
// Walls and fill are placed from their endpoints; three.js still needs a
// 'position' attribute for the vertex count, so give it one byte per vertex.
// Normalised, so the GPU reads the bytes directly instead of a float copy.
export function placeholderPosition(count){return new THREE.BufferAttribute(new Uint8Array(count),1,true);}
const cloudSphere=new THREE.Sphere(new THREE.Vector3(0,0,.4),8);
export function releaseAfterUpload(geometry){
  geometry.boundingSphere ||= cloudSphere.clone();
  if(geometryMemory.keepCpuCopies)return;
  for(const attribute of Object.values(geometry.attributes))attribute.onUpload(dropArray);
  geometry.index?.onUpload(dropArray);
}

// A shared projected depth mask catches walls belonging to another slice.
// Emitted sidewall strips plus optional bounded front-surface triangles.
// Sampling is cached; no AI or per-frame CPU sampling.
export class SideMask {
  constructor(vertexShader, uniforms, vertexTextures=false) {
    this.uniforms=uniforms;this.vertexTextures=vertexTextures;
    // Surface faces read the point cloud's data textures, walls their own.
    const faceShader=vertexTextures ? vertexTextureShader(vertexShader,'base'):vertexShader;
    const wallShader=vertexTextures ? vertexTextureShader(vertexShader,'walls'):vertexShader;
    this.size=new THREE.Vector2();this.clearColor=new THREE.Color();
    this.scene=new THREE.Scene();
    this.material=new THREE.ShaderMaterial({
      uniforms,vertexShader,defines:{GAP_FILL:1,SIDE_MASK:1},
      fragmentShader:`#include <packing>
        varying float vMaskOpen;
        void main(){if(vMaskOpen<.5)discard;gl_FragColor=packDepthToRGBA(gl_FragCoord.z);}`,
      side:THREE.DoubleSide,depthTest:true,depthWrite:true,blending:THREE.NoBlending,
    });
    Object.assign(this.material.defaultAttributeValues,{aColor:[1,1,1],aRand:[.5]});
    this.faceMaterial=new THREE.ShaderMaterial({
      uniforms,vertexShader,defines:{SIDE_MASK:1},
      fragmentShader:`#include <packing>
        varying float vMaskOpen;
        void main(){if(vMaskOpen<.5)discard;gl_FragColor=packDepthToRGBA(gl_FragCoord.z);}`,
      side:THREE.DoubleSide,depthTest:true,depthWrite:true,blending:THREE.NoBlending,
    });
    Object.assign(this.faceMaterial.defaultAttributeValues,{aColor:[1,1,1],aMaskOffset:[0,0]});
    // Surface occlusion: faces over the point grid and outline walls/lips.
    // Depth in RGB; faces add their original nearness in alpha (1..255),
    // walls leave it zero so they only ever compare animated depth.
    const pack=`#include <packing>
        varying float vMaskOpen;
        void main(){if(vMaskOpen<.5)discard;gl_FragColor=vec4(packDepthToRGB(gl_FragCoord.z),0.0);}`;
    const packFace=`#include <packing>
        varying float vMaskOpen;varying float vRestNear;
        void main(){if(vMaskOpen<.5)discard;gl_FragColor=vec4(packDepthToRGB(gl_FragCoord.z),(vRestNear*254.0+1.0)/255.0);}`;
    this.surfaceFaceMaterial=new THREE.ShaderMaterial({uniforms,vertexShader:faceShader,defines:{SIDE_MASK:1,SURFACE_FACES:1},fragmentShader:packFace,
      side:THREE.DoubleSide,depthTest:true,depthWrite:true,blending:THREE.NoBlending});
    this.surfaceWallMaterial=new THREE.ShaderMaterial({uniforms,vertexShader:wallShader,defines:{GAP_FILL:1,SIDE_MASK:1,SURFACE_WALLS:1},fragmentShader:pack,
      side:THREE.DoubleSide,depthTest:true,depthWrite:true,blending:THREE.NoBlending});
    Object.assign(this.surfaceWallMaterial.defaultAttributeValues,{aColor:[1,1,1],aRand:[.5],aMaskOffset:[0,0]});
    Object.assign(this.surfaceFaceMaterial.defaultAttributeValues,{aMaskOffset:[0,0]});
    // Second, alpha-only pass: the greatest original nearness of any face over
    // each texel. Taking it from the frontmost face alone flipped as the music
    // swapped overlapping faces, so hidden points at those spots blinked.
    this.surfaceRestMaterial=new THREE.ShaderMaterial({uniforms,vertexShader:faceShader,defines:{SIDE_MASK:1,SURFACE_FACES:1},fragmentShader:packFace,
      side:THREE.DoubleSide,depthTest:false,depthWrite:false,blending:THREE.CustomBlending,
      blendEquation:THREE.MaxEquation,blendSrc:THREE.OneFactor,blendDst:THREE.OneFactor});
    Object.assign(this.surfaceRestMaterial.defaultAttributeValues,{aMaskOffset:[0,0]});
    this.restScene=new THREE.Scene();
    this.surfaceMode=true;
    const texture=new THREE.DataTexture(new Uint8Array(4),1,1);
    texture.needsUpdate=true;this.empty=texture;
    uniforms.uSideMask={value:texture};uniforms.uSideMaskEnabled={value:0};
  }
  setGeometry(data) {
    if(this.mesh){this.scene.remove(this.mesh);this.mesh.geometry.dispose();this.mesh=null;}
    if(!data?.t.length){this.releaseTarget();return;}
    const geometry=new THREE.BufferGeometry();
    geometry.setAttribute('position',placeholderPosition(data.t.length));
    for(const [name,key,size] of [['aFillStart','starts',4],['aFillEnd','ends',4],['aFillT','t',1],['aFillThickness','thickness',3],['aFillForeground','foreground',4]])geometry.setAttribute(name,new THREE.BufferAttribute(data[key],size));
    const offsets=new Float32Array(data.t.length*2);
    for(let q=0;q<data.t.length;q+=4){
      const cx=(data.starts[q*4]+data.starts[(q+2)*4])*.5,cy=(data.starts[q*4+1]+data.starts[(q+2)*4+1])*.5;
      for(let i=q;i<q+4;i++){offsets[i*2]=data.starts[i*4]-cx;offsets[i*2+1]=data.starts[i*4+1]-cy;}
    }
    geometry.setAttribute('aMaskOffset',new THREE.BufferAttribute(offsets,2));
    geometry.setIndex(new THREE.BufferAttribute(data.indices,1));
    releaseAfterUpload(geometry);
    this.mesh=new THREE.Mesh(geometry,this.material);this.mesh.frustumCulled=false;this.scene.add(this.mesh);
  }
  setSurface(cloud,pointGeometry) {
    if(this.surfaceRest){this.restScene.remove(this.surfaceRest);this.surfaceRest=null;}
    for(const key of ['surfaceFaces','surfaceWalls'])if(this[key]){
      this.scene.remove(this[key]);
      // Faces share the point cloud's vertex buffers; dispose only the index.
      if(key==='surfaceWalls')this[key].geometry.dispose();
      this[key]=null;
    }
    this.setWallTextures(null);this.faceRows=null;
    if(cloud.occlusionFaces?.length && pointGeometry){
      const geometry=new THREE.BufferGeometry();
      for(const name of ['position','aColor','aRand'])if(pointGeometry.getAttribute(name))geometry.setAttribute(name,pointGeometry.getAttribute(name));
      geometry.setIndex(new THREE.BufferAttribute(cloud.occlusionFaces,1));
      geometry.boundingSphere=cloudSphere.clone();if(!geometryMemory.keepCpuCopies)geometry.index.onUpload(dropArray);
      if(cloud.positions)this.faceRows=new RowRange(cloud.positions,cloud.occlusionFaces);
      this.surfaceFaces=new THREE.Mesh(geometry,this.surfaceFaceMaterial);this.surfaceFaces.frustumCulled=false;this.scene.add(this.surfaceFaces);
      this.surfaceRest=new THREE.Mesh(geometry,this.surfaceRestMaterial);this.surfaceRest.frustumCulled=false;this.restScene.add(this.surfaceRest);
    }
    const walls=cloud.occlusionWalls;
    if(walls?.t.length){
      const geometry=new THREE.BufferGeometry();
      geometry.setAttribute('position',placeholderPosition(walls.t.length));
      if(this.vertexTextures)this.setWallTextures(packVertexTextures('walls',walls.t.length,{aFillStart:walls.starts,aFillEnd:walls.ends,aFillT:walls.t,aFillThickness:walls.thickness,aFillForeground:walls.foreground,aMaskLip:walls.lip}));
      else for(const [name,key,size] of [['aFillStart','starts',4],['aFillEnd','ends',4],['aFillT','t',1],['aFillThickness','thickness',3],['aFillForeground','foreground',4],['aMaskLip','lip',1]])geometry.setAttribute(name,new THREE.BufferAttribute(walls[key],size));
      geometry.setIndex(new THREE.BufferAttribute(walls.indices,1));
      releaseAfterUpload(geometry);
      this.surfaceWalls=new THREE.Mesh(geometry,this.surfaceWallMaterial);this.surfaceWalls.frustumCulled=false;this.scene.add(this.surfaceWalls);
    }
  }
  /** Draw only faces whose resting rows could reach the screen. Walls are
   *  always drawn whole: a half-closed wall has corners parked off screen by
   *  the shader, so its triangles can cross rows it does not rest in. */
  setVisibleRows(rows) {
    if(!this.surfaceFaces || !this.faceRows)return;
    const [start,count]=this.faceRows.select(rows);
    this.surfaceFaces.geometry.setDrawRange(start*3,count*3);
  }
  setWallTextures(textures) {
    if(!this.vertexTextures)return;
    disposeVertexTextures(this.wallTextures);this.wallTextures=textures;
    for(const [name,value] of Object.entries(textures || emptyVertexTextures('walls')))this.uniforms[name].value=value;
  }
  setFaces(cloud,wanted=false) {
    if(this.faces){this.scene.remove(this.faces);this.faces.geometry.dispose();this.faces=null;}
    this.faceSurface=null;this.faceContinuity=null;this.faceSource=null;
    // Legacy Face coverage only: build its small cached surface now, so no
    // reference to the full point arrays is kept after they reach the GPU.
    // If it is turned on later, the cloud is rebuilt (onMissingFaces).
    const count=cloud?.baseCount ?? cloud?.count ?? 0;
    this.faceSourceMissing=!wanted && count>0;
    if(wanted && count){this.faceSource={positions:cloud.positions,rands:cloud.rands,count,aspect:cloud.aspect};this.prepareFaces();this.faceSource=null;}
    else if(count && geometryMemory.keepCpuCopies){this.faceSource={positions:cloud.positions,rands:cloud.rands,count,aspect:cloud.aspect};this.faceSourceMissing=false;}
  }
  prepareFaces() {
    if(!this.faces && !this.faceSource?.count){if(this.faceSourceMissing){this.faceSourceMissing=false;this.onMissingFaces?.();}return;}
    if(!this.faces){
      const surface=this.faceSurface=buildFaceSurface(this.faceSource),geometry=new THREE.BufferGeometry();
      geometry.setAttribute('position',new THREE.BufferAttribute(surface.positions,3));geometry.setAttribute('aRand',new THREE.BufferAttribute(surface.rands,1));
      geometry.setIndex(new THREE.BufferAttribute(surface.indices,1).setUsage(THREE.DynamicDrawUsage));
      this.faces=new THREE.Mesh(geometry,this.faceMaterial);this.faces.frustumCulled=false;this.scene.add(this.faces);
    }
    const continuity=this.uniforms.uSideMaskFaceCoverage.value;
    if(continuity!==this.faceContinuity){
      this.faces.geometry.setDrawRange(0,selectFaceTriangles(this.faceSurface,continuity));
      this.faces.geometry.index.needsUpdate=true;this.faceContinuity=continuity;
    }
  }
  releaseTarget() {
    this.target?.dispose();this.target=null;
    this.uniforms.uSideMask.value=this.empty;this.uniforms.uSideMaskEnabled.value=0;
  }
  render(renderer,camera,active) {
    const surface=this.surfaceMode;
    const faces=active && !surface && this.uniforms.uSideMaskFaceCoverage.value>0;
    if(faces)this.prepareFaces();
    if(this.faces)this.faces.visible=faces;
    if(this.mesh)this.mesh.visible=!surface;
    for(const key of ['surfaceFaces','surfaceWalls'])if(this[key])this[key].visible=surface;
    const content=surface ? this.surfaceFaces || this.surfaceWalls:this.mesh || this.faces?.visible;
    if(!active || !content){this.releaseTarget();return;}
    const size=renderer.getDrawingBufferSize(this.size);
    // Half resolution, capped at 1536 on the long edge. The mask has no
    // lighting/textures, and the depth attachment exists only while in use.
    const scale=Math.min(.5,1536/Math.max(size.x,size.y));
    const w=Math.max(1,Math.ceil(size.x*scale)),h=Math.max(1,Math.ceil(size.y*scale));
    if(!this.target){this.target=new THREE.WebGLRenderTarget(w,h,{minFilter:THREE.NearestFilter,magFilter:THREE.NearestFilter,depthBuffer:true,stencilBuffer:false});this.target.texture.generateMipmaps=false;}
    else if(this.target.width!==w || this.target.height!==h)this.target.setSize(w,h);
    const previous=renderer.getRenderTarget(),clear=renderer.getClearColor(this.clearColor),alpha=renderer.getClearAlpha();
    const auto=renderer.autoClear,depth=renderer.autoClearDepth;
    try{
      renderer.setRenderTarget(this.target);renderer.setClearColor(0,0);
      renderer.autoClear=false;renderer.clear(true,true,false);renderer.render(this.scene,camera);
      if(surface && this.surfaceRest && this.uniforms.uOcclusionOrder?.value>.5){
        // Alpha only. three.js leaves the mask alone while every material
        // writes colour, so restore it right after this draw.
        const gl=renderer.getContext();gl.colorMask(false,false,false,true);
        try{renderer.render(this.restScene,camera);}finally{gl.colorMask(true,true,true,true);}
      }
    }finally{
      renderer.setRenderTarget(previous);renderer.setClearColor(clear,alpha);renderer.autoClear=auto;renderer.autoClearDepth=depth;
    }
    this.uniforms.uSideMask.value=this.target.texture;this.uniforms.uSideMaskEnabled.value=1;
    this.uniforms.uSideMaskTexel?.value.set(1/w,1/h);
  }
}
