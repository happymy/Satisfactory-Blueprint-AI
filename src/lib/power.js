// 电源布线：少量电线杆 + 每台机器一根引线。
//
// 通电要三处一致：电线对象的 specialProperties.source/target 指向两端的连接组件，
// 且两端组件的 mWires 里都登记这根线。坐标只是缓存——真实蓝图里 Locations 甚至是
// 蓝图平移前的旧世界坐标（游戏加载时按组件位置重算），所以这里只保证自洽。
import { cloneSample } from './blueprint.js';

export const POLE_PATH =
  '/Game/FactoryGame/Buildable/Factory/PowerPoleMk3/Build_PowerPoleMk3.Build_PowerPoleMk3_C';
const PREFIX = 'Persistent_Level:PersistentLevel.';

// Mk3 标称引线长度不到 100 m，取 40 m 留余量（高机器的接口位置还要往里够）
const WIRE_RANGE = 4000;
// Mk3 单杆 10 个接口，留出杆间串联的余量
const MAX_MACHINES_PER_POLE = 7;
const MAX_POLE_CONNECTIONS = 10;
const PUMP_RANGE = 6000;

const ref = (pathName) => ({ levelName: 'Persistent_Level', pathName });
const powerComp = (entity) =>
  entity.objects.find((o) => /\.(PowerInput|PowerConnection)$/.test(o.instanceName));

/**
 * 给已排好的机器接电：按行分组，每组一台杆，机器各拉一根线，杆与杆串成一张网。
 * @param {{machines: object[], placements: object[], bounds: object, aisle?: number, serial: () => number}} opts
 */
export function addPower(schema, { machines, placements, bounds, game, aisle = 600, serial }) {
  const pole = schema.buildings?.[POLE_PATH];
  if (!pole) throw new Error('schema 里没有电线杆样本，先跑 npm run extract');
  if (!schema.wire?.object) throw new Error('schema 里没有电线样本');
  if (!schema.wireRef) throw new Error('schema 里没有接线字段模板');

  const problems = [];
  const poles = [];
  const wires = [];
  const poleEntities = [];

  // 机器真实净空盒 AABB（按 yaw 旋转 clearance），用于电线杆避让——
  // 原来杆落点只吸附地砖格点，没查机器盒，17 根杆侵入机器本体。
  const yawOf = (q) => q ? Math.atan2(2*(q.w*q.z+q.x*q.y), 1-2*(q.y*q.y+q.z*q.z)) : 0;
  const machineBoxes = [];
  if (game) for (const m of machines) {
    const actor = m.objects?.[0];
    const t = actor?.transform?.translation; if (!t) continue;
    const cl = game.machines?.[m.slug]?.clearance; if (!cl) continue;
    const a = yawOf(actor.transform.rotation), cs = Math.cos(a), sn = Math.sin(a), xs = [], ys = [];
    for (const cx of [cl.min.x*100, cl.max.x*100]) for (const cy of [cl.min.y*100, cl.max.y*100]) {
      xs.push(t.x + cx*cs - cy*sn); ys.push(t.y + cx*sn + cy*cs);
    }
    machineBoxes.push({ x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys), z: t.z, cx: (xs[0]+xs[3])/2, cy: (ys[0]+ys[3])/2 });
  }
  const inside = (x, y, z, pad = 100) => machineBoxes.find((b) =>
    Math.abs(b.z - z) < 200 && x > b.x0-pad && x < b.x1+pad && y > b.y0-pad && y < b.y1+pad);
  // 就近避让：螺旋搜索最近的空地砖格点（沿边挪会在紧贴的机器间来回跳）。
  const onTile = (v) => Math.round((v - 400) / 800) * 800 + 400;
  const freePolePos = (x, y, z) => {
    const px = onTile(x), py = onTile(y);
    if (!inside(px, py, z)) return { x: px, y: py, z };
    // 从原落点向外一圈圈找最近的空格点（8 邻域螺旋，半径最大 6 格 = 48 m）
    for (let ring = 1; ring <= 6; ring++) {
      let best = null;
      for (let dx = -ring; dx <= ring; dx++) for (let dy = -ring; dy <= ring; dy++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== ring) continue;
        const cx = px + dx*800, cy = py + dy*800;
        if (inside(cx, cy, z)) continue;
        const d = dx*dx + dy*dy;
        if (!best || d < best.d) best = { x: cx, y: cy, d };
      }
      if (best) return { x: best.x, y: best.y, z };
    }
    return { x: px, y: py, z }; // 实在找不到，保持原位（极端情况）
  };

  const {connect,wireCount} = wiring(schema,serial,problems,wires);
  // 机器按"层 + 行"分组（layout 已经给了层号/行号），每组杆立在行末走廊里
  const rows = new Map();
  const zOf = (p) => p.baseZ ?? 0;
  placements.forEach((p, i) => {
    const key = `${p.layer ?? 0}|${p.row}`;
    if (!rows.has(key)) rows.set(key, []);
    rows.get(key).push({ p, machine: machines[i] });
  });

  for (const key of [...rows.keys()].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))) {
    const items = rows.get(key).sort((a, b) => a.p.aabb.minX - b.p.aabb.minX);
    const poleY = Math.max(...items.map((x) => x.p.aabb.maxY)) + aisle / 2;
    const poleZ = zOf(items[0].p);
    let group = [];

    const flush = () => {
      if (!group.length) return;
      const centerX =
        (Math.min(...group.map((x) => x.p.aabb.minX)) + Math.max(...group.map((x) => x.p.aabb.maxX))) / 2;
      const fp = freePolePos(centerX, poleY, poleZ);
      const entity = {
        ...cloneSample(pole, { serial: serial(), position: fp }),
        kind: 'pole',
      };
      poles.push(entity);
      poleEntities.push(entity);
      for (const x of group) connect(entity, x.machine);
      group = [];
    };

    for (const item of items) {
      const probe = [...group, item];
      const centerX =
        (Math.min(...probe.map((x) => x.p.aabb.minX)) + Math.max(...probe.map((x) => x.p.aabb.maxX))) / 2;
      const tooFar = probe.some((x) => {
        const mx = (x.p.aabb.minX + x.p.aabb.maxX) / 2;
        const my = (x.p.aabb.minY + x.p.aabb.maxY) / 2;
        return Math.hypot(centerX - mx, poleY - my, poleZ - zOf(x.p)) > WIRE_RANGE;
      });
      if (group.length && (tooFar || probe.length > MAX_MACHINES_PER_POLE)) {
        flush();
        group = [item];
      } else {
        group = probe;
      }
    }
    flush();
  }

  // 杆与杆串成一张网：蓝图里没有外部电源，玩家贴完只需给任意一根杆接一次电。
  // 按 z（层）分组联网——跨层不补中间杆（那会落在半空、脚下没地板）。每层各自一张网。
  const pos = (e) => e.objects[0].transform.translation;
  const layerOf = new Map();
  for (const p of poleEntities) {
    const z = Math.round(pos(p).z / 400) * 400;
    if (!layerOf.has(z)) layerOf.set(z, []);
    layerOf.get(z).push(p);
  }
  for (const groupPoles of layerOf.values()) {
    const linked = groupPoles.slice(0, 1);
    const pending = groupPoles.slice(1);
    while (pending.length) {
      let best = null;
      for (const a of linked) {
        if (wireCount(a) >= MAX_POLE_CONNECTIONS) continue;
        for (const b of pending) {
          const pa = pos(a), pb = pos(b);
          const d = Math.hypot(pa.x - pb.x, pa.y - pb.y);
          if (!best || d < best.d) best = { a, b, d };
        }
      }
      if (!best) break;
      if (best.d > WIRE_RANGE) {
        // 同层内补杆：z 固定在本层，x/y 吸附地基格点，保证脚下有砖
        const pa = pos(best.a), pb = pos(best.b);
        const steps = Math.ceil(best.d / WIRE_RANGE);
        let prev = best.a;
        for (let i = 1; i <= steps; i++) {
          const t = i / steps;
          const node = i === steps ? best.b : {
            ...cloneSample(pole, { serial: serial(), position: freePolePos(pa.x + (pb.x - pa.x) * t, pa.y + (pb.y - pa.y) * t, pa.z) }),
            kind: 'pole',
          };
          if (node !== best.b) { poles.push(node); linked.push(node); }
          connect(prev, node);
          prev = node;
        }
        linked.push(best.b);
        pending.splice(pending.indexOf(best.b), 1);
        continue;
      }
      connect(best.a, best.b);
      linked.push(best.b);
      pending.splice(pending.indexOf(best.b), 1);
    }
  }

  // 一根杆的接口数是硬上限，超了游戏里连不上
  for (const p of poles) {
    const n = (powerComp(p)?.properties.mWires?.values ?? []).length;
    if (n > MAX_POLE_CONNECTIONS) {
      problems.push(`电线杆 ${p.instanceName.slice(-6)} 接了 ${n} 根线，超过上限 ${MAX_POLE_CONNECTIONS}`);
    }
  }

  const poleTop = Math.max(bounds.maxY, ...poleEntities.map((p) => p.objects[0].transform.translation.y + 200));
  return {
    poles,
    wires,
    problems,
    bounds: { ...bounds, maxY: poleTop },
    stats: { poles: poles.length, wires: wires.length },
  };
}

function wiring(schema,serial,problems,wires) {
  const ensureWires = (comp) => {
    comp.properties ??= {};
    comp.properties.mWires ??= structuredClone(schema.wireRef);
    comp.properties.mWires.values ??= [];
    return comp.properties.mWires.values;
  };
  const wireCount = (entity) => powerComp(entity)?.properties?.mWires?.values?.length ?? 0;

  const connect = (from, to) => {
    const fromComp = powerComp(from);
    const toComp = powerComp(to);
    if (!fromComp || !toComp) {
      problems.push(`${(from.slug ?? from.className) ?? '?'} 没有电源接口`);
      return;
    }
    const a = from.objects[0].transform.translation;
    const b = to.objects[0].transform.translation;

    const w = structuredClone(schema.wire.object);
    w.instanceName = `${PREFIX}Build_PowerLine_C_${serial()}`;
    // 对象原点放在 source 端，相对坐标就是另一端的偏移
    w.transform = { rotation: { x: 0, y: 0, z: 0, w: 1 }, translation: { ...a }, scale3d: { x: 1, y: 1, z: 1 } };
    w.specialProperties = {
      type: 'PowerLineSpecialProperties',
      source: ref(fromComp.instanceName),
      target: ref(toComp.instanceName),
    };
    const inst = w.properties.mWireInstances.values[0];
    if (!inst) throw new Error('电线样本没有 WireInstance 节点');
    inst.properties.Locations[0].value = { ...a };
    inst.properties.Locations[1].value = { ...b };
    inst.properties.CachedRelativeLocations[0].value = { x: 0, y: 0, z: 0 };
    inst.properties.CachedRelativeLocations[1].value = { x: b.x - a.x, y: b.y - a.y, z: b.z - a.z };
    w.properties.mCachedLength.value = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);

    ensureWires(fromComp).push(ref(w.instanceName));
    ensureWires(toComp).push(ref(w.instanceName));
    wires.push({ objects: [w] });
  };
  return {connect,wireCount};
}

export function powerPumps(schema,pumps,objects,layers,serial) {
  const wires = [], problems = [];
  const {connect,wireCount} = wiring(schema,serial,problems,wires);
  const byName = new Map(objects.map(o=>[o.instanceName,o]));
  const poles = objects.filter(o=>o.typePath===POLE_PATH).map(o=>({objects:[o,byName.get(`${o.instanceName}.PowerConnection`)]}));
  for (const pump of pumps) {
    if (wireCount(pump)) continue;
    const a = pump.objects[0].transform.translation;
    const floor = layers.find(l=>a.z>=l.base && a.z<l.base+l.h);
    let best, limit = PUMP_RANGE;
    for (const pole of poles) {
      const b = pole.objects[0].transform.translation;
      if (b.z !== floor?.base || !pole.objects[1] || wireCount(pole) >= MAX_POLE_CONNECTIONS) continue;
      const d = Math.hypot(a.x-b.x,a.y-b.y,a.z-b.z);
      if (d <= limit) {best=pole; limit=d;}
    }
    if (!best) throw new Error(`泵 ${pump.instanceName} 附近缺少可接电杆`);
    connect(best,pump);
  }
  if (problems.length) throw new Error(problems.join('；'));
  return wires.map(w=>w.objects[0]);
}

export function auditPower(objects,layers) {
  const byName = new Map(objects.map(o=>[o.instanceName,o]));
  const wires = objects.filter(o=>o.transform && /Build_PowerLine/.test(o.typePath));
  const graph = new Map();
  for (const w of wires) {
    const ends = ['source','target'].map(k=>w.specialProperties?.[k]?.pathName);
    if (!ends[0] || ends[0]===ends[1]) throw new Error(`电线端点异常：${w.instanceName}`);
    for (const [i,name] of ends.entries()) {
      const c=byName.get(name);
      if (!byName.has(c?.parentEntityName) || c.parentEntityName!==name.slice(0,name.lastIndexOf('.')) ||
          !/\.(PowerConnection|PowerInput)$/.test(name) ||
          c.properties?.mWires?.values?.filter(v=>v.pathName===w.instanceName).length!==1)
        throw new Error(`电线两端登记不符：${w.instanceName} → ${name}`);
      if (!graph.has(name)) graph.set(name,[]);
      graph.get(name).push(ends[1-i]);
    }
  }
  const floors = new Map();
  let pumps=0, poles=0, maxLoad=0;
  for (const o of objects) {
    const name=o.instanceName;
    if ((o.properties?.mWires?.values?.length??0)!==(graph.get(name)?.length??0))
      throw new Error(`电线登记多余：${name}`);
    if (!o.transform) continue;
    const a=o.transform.translation;
    if (o.typePath===POLE_PATH) {
      const port=`${name}.PowerConnection`, count=graph.get(port)?.length??0;
      if (!byName.has(port) || count>MAX_POLE_CONNECTIONS) throw new Error(`电杆接口或容量异常：${name}`);
      if (!floors.has(a.z)) floors.set(a.z,new Set());
      floors.get(a.z).add(port);
      maxLoad=Math.max(maxLoad,count);
      poles++;
    } else if (/Build_PipelinePump/.test(o.typePath)) {
      const neighbors=graph.get(`${name}.PowerInput`)??[];
      const pole=byName.get(byName.get(neighbors[0])?.parentEntityName);
      const b=pole?.transform?.translation;
      const floor=layers.find(l=>a.z>=l.base && a.z<l.base+l.h);
      if (neighbors.length!==1 || pole?.typePath!==POLE_PATH || neighbors[0]!==`${pole.instanceName}.PowerConnection` ||
          !b || b.z!==floor?.base || Math.hypot(a.x-b.x,a.y-b.y,a.z-b.z)>PUMP_RANGE+0.01)
        throw new Error(`泵供电异常：${name}`);
      pumps++;
    }
  }
  for (const [z,ports] of floors) {
    const seen=new Set([ports.values().next().value]);
    for (const a of seen) for (const b of graph.get(a)??[]) if (ports.has(b)) seen.add(b);
    if (seen.size!==ports.size) throw new Error(`高度 ${z} cm 电杆未连通：${seen.size}/${ports.size}`);
  }
  return {pumps,poles,maxLoad};
}
