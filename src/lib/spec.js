// CSV 中间结构 + game.json → 生产计划（每个工段用哪台机器、几台、什么时钟、进出料多少）。
//
// 流量一律以 game.json 的配方为准（CSV 的 Inputs/Outputs 带副产物抵扣，不能直接用）：
//   基准产能 = 产物数量 × 60 / 配方耗时     （每分钟、100% 时钟、单台机器）
// 时钟策略：前 N-1 台拉满 250%，最后一台按余数设时钟（可能就是 250%）。
//   台数 = ceil(产量 / (基准产能 × 2.5))，这样机器数量最少。
//   代价是每台 >100% 的机器要塞能量碎片（1 片 150%、2 片 200%、3 片 250%）。

export const MIN_CLOCK = 0.01; // 游戏时钟下限 1%
export const MAX_CLOCK = 2.5; // 游戏时钟上限 250%（3 片能量碎片）

function distribute(ratio) {
  const count=Math.max(1,Math.ceil(ratio/MAX_CLOCK-1e-9));
  const clocks=Array(count).fill(MAX_CLOCK), tail=ratio-(count-1)*MAX_CLOCK;
  if (count>1 && tail<MIN_CLOCK) clocks[count-2]=Math.fround(MAX_CLOCK+tail-MIN_CLOCK);
  clocks[count-1]=Math.min(MAX_CLOCK,Math.max(MIN_CLOCK,Math.fround(tail)));
  return clocks;
}

function splitRecycling(steps,game) {
  const plan=steps.filter(s=>!s.raw);
  const rate=(s,side,item)=>s[side].find(p=>p.item===item)?.rate??0;
  const output=(from,item)=>plan.reduce((n,s)=>n+(s.item===from?rate(s,'outputs',item):0),0);
  function dedicate(s,item,parts) {
    const recipe=game.recipes[s.recipe], base=recipe.in[item]*60/recipe.time;
    const regular=(rate(s,'inputs',item)-parts.reduce((n,p)=>n+p.amount,0))/base;
    const min=MIN_CLOCK-1e-9;
    if (parts.some(p=>p.amount/base<min) || (Math.abs(regular)>1e-8 && regular<min)) return false;
    const clocks=regular>=min?distribute(regular):[];
    const recycle=Array(clocks.length).fill(null);
    for (const {from,amount} of parts) {
      const batch=distribute(amount/base);
      clocks.push(...batch);
      recycle.push(...batch.map(()=>({item,from})));
    }
    Object.assign(s,{clocks,recycle,count:clocks.length,clock:clocks[0],tailClock:clocks.at(-1)});
    return true;
  }
  if (steps.some(s=>s.raw && s.item==='water')) {
    // 回水接入前先沿所有主、副产物倒查原料依赖，不能让核废料反过来供养制棒线。
    function upstream(start) {
      const visited=new Set(start), items=new Set();
      for (const s of visited) for (const {item} of s.inputs) {
        if (item==='water' || items.has(item)) continue;
        items.add(item);
        for (const p of plan) if (rate(p,'outputs',item)) visited.add(p);
      }
      return {visited,items};
    }
    const plant=s=>s.machine==='nuclear-power-plant';
    const sinks=plan.filter(s=>!plant(s) && rate(s,'inputs','water') && !rate(s,'outputs','water')).map(s=>{
      const r=game.recipes[s.recipe];
      return {s,left:rate(s,'inputs','water'),min:MIN_CLOCK*r.in.water*60/r.time,parts:[]};
    });
    const sources=plan.filter(s=>s.item!=='water' && rate(s,'outputs','water'));
    for (const from of [...new Set(sources.map(s=>s.item))].sort()) {
      const producers=sources.filter(s=>s.item===from), water=output(from,'water');
      const {visited,items}=upstream(producers);
      const reactors=[...visited].filter(plant), fuel=upstream(reactors).visited;
      const direct=s=>!reactors.length && producers.some(p=>rate(p,'inputs',s.item));
      const choices=sinks.filter(({s})=>!fuel.has(s) && (!items.has(s.item) || direct(s)))
        .sort((a,b)=>Number(direct(b.s))-Number(direct(a.s)) || b.left-a.left || a.s.recipe.localeCompare(b.s.recipe));
      // 每个配方保留独立外供机。单路吃不完时按剩余耗水量分摊，整路无解则引到首列。
      const single=choices.find(b=>water>=b.min && b.left-water>=b.min);
      const selected=[];
      let total=0, minimum=0;
      for (const b of single?[single]:choices) {
        if (b.left<2*b.min || minimum+b.min>water+1e-9) continue;
        selected.push(b);
        total+=b.left;
        minimum+=b.min;
        if (total-minimum>=water-1e-9) break;
      }
      if (total-minimum<water-1e-9) continue;
      let remaining=water;
      for (const b of selected) {
        // 即使按比例分摊会越界，也为其余配方的外供机和回水机各留出最低时钟。
        const share=remaining*b.left/total;
        total-=b.left;
        minimum-=b.min;
        const lower=Math.max(b.min,remaining-(total-minimum));
        const upper=Math.min(b.left-b.min,remaining-minimum);
        const amount=Math.max(lower,Math.min(upper,share));
        b.parts.push({from,amount});
        b.left-=amount;
        remaining-=amount;
      }
    }
    for (const b of sinks) if (b.parts.length) dedicate(b.s,'water',b.parts);
  }
  // 包壳铀单元同时产酸、耗酸。先供独立的废料处理工段，余酸交给另一组包壳机。
  const acid='sulfuric-acid', cell='encased-uranium-cell';
  const source=plan.find(s=>s.recipe===cell), sink=plan.find(s=>s.item==='non-fissile-uranium');
  if (source && sink) {
    const demand=rate(sink,'inputs',acid), rest=output(cell,acid)-demand;
    if (rest>0 && Math.abs(rate(source,'inputs',acid)-rest-output(acid,acid))<0.0001 &&
        dedicate(source,acid,[{from:cell,amount:rest}])) dedicate(sink,acid,[{from:cell,amount:demand}]);
  }
}

/**
 * @param {{steps: object[], targets: {item: string, rate: number|null}[]}} csv
 * @param {{machines: object, recipes: object}} game
 */
export function buildSpec(csv, game, recycle=true) {
  const problems = [];
  const steps = [];
  const main = new Map(), rows=[];
  for (const s of csv.steps) {
    if (main.has(s.item)) {
      problems.push(`${s.item}: CSV 主工段重复，无法按产品唯一匹配布局`);
      continue;
    }
    const share=s.outputShare ?? 1;
    main.set(s.item,{rate:s.rate,share,recipes:new Set([s.recipe])});
    rows.push({...s,share});
  }
  for (const s of csv.supplements ?? []) {
    const parent=main.get(s.item);
    if (!parent || parent.recipes.has(s.recipe)) {
      problems.push(`${s.item}: 补充配方 ${s.recipe} 缺少主行或配方重复`);
      continue;
    }
    parent.recipes.add(s.recipe);
    parent.share+=s.share;
    rows.push({...s,rate:parent.rate});
  }
  for (const s of rows) {
    if (!(s.share>0 && s.share<=1) || main.get(s.item).share>1+1e-9) {
      problems.push(`${s.item}: ${s.recipe} 产量份额无效或合计超过 100%`);
      continue;
    }
    const rate = s.rate*s.share;
    if (!Number.isFinite(rate) || rate <= 0) {
      problems.push(`${s.item}: 产量无效`);
      continue;
    }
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
    const base = (perCraft * 60) / recipe.time;
    // 台数按 250% 算：前 N-1 台满 250%，最后一台吃余数（余数满 250% 就等于全是 250%）。
    // 计算器给的台数也按超频算，只记录下来供报告对比。
    const ratio = base > 0 ? rate / base : 0; // 满负荷（100%）等效台数
    const clocks = distribute(ratio), machineCount=clocks.length;
    const clock = clocks[0];
    const tailClock = clocks[machineCount - 1];
    const calculatorCount = s.machineCount;
    const calculatorClock = calculatorCount ? rate / (calculatorCount * base) : null;
    // 采矿/抽水/油井这类"配方"没有输入，产能由矿脉纯度和超频决定，不是定值
    const raw = !recipe.path && Object.keys(recipe.in).length === 0;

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
      clocks,
      tailClock,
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

  if (recycle) splitRecycling(steps,game);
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
