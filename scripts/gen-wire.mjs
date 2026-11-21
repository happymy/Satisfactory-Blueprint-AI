// 组内布线：同产品、同运力组、同排且净空盒紧贴的相邻机器之间生成正交带/管连接。
// 用法: node scripts/gen-wire.mjs <布局蓝图.sbp> --name <名字>
// 输入布局蓝图 + tmp/<名字>-layout.json（由 gen-group --dump 生成）。
import fs from 'node:fs';
import { Parser } from '@etothepii/satisfactory-file-parser';
import { collectPorts } from '../src/lib/ports.js';
import { FLUIDS } from '../src/lib/layout-redo.js';

/**
 * 识别同组相邻块并配对端口。
 * @param {object[]} entries layout.json 的 entries（含 item/slug/layer/runGroup/row/bounds/machineMinX/MaxX/objects）
 * @param {Map<number, object>|null} portsByGroup 测试用：group→{solidIn,solidOut,fluidIn,fluidOut}；实际传 null 从蓝图算
 * @param {Map<string,object>} objByName 蓝图对象 by instanceName（portsByGroup 为 null 时用）
 * @returns {object[]} links: {from:{entry,port,group,item,runGroup,row,slug}, to:{...}, kind:'solid'|'fluid', item}
 */
export function findGroupLinks(entries, portsByGroup = null, objByName = null) {
  const links = [];
  const bucket = new Map();
  for (const e of entries) {
    if (e.slug === 'nuclear-power-plant') continue; // 核电不布线（无配方、端口语义不清）
    const k = `${e.item}|${e.runGroup ?? 0}|${e.row}|${e.layer}`;
    if (!bucket.has(k)) bucket.set(k, []);
    bucket.get(k).push(e);
  }
  const portsOf = (e) => {
    if (portsByGroup?.has(e.group)) return portsByGroup.get(e.group);
    if (!objByName) return null;
    const objs = e.objects.map((n) => objByName.get(n)).filter(Boolean);
    return collectPorts({ bounds: e.bounds, objects: objs });
  };
  for (const arr of bucket.values()) {
    arr.sort((a, b) => a.bounds.minX - b.bounds.minX);
    for (let i = 1; i < arr.length; i++) {
      const a = arr[i - 1], b = arr[i];
      // 净空盒世界坐标：块 bbox minX + machineMinX/MaxX（相对值）
      const aMax = a.bounds.minX + (a.machineMaxX ?? a.bounds.maxX - a.bounds.minX);
      const bMin = b.bounds.minX + (b.machineMinX ?? 0);
      if (bMin - aMax > 0) continue; // 有间隔 → 不同组
      const pa = portsOf(a), pb = portsOf(b);
      if (!pa || !pb) continue;
      // 固体：上一块 solidOut → 下一块 solidIn；液体：fluidOut → fluidIn（筛 facing.x≠0）
      for (const [outKey, inKey, kind] of [['solidOut', 'solidIn', 'solid'], ['fluidOut', 'fluidIn', 'fluid']]) {
        const outs = (pa[outKey] || []).filter((p) => kind === 'solid' || (p.facing?.x ?? 0) !== 0);
        const ins = (pb[inKey] || []).filter((p) => kind === 'solid' || (p.facing?.x ?? 0) !== 0);
        if (!outs.length || !ins.length) continue;
        const yCmp = (p) => p.pos.y;
        const out = [...outs].sort((x, y) => yCmp(x) - yCmp(y))[0];
        const inp = [...ins].sort((x, y) => yCmp(x) - yCmp(y))[0];
        links.push({
          from: { entry: a, port: out, group: a.group, item: a.item, runGroup: a.runGroup, row: a.row, slug: a.slug },
          to: { entry: b, port: inp, group: b.group, item: b.item, runGroup: b.runGroup, row: b.row, slug: b.slug },
          kind, item: a.item,
        });
      }
    }
  }
  return links;
}

// main 在 Task 4 实现；先导出函数供测试。
if (process.argv[1]?.endsWith('gen-wire.mjs')) {
  console.error('gen-wire: main 尚未实现（Task 4）');
}
