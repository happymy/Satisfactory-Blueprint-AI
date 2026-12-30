// FactorioLab 导出 CSV → 中间结构。
//
// 文件形状（实测 doc/factoriolab_list.csv）：第 1 行是导出时的 URL，第 2 行是表头，
// 之后每行 = 一个物品的生产步骤。列集合是动态的（用户勾选的列不同，导出的列就不同），
// 所以一律按表头名取列，缺列直接跳过。
//
// 注意：Inputs / Outputs 两列不是配方原始配比（FactorioLab 会按副产物做抵扣），
// 不能拿来做流量计算；流量一律由 game.json 的配方数据重新算。

/** 只处理 FactorioLab 会吐出来的几种数字形态：`=7.5`（Excel 公式）、`5/18`、`"4 "`、空。 */
export function parseNumber(raw) {
  const s = (raw ?? '').trim().replace(/^=/, '');
  if (!s) return null;
  const slash = s.indexOf('/');
  if (slash > 0) return Number(s.slice(0, slash)) / Number(s.slice(slash + 1));
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** 引号字段里可以含逗号（Inputs/Outputs），所以不能按 `,` 硬切。 */
function splitCsvLine(line) {
  const out = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      out.push(field);
      field = '';
    } else field += ch;
  }
  out.push(field);
  return out;
}

/** `slug:数量,slug:数量` → Map。显式给出的非法份额不能当成缺省 100%。 */
function parseRates(raw, strict=false) {
  const map = new Map();
  for (const part of (raw ?? '').split(',')) {
    const idx = part.indexOf(':');
    if (idx <= 0) continue;
    const n = parseNumber(part.slice(idx + 1));
    const item=part.slice(0,idx).trim();
    if (strict && (n===null || map.has(item))) map.set(item,NaN);
    else if (n !== null) map.set(item,n);
  }
  return map;
}

/**
 * @param {string} text CSV 全文
 * @returns {{version: number|null, targets: {item: string, rate: number|null}[], steps: object[], byproducts: {item: string, surplus: number|null}[], supplements: object[], skipped: string[]}}
 */
export function parseFactoriolabCsv(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 3) throw new Error('CSV 至少要有 3 行（URL / 表头 / 数据）');

  let version = null;
  let targets = [];
  try {
    const url = new URL(lines[0].trim().replace(/^"|"$/g, ''));
    version = url.searchParams.get('v') ? Number(url.searchParams.get('v')) : null;
    for (const t of url.searchParams.getAll('o')) {
      const [item, rate] = t.split('*');
      targets.push({ item, rate: parseNumber(rate) });
    }
  } catch {
    // URL 行缺失或不是 URL 就当作没有目标，后面用"没有下游"的行反推
  }

  const header = splitCsvLine(lines[1]).map((h) => h.trim());
  const col = (name) => header.indexOf(name);
  const at = (cells, name) => (col(name) >= 0 ? cells[col(name)] : undefined);

  const steps = [];
  const byproducts = [];
  const supplements = [];
  const skipped = [];
  for (const line of lines.slice(2)) {
    const cells = splitCsvLine(line);
    const item = at(cells, 'Item')?.trim();
    const recipe = at(cells, 'Recipe')?.trim();
    const outputs = parseRates(at(cells, 'Outputs'),true);
    const machine = at(cells, 'Machine')?.trim() || null;
    const machineCount = parseNumber(at(cells, 'Machines'));
    if (!item) {
      if (!outputs.size || at(cells, 'Items')?.trim() || (recipe && outputs.size!==1)) skipped.push(line.slice(0, 60));
      else for (const [product, share] of outputs) {
        if (recipe) supplements.push({ item:product, recipe, share, machine, machineCount });
        else byproducts.push({ item: product, surplus: parseNumber(at(cells, 'Surplus')) });
      }
      continue;
    }
    if (!recipe) {
      // 没有配方但有余量的行 = 副产物（如重油残渣），不是生产工段
      byproducts.push({ item, surplus: parseNumber(at(cells, 'Surplus')) });
      continue;
    }
    steps.push({
      item,
      recipe,
      outputShare: outputs.get(item),
      machine,
      rate: parseNumber(at(cells, 'Items')), // 该物品产量 /min
      machineCount,
      surplus: parseNumber(at(cells, 'Surplus')),
      belt: at(cells, 'Belt')?.trim() || null,
      beltCount: parseNumber(at(cells, 'Belts')),
      power: parseNumber(at(cells, 'Power')),
      targets: parseRates(at(cells, 'Targets')),
    });
  }

  if (!targets.length) targets = steps.filter((s) => !s.targets.size).map((s) => ({ item: s.item, rate: s.rate }));
  return { version, targets, steps, byproducts, supplements, skipped };
}
