// 蓝图装配：机器实体由 schema 深拷贝而来，不依赖模板蓝图。
//
// 三步：buildMachine（造一台机器）→ assemble（拼 header/尺寸/建造材料）→ write（出 .sbp/.sbpcfg）。
// 运行期不猜任何属性节点：配方/时钟节点来自 schema，缺少时按 ZZ7 的顺序插在 mOutputInventory 之后。
import { Parser } from '@etothepii/satisfactory-file-parser';

/** 1 格 = 8 m = 800 cm，也是 designerDimension 的单位。 */
export const FOUNDATION_CM = 800;
export const CELL = 4000; // 默认摆位网格 40 m

/** 超频规则（存档实测）：1 片 → 150%，2 片 → 200%，3 片 → 250%。 */
export const MAX_SHARDS = 3;
export const shardsFor = (clock) => (clock <= 1 ? 0 : Math.ceil((clock - 1) / 0.5));

const toArrayBuffer = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);

/**
 * 给一台机器写时钟：mPendingPotential + 发电机的 mCurrentPotential，以及 >100% 需要的能量碎片。
 * 碎片要塞进 InventoryPotential 的库存里，不然游戏会把时钟按缺碎片的上限压回去。返回碎片数。
 */
export function applyClock(schema, objects, actor, clock) {
  ensureProperty(schema, actor, 'mPendingPotential', clock);
  // 发电机样本自带 mCurrentPotential（存档里是 200%），不同步就会显示样本的时钟
  if (actor.properties.mCurrentPotential) actor.properties.mCurrentPotential.value = clock;
  const shards = shardsFor(clock);
  if (shards > MAX_SHARDS) throw new Error(`${actor.instanceName} 时钟 ${clock} 超过 250%`);
  const invPath = actor.properties.mInventoryPotential?.value?.pathName;
  const inv = objects.find((o) => o.instanceName === invPath);
  if (!inv?.properties.mInventoryStacks) {
    const near = objects.filter((o) => o.instanceName.includes('InventoryPotential')).slice(0, 3).map((o) => o.instanceName);
    throw new Error(`${actor.instanceName} 找不到 InventoryPotential 组件（找的是 ${invPath}；附近 ${near.join(' | ')}）`);
  }
  if (!shards) {
    inv.properties.mInventoryStacks.values = [];
    return 0;
  }
  if (!schema.shardStack) throw new Error('schema 里没有能量碎片节点，先带存档跑 extract-schema');
  inv.properties.mInventoryStacks.values = Array.from({ length: shards }, () =>
    structuredClone(schema.shardStack),
  );
  return shards;
}

/**
 * 深拷贝一份样本的"实体 + 全部组件"，换实例名、落坐标。
 * 实例名形如 Persistent_Level:PersistentLevel.Build_X_C_123，组件名是"它 + .组件名"；
 * 整体替换这个前缀即可，内部引用（ObjectProperty）也跟着一起换。
 */
export function cloneSample(sample, { serial, position, yaw = 0 }) {
  const oldName = sample.objects[0].instanceName;
  const className = oldName.slice(oldName.lastIndexOf('.') + 1).replace(/_\d+$/, '');
  const instanceName = `Persistent_Level:PersistentLevel.${className}_${serial}`;
  const objects = JSON.parse(JSON.stringify(sample.objects).split(oldName).join(instanceName));
  const half = (yaw * Math.PI) / 360; // yaw 是角度，四元数取半角
  objects[0].transform = {
    rotation: { x: 0, y: 0, z: Math.sin(half), w: Math.cos(half) },
    translation: { x: position.x, y: position.y, z: position.z ?? 0 },
    scale3d: { x: 1, y: 1, z: 1 },
  };
  return { objects, instanceName, className };
}

/**
 * 给机器写一个属性。属性不存在时从 schema 的字段模板插进去（老版本蓝图没存配方/时钟）。
 * 插入位置用 schema.nodeTemplates.after 指定的锚点，和游戏写出的顺序一致。
 */
export function ensureProperty(schema, actor, name, value) {
  if (actor.properties[name]) {
    actor.properties[name].value = value;
    return;
  }
  const tpl = schema.nodeTemplates?.[name];
  if (!tpl) throw new Error(`schema 里没有 ${name} 的字段模板`);
  const node = structuredClone(tpl);
  node.value = value;
  const anchor = schema.nodeTemplates.after;
  const rebuilt = {};
  for (const [k, v] of Object.entries(actor.properties)) {
    rebuilt[k] = v;
    if (k === anchor) rebuilt[name] = node;
  }
  if (!rebuilt[name]) rebuilt[name] = node;
  actor.properties = rebuilt;
}

/**
 * 造一台机器：深拷贝 schema 里的"实体 + 全部组件"，换实例名、落坐标、写配方/时钟/碎片。
 * @returns {{objects: object[], shards: number, instanceName: string, className: string}}
 */
export function buildMachine(schema, game, { slug, recipe, clock, position, serial, yaw = 0, fuel = null }) {
  const machine = game.machines[slug];
  if (!machine) throw new Error(`未知机器 ${slug}`);
  // 发电机（核电）没有可选的配方，只写时钟
  const rec = recipe ? game.recipes[recipe] : null;
  if (recipe && !rec?.path) throw new Error(`配方 ${recipe} 没有 UE 路径`);
  if (rec && !rec.producers?.includes(slug)) throw new Error(`配方 ${recipe} 不能由 ${slug} 生产`);
  const template = schema.machines[machine.buildPath];
  if (!template) throw new Error(`schema 里没有 ${slug} 的样本，无法生成`);

  const { objects, instanceName, className } = cloneSample(template, { serial, position, yaw });
  const actor = objects[0];

  const ensure = (name, value) => ensureProperty(schema, actor, name, value);
  if (rec) ensure('mCurrentRecipe', { levelName: '', pathName: rec.path });
  if (actor.properties.mBuildTimeStamp) actor.properties.mBuildTimeStamp.value = 0;
  const shards = applyClock(schema, objects, actor, clock);

  // 燃料仓预装 1 根燃料棒：核电站没有配方字段，只能靠"仓里放的是哪种棒"表明烧什么
  if (fuel) {
    const invPath = actor.properties.mFuelInventory?.value?.pathName;
    const inv = objects.find((o) => o.instanceName === invPath);
    if (!inv?.properties.mInventoryStacks) throw new Error(`${slug} 找不到 FuelInventory 组件`);
    const stack = structuredClone(schema.shardStack);
    stack.properties.Item.value.itemReference.pathName = fuel;
    inv.properties.mInventoryStacks.values = [stack];
  }

  return { objects, shards, instanceName, className, slug, recipe, clock };
}

/** 拼 header：建造材料、配方引用、尺寸。有布局包围盒就按包围盒算，否则按机器原点跨度加两格余量。 */
export function assemble(schema, game, entries, { z = 12, bounds, size = null } = {}) {
  const objects = entries.flatMap((e) => e.objects);
  // 配方引用直接取自每个实体的 mBuiltWithRecipe：机器、电线杆、电线都走同一套
  const recipePaths = new Set(
    objects.map((o) => o.properties?.mBuiltWithRecipe?.value?.pathName).filter(Boolean),
  );
  const costs = new Map();
  for (const e of entries) {
    const machine = game.machines[e.slug];
    if (!machine) continue; // 电线杆/电线不计入机器建造材料
    for (const c of machine.buildCost ?? []) costs.set(c.item, (costs.get(c.item) ?? 0) + c.count);
  }

  const header = structuredClone(schema.header);
  header.recipeReferences = [...recipePaths].map((p) => ({ levelName: '', pathName: p }));
  header.itemCosts = [...costs].map(([item, count]) => [{ levelName: '', pathName: item }, count]);

  const xs = objects.filter((o) => o.transform).map((o) => o.transform.translation.x);
  const ys = objects.filter((o) => o.transform).map((o) => o.transform.translation.y);
  const spanX = bounds ? bounds.maxX - bounds.minX : Math.max(...xs) - Math.min(...xs) + 2 * FOUNDATION_CM;
  const spanY = bounds ? bounds.maxY - bounds.minY : Math.max(...ys) - Math.min(...ys) + 2 * FOUNDATION_CM;
  header.designerDimension = size
    ? { x: size.x, y: size.y, z: size.z }
    : {
        x: Math.max(4, Math.ceil(spanX / FOUNDATION_CM) + 2),
        y: Math.max(4, Math.ceil(spanY / FOUNDATION_CM) + 2),
        z,
      };

  return {
    header,
    config: structuredClone(schema.config),
    compressionInfo: structuredClone(schema.compression),
    objects,
  };
}

/** 写出 .sbp / .sbpcfg（二进制）。 */
export function write(blueprint) {
  let headerOut;
  const chunks = [];
  const summary = Parser.WriteBlueprintFiles(blueprint, (h) => (headerOut = h), (c) => chunks.push(c));
  const size = headerOut.byteLength + chunks.reduce((n, c) => n + c.byteLength, 0);
  const sbp = new Uint8Array(size);
  sbp.set(headerOut, 0);
  let at = headerOut.byteLength;
  for (const c of chunks) {
    sbp.set(c, at);
    at += c.byteLength;
  }
  return { sbp, cfg: new Uint8Array(summary.configFileBinary) };
}

/** 自检：回读后机器数、配方、时钟、碎片、接线都对得上。返回问题列表（空 = 通过）。 */
export function verify(schema, game, sbp, cfg, machines, extras = []) {
  const problems = [];
  const back = Parser.ParseBlueprintFiles('verify', toArrayBuffer(sbp), toArrayBuffer(cfg), {
    throwErrors: true,
  });
  const expected = machines.flatMap((m) => m.objects).length + extras.reduce((n, e) => n + e.objects.length, 0);
  if (back.objects.length !== expected) {
    problems.push(`对象数不符: 写入 ${expected}，回读 ${back.objects.length}`);
  }

  const backByName = new Map(back.objects.map((o) => [o.instanceName, o]));
  for (const m of machines) {
    if (!backByName.has(m.instanceName)) {
      problems.push(`${m.slug} 回读丢失`);
      continue;
    }
    const actor = backByName.get(m.instanceName);
    // 核电站等没有可选配方的机器（buildMachine 传 recipe=null）不校验配方
    if (m.recipe && actor.properties.mCurrentRecipe?.value?.pathName !== game.recipes[m.recipe].path) {
      problems.push(`${m.slug} 配方不符`);
    }
    // mPendingPotential 是 FloatProperty（float32），回读必然有精度损失
    if (Math.abs((actor.properties.mPendingPotential?.value ?? -1) - m.clock) > 1e-5) {
      problems.push(`${m.slug} 时钟不符（${actor.properties.mPendingPotential?.value} ≠ ${m.clock})`);
    }
    const inv = backByName.get(actor.properties.mInventoryPotential?.value?.pathName);
    const shards = (inv?.properties.mInventoryStacks?.values ?? []).reduce(
      (n, v) => n + (v.properties?.NumItems?.value || 0),
      0,
    );
    if (shards !== m.shards) problems.push(`${m.slug} 能量碎片数不符（${shards} ≠ ${m.shards}）`);
  }

  // 引用必须都指向本次生成的实体
  const names = new Set(back.objects.map((o) => o.instanceName));
  const PREFIX = 'Persistent_Level:PersistentLevel.';
  const refs = new Set();
  const collect = (v) => {
    if (!v || typeof v !== 'object') return;
    if (typeof v.pathName === 'string' && v.pathName.startsWith(PREFIX)) refs.add(v.pathName);
    for (const x of Object.values(v)) collect(x);
  };
  for (const o of back.objects) {
    collect(o.properties);
    collect(o.specialProperties);
  }
  const dangling = [...refs].filter((r) => {
    const entity = PREFIX + r.slice(PREFIX.length).split('.')[0];
    return !names.has(entity);
  });
  if (dangling.length) problems.push(`悬空引用 ${dangling.length} 个: ${dangling.slice(0, 2).join(' , ')}`);

  // 电线两头都必须把线登记进自己的 mWires，否则游戏里不通电
  const wires = back.objects.filter((o) => o.specialProperties?.type === 'PowerLineSpecialProperties');
  for (const w of wires) {
    for (const side of ['source', 'target']) {
      const comp = backByName.get(w.specialProperties[side]?.pathName);
      if (!comp) {
        problems.push(`电线 ${w.instanceName.slice(-10)} 的 ${side} 组件不存在`);
      } else if (!(comp.properties.mWires?.values ?? []).some((v) => v.pathName === w.instanceName)) {
        problems.push(`电线 ${w.instanceName.slice(-10)} 未登记在 ${comp.instanceName.split('.').pop()} 的 mWires`);
      }
    }
  }

  return problems;
}
