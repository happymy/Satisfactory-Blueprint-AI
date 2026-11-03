// CSV 中间结构 + game.json → 生产计划（每个工段用哪台机器、几台、什么时钟、进出料多少）。
//
// 流量一律以 game.json 的配方为准（CSV 的 Inputs/Outputs 带副产物抵扣，不能直接用）：
//   基准产能 = 产物数量 × 60 / 配方耗时     （每分钟、100% 时钟、单台机器）
//   机器台数 = ceil(产量 / 基准产能)，时钟 = 产量 / (台数 × 基准产能) ∈ (0, 1]
// 不走超频：超频要能量碎片，只有"产量小到 1 台都跑不满"时才考虑，且需要碎片预算，留给后续步骤。

export const MIN_CLOCK = 0.01; // 游戏时钟下限 1%

/**
 * @param {{steps: object[], targets: {item: string, rate: number|null}[]}} csv
 * @param {{machines: object, recipes: object}} game
 */
export function buildSpec(csv, game) {
  const problems = [];
  const steps = [];

  for (const s of csv.steps) {
    const recipe = game.recipes[s.recipe];
    if (!recipe) {
      problems.push(`${s.item}: 配方 ${s.recipe} 不在 game.json 里`);
      continue;
    }
    const perCraft = recipe.out[s.item];
    if (!perCraft) {
      problems.push(`${s.item}: 配方 ${s.recipe} 不产出该物品（产物 ${Object.keys(recipe.out).join('/')}）`);
      continue;
    }
    const machine = s.machine ? game.machines[s.machine] : null;
    if (!machine) {
      problems.push(`${s.item}: 机器 ${s.machine} 不在 game.json 里`);
      continue;
    }
    if (!recipe.producers.includes(s.machine)) {
      problems.push(`${s.item}: 机器 ${s.machine} 不能生产 ${s.recipe}（可用 ${recipe.producers.join('/')}）`);
      continue;
    }
    const rate = s.rate ?? 0;
    const base = (perCraft * 60) / recipe.time;
    // 默认不超频：台数向上取整，时钟落在 (0,100%]，不需要能量碎片。
    // 计算器给的台数可能更少（它把超频也算进最优解），只记录下来供报告对比，不照抄——省碎片。
    const machineCount = Math.max(1, Math.ceil(rate / base - 1e-9));
    // 时钟取到 0.01%（游戏里能精确设到这个量级），并且不低于 1% 的下限
    const clock = Math.min(1, Math.max(MIN_CLOCK, Math.round((rate / (machineCount * base)) * 1e4) / 1e4));
    const calculatorCount = s.machineCount;
    const calculatorClock = calculatorCount ? rate / (calculatorCount * base) : null;
    // 采矿/抽水/油井这类"配方"没有输入，产能由矿脉纯度和超频决定，不是定值
    const raw = Object.keys(recipe.in).length === 0;

    const craftsPerMin = rate / perCraft;
    const inputs = Object.entries(recipe.in).map(([item, n]) => ({ item, rate: n * craftsPerMin }));
    const outputs = Object.entries(recipe.out).map(([item, n]) => ({ item, rate: n * craftsPerMin }));

    steps.push({
      item: s.item,
      rate,
      recipe: s.recipe,
      recipePath: recipe.path,
      recipeName: recipe.name,
      machine: s.machine,
      machinePath: machine.buildPath,
      machineName: machine.name,
      count: machineCount,
      clock,
      calculatorCount,
      calculatorClock,
      inputs,
      outputs,
      power: s.power,
      belt: s.belt,
      targets: s.targets,
      raw,
    });
  }

  return { steps, problems };
}

/** 汇总所有机器的建造材料（= 蓝图 header.itemCosts 的来源）。 */
export function totalCost(steps, game) {
  const cost = new Map();
  for (const step of steps) {
    for (const c of game.machines[step.machine].buildCost ?? []) {
      cost.set(c.item, (cost.get(c.item) ?? 0) + c.count * step.count);
    }
  }
  return cost;
}
