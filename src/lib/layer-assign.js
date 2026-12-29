// 跨组布线的高度层分配：冲突图贪心着色（VLSI/PCB routing 的标准做法）。
// 每条跨组线先算水平走向（L 形折线），两条线水平交叉 → 冲突 → 分到不同高度层；
// 不交叉的线共享同一层，层间隔 4 米。这样避免同层内交叉/重叠侵入。

import { PIPE_RADIUS, PIPE_LEAD, PIPE_BRIDGE, PUMP_RISE, pipePath } from './pipe.js';
import { fittingPorts, rotQ } from './ports.js';
import { sampleSpline, splinePath } from './belt.js';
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
  return floor?.maxZ-floor?.minZ===100 && cell?.tiles.some(t=>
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
export function clash(a,b) {
  const gap=!!a.fluid!==!!b.fluid ? PIPE_BELT_GAP-0.1 : 199.9;
  if (!intersects(a,b,vertical(a)||vertical(b) ? gap : 199.9,gap)) return false;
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

// tempz1.sbp：同向两台普通升降机错开 6 m，以水平带连接相向的嘴。
function shaftPath(start, z, outward, fluid) {
  const dz=z-start.z;
  if (fluid) return Math.abs(dz)>=2*PIPE_RADIUS+60 ? [start,atZ(start,z)] : null;
  const count=Math.ceil(Math.abs(dz)/MAX_LIFT);
  const path=[start];
  for (let i=1;i<=count;i++) {
    const a=path.at(-1), b=atZ(a,start.z+100*Math.round(dz*i/(100*count)));
    if (!validLiftHeight(b.z-a.z)) return null;
    path.push(b);
    if (i<count) path.push({...b,x:b.x+outward*600});
  }
  return count && path.at(-1).z===z ? path : null;
}

// 先留出所有端口的引线和竖轴，避免前一条长线封死后续唯一的出口。
export function planRoutes(requests, layout, game, objects) {
  const space = routeSpace(layout,game,objects);
  const occupied = [...space.occupied], used = new Set();
  function* leads(req,side) {
    let heightBlocked=false;
    const minRise=req.pump && side==='from' ? PUMP_RISE : PIPE_BRIDGE;
    for (const p of req[side]) {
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
        const lead = {...segment(p.pos,q),fluid:req.fluid};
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
    return lead;
  }
  function lead(req,side) {
    const {done,value}=leads(req,side).next();
    if (done) throw new Error(`${req.item}: ${side} ${value}`);
    return reserve(value);
  }
  const jobs = requests.map(req => ({req,a:lead(req,'from'),b:lead(req,'to')}));
  function deck(start,end,fluid) {
    const reach=fluid ? PIPE_RADIUS : 0;
    for (const z of start.lanes) {
      if (end.lanes && !end.lanes.includes(z)) continue;
      const a = atZ(start.q,z), b = atZ(end.q,z);
      const blocked = occupied.filter(s => s !== start.shaft && s !== end.shaft && s.maxZ+250>z-reach && s.minZ-250<z+reach &&
        !start.curve?.includes(s) && !end.curve?.includes(s));
      const boxes = space.boxes.filter(s => s.maxZ+50>=z-reach && s.minZ-50<=z+reach);
      const min = fluid ? PIPE_BRIDGE : 200;
      const obstructed = s => boxes.some(o=>intersects(s,o,50)) || blocked.some(o=>clash(s,o));
      for (const path of horizontal(a,b,space,min)) {
        if (path.some((p,i) => i && distance(p,path[i-1]) < min)) continue;
        if (spans(path).some(s=>obstructed({...s,fluid}))) continue;
        // 管道两端还要转入竖井；竖井直段已单独检查和占位。
        const pieces=fluid ? splineSpans(pipePath([start.q,...path,end.q]),true).slice(1,-1)
          : splineSpans(splinePath(path),false);
        if (!pieces.some(obstructed)) return {path,pieces};
      }
    }
  }
  function bridge(a,b,fluid) {
    if (a.port.entry.layer === b.port.entry.layer) return deck(a,b,fluid);
    const sides = [space.minX-600,space.maxX+600].sort((u,v)=>Math.abs(a.q.x+b.q.x-2*u)-Math.abs(a.q.x+b.q.x-2*v));
    const middle = Math.round((a.q.y+b.q.y)/200)*100;
    for (const x of sides) for (let d=0; d<=8000; d+=400) {
      const ys = d ? [middle-d,middle+d] : [a.q.y,b.q.y,middle];
      for (const y of ys) {
        for (const z of a.lanes) {
          const first=deck(a,{q:{x,y,z:b.lanes[0]},lanes:[z]},fluid);
          if (!first) continue;
          for (const endZ of b.lanes) {
            const shaft=shaftPath(first.path.at(-1),endZ,x<space.minX?-1:1,fluid);
            if (!shaft) continue;
            const verticals=spans(shaft).map(s=>({...s,fluid}));
            if (verticals.some(s=>occupied.some(o=>clash(s,o)) || space.boxes.some(o=>intersects(s,o,50)))) continue;
            const last=deck(b,{q:atZ(shaft.at(-1),z),lanes:[endZ]},fluid);
            if (last) return {path:[...first.path,...shaft.slice(1,-1),...last.path.reverse()],
              pieces:[...first.pieces,...verticals,...last.pieces]};
          }
        }
      }
    }
  }
  return jobs.map(({req,a,b}) => {
    let route = bridge(a,b,req.fluid);
    for (const side of ['to','from']) {
      if (route) break;
      const old=side==='to'?b:a;
      used.delete(old.port);
      occupied.splice(occupied.indexOf(old.reserved[0]),old.reserved.length);
      for (const choice of leads(req,side)) {
        if (choice.port===old.port && distance(choice.q,old.q)<EPS) continue;
        reserve(choice);
        route=side==='to'?bridge(a,choice,req.fluid):bridge(choice,b,req.fluid);
        if (route) {
          if (side==='to') b=choice; else a=choice;
          break;
        }
        occupied.splice(-choice.reserved.length);
        used.delete(choice.port);
      }
      if (!route) reserve(old);
    }
    if (!route) throw new Error(`${req.item}: 无安全航道或外围竖井 (${a.port.entry.layer}→${b.port.entry.layer})`);
    const {path,pieces}=route;
    a.shaft.maxZ = path[0].z;
    b.shaft.maxZ = path.at(-1).z;
    occupied.push(...pieces);
    return {...req,from:a.port,to:b.port,points:[...a.points,...path,...b.points.reverse()]};
  });
}
