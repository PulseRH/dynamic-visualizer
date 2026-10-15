import * as THREE from '../vendor/three.module.js';

// Chrome's GPU process (ANGLE) keeps a system-memory copy of every WebGL
// vertex buffer, so the point cloud cost its size twice in RAM. Immutable
// textures (three.js allocates them with texStorage2D) have no such copy:
// per-point data lives in float textures read with texelFetch(gl_VertexID).
// Values are copied bit for bit, colours rounded as the byte attributes were.
export const VERTEX_TEXTURE_WIDTH=2048;

// Slots are packed into one texel each; absent attributes use their default.
export const VERTEX_LAYOUTS={
  base:[[['position',3],['aRand',1]],[['aColor',3]]],
  hidden:[[['position',3],['aRand',1]],[['aOccluder',4]],[['aOutward',2]],[['aSideThickness',3]],[['aSideFront',4]],[['aSideRear',4]],[['aColor',3]]],
  fill:[[['aFillStart',4]],[['aFillEnd',4]],[['aFillForeground',4]],[['aFillThickness',3],['aFillT',1]],[['aRand',1]],[['aColor',3]]],
  walls:[[['aFillStart',4]],[['aFillEnd',4]],[['aFillForeground',4]],[['aFillThickness',3],['aFillT',1]],[['aMaskLip',1]]],
};
const DEFAULTS={aFillThickness:[0,0,1],aSideThickness:[0,0,1],aSideRear:[0,0,0,-1]};
const TYPES=['float','vec2','vec3','vec4'];
const FORMATS=[THREE.RedFormat,THREE.RGFormat,THREE.RGBAFormat,THREE.RGBAFormat];
const isColour=slot=>slot.length===1&&slot[0][0]==='aColor';
export const vertexTextureUniform=(kind,slot)=>`uVT_${kind}_${slot}`;

/** The vertex shader reading `kind` data from textures instead of attributes. */
export function vertexTextureShader(source,kind){
  const layout=VERTEX_LAYOUTS[kind];
  let declarations='',fetch='';
  layout.forEach((slot,index)=>{
    const uniform=vertexTextureUniform(kind,index);
    declarations+=`uniform highp sampler2D ${uniform};\n`;
    fetch+=`    { vec4 t=texelFetch(${uniform},min(cell,textureSize(${uniform},0)-1),0);`;
    let offset=0;
    for(const [name,size] of slot){
      // three.js declares 'position' itself; map later uses to a global.
      const global=name==='position' ? 'vtPosition':name;
      if(name==='position')declarations=`#define position vtPosition\n${declarations}`;
      else{
        const pattern=new RegExp(`attribute\\s+\\w+\\s+${name}\\s*;`);
        if(!pattern.test(source))throw Error(`Vertex shader has no attribute ${name}`);
        source=source.replace(pattern,'');
      }
      declarations+=`${TYPES[size-1]} ${global};\n`;
      fetch+=` ${global}=t.${'xyzw'.slice(offset,offset+size)};`;
      offset+=size;
    }
    fetch+=' }\n';
  });
  const main='void main() {';
  if(source.split(main).length!==2)throw Error('Vertex shader needs exactly one main()');
  return declarations+source.replace(main,`void vtFetch() {
    ivec2 cell=ivec2(gl_VertexID % ${VERTEX_TEXTURE_WIDTH},gl_VertexID / ${VERTEX_TEXTURE_WIDTH});
${fetch}  }
  ${main}
    vtFetch();`);
}

function texture(data,width,height,format,type){
  const tex=new THREE.DataTexture(data,width,height,format,type);
  tex.minFilter=tex.magFilter=THREE.NearestFilter;tex.generateMipmaps=false;
  tex.unpackAlignment=1;tex.needsUpdate=true;
  // Upload once, then keep only the size.
  tex.onUpdate=()=>{tex.image={width,height,data:null};tex.onUpdate=null;};
  return tex;
}

const fallbacks=new Map();
function fallback(slot){
  const key=JSON.stringify(slot);
  if(!fallbacks.has(key)){
    const colour=isColour(slot),components=slot.reduce((sum,[,size])=>sum+size,0);
    const values=slot.flatMap(([name,size])=>DEFAULTS[name]||Array(size).fill(colour ? 1:0));
    const channels=colour ? 4:components===3 ? 4:components;
    const data=colour ? new Uint8Array(4).fill(255):new Float32Array(channels);
    if(!colour)data.set(values);
    const tex=new THREE.DataTexture(data,1,1,colour ? THREE.RGBAFormat:FORMATS[components-1],colour ? THREE.UnsignedByteType:THREE.FloatType);
    tex.minFilter=tex.magFilter=THREE.NearestFilter;tex.generateMipmaps=false;tex.needsUpdate=true;
    fallbacks.set(key,tex);
  }
  return fallbacks.get(key);
}

/** Uniform values with defaults only, for materials compiled before data. */
export function emptyVertexTextures(kind){
  return Object.fromEntries(VERTEX_LAYOUTS[kind].map((slot,index)=>[vertexTextureUniform(kind,index),fallback(slot)]));
}

/** Pack per-vertex arrays into textures: {uniformName: texture}. */
export function packVertexTextures(kind,count,sources){
  const width=Math.max(1,Math.min(VERTEX_TEXTURE_WIDTH,count)),height=Math.max(1,Math.ceil(count/VERTEX_TEXTURE_WIDTH));
  const textures={};
  VERTEX_LAYOUTS[kind].forEach((slot,index)=>{
    const uniform=vertexTextureUniform(kind,index);
    if(!slot.some(([name])=>sources[name])){textures[uniform]=fallback(slot);return;}
    if(isColour(slot)){
      const colours=sources.aColor,data=new Uint8Array(width*height*4);
      for(let i=0;i<count;i++){
        for(let c=0;c<3;c++)data[i*4+c]=Math.round(Math.max(0,Math.min(1,colours[i*3+c]))*255);
        data[i*4+3]=255;
      }
      textures[uniform]=texture(data,width,height,THREE.RGBAFormat,THREE.UnsignedByteType);return;
    }
    const components=slot.reduce((sum,[,size])=>sum+size,0),channels=components===3 ? 4:components;
    const data=new Float32Array(width*height*channels);
    let offset=0;
    for(const [name,size] of slot){
      const array=sources[name],defaults=DEFAULTS[name]||Array(size).fill(0);
      for(let i=0;i<count;i++)for(let c=0;c<size;c++)data[i*channels+offset+c]=array ? array[i*size+c]:defaults[c];
      offset+=size;
    }
    textures[uniform]=texture(data,width,height,FORMATS[components-1],THREE.FloatType);
  });
  return textures;
}

export function disposeVertexTextures(textures){
  for(const tex of Object.values(textures||{}))if(![...fallbacks.values()].includes(tex))tex.dispose();
}
