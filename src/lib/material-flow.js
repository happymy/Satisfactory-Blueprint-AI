// 跨组/跨层布线的物料流模型：从 CSV + game.json 构造 物料 → {producers[], consumers[]}。
// 流量以 game.json 配方为准（复用 buildSpec），配方键 ≠ 产品名，故按 out[in] 包含关系匹配。
import { parseFactoriolabCsv } from './csv.js';
import { buildSpec } from './spec.js';
import { FLUIDS } from './layout-redo.js';

/**
 * @param {string} csvText FactorioLab CSV 全文
 * @param {object} game game.json
 * @param {object[]} entries layout.json 的 entries（item/layer/group/runGroup）
 * @returns {{flow: Map<string, {producers: object[], consumers: object[], fluid: boolean}>, specs: object[], problems: string[]}}
 */
export function buildMaterialFlow(csvText, game, entries) {
  const csv = parseFactoriolabCsv(csvText);
  const { steps, problems } = buildSpec(csv, game);
  const byItem = new Map(steps.map((s) => [s.item, s]));
  const flow = new Map();
  const put = (item, key, entry) => {
    if (!flow.has(item)) flow.set(item, { producers: [], consumers: [], fluid: FLUIDS.has(item) });
    const arr = flow.get(item)[key];
    if (!arr.includes(entry)) arr.push(entry);
  };
  // 每个 layout entry 对应一个 step（按 item 匹配；一个 step 可能被拆成多 runGroup entry）
  const entriesByItem = new Map();
  for (const e of entries) {
    if (!entriesByItem.has(e.item)) entriesByItem.set(e.item, []);
    entriesByItem.get(e.item).push(e);
  }
  for (const [item, es] of entriesByItem) {
    const s = byItem.get(item);
    if (!s) continue;
    // 该 step 消费的物料 → 这些 entry 是 consumer；产出的物料 → producer
    for (const inp of s.inputs ?? []) for (const e of es) put(inp.item, 'consumers', e);
    for (const out of s.outputs ?? []) for (const e of es) put(out.item, 'producers', e);
  }
  // 原料（矿/油/水，无 producer 的 step）：标记，跨组布线跳过（玩家接）
  const raws = steps.filter((s) => s.raw).map((s) => s.item);
  for (const item of raws) if (flow.has(item)) flow.get(item).raw = true;
  return { flow, specs: steps, problems, byItem };
}

/** 选主产→主消：每种物料取第一个 producer 组和第一个 consumer 组（用户定的"各一条总线"）。 */
export function primaryLinks(flow, { includeByproducts = true } = {}) {
  const links = [];
  for (const [item, f] of flow) {
    if (f.raw) continue;
    // 副产物（被别的配方当原料的产出）也连；纯终端产品无 consumer 跳过
    if (!f.consumers.length) continue;
    if (!includeByproducts && f.fluid && f.producers.length > 1) continue;
    const prod = f.producers[0];
    const cons = f.consumers[0];
    if (!prod || !cons || prod.group === cons.group) continue; // 同组已布线
    // 副产物判定：该液体同时被别的配方当原料消费（有 consumer 且本身是某配方的副产物输出），
    // 或与主产品同配方产出但量更小。简化：液体且存在多条 producer（副产物常来自多配方）→ 标 byproduct。
    const byproduct = f.fluid && f.consumers.length > 0;
    links.push({ item, fluid: f.fluid, byproduct, from: prod, to: cons, sameLayer: prod.layer === cons.layer });
  }
  return links;
}
