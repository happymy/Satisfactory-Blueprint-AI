// 跨组/跨层布线的物料流模型：从 CSV + game.json 构造 物料 → {producers[], consumers[]}。
// 流量以 game.json 配方为准（复用 buildSpec），配方键 ≠ 产品名，故按 out[in] 包含关系匹配。
import { parseFactoriolabCsv } from './csv.js';
import { buildSpec } from './spec.js';
import { FLUIDS, GASES } from './layout-redo.js';

/**
 * @param {string} csvText FactorioLab CSV 全文
 * @param {object} game game.json
 * @param {object[]} entries layout.json 的 entries（item/layer/group/runGroup）
 * @param {object[]} [objects] 蓝图对象；提供时核对每个工段的实际配方，空数组也表示应核对
 * @returns {{flow: Map, specs: object[], problems: string[], byItem: Map, clocks: Map}}
 */
export function buildMaterialFlow(csvText, game, entries, objects) {
  const csv = parseFactoriolabCsv(csvText);
  const { steps, problems } = buildSpec(csv, game, entries.some(e=>e.recycle));
  if (!csv.steps.length || csv.skipped.length) problems.push('CSV 工段缺失或存在未解析行');
  const byItem = new Map();
  for (const s of steps) if (!byItem.has(s.item)) byItem.set(s.item,s);
  const byName = objects === undefined ? null : new Map(objects.map(o => [o.instanceName, o]));
  const clocks = new Map();
  const flow = new Map();
  const put = (item, key, entry) => {
    if (!flow.has(item)) flow.set(item, { producers: [], consumers: [], fluid: FLUIDS.has(item) });
    const arr = flow.get(item)[key];
    if (!arr.includes(entry)) arr.push(entry);
  };
  const byStep = new Map(), byGroup = new Map();
  for (const e of entries) {
    const matches=steps.filter(s=>!s.raw && s.item===e.item && (e.recipe===undefined || e.recipe===s.recipe));
    if (matches.length!==1) {
      problems.push(`${e.item}: 布局中存在 CSV 未声明的工段或配方不唯一`);
      continue;
    }
    const [s]=matches;
    byGroup.set(e.group,s);
    if (!byStep.has(s)) byStep.set(s,[]);
    byStep.get(s).push(e);
    for (const inp of s.inputs) put(inp.item,'consumers',e);
    for (const out of s.outputs) put(out.item,'producers',e);
  }
  for (const [s, es] of byStep) {
    const {item}=s;
    const actual = [];
    for (const e of es) {
      if (e.slug && e.slug !== s.machine)
        problems.push(`${item}: 布局机器 ${e.slug} 与 CSV 不符（应为 ${s.machine}）`);
      if (!byName) continue;
      const block = (e.objects ?? []).map(name => byName.get(name));
      const machines = block.filter(o => o?.typePath === s.machinePath);
      if (!machines.length || block.includes(undefined)) {
        problems.push(`${item}: g${e.group} 缺少 ${s.machine} 机器或布局对象`);
        continue;
      }
      const values = machines.map(m => m.properties?.mPendingPotential?.value ?? 1);
      actual.push(...values);
      clocks.set(e, values.reduce((sum,c) => sum + c, 0));
      for (const machine of machines) {
        const recipe = machine.properties?.mCurrentRecipe?.value?.pathName;
        if (!recipe && s.machine === 'nuclear-power-plant') continue;
        if (recipe !== s.recipePath)
          problems.push(`${item}: g${e.group} ${machine.instanceName} 实际配方与 CSV 不符`);
      }
    }
    if (byName) {
      const expected=s.clocks.slice().sort((a,b)=>b-a);
      actual.sort((a,b) => b-a);
      if (actual.length !== s.count) problems.push(`${item}: 实际台数 ${actual.length} 与 CSV 不符（应为 ${s.count}）`);
      else if (actual.some((c,i) => !Number.isFinite(c) || Math.abs(c-expected[i]) > 1e-5))
        problems.push(`${item}: 实际时钟分布与 CSV 产量不符`);
    }
  }
  for (const s of steps) {
    if (!s.raw && !byStep.has(s)) problems.push(`${s.item}: CSV 工段在布局中缺失（${s.recipe}）`);
  }
  // 原料（矿/油/水，无 producer 的 step）：标记，跨组布线跳过（玩家接）
  const raws = steps.filter((s) => s.raw).map((s) => s.item);
  for (const item of raws) if (flow.has(item)) flow.get(item).raw = true;
  return { flow, specs: steps, problems, byItem, byGroup, clocks };
}

/** 选主产→主消：每种物料取第一个 producer 组和第一个 consumer 组（用户定的"各一条总线"）。 */
export function primaryLinks(flow, { includeByproducts = true, skipped } = {}) {
  const links = [];
  for (const [item, f] of flow) {
    const prod = f.producers[0];
    const cons = f.consumers[0];
    const reason = f.raw ? '原料' : !cons ? '无消费组' : !prod ? '无生产组' : prod.group === cons.group ? '同组' : null;
    if (reason) { skipped?.set(item, reason); continue; }
    const secondary = prod.item !== item;
    if (secondary && !includeByproducts) { skipped?.set(item, '副产物未启用'); continue; }
    const byproduct = secondary && f.fluid && !GASES.has(item);
    links.push({ item, fluid: f.fluid, byproduct, from: prod, to: cons, sameLayer: prod.layer === cons.layer });
  }
  return links;
}
