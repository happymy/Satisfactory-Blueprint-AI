// 跨组布线的高度层分配：冲突图贪心着色（VLSI/PCB routing 的标准做法）。
// 每条跨组线先算水平走向（L 形折线），两条线水平交叉 → 冲突 → 分到不同高度层；
// 不交叉的线共享同一层，层间隔 4 米。这样避免同层内交叉/重叠侵入。

import { PIPE_RADIUS, PIPE_LEAD, PIPE_BRIDGE, PUMP_OFFSET, PUMP_RISE, pipePath } from './pipe.js';
import { pumpRange } from './power.js';
import { fittingPorts, rotQ } from './ports.js';
import { sampleSpline, splinePath, splitVertical } from './belt.js';
import { TILE } from './foundation.js';
import { LIFT_RELAY, MAX_LIFT, PASSTHROUGH_PATH, PIPE_HOLE_PATH, PIPE_HOLE_OFFSET, validLiftHeight } from './lift.js';

const EPS = 1;

export function worldPoint({translation:t,rotation},offset) {
  const v=rotQ(rotation,offset);
  return {x:t.x+v.x,y:t.y+v.y,z:t.z+v.z};
}

export function worldNodes(o) {
  return o.properties.mSplineData.values.map(({properties:v})=>({
    p:worldPoint(o.transform,v.Location.value),
    arrive:rotQ(o.transform.rotation,v.ArriveTangent.value),
    leave:rotQ(o.transform.rotation,v.LeaveTangent.value),
  }));
}

export function transportSpans(o) {
  if (!o.transform) return [];
  const {instanceName:actor,transform:t}=o;
  if (o.typePath===PASSTHROUGH_PATH || o.typePath===PIPE_HOLE_PATH) {
    const {x,y,z}=t.translation, half=(o.properties?.mSnappedBuildingThickness?.value??0)/2;
    return [{...segment({x,y,z:z-half},{x,y,z:z+half}),actor,fluid:o.typePath===PIPE_HOLE_PATH,hole:true}];
  }
  if (/Build_ConveyorLift/.test(o.typePath)) {
    const top=worldPoint(t,o.properties.mTopTransform.value.properties.Translation.value);
    return [{...segment(t.translation,top),actor,fluid:false}];
  }
  if (!o.properties?.mSplineData) return [];
  return splineSpans(worldNodes(o),/Build_Pipeline/.test(o.typePath),actor);
}

function splineSpans(nodes,fluid,actor) {
  const result=[];
  for (let i=1;i<nodes.length;i++) {
    const a=nodes[i-1], b=nodes[i];
    // 直线保留整段；弯头和模板斜段按实际切线细分，避免整块包围盒封死出口。
    const straight=['x','y','z'].filter(k=>Math.abs(a.p[k]-b.p[k])>0.01 ||
      Math.abs(a.leave[k])>0.01 || Math.abs(b.arrive[k])>0.01).length===1;
    const pieces=straight ? [segment(a.p,b.p)] : spans(sampleSpline([a,b],20));
    for (const piece of pieces) result.push({...piece,actor,fluid});
  }
  return result;
}

export function segment(a, b) {
  return { minX: Math.min(a.x,b.x), maxX: Math.max(a.x,b.x), minY: Math.min(a.y,b.y),
    maxY: Math.max(a.y,b.y), minZ: Math.min(a.z,b.z), maxZ: Math.max(a.z,b.z) };
}

export function intersects(a, b, xy = 0, z = xy) {
  return a.maxX + xy >= b.minX && a.minX - xy <= b.maxX &&
    a.maxY + xy >= b.minY && a.minY - xy <= b.maxY &&
    a.maxZ + z >= b.minZ && a.minZ - z <= b.maxZ;
}
const cross = (a, b, c) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);

/** 两线段是否交叉（严格相交 + 共线重叠；端点轻触不算，避免共享端口被误判） */
export function segCross(a, b, c, d) {
  const c1 = cross(a, b, c), c2 = cross(a, b, d), c3 = cross(c, d, a), c4 = cross(c, d, b);
  if (c1 * c2 < 0 && c3 * c4 < 0) return true; // 严格相交
  // 共线重叠：两线段平行（叉积≈0）且在垂直于线段的方向上也重合 → 投影区间重叠长度 > EPS
  if (Math.abs(c1) < EPS && Math.abs(c2) < EPS && Math.abs(c3) < EPS && Math.abs(c4) < EPS) {
    const xr = Math.min(Math.max(a.x, b.x), Math.max(c.x, d.x)) - Math.max(Math.min(a.x, b.x), Math.min(c.x, d.x));
    const yr = Math.min(Math.max(a.y, b.y), Math.max(c.y, d.y)) - Math.max(Math.min(a.y, b.y), Math.min(c.y, d.y));
    return xr >= -EPS && yr >= -EPS && Math.max(xr, yr) > EPS;
  }
  return false;
}

/** 一条 link 的水平走向：从 from 到 to 的 L 形（先 X 后 Y）。只取 x/y，不含 z。 */
export function horizontalPath(from, to) {
  const a = { x: from.pos.x, y: from.pos.y }, b = { x: to.pos.x, y: to.pos.y };
  return [a, { x: b.x, y: a.y }, b];
}

/** 两条水平路径是否交叉 */
export function pathsCross(p1, p2) {
  for (let i = 1; i < p1.length; i++) for (let j = 1; j < p2.length; j++)
    if (segCross(p1[i - 1], p1[i], p2[j - 1], p2[j])) return true;
  return false;
}

/**
 * 贪心层分配：按给定顺序（用户定：西北→东南）逐条处理，
 * 每条线分到第一个与已分配线都不交叉的层；没有就开新层。
 * @param {{horiz: {x:number,y:number}[]}[]} items
 * @param {{gap?:number, base?:number}} opts gap=层间隔(cm)，base=第0层基准z
 * @returns {{assigned: object[], layerCount: number}}
 */
export function assignLayers(items, { gap = 400, base = 0, maxZ = Infinity } = {}) {
  const layers = [];
  const assigned = [];
  for (const item of items) {
    let li = layers.findIndex((layer) => layer.every((other) => !pathsCross(item.horiz, other)));
    if (li < 0) { li = layers.length; layers.push([]); }
    layers[li].push(item.horiz);
    const cruiseZ = base + li * gap;
    if (cruiseZ > maxZ) throw new Error(`航道高度不足：需要 ${cruiseZ}，上限 ${maxZ}`);
    assigned.push({ ...item, layerIndex: li, cruiseZ });
  }
  return { assigned, layerCount: layers.length };
}

/** 西北→东南排序键：先 y（北→南），再 x（西→东） */
export const nwSeKey = (e) => [e.bounds?.minY ?? 0, e.bounds?.minX ?? 0];

export function routeSpace(layout, game, objects) {
  const byName = new Map(objects.map(o => [o.instanceName,o]));
  const tops = layout.layers.map(l => l.base);
  const machines = layout.machines.map(m => {
    const t = byName.get(m.instance)?.transform, c = game.machines[m.slug]?.clearance;
    if (!t || !c) throw new Error(`无法核实机器净空：${m.instance}`);
    const corners = [c.min.x,c.max.x].flatMap(x => [c.min.y,c.max.y].map(y => {
      const r = rotQ(t.rotation,{x,y,z:0});
      return {x:t.translation.x+r.x*100,y:t.translation.y+r.y*100};
    }));
    const box = {minX:Math.min(...corners.map(v=>v.x)),maxX:Math.max(...corners.map(v=>v.x)),
      minY:Math.min(...corners.map(v=>v.y)),maxY:Math.max(...corners.map(v=>v.y)),
      minZ:t.translation.z+c.min.z*100,maxZ:t.translation.z+c.max.z*100};
    tops[m.layer] = Math.max(tops[m.layer],box.maxZ);
    return {...box,instance:m.instance};
  });
  const floors = new Map(), neighbors = new Map(), attachments=[], poles=[];
  for (const o of objects) {
    const peer=byName.get(o.properties?.mConnectedComponent?.value.pathName)?.parentEntityName;
    if (peer) {
      if (!neighbors.has(o.parentEntityName)) neighbors.set(o.parentEntityName,new Set());
      neighbors.get(o.parentEntityName).add(peer);
    }
    if (!o.transform) continue;
    if (/Build_PowerPole/.test(o.typePath)) poles.push(o.transform.translation);
    if (/Build_ConveyorAttachment(Splitter|Merger)|Build_PipelineJunction/.test(o.typePath)) {
      const offsets=fittingPorts(o.typePath).map(p=>rotQ(o.transform.rotation,p.offset));
      const r=Math.max(...offsets.map(v=>Math.hypot(v.x,v.y,v.z)));
      if (r>0) {
        const {x,y,z}=o.transform.translation;
        attachments.push({instance:o.instanceName,attachment:true,minX:x-r,maxX:x+r,minY:y-r,maxY:y+r,minZ:z-r,maxZ:z+r});
      }
    }
    if (!/Build_Foundation_8x/.test(o.typePath)) continue;
    const {x,y,z} = o.transform.translation;
    const half = Number(o.typePath.match(/Foundation_8x(\d+)/)[1])*50;
    const b = floors.get(z) ?? {...segment({x,y,z:z-half},{x,y,z:z+half}),tiles:[]};
    b.minZ=Math.min(b.minZ,z-half); b.maxZ=Math.max(b.maxZ,z+half);
    b.tiles.push(o.transform.translation);
    b.minX = Math.min(b.minX,x-400); b.maxX = Math.max(b.maxX,x+400);
    b.minY = Math.min(b.minY,y-400); b.maxY = Math.max(b.maxY,y+400);
    floors.set(z,b);
  }
  const occupied=objects.flatMap(transportSpans);
  const oldHoles=occupied.filter(s=>s.hole);
  for (const floor of floors.values()) {
    floor.cells=new Map();
    for (const tile of floor.tiles) indexPoint(floor,tile,'tiles');
    for (const pole of poles) if (pole.z===floor.maxZ) indexPoint(floor,pole,'poles');
    for (const s of oldHoles) if (s.minZ<=floor.maxZ && s.maxZ>=floor.minZ)
      indexPoint(floor,{x:s.minX,y:s.minY},'holes',s);
  }
  const boxes = [...machines,...attachments,...floors.values()];
  const lanes = layout.layers.map(({base,h},i) => {
    const result = [];
    for (let z = Math.ceil((tops[i]+500)/100)*100; z <= base+h-400; z += 400) result.push(z);
    return result;
  });
  return {
    boxes, floors, poles,
    occupied, neighbors,
    lanes,
    minX:Math.min(0,...boxes.map(b=>b.minX)),
    maxX:Math.max(0,...boxes.map(b=>b.maxX)),
    minY:Math.min(0,...boxes.map(b=>b.minY)),
    maxY:Math.max(0,...boxes.map(b=>b.maxY)),
  };
}

const HOLE_REACH=TILE/2-100;
const holeOffsets=[];
for (let dy=-HOLE_REACH;dy<=HOLE_REACH;dy+=100) for (let dx=-HOLE_REACH;dx<=HOLE_REACH;dx+=100) {
  holeOffsets.push({dx,dy,d:dx*dx+dy*dy});
}
holeOffsets.sort((a,b)=>a.d-b.d || Math.abs(a.dy)-Math.abs(b.dy) || b.dx-a.dx);

// 砖心可能不在标准格点上。把覆盖范围登记到相邻格，再按实物坐标验距离。
function indexPoint(floor,point,kind,value=point) {
  const {x,y}=point;
  for (const i of new Set([Math.floor((x-HOLE_REACH)/TILE),Math.floor((x+HOLE_REACH)/TILE)])) {
    for (const j of new Set([Math.floor((y-HOLE_REACH)/TILE),Math.floor((y+HOLE_REACH)/TILE)])) {
      const key=`${i},${j}`;
      if (!floor.cells.has(key)) floor.cells.set(key,{tiles:[],poles:[],holes:[]});
      floor.cells.get(key)[kind].push(value);
    }
  }
}

export function fitsHole(space,p,fluid=false) {
  const floor=space.floors?.get(p.z);
  const cell=floor?.cells.get(`${Math.floor(p.x/TILE)},${Math.floor(p.y/TILE)}`);
  return floor?.maxZ-floor?.minZ===100 && !(p.x<floor.reservedWest) && cell?.tiles.some(t=>
    Math.max(Math.abs(t.x-p.x),Math.abs(t.y-p.y))<=HOLE_REACH) &&
    !cell.poles.some(t=>Math.hypot(t.x-p.x,t.y-p.y)<200) &&
    !cell.holes.some(s=>Math.hypot(s.minX-p.x,s.minY-p.y)<(s.fluid===!!fluid?199.9:PIPE_BELT_GAP-0.1));
}

const atZ = (p,z) => ({x:p.x,y:p.y,z});
const spans = pts => pts.slice(1).map((p,i) => segment(pts[i],p));
const distance = (a,b) => Math.hypot(a.x-b.x,a.y-b.y,a.z-b.z);
// 模板口可能在机内或紧贴机顶。只有起点所在模板的水平引线可退出该盒，竖轴一律查全盒。
export function portExit(p,b) {
  if (b.attachment) return b.instance===p?.host?.instanceName;
  return b.instance && p?.entry.objects.includes(b.instance) &&
    p.pos.x >= b.minX && p.pos.x <= b.maxX && p.pos.y >= b.minY && p.pos.y <= b.maxY &&
    p.pos.z >= b.minZ && p.pos.z <= b.maxZ+50;
}
// 模板同类端口叠放间距 200 cm；管带异类净距按高度或竖井侧向留 250 cm。
const vertical = s=>s.maxZ-s.minZ>0.1 && s.maxX-s.minX<0.1 && s.maxY-s.minY<0.1;
const PIPE_BELT_GAP = 250;
// 相邻嘴各距中心 1 m，只有同一独立接头向外的首段可以在嘴边靠近。
export function markJoints(s,ports) {
  for (const p of ports) if (p.entry.group<0 && !s.fluid && s.minZ===s.maxZ &&
      (s.minX===s.maxX || s.minY===s.maxY) && intersects(s,segment(p.pos,p.pos),0.01)) (s.joints??=[]).push(p.host.instanceName);
  return s;
}
export function hitsPole(span,space) {
  return space.poles?.some(p=>p.z===span.minZ-100 && intersects(span,segment(p,p),200));
}
export function clash(a,b) {
  const gap=!!a.fluid!==!!b.fluid ? PIPE_BELT_GAP-0.1 : 199.9;
  if (!intersects(a,b,gap)) return false;
  if (gap>200 && !vertical(a) && !vertical(b) && !intersects(a,b,199.9,gap)) return false;
  if (a.joints && b.joints && !intersects(a,b) && a.joints.some(id=>b.joints.includes(id))) return false;
  // 小段包围盒的最短距离是实际曲线距离的下界，避免斜管被方形余量误判。
  const dx=Math.max(0,a.minX-b.maxX,b.minX-a.maxX);
  const dy=Math.max(0,a.minY-b.maxY,b.minY-a.maxY);
  const dz=Math.max(0,a.minZ-b.maxZ,b.minZ-a.maxZ);
  return dx*dx+dy*dy+dz*dz < gap*gap;
}

// 仅放行接头背面的本体和直连支路，前方障碍即便同属一个模板也不能穿过。
export function portContact(p,b,space) {
  const name=p?.host?.instanceName;
  if (!name || (name!==b.actor && !space.neighbors?.get(name)?.has(b.actor))) return false;
  const {x,y}=p.facing;
  if (x) return x>0 ? b.maxX<=p.pos.x+1 : b.minX>=p.pos.x-1;
  return y>0 ? b.maxY<=p.pos.y+1 : b.minY>=p.pos.y-1;
}

// 内嵌分合流器正前方被本机直连竖管挡住时，只生成贴边出口和绕管所需的最小偏移。
export function* portBypasses(p,space) {
  if (!/Build_ConveyorAttachment(Splitter|Merger)/.test(p?.host?.typePath)) return;
  const box=space.boxes.find(b=>!b.attachment && portExit(p,b));
  if (!box || !p.entry.objects.includes(p.host.instanceName)) return;
  const [u,v]=p.facing.x ? ['x','y'] : ['y','x'];
  const {pos}=p, dir=p.facing[u];
  const edge=(axis,sign)=>box[(sign>0?'max':'min')+axis.toUpperCase()];
  const out=pos[v]-edge(v,-1) < edge(v,1)-pos[v] ? -1 : 1;
  const depth=(edge(v,out)-pos[v])*out;
  const strip=Math.min(TILE,(edge(v,1)-edge(v,-1))/2);
  if (depth>strip) return;
  const exit=d=>100*Math.ceil((d+50+EPS)/100);
  const end={...pos,[u]:pos[u]+dir*exit((edge(u,dir)-pos[u])*dir)};
  const ray=segment(pos,end);
  const pipe=space.occupied.find(s=>s.fluid && vertical(s) && clash(ray,s) &&
    p.entry.objects.includes(s.actor) && space.neighbors.get(s.actor)?.has(box.instance));
  if (!pipe) return;
  const at=axis=>(pipe['min'+axis.toUpperCase()]+pipe['max'+axis.toUpperCase()])/2;
  const forward=Math.floor(((at(u)-pos[u])*dir-PIPE_BELT_GAP)/100)*100;
  if (forward<200 || (end[u]-at(u))*dir<PIPE_BELT_GAP) return;
  const turn={...pos,[u]:pos[u]+dir*forward};
  if (exit(depth)>=200) yield {box,points:[pos,turn,{...turn,[v]:pos[v]+out*exit(depth)}]};
  for (const sign of [out,-out]) {
    const shift=100*Math.ceil((PIPE_BELT_GAP+sign*(at(v)-pos[v]))/100);
    if (shift<200 || depth-out*sign*shift>strip || depth-out*sign*shift<0) continue;
    const offset=pos[v]+sign*shift;
    yield {box,points:[pos,turn,{...turn,[v]:offset},{...end,[v]:offset}]};
  }
}

function* horizontal(a,b,space,min) {
  if (a.x === b.x || a.y === b.y) yield [a,b];
  if (a.x !== b.x && a.y !== b.y) {
    yield [a,{...a,x:b.x},b];
    yield [a,{...a,y:b.y},b];
  }
  for (let d = 0; d <= space.maxX-space.minX+3200; d += 400) {
    for (const side of d ? [-1,1] : [1]) {
      const x = Math.round((a.x+b.x)/200)*100 + side*d;
      const y = Math.round((a.y+b.y)/200)*100 + side*d;
      if (a.y !== b.y) yield [a,{...a,x},{...b,x},b];
      if (a.x !== b.x) yield [a,{...a,y},{...b,y},b];
    }
  }
  // 错位的障碍会同时封住两种 Z 形；在两端各留一个转弯位，再从中间绕行。
  const step = Math.ceil(Math.max(400,min)/100)*100;
  for (const [u,v] of [['x','y'],['y','x']]) {
    if (Math.abs(a[u]-b[u]) < step+min || Math.abs(a[v]-b[v]) < step+min) continue;
    const first = {...a,[u]:a[u]+Math.sign(b[u]-a[u])*step};
    const last = {...b,[v]:b[v]+Math.sign(a[v]-b[v])*step};
    yield [a,first,{...first,[v]:last[v]},last,b];
  }
}

// 简单折线走不通时，按转弯次数扩展可见行列。两端保留实测坐标，中间转弯位取整米。
function detour(a,b,blocked,boxes,fluid,min,space,avoid,lanes=[a.z]) {
  const coords=k=>{
    const axis=k.toUpperCase();
    const lo=Math.floor(Math.min(a[k],b[k],space?.['min'+axis]??a[k])/100)-12;
    const hi=Math.ceil(Math.max(a[k],b[k],space?.['max'+axis]??b[k])/100)+12;
    const values=[a[k],b[k]];
    for (let i=lo;i<=hi;i++) if (Math.min(Math.abs(i*100-a[k]),Math.abs(i*100-b[k]))>1) values.push(i*100);
    return [...new Set(values)].sort((u,v)=>u-v);
  };
  const xs=coords('x'),ys=coords('y'),w=xs.length, plane=w*ys.length, size=plane*lanes.length;
  const cell=p=>ys.indexOf(p.y)*w+xs.indexOf(p.x);
  const start=cell(a),end=cell(b), walls=new Uint8Array(size);
  function mark(s,r,round=false,offset=0) {
    if (s.minX-r>xs.at(-1) || s.maxX+r<xs[0] || s.minY-r>ys.at(-1) || s.maxY+r<ys[0]) return;
    const x=xs.findIndex(v=>v>=s.minX-r),y=ys.findIndex(v=>v>=s.minY-r);
    let right=x;
    while (xs[right]<=s.maxX+r) right++;
    for (let j=y;ys[j]<=s.maxY+r;j++) {
      let lo=x,hi=right;
      if (round) {
        const dy=Math.max(0,s.minY-ys[j],ys[j]-s.maxY);
        const dx=Math.sqrt(Math.max(0,r*r-dy*dy));
        while (lo<hi && xs[lo]<s.minX-dx) lo++;
        while (lo<hi && xs[hi-1]>s.maxX+dx) hi--;
      }
      walls.fill(1,offset+j*w+lo,offset+j*w+hi);
    }
  }
  const multi=lanes.length>1,queue=[];
  for (const [k,z] of lanes.entries()) {
    const offset=k*plane;
    for (const s of blocked) {
      const gap=(fluid!==!!s.fluid?PIPE_BELT_GAP:200)-0.1;
      if (!multi || (s.minZ-z<gap && z-s.maxZ<gap)) mark(s,gap,true,offset);
    }
    for (const box of boxes) if (!multi || (box.minZ-z<=50 && z-box.maxZ<=50)) mark(box,50,false,offset);
    for (const p of avoid) if (!multi || p.z===z) mark(segment(p,p),50,false,offset);
    if (!walls[offset+start] && (!multi || a.lanes.includes(z))) queue.push(offset+start,offset+start+size);
  }
  if (!queue.length || (!multi && walls[end])) return;
  const prev=new Int32Array(size*2).fill(-1);
  for (const id of queue) prev[id]=-2;
  for (let i=0;i<queue.length;i++) {
    const state=queue[i], id=state%size, alongX=state<size;
    const layer=Math.floor(id/plane),line=alongX?xs:ys, origin=alongX?id%w:Math.floor(id%plane/w);
    for (const sign of [-1,1]) {
      const flag=sign>0?2:4, bit=alongX?flag:flag<<2;
      for(let j=origin+sign;j>=0 && j<line.length;j+=sign) {
        const next=id+(j-origin)*(alongX?1:w);
        if (walls[next]&1) break;
        if (Math.abs(line[j]-line[origin])<min) continue;
        if (walls[next]&bit) break;
        walls[next]|=bit;
        const key=next+(alongX?size:0);
        if (prev[key]!==-1) continue;
        prev[key]=state;
        if (next%plane===end && (!multi || b.lanes.includes(lanes[layer]))) {
          const path=[];
          for(let n=key;n>=0;n=prev[n]) path.push({x:xs[n%w],y:ys[Math.floor(n%plane/w)],z:lanes[Math.floor(n%size/plane)]});
          return path.reverse();
        }
        queue.push(key);
        // 仅在走完一段水平带后换道，升降机两端都要有直带。
        if (multi) for (let k=0;k<lanes.length;k++) {
          const to=next%plane+k*plane;
          if (walls[to]&1 || !validLiftHeight(lanes[k]-lanes[layer])) continue;
          let blockedAxis=false;
          for (let l=Math.min(k,layer)+1;l<Math.max(k,layer);l++) if (walls[next%plane+l*plane]&1) blockedAxis=true;
          if (blockedAxis) continue;
          for (let n=to;n<2*size;n+=size) if (prev[n]===-1) {
            prev[n]=key;
            queue.push(n);
          }
        }
      }
    }
  }
}

// 仅在相邻楼板之间错轴；穿孔接缝落在板中心，普通中继落整米。
function shaftPath(start,z,{planes,outward,axis='x'},fluid) {
  const path=[start];
  const shift=outward*LIFT_RELAY;
  for (const [j,target] of [...planes,z].entries()) {
    const base=path.at(-1).z, dz=target-base;
    if (!dz) return;
    const fromHole=j>0, toHole=j<planes.length;
    // 整段双端接孔可达 48 m；拆开后，每个单端接孔的升降机只有 47.5 m。
    const count=fluid || Math.abs(dz)<=MAX_LIFT ? 1 :
      Math.ceil((Math.abs(dz)+50*(Number(fromHole)+Number(toHole)))/MAX_LIFT);
    // 候选位置是首个穿孔，起始轴要扣除孔前所有中继的横移。
    if (!fromHole && toHole && count>1) path[0]={...start,[axis]:start[axis]-(count-1)*shift};
    for (let i=1;i<=count;i++) {
      const a=path.at(-1), b=atZ(a,i===count ? target : 100*Math.round((base+dz*i/count)/100));
      const snaps=Number(fromHole && i===1)+Number(toHole && i===count);
      if (fluid ? Math.abs(dz)<(2-snaps)*PIPE_RADIUS+60+snaps*PIPE_HOLE_OFFSET : !validLiftHeight(b.z-a.z,snaps)) return;
      path.push(b);
      if (i<count) path.push({...b,[axis]:b[axis]+shift});
    }
  }
  return path;
}

function* wells(start,end,space,planes,fluid) {
  const a=start.q, b=end.q;
  if (planes.length) {
    const score=p=>Math.abs(p.x-a.x)+Math.abs(p.x-b.x)+Math.abs(p.y-a.y)+Math.abs(p.y-b.y);
    const tiles=space.floors.get(planes[0]).tiles.slice().sort((p,q)=>score(p)-score(q));
    const relay=!fluid && (start.lanes.some(z=>Math.abs(z-planes[0])>MAX_LIFT) ||
      end.lanes.some(z=>Math.abs(z-planes.at(-1))>MAX_LIFT) ||
      planes.some((z,i)=>i && Math.abs(z-planes[i-1])>MAX_LIFT));
    // 保留原有 X 轴选孔顺序；只有超高井可能需要沿 Y 轴错开。
    for (const axis of relay ? ['x','y'] : ['x']) {
      for (const {dx,dy} of holeOffsets) for (const tile of tiles) {
        const p={x:tile.x+dx,y:tile.y+dy,z:tile.z};
        if (!fitsHole(space,p,fluid)) continue;
        yield {...p,planes,axis,outward:1};
        if (relay) yield {...p,planes,axis,outward:-1};
      }
    }
  }
  const sides=[space.minX-600,space.maxX+600].sort((u,v)=>Math.abs(a.x+b.x-2*u)-Math.abs(a.x+b.x-2*v));
  const middle=Math.round((a.y+b.y)/200)*100;
  for (const x of sides) for (let d=0;d<=8000;d+=400) {
    for (const y of d?[middle-d,middle+d]:[a.y,b.y,middle]) yield {x,y,planes:[],outward:x<space.minX?-1:1};
  }
}

// 先留出所有端口的引线和竖轴，避免前一条长线封死后续唯一的出口。
export function planRoutes(requests, layout, game, objects, space=routeSpace(layout,game,objects)) {
  const occupied = [...space.occupied], used = new Set();
  function* leads(req,side,ports=req[side]) {
    let heightBlocked=false;
    const pumped=req.pump && side==='from';
    const minRise=pumped ? PUMP_RISE : PIPE_BRIDGE;
    for (const p of ports) {
      if (used.has(p)) continue;
      const heights = space.lanes[p.entry.layer].filter(z=>req.fluid ? z-p.pos.z>=minRise :
        z>p.pos.z && validLiftHeight(z-p.pos.z));
      if (!heights.length) { heightBlocked=true; continue; }
      const facing = {x:Math.sign(p.facing?.x ?? 0),y:Math.sign(p.facing?.y ?? 0)};
      if (!facing.x && !facing.y) continue;
      const minLead = req.fluid ? PIPE_LEAD : 200;
      const maxLead = Math.max(3200,space.maxX-space.minX,space.maxY-space.minY) + 3200;
      const nearby=occupied.filter(b=>b.minZ<=heights.at(-1)+250 && b.maxZ>=p.pos.z-250);
      const start=[];
      function tryAxis(points,leads,curve) {
        const q=points.at(-1);
        if (pumped && space.poles?.length && !space.poles.some(t=>t.z===layout.layers[p.entry.layer].base &&
          Math.hypot(q.x-t.x,q.y-t.y,q.z+PUMP_OFFSET-t.z)<=pumpRange(req.edge==='in'))) return;
        const lanes = heights.filter(z => {
          const axis = segment(q,atZ(q,z));
          axis.fluid = req.fluid;
          return !space.boxes.some(b => intersects(axis,b,50)) &&
            !nearby.some(b=>clash(axis,b));
        });
        if (!lanes.length) return;
        if (!curve && (req.fluid || points.length>2)) {
          const nodes=req.fluid ? pipePath([...points,atZ(q,lanes[0])]) : splinePath(points);
          curve=splineSpans(nodes,req.fluid).slice(1,-1);
          if (curve.some(s=>space.boxes.some(b=>intersects(s,b,50)) || nearby.some(b=>clash(s,b)))) return;
        }
        const shaft = segment(q,atZ(q,lanes.at(-1)));
        shaft.fluid = req.fluid;
        return {port:p,q,points,shaft,curve,reserved:[...leads,shaft,...(curve??[])],lanes:req.fluid ? lanes : [...lanes].reverse()};
      }
      for (let d=Math.ceil(minLead/100)*100; d<=maxLead; d+=100) {
        const q = {x:p.pos.x+facing.x*d,y:p.pos.y+facing.y*d,z:p.pos.z};
        const lead = markJoints({...segment(p.pos,q),fluid:req.fluid},[p]);
        if (space.boxes.some(b => intersects(lead,b,50) && !portExit(p,b)) ||
          nearby.some(b => clash(lead,b) && !portContact(p,b,space))) break;
        if (req.fluid) {
          const tangent = {...q,x:q.x-facing.x*PIPE_RADIUS,y:q.y-facing.y*PIPE_RADIUS};
          if (space.boxes.some(b=>intersects(segment(tangent,q),b,50))) continue;
        }
        const direct=tryAxis([p.pos,q],[lead]);
        if (direct) yield direct;
        start.push({q,lead});
      }
      for (const {q,lead} of start) for (const sign of [-1,1]) {
        for (let d=req.fluid ? Math.ceil(PIPE_BRIDGE/100)*100 : 200;d<=maxLead;d+=100) {
          const turn={x:q.x-facing.y*sign*d,y:q.y+facing.x*sign*d,z:q.z};
          const sideLead={...segment(q,turn),fluid:req.fluid};
          if (space.boxes.some(b=>intersects(sideLead,b,50)) || nearby.some(b=>clash(sideLead,b))) break;
          const bent=tryAxis([p.pos,q,turn],[lead,sideLead]);
          if (bent) yield bent;
        }
      }
      if (!req.fluid) for (const {box,points} of portBypasses(p,space)) {
        const pieces=splineSpans(splinePath(points),false);
        if (pieces.some((s,i)=>space.boxes.some(b=>b!==box && intersects(s,b,50) && !(i===0 && b.attachment && portExit(p,b))) ||
          nearby.some(b=>clash(s,b) && (i!==0 || !portContact(p,b,space))))) continue;
        // 已逐段核验本机绕管带，竖轴仍须避开包括本机在内的全部净空盒。
        const bent=tryAxis(points,[],pieces);
        if (bent) yield bent;
      }
    }
    return heightBlocked ? '无可达航道高度' : req[side].length ? '无安全引出空间' : '缺少匹配的自由端口';
  }
  function reserve(lead) {
    used.add(lead.port);
    occupied.push(...lead.reserved);
  }
  function release(lead) {
    used.delete(lead.port);
    occupied.splice(occupied.indexOf(lead.reserved[0]),lead.reserved.length);
  }
  function first(req,side) {
    const {done,value}=leads(req,side).next();
    if (done) throw new Error(`${req.item}: ${side} ${value} (${req[side].map(p=>`g${p.entry.group}.${p.name}`).join(',')})`);
    return value;
  }
  function directBelt(req) {
    if (req.fluid || !(req.from[0]?.entry.group<0 && req.to[0]?.entry.group<0)) return;
    for (const from of req.from) for (const to of req.to) {
      const a=from.pos,b=to.pos,{x,y}=from.facing;
      if (used.has(from) || used.has(to) || a.z!==b.z || x!==-to.facing.x || y!==-to.facing.y ||
          (x ? a.y!==b.y : a.x!==b.x) || (b.x-a.x)*x+(b.y-a.y)*y<200) continue;
      const span=markJoints(segment(a,b),[from,to]);
      if (space.boxes.some(o=>intersects(span,o,50) && !portExit(from,o) && !portExit(to,o)) ||
          hitsPole(span,space) || occupied.some(o=>clash(span,o))) continue;
      occupied.push(span);
      used.add(from);
      used.add(to);
      return {...req,from,to,points:[a,b],passthroughs:[]};
    }
  }
  function planBatch(batch,priority=new Set(),round=0) {
    const guards=new Map(),uses=new Map();
    for(const req of batch) for(const side of ['from','to']) {
      const options=req[side].map(p=>leads(req,side,[p]).next().value).filter(t=>t.q);
      for(const t of options) {
        const record=uses.get(t.port)??{count:0,options,lead:t};
        record.count++;
        uses.set(t.port,record);
      }
    }
    for(const [port,{count,options,lead}] of uses) if(count>=options.length) {
      const guard=lead.reserved[0];
      guards.set(port,guard);
      occupied.push(guard);
    }
    const jobs=[],routes=[];
    for (const req of batch) {
      for(const p of [...req.from,...req.to]) if(guards.has(p)) {
        occupied.splice(occupied.indexOf(guards.get(p)),1);
        guards.delete(p);
      }
      const direct=directBelt(req);
      if (direct) { routes.push(direct); continue; }
      let a=first(req,'from');
      reserve(a);
      const target=leads(req,'to').next();
      let b=target.value;
      if (!target.done) reserve(b);
      else {
        release(a);
        b=first(req,'to');
        const pair=retry(req,a,b,true);
        if (!pair) throw new Error(`${req.item}: to ${target.value}`);
        ({a,b}=pair);
      }
      if (req.fluid && !req.pump && a.port.entry.layer===b.port.entry.layer) {
        const low=a.lanes.find(z=>b.lanes.includes(z));
        if (low!==undefined) a.shaft.maxZ=b.shaft.maxZ=low;
      }
      jobs.push({req,a,b});
    }
    // 核电地面口的升降机只够到最低两档，先跨接，再让冷却水主干从其上方通过。
    const rank=({req,a,b})=>!req.fluid && [a,b].some(t=>t.port.entry.slug==='nuclear-power-plant') ? -2 : priority.has(req) ? -1 : 0;
    jobs.sort((a,b)=>rank(a)-rank(b));
    const deferred=[];
    for(let {req,a,b} of jobs) {
      let route = bridge(a,b,req.fluid);
      if (!route) {
        release(b);
        release(a);
        const pair=retry(req,a,b);
        if (!pair && !priority.has(req) && round<4) {
          reserve(a);
          reserve(b);
          deferred.push(req);
          continue;
        }
        if (!pair) throw new Error(`${req.item}: 无安全航道或外围竖井 (${a.port.entry.layer}→${b.port.entry.layer}) g${a.port.entry.group}→g${b.port.entry.group} ${JSON.stringify([a.q,b.q,a.lanes,b.lanes])}`);
        ({a,b,route}=pair);
      }
      const {path,pieces}=route;
      a.shaft.maxZ = path[0].z;
      b.shaft.maxZ = path.at(-1).z;
      occupied.push(...pieces);
      routes.push({...req,from:a.port,to:b.port,points:[...a.points,...path,...b.points.reverse()],passthroughs:route.passthroughs??[]});
    }
    if (deferred.length) {
      occupied.length=space.occupied.length;
      used.clear();
      for (const req of deferred) priority.add(req);
      return planBatch(batch,priority,round+1);
    }
    return routes;
  }
  function deck(start,end,fluid) {
    const reach=fluid ? PIPE_RADIUS : 0;
    for (const z of start.lanes) {
      if (end.lanes && !end.lanes.includes(z)) continue;
      // 同层管道只预占到首选低航道，改走高处时须复核整段新增竖轴。
      if (fluid && [start,end].some(lead=>{
        if (!lead.shaft || z<=lead.shaft.maxZ) return false;
        const extra={...lead.shaft,minZ:lead.shaft.maxZ,maxZ:z};
        return occupied.some(s=>!lead.reserved.includes(s) && clash(extra,s));
      })) continue;
      const a = atZ(start.q,z), b = atZ(end.q,z);
      const blocked = occupied.filter(s => s !== start.shaft && s !== end.shaft && s.maxZ+250>z-reach && s.minZ-250<z+reach &&
        !start.curve?.includes(s) && !end.curve?.includes(s));
      const boxes = space.boxes.filter(s => s.maxZ+50>=z-reach && s.minZ-50<=z+reach);
      const min = fluid ? PIPE_BRIDGE : 200;
      const obstructed = s => boxes.some(o=>intersects(s,o,50)) || blocked.some(o=>clash(s,o));
      function tryPath(path,avoid) {
        if (path.some((p,i) => i && distance(p,path[i-1]) < min)) return;
        const legs=spans(path);
        if (legs.some(s=>obstructed({...s,fluid}))) return;
        if (avoid) for (let i=2;i<legs.length;i++) for (let j=0;j<i-1;j++) {
          if (intersects(legs[i],legs[j],0.01)) { avoid.push(path[i]); return; }
        }
        // 管道两端还要转入竖井；竖井直段已单独检查和占位。
        const pieces=fluid ? splineSpans(pipePath([start.q,...path,end.q]),true).slice(1,-1)
          : splineSpans(splinePath(path),false);
        const bad=pieces.find(obstructed);
        if (!bad) return {path,pieces};
        if (avoid) {
          const center={x:(bad.minX+bad.maxX)/2,y:(bad.minY+bad.maxY)/2,z};
          avoid.push(path.slice(1,-1).sort((p,q)=>distance(p,center)-distance(q,center))[0]);
        }
      }
      for (const path of horizontal(a,b,space,min)) {
        const route=tryPath(path);
        if (route) return route;
      }
      const avoid=[];
      for (let i=0;i<5;i++) {
        const path=detour(a,b,blocked,boxes,fluid,min,i?space:null,avoid);
        if (!path) { if (i) break; continue; }
        const route=tryPath(path,avoid);
        if (route) return route;
        if (!avoid.at(-1)) break;
      }
    }
  }
  function changeLane(a,b) {
    const lanes=space.lanes[a.port.entry.layer].slice().reverse();
    if (lanes.length<2) return;
    const blocked=occupied.filter(s=>s!==a.shaft && s!==b.shaft && s.maxZ+250>lanes.at(-1) && s.minZ-250<lanes[0]);
    const boxes=space.boxes.filter(s=>s.maxZ+50>=lanes.at(-1) && s.minZ-50<=lanes[0]);
    const avoid=[];
    for (let i=0;i<5;i++) {
      const path=detour({...a.q,lanes:a.lanes},{...b.q,lanes:b.lanes},blocked,boxes,false,200,i?space:null,avoid,lanes);
      if (!path) { if (i) break; continue; }
      const pieces=splitVertical(path).flatMap(p=>p.kind==='lift' ? segment(p.a,p.b) : splineSpans(splinePath(p.pts),false));
      const self=[segment(a.q,path[0]),...pieces,segment(path.at(-1),b.q)];
      const bad=pieces.find(s=>boxes.some(o=>intersects(s,o,50)) || blocked.some(o=>clash(s,o))) ??
        self.find((s,i)=>self.some((other,j)=>j<i-1 && intersects(s,other,0.01)));
      if (!bad) return {path,pieces};
      const center={x:(bad.minX+bad.maxX)/2,y:(bad.minY+bad.maxY)/2,z:(bad.minZ+bad.maxZ)/2};
      const corner=path.slice(1,-1).sort((p,q)=>distance(p,center)-distance(q,center))[0];
      if (!corner) break;
      avoid.push(corner);
    }
  }
  function bridge(a,b,fluid) {
    if (a.port.entry.layer === b.port.entry.layer) return deck(a,b,fluid) ?? (!fluid && changeLane(a,b));
    const start=a.lanes[0], end=b.lanes[0], sign=Math.sign(end-start);
    const floors=[...space.floors.keys()].filter(z=>(z-start)*(z-end)<0).sort((x,y)=>sign*(x-y));
    well: for (const site of wells(a,b,space,floors,fluid)) {
      const {x,y,planes}=site;
      let checked=false;
      for (const z of a.lanes) {
        let first;
        for (const endZ of b.lanes) {
          const shaft=shaftPath({x,y,z},endZ,site,fluid);
          if (!shaft) continue;
          const passthroughs=shaft.filter(p=>planes.includes(p.z)).map(position=>({position,floorZ:position.z,yaw:0}));
          // 首孔由 wells 验过；后续孔相对首孔的错轴只取决于板间距和方向。
          if (!checked && passthroughs.slice(1).some(h=>!fitsHole(space,h.position,fluid))) continue well;
          checked=true;
          const verticals=spans(shaft).map(s=>({...s,fluid}));
          if (verticals.some((s,i)=>space.boxes.some(o=>intersects(s,o,50) &&
              !(o.tiles && passthroughs.some(h=>o===space.floors.get(h.floorZ) && (h.position===shaft[i] || h.position===shaft[i+1])))) ||
              occupied.some(o=>clash(s,o)))) continue;
          first??=deck(a,{q:atZ(shaft[0],endZ),lanes:[z]},fluid);
          if (!first) break;
          const last=deck(b,{q:atZ(shaft.at(-1),z),lanes:[endZ]},fluid);
          if (last) return {path:[...first.path,...shaft.slice(1,-1),...last.path.reverse()],passthroughs,
            pieces:[...first.pieces,...verticals,...last.pieces]};
        }
      }
    }
  }
  function* alternatives(req,a,b) {
    const budget=16;
    const choices={from:[],to:[]};
    const remaining=[];
    for (const side of ['to','from']) {
      const old=side==='to'?b:a;
      const pair=choice=>side==='to' ? [a,choice] : [choice,b];
      function* changed(ports) {
        for (const choice of leads(req,side,ports)) {
          if (choice.port!==old.port || distance(choice.q,old.q)>=EPS) yield choice;
        }
      }
      // 轮流取有效引线分配双端名额，单端重试仍按原端口顺序。双端最多 16×16 次。
      const ports=req[side], queue=ports.map(port=>changed([port])), picked=choices[side];
      if (a.port.entry.layer!==b.port.entry.layer) remaining.push({pair,leads:queue.slice()});
      let i=0;
      for (;i<queue.length && picked.length<budget;i++) {
        const step=queue[i].next();
        if (step.done) continue;
        picked.push(step.value);
        queue.push(queue[i]);
      }
      picked.sort((x,y)=>ports.indexOf(x.port)-ports.indexOf(y.port));
      for (const choice of picked) yield pair(choice);
      // 候选口多于预算时，剩余端口仍各有一次单端机会。
      for (;i<ports.length;i++) {
        const step=queue[i].next();
        if (!step.done) yield pair(step.value);
      }
    }
    for (const x of choices.from) for (const y of choices.to) yield [x,y];
    // 跨层保留原有单端搜索范围，双端组合用尽后再续查较远的引线。
    for (const {pair,leads} of remaining) for (const candidates of leads) {
      for (const choice of candidates) yield pair(choice);
    }
  }
  function retry(req,a,b,reserveOnly=false) {
    for (const [x,y] of alternatives(req,a,b)) {
      if (x.port===y.port || x.reserved.some(s=>y.reserved.some(t=>clash(s,t)))) continue;
      reserve(x);
      reserve(y);
      if (reserveOnly) return {a:x,b:y};
      const route=bridge(x,y,req.fluid);
      if (route) return {a:x,b:y,route};
      release(y);
      release(x);
    }
  }
  return planBatch(requests);
}
