// 垂直传送带升降机：跨层搬运。
//
// 两端是 ConveyorAny0（进）与 ConveyorAny1（出）：**进端在 actor 原点，出端在原点 + mTopTransform.Translation**
// （真实样本 `1 冶炼器.sbp` 里进端接上游输出、出端接下游输入，两个方向都验证过）。
// 两端水平朝向由 yaw 决定：yaw 0 → 朝 +x（真实样本：yaw 0 的升降机由 +x 侧进料）。
import { cloneSample } from './blueprint.js';

const LIFT_PATH = (n) =>
  `/Game/FactoryGame/Buildable/Factory/ConveyorLiftMk${n}/Build_ConveyorLiftMk${n}.Build_ConveyorLiftMk${n}_C`;

/** 按流量挑最低够用的升降机等级（与传送带同级运量）。 */
export function pickLiftLevel(game, flow) {
  const levels = Object.entries(game.belts)
    .map(([k, b]) => ({ level: Number(k.replace('mk', '')), speed: b.speed }))
    .sort((a, b) => a.speed - b.speed);
  return (levels.find((l) => l.speed >= flow - 1e-6) ?? levels.at(-1)).level;
}

/**
 * 一台从 bottom 升到 top 的升降机。
 * yaw 180 → 两端都朝 -x：竖井放在布局东侧时，带子从西边接进来、再从西边接出去。
 */
export function buildLift(schema, { level, bottom, top, serial, yaw = 180 }) {
  const sample = schema.buildings?.[LIFT_PATH(level)];
  if (!sample) throw new Error(`schema 里没有 ConveyorLiftMk${level} 的样本`);
  const { objects, instanceName, className } = cloneSample(sample, { serial, position: bottom, yaw });
  const actor = objects[0];
  const dz = top.z - bottom.z;
  const topTransform = actor.properties.mTopTransform.value;
  topTransform.properties.Translation.value = { x: 0, y: 0, z: dz };
  // 顶端朝向跟主体一致（样本里的 Rotation 是"折返段"的朝向，不能照抄）
  if (topTransform.properties.Rotation) topTransform.properties.Rotation.value = { ...actor.transform.rotation };
  delete actor.properties.mIsReversed; // 只做"下端进、上端出"

  return {
    objects,
    instanceName,
    className,
    level,
    kind: 'lift',
    ports: {
      inp: { name: 'ConveyorAny0', pos: { ...bottom }, dir: 'west' },
      out: { name: 'ConveyorAny1', pos: { x: bottom.x, y: bottom.y, z: bottom.z + dz }, dir: 'west' },
    },
  };
}
