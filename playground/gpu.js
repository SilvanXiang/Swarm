import { spheres, metals } from './studio.js';
import { tw, th, bytes, position, jitter } from './scene.js';

const source = `
const spheres = array(${spheres.map((s) => 'vec4f(' + s + ')').join(',')});
const metals = array(${metals.map((s) => 'vec3f(' + s + ')').join(',')});
struct Hit { t: f32, id: i32 }
fn intersect(o: vec3f, d: vec3f) -> Hit {
  var best = Hit(10000., -1);
  let m = dot(d,d);
  for(var i=0; i<4; i++) {
    let q = o-spheres[i].xyz;
    let k = dot(q,d);
    let det = k*k-m*(dot(q,q)-spheres[i].w*spheres[i].w);
    if(det>0.) {
      let t = (-k-sqrt(det))/m;
      if(t>.0001 && t<best.t) {best=Hit(t,i);}
    }
  }
  return best;
}
fn trace(pixel: vec2f, index: f32) -> vec3f {
  var o=vec3f(0,1.42,5.35);
  var d=normalize(vec3f((pixel.x-960.)/1080.,(540.-pixel.y)/1080.-.19,-1.86));
  var rgb=vec3f(1.);
  for(var i=0; i<6; i++){
    let h=intersect(o,d);
    let f=select(10000.,-o.y/d.y,d.y<0.);
    if(f<h.t) {
      let p=o+d*f;
      let offset=.28*(fract(index*vec2f(.75488,.56984))-.5);
      let light=intersect(vec3f(p.x,.0001,p.z),vec3f(-.48+offset.x,1.,.24+offset.y));
      let dark=(i32(floor(p.x*1.15)+floor(p.z*1.15)) & 1) != 0;
      let shade=select(.92,.27,dark)*select(.36,1.,light.id<0);
      return rgb*mix(shade*vec3f(238,237,232),vec3f(190,204,218),min(1.,f*.043));
    }
    if(h.id<0) {
      let k=clamp(d.y*1.75,0.,1.);
      let panel=d.y>.24 && d.y<.72 && abs(d.x+.26)<.44 && d.z>0.;
      return rgb*(vec3f(199,211,226)-vec3f(153,133,102)*k)*select(1.,550.,panel);
    }
    o+=h.t*d;
    d=reflect(d,normalize(o-spheres[h.id].xyz));
    rgb*=metals[h.id];
  }
  return vec3f(0.);
}
struct Job { origins: vec4u, side:u32, offset:u32, shift:vec2f }
@group(0) @binding(0) var<uniform> job: Job;
@group(0) @binding(1) var<storage,read_write> rgba: array<u32>;
@compute @workgroup_size(8,8)
fn main(@builtin(global_invocation_id) gid:vec3u) {
  if(gid.y>=${th}u || gid.x>=${tw}u){return;}
  let origin=select(job.origins.xy,job.origins.zw,gid.z==1u);
  let pixel=vec2f(gid.xy+origin);
  var sum=vec3f(0.);
  for(var j=0u;j<job.side;j++){
    for(var i=0u;i<job.side;i++){
      sum+=trace(pixel+(vec2f(f32(i),f32(j))+job.shift)/f32(job.side),f32(job.offset+i+j*job.side));
    }
  }
  let c=sum/(255.*f32(job.side*job.side));
  rgba[(gid.z*${th}u+gid.y)*${tw}u+gid.x]=pack4x8unorm(vec4f(c,1.));
}`;

export async function initGpu() {
  const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter || adapter.info?.isFallbackAdapter) return null;
  const device = await adapter.requestDevice();
  const pipeline = await device.createComputePipelineAsync({
    layout: 'auto',
    compute: { module: device.createShaderModule({ code: source }), entryPoint: 'main' },
  });
  const U = GPUBufferUsage;
  const uniform = device.createBuffer({ size: 32, usage: U.UNIFORM | U.COPY_DST });
  const output = device.createBuffer({ size: 2 * bytes, usage: U.STORAGE | U.COPY_SRC });
  const readback = device.createBuffer({ size: 2 * bytes, usage: U.COPY_DST | U.MAP_READ });
  const group = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: [uniform, output].map((buffer, binding) => ({ binding, resource: { buffer } })),
  });
  const params = new Uint32Array(8);
  const shift = new Float32Array(params.buffer, 24);
  return async (buffer, task, count, n, pass) => {
    params.set([...position(task), ...position(task + 1), Math.sqrt(n), pass * n]);
    shift.set(jitter(pass));
    device.queue.writeBuffer(uniform, 0, params);
    const encoder = device.createCommandEncoder();
    const encoderPass = encoder.beginComputePass();
    encoderPass.setPipeline(pipeline);
    encoderPass.setBindGroup(0, group);
    encoderPass.dispatchWorkgroups(Math.ceil(tw / 8), Math.ceil(th / 8), count);
    encoderPass.end();
    encoder.copyBufferToBuffer(output, 0, readback, 0, count * bytes);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    buffer.set(new Uint8Array(readback.getMappedRange(0, count * bytes)));
    readback.unmap();
    if (buffer[3] !== 255) throw Error('Invalid GPU output');
  };
}
