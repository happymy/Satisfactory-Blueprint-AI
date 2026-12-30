// 自检：真实 FactorioLab 导出能不能 100% 解析，并且每条数据都能落到 game.json 的机器/配方上。
// 用法: node scripts/check-csv.mjs [csv路径]
import fs from 'node:fs';
import { parseFactoriolabCsv, parseNumber } from '../src/lib/csv.js';
import { buildSpec, totalCost, MAX_CLOCK } from '../src/lib/spec.js';

const file = process.argv[2] ?? 'doc/factoriolab_list.csv';
const game = JSON.parse(fs.readFileSync('src/data/game.json', 'utf8'));
const csv = parseFactoriolabCsv(fs.readFileSync(file, 'utf8'));

const fails = [];
const assert = (ok, msg) => {
  if (!ok) fails.push(msg);
};

assert(csv.skipped.length === 0, `有 ${csv.skipped.length} 行没解析出 Item`);
assert(csv.steps.length > 0, '没有解析出任何工段');
assert(csv.version === 12, `CSV 版本是 ${csv.version}，预期 12（游戏 1.2）`);
assert(csv.targets.length > 0, '没有目标物品');

// parseNumber 的边界：Excel 公式前缀、分数、尾部空格、空值
assert(parseNumber('=7.5') === 7.5, '=7.5 解析失败');
assert(parseNumber('5/18') === 5 / 18, '分数解析失败');
assert(parseNumber('"4 "') === 4 || parseNumber('4 ') === 4, '带空格的整数解析失败');
assert(parseNumber('') === null, '空值应解析为 null');
assert(parseNumber('abc') === null, '非法值应解析为 null');

const { steps, problems } = buildSpec(csv, game);
for (const p of problems) fails.push(p);
const shared = csv.steps.filter(s => s.outputShare < 1).map(s => s.item);
if (shared.length || csv.supplements.length) {
  console.warn('换算风险：生成器按主行配方折算全部 Items，未按 Outputs 分摊主副产量。');
  if (shared.length) console.warn(`  主行份额不足 100%：${shared.join('、')}`);
  for (const {item,recipe} of csv.supplements) console.warn(`  ${item}：空 Item 补充配方 ${recipe} 未单独布置`);
}

for (const s of steps) {
  assert(s.count >= 1, `${s.item}: 台数 ${s.count} 非法`);
  const clocks = s.clocks ?? [s.clock];
  assert(clocks.length === s.count, `${s.item}: 时钟数 ${clocks.length} ≠ 台数 ${s.count}`);
  assert(clocks.every((c) => c > 0 && c <= MAX_CLOCK + 1e-9), `${s.item}: 有时钟超出 (0,250%]：${clocks.join('/')}`);
  if (s.raw) continue; // 采矿/抽水：产能由矿脉决定，公式不适用
  // 反算：Σ时钟 × 基准产能 必须等于 CSV 给的产量
  // （时钟写盘精度是 0.01%，所以允许 count×base×0.005% 的取整误差）
  const base = (game.recipes[s.recipe].out[s.item] * 60) / game.recipes[s.recipe].time;
  const sum = clocks.reduce((a, c) => a + c, 0);
  assert(Math.abs(sum * base - s.rate) <= s.count * base * 5e-5 + 1e-9, `${s.item}: Σ时钟×基准 ≠ 产量`);
  assert(s.inputs.length > 0, `${s.item}: 没有输入（配方数据缺失？）`);
  for (const i of s.inputs) assert(i.rate >= 0, `${s.item}: 输入 ${i.item} 速率为负`);
}

const cost = totalCost(steps, game);
const made = steps.filter((s) => !s.raw);
const overclocked = made.filter((s) => (s.calculatorClock ?? 0) > 1 + 1e-9);
console.log(
  `CSV: ${csv.steps.length} 行 = ${made.length} 个加工工段 + ${steps.length - made.length} 个原料点 + ${csv.byproducts.length} 个副产物 / 目标 ${csv.targets.length} / 版本 ${csv.version}`,
);
for (const s of steps) {
  const clocks = s.clocks ?? [s.clock];
  const same = clocks.every((c) => c === clocks[0]);
  const plan = s.raw
    ? '（原料）'
    : `${String(s.count).padStart(3)} 台 × ${
        same ? `${(clocks[0] * 100).toFixed(1)}%` : `${Math.round(clocks[0] * 100)}%（末台 ${(clocks.at(-1) * 100).toFixed(1)}%）`
      }`;
  const calc =
    !s.raw && overclocked.includes(s)
      ? `   计算器 ${s.calculatorCount.toFixed(2)} 台 ≈ ${(s.calculatorClock * 100).toFixed(0)}%`
      : '';
  console.log(`  ${s.item.padEnd(24)} ${plan.padEnd(18)} ${s.rate.toFixed(2).padStart(9)}/min  ${s.machineName}${calc}`);
}
console.log(
  `建造材料: ${cost.size} 种 / 共 ${Math.ceil([...cost.values()].reduce((a, b) => a + b, 0))} 件（写入 header.itemCosts）`,
);

if (fails.length) {
  console.error(`\n自检失败 ${fails.length} 项：`);
  for (const f of fails) console.error(`  - ${f}`);
  process.exit(1);
}
console.log('\n自检通过：全部工段都能落到 game.json 的机器与配方上');
