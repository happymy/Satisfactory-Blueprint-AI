// 现成小蓝图模板的整块搬用（从 gen-flat.mjs 抽出的已验证机制）。
// 保留块内自带的带子/管道/升降机/地板，改名（组件后缀原样保留）、平移、按需旋转、
// 升档、写配方与时钟/能量碎片。不做块间布线（那是 addTransport 的职责）。
import fs from 'node:fs';
import path from 'node:path';
import { Parser } from '@etothepii/satisfactory-file-parser';
import { ensureProperty, applyClock } from './blueprint.js';

const PREFIX = 'Persistent_Level:PersistentLevel.';
const toAB = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);

/** 数带组件后缀的引用数，验证改名没吃掉后缀（丢了游戏会崩）。 */
export function countSuffixed(v) {
  if (!v || typeof v !== 'object') return 0;
  let n = 0;
  if (typeof v.pathName === 'string' && v.pathName.startsWith(PREFIX)) {
    const head = v.pathName.slice(PREFIX.length).split('.')[0];
    if (v.pathName.length > PREFIX.length + head.length) n++;
  }
  for (const x of Object.values(v)) n += countSuffixed(x);
  return n;
}

/** 块内带子/升降机/管道升到最高档（Mk6 带 / Mk2 管），否则高流量配方在块内堵死。 */
export function upgradedTransport(cls) {
  const m = /^Build_(ConveyorBelt|ConveyorLift)Mk(\d)_C$/.exec(cls);
  if (m) {
    const kind = m[1];
    if (Number(m[2]) >= 6) return null;
    return {
      cls: `Build_${kind}Mk6_C`,
      typePath: `/Game/FactoryGame/Buildable/Factory/${kind}Mk6/Build_${kind}Mk6.Build_${kind}Mk6_C`,
      recipe: `/Game/FactoryGame/Recipes/Buildings/Recipe_${kind}Mk6.Recipe_${kind}Mk6_C`,
    };
  }
  if (cls === 'Build_PipelinePump_C') return {
    cls: 'Build_PipelinePumpMk2_C',
    typePath: '/Game/FactoryGame/Buildable/Factory/PipePumpMk2/Build_PipelinePumpMK2.Build_PipelinePumpMk2_C',
    recipe: '/Game/FactoryGame/Recipes/Buildings/Recipe_PipelinePumpMK2.Recipe_PipelinePumpMK2_C',
  };
  if (cls === 'Build_Pipeline_C') return {
    cls: 'Build_PipelineMK2_C',
    typePath: '/Game/FactoryGame/Buildable/Factory/PipelineMk2/Build_PipelineMK2.Build_PipelineMK2_C',
    recipe: '/Game/FactoryGame/Recipes/Buildings/Recipe_PipelineMK2.Recipe_PipelineMK2_C',
  };
  return null;
}

const rotXY = (q, x, y) => {
  if (!q) return { x, y };
  const ix = q.w * x - q.z * y;
  const iy = q.w * y + q.z * x;
  const iz = q.x * y - q.y * x;
  const iw = -q.x * x - q.y * y;
  return { x: ix * q.w - iw * q.x - iy * q.z + iz * q.y, y: iy * q.w - iw * q.y + ix * q.z - iz * q.x };
};

/**
 * 读一份模板蓝图，算真实占地（机器按净空盒旋转后的 AABB，带子按样条点），返回 tpl。
 * @param {string} dir 模板目录
 * @param {string} file 文件名
 * @param {string} cls 机器类 short name（如 Build_ManufacturerMk1_C）
 * @param {Map} clearanceOf typePath → clearance
 * @param {Map} cache 可选缓存
 */
export function loadTemplate(dir, file, cls, clearanceOf, cache = new Map()) {
  const key = `${dir}|${file}|${cls}`;
  if (cache.has(key)) return cache.get(key);
  // 文件名带 / 视为相对仓库根的完整路径；否则拼在 dir 下
  const full = file.includes('/') || file.includes('\\') ? file : path.join(dir, file);
  if (!fs.existsSync(full)) throw new Error(`找不到模板蓝图 ${full}`);
  const cfg = full.replace(/\.sbp$/i, '.sbpcfg');
  const bp = Parser.ParseBlueprintFiles(path.basename(full, '.sbp'), toAB(fs.readFileSync(full)), toAB(fs.readFileSync(cfg)), { throwErrors: true });
  const actors = bp.objects.filter((o) => o.transform);
  const count = actors.filter((o) => (o.typePath ?? '').endsWith(`.${cls}`)).length;
  const xs = [], ys = [];
  for (const o of bp.objects) {
    const t = o.transform?.translation;
    if (!t) continue;
    const pts = o.properties?.mSplineData?.values;
    if (pts?.length) {
      for (const v of pts) { const l = v.properties.Location.value; xs.push(t.x + l.x); ys.push(t.y + l.y); }
      continue;
    }
    const c = clearanceOf.get(o.typePath);
    const isFloor = (o.typePath ?? '').includes('/Foundation/');
    if (c) {
      for (const cx of [c.min.x * 100, c.max.x * 100]) for (const cy of [c.min.y * 100, c.max.y * 100]) {
        const r = rotXY(o.transform.rotation, cx, cy); xs.push(t.x + r.x); ys.push(t.y + r.y);
      }
    } else {
      const h = isFloor ? 400 : 100;
      xs.push(t.x - h, t.x + h); ys.push(t.y - h, t.y + h);
    }
  }
  const floorObjs = bp.objects.filter((o) => o.transform && (o.typePath ?? '').includes('/Foundation/'));
  const hasFloor = floorObjs.length > 0;
  const floorZ0 = hasFloor ? Math.min(...floorObjs.map((o) => o.transform.translation.z)) : 0;
  const zShift = hasFloor ? -(floorZ0 + 50) : 0;
  const groundTiles = floorObjs.filter((o) => Math.abs(o.transform.translation.z - floorZ0) < 1).map((o) => o.transform.translation);
  const topZ = Math.max(0, ...bp.objects.filter((o) => o.transform && (o.typePath ?? '').endsWith(`.${cls}`)).map((o) => o.transform.translation.z + zShift + (clearanceOf.get(o.typePath)?.footprint?.h ?? 12) * 100));
  // 模板里生产机器的原始 yaw（取第一台）。用于算「统一朝向要转多少」：旋转角 = 目标 yaw − 原始 yaw。
  const firstMachine = bp.objects.find((o) => o.transform && (o.typePath ?? '').endsWith(`.${cls}`));
  const q = firstMachine?.transform?.rotation ?? { x: 0, y: 0, z: 0, w: 1 };
  const origYaw = Math.round(Math.atan2(2 * (q.w * q.z + q.x * q.y), 1 - 2 * (q.y * q.y + q.z * q.z)) * 180 / Math.PI);
  // 第一台机器的原点位置（多机模板取 y 最小的那台，作为下对齐参照）
  const machinesAll = bp.objects.filter((o) => o.transform && (o.typePath ?? '').endsWith(`.${cls}`));
  const firstPos = machinesAll.sort((a, b) => a.transform.translation.y - b.transform.translation.y)[0]?.transform.translation ?? { x: 0, y: 0, z: 0 };
  const minX = Math.min(...xs), minY = Math.min(...ys), maxX = Math.max(...xs), maxY = Math.max(...ys);
  // 第一台机器原点相对块包围盒左下角的偏移。布局按「机器净空盒」算间距时需要它做补偿：
  // 模板管道向外伸出，bbox 比机器宽，bbox 紧贴会让机器之间多出一段空隙。
  const machineInsetX = firstPos.x - minX;
  const tpl = {
    file, objects: bp.objects, count,
    minX, minY, maxX, maxY,
    w: maxX - minX, d: maxY - minY,
    hasFloor, zShift, groundTiles, topZ, cls, origYaw, firstPos, machineInsetX,
  };
  if (!count) throw new Error(`${file} 里没有 ${cls}`);
  cache.set(key, tpl);
  return tpl;
}

/** 绕块中心旋转 yaw（角度），返回点变换与四元数变换。 */
export function turner(tpl, yaw) {
  const cx = (tpl.minX + tpl.maxX) / 2;
  const cy = (tpl.minY + tpl.maxY) / 2;
  const h = (yaw * Math.PI) / 360; // 四元数半角
  const cz = Math.sin(h), cw = Math.cos(h); // 绕 z 的四元数（旋转角 = 2h = yaw）
  const rotateQ = (q) => {
    if (!q) return q;
    return {
      x: q.x * cw + q.y * cz,
      y: -q.x * cz + q.y * cw,
      z: q.z * cw + q.w * cz,
      w: -q.z * cz + q.w * cw,
    };
  };
  // 位置旋转必须用完整角度 yaw（cos yaw / sin yaw），和四元数旋转角一致。
  // 之前误用半角导致 yaw=180 时位置只转 90°、朝向转 180°，机器与带子/管道错位。
  const C = Math.cos((yaw * Math.PI) / 180), S = Math.sin((yaw * Math.PI) / 180);
  const turn = (p) => {
    const x = p.x - cx, y = p.y - cy;
    const ix = C * x - S * y, iy = S * x + C * y;
    return { x: cx + ix, y: cy + iy };
  };
  // 旋转后的占地尺寸/偏移
  const corners = [[tpl.minX, tpl.minY], [tpl.minX, tpl.maxY], [tpl.maxX, tpl.minY], [tpl.maxX, tpl.maxY]].map(([x, y]) => turn({ x, y }));
  const nminX = Math.min(...corners.map((p) => p.x)), nmaxX = Math.max(...corners.map((p) => p.x));
  const nminY = Math.min(...corners.map((p) => p.y)), nmaxY = Math.max(...corners.map((p) => p.y));
  return { turn, rotateQ, minX: nminX, minY: nminY, maxX: nmaxX, maxY: nmaxY, w: nmaxX - nminX, d: nmaxY - nminY, cx, cy };
}

/**
 * 把模板整块搬进蓝图：改名（组件后缀保留）、平移/旋转、升档、写配方与时钟/碎片。
 * @param {object} tpl loadTemplate 结果
 * @param {object} opts {position:{x,y,z}, yaw, serial, schema, game, step, clocks, broken:[], settings:[]}
 * @returns {objects} 改名后的对象数组（含块内带子/管道/地板/升降机原样保留）
 */
export function placeTemplate(tpl, { position, yaw = 0, serial, schema, game, step, clocks, broken = [], settings = [] }) {
  const T = turner(tpl, yaw);
  // x：块包围盒左下角落在 position.x；y：块内第一台机器原点落在 position.y（下对齐参照）
  const dx = position.x - T.minX;
  const firstRot = T.turn(tpl.firstPos);
  const dy = position.y - firstRot.y;
  const dz = position.z;
  // 自带地基的模板：x 方向地砖对齐到 800k+400 格点；y 方向不调，保证第一台机器严格下对齐到 position.y。
  let sx = 0;
  if (tpl.hasFloor) {
    const p0 = T.turn(tpl.groundTiles[0]);
    sx = 400 - ((((p0.x + dx) % 800) + 800) % 800);
  }
  const finalDx = dx + sx, finalDy = dy;
  const ownTiles = tpl.hasFloor ? tpl.groundTiles.map((g) => { const p = T.turn(g); return `${Math.round(p.x + finalDx)},${Math.round(p.y + finalDy)}`; }) : [];

  const map = new Map();
  const upgrades = new Map();
  for (const o of tpl.objects) {
    const rest = o.instanceName.slice(PREFIX.length);
    const base2 = rest.split('.')[0];
    if (base2 !== rest || map.has(base2)) continue;
    const cls = base2.replace(/_\d+$/, '');
    const up = upgradedTransport(cls);
    const newBase = `${up ? up.cls : cls}_${serial()}`;
    if (up) upgrades.set(`${PREFIX}${newBase}`, up);
    map.set(base2, newBase);
  }
  const newName = (old) => {
    const rest = old.slice(PREFIX.length);
    const dot = rest.indexOf('.');
    const b2 = dot < 0 ? rest : rest.slice(0, dot);
    return PREFIX + (map.get(b2) ?? b2) + (dot < 0 ? '' : rest.slice(dot));
  };
  const rewrite = (v) => {
    if (typeof v === 'string') {
      if (!v.startsWith(PREFIX)) return v;
      const head = v.slice(PREFIX.length).split('.')[0];
      const renamed = map.get(head);
      return renamed ? PREFIX + renamed + v.slice(PREFIX.length + head.length) : v;
    }
    if (Array.isArray(v)) return v.map(rewrite);
    if (v && typeof v === 'object') { for (const k of Object.keys(v)) v[k] = rewrite(v[k]); return v; }
    return v;
  };
  const normalizeItemState = (v) => {
    if (!v || typeof v !== 'object') return;
    if (v.itemReference && v.legacyItemStateActor !== undefined) { v.itemState = { hasValidStruct: false }; delete v.legacyItemStateActor; }
    for (const x of Object.values(v)) normalizeItemState(x);
  };
  // 模板自带的电线杆/电线不搬：它们的落点是模板作者手摆的（非地基格点），搬过来会悬空。
  // 全部电线杆/电线由 addPower 统一生成（吸附到地基格点、保证不悬空）。
  const POWER_CLS = /Build_PowerPole|Build_PowerLine/;
  const objs = [];
  for (const o of tpl.objects) {
    if (POWER_CLS.test(o.typePath ?? '')) continue;
    const c = structuredClone(o);
    normalizeItemState(c.properties);
    normalizeItemState(c.specialProperties);
    // 模板里的接线引用被删的杆会悬空；清空 mWires，由 addPower 重新登记
    if (c.properties?.mWires?.values) c.properties.mWires.values = [];
    c.instanceName = newName(o.instanceName);
    if (c.parentEntityName) c.parentEntityName = newName(c.parentEntityName);
    rewrite(c);
    const up = upgrades.get(c.instanceName);
    if (up) {
      c.typePath = up.typePath;
      const r = c.properties?.mBuiltWithRecipe?.value;
      if (r) r.pathName = up.recipe;
    }
    if (countSuffixed(c) !== countSuffixed(o)) broken.push(`${tpl.file} 的 ${o.instanceName.split('.').pop()} 引用后缀丢失`);
    if (c.transform) {
      const p = T.turn(c.transform.translation);
      c.transform.translation.x = p.x + finalDx;
      c.transform.translation.y = p.y + finalDy;
      // 自带地基砖的 y 吸附到 addFloor 的 800k+400 格点（模板砖常在 800k+200/300，
      // 南北与生成地基错开 100~200cm）。只吸附砖、不动机器，保持机器严格下对齐。
      if ((c.typePath ?? '').includes('/Foundation/')) c.transform.translation.y = Math.round((c.transform.translation.y - 400) / 800) * 800 + 400;
      c.transform.translation.z += dz + tpl.zShift;
      if (c.transform.rotation) c.transform.rotation = T.rotateQ(c.transform.rotation);
    }
    objs.push(c);
  }

  // 块内机器写配方与时钟/碎片（按 x 排序，前 N-1 台 250%、末台吃余数）
  const rec = step.recipe ? game.recipes[step.recipe] : null;
  const machines = objs.filter((o) => o.transform && (o.typePath ?? '').endsWith(`.${tpl.cls}`)).sort((a, b) => a.transform.translation.x - b.transform.translation.x);
  const shards = [];
  machines.forEach((o, i) => {
    if (rec) {
      ensureProperty(schema, o, 'mCurrentRecipe', { levelName: '', pathName: rec.path });
      if (o.properties.mCurrentRecipe.value.pathName !== rec.path) settings.push(`${step.item} 配方没写进去`);
    }
    const clock = clocks?.[i] ?? step.clock ?? 1;
    shards.push(applyClock(schema, objs, o, clock));
  });
  // 每台机器的完整 entity（实体 + 组件），供 addPower 接线用（powerComp 要在 entity.objects 里找电源组件）
  const machineEntities = machines.map((o) => ({
    objects: objs.filter((x) => x.instanceName === o.instanceName || x.instanceName.startsWith(o.instanceName + '.')),
    slug: step.machine,
  }));
  return { objects: objs, ownTiles, shards, machineEntities };
}
