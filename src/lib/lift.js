// 垂直传送带升降机：跨层搬运。
//
// 嘴的位置由真实样本反推（`1 冶炼器` / `tempz1` / `1234 2` / 本行基线，共 500+ 台）：
//   · 嘴就在 actor 的竖轴上（**没有**水平偏移），z 分别是 origin.z 与 origin.z + mTopTransform.Translation.z；
//   · `ConveyorAny0` 在 origin 端、`ConveyorAny1` 在顶端 —— 但 `mIsReversed`（下行）会把两者**对调**：
//     倒置机的 ConveyorAny0 在顶端。按固定的“Any0 在下”接线，倒置机全错（实测 169 台带子悬空）。
import { cloneSample } from './blueprint.js';

const LIFT_PATH = (n) =>
  `/Game/FactoryGame/Buildable/Factory/ConveyorLiftMk${n}/Build_ConveyorLiftMk${n}.Build_ConveyorLiftMk${n}_C`;

export const PASSTHROUGH_PATH =
  '/Game/FactoryGame/Buildable/Factory/FoundationPassthrough/Build_FoundationPassthrough_Lift.Build_FoundationPassthrough_Lift_C';

/** 按流量挑最低够用的升降机等级（与传送带同级运量）。 */
export function pickLiftLevel(game, flow) {
  const levels = Object.entries(game.belts)
    .map(([k, b]) => ({ level: Number(k.replace('mk', '')), speed: b.speed }))
    .sort((a, b) => a.speed - b.speed);
  return (levels.find((l) => l.speed >= flow - 1e-6) ?? levels.at(-1)).level;
}

/** yaw → 水平朝向（游戏里 yaw 0 朝 +x，90 朝 +y）。 */
export function yawFacing(yaw) {
  const t = (yaw * Math.PI) / 180;
  const f = { x: Math.round(Math.cos(t)), y: Math.round(Math.sin(t)) };
  const dir = { '1,0': 'east', '0,1': 'south', '-1,0': 'west', '0,-1': 'north' }[`${f.x},${f.y}`];
  if (!dir) throw new Error(`yaw ${yaw} 不是 90° 的整数倍`);
  return { ...f, dir };
}

/** 四元数再绕 z 转 deg 度（建筑只有 yaw，q = q_delta ⊗ q）。 */
function yawMul(q, deg) {
  const t = ((deg % 360) * Math.PI) / 180 / 2;
  const s = Math.sin(t);
  const c = Math.cos(t);
  const out = { x: c * q.x - s * q.y, y: c * q.y + s * q.x, z: c * q.z + s * q.w, w: c * q.w - s * q.z };
  const len = Math.hypot(out.x, out.y, out.z, out.w) || 1;
  return { x: out.x / len, y: out.y / len, z: out.z / len, w: out.w / len };
}

/**
 * 一台从 bottom 升到 top 的升降机。
 * yaw 0 → 下端嘴朝 +x（带子从东边接进来）；顶端嘴另有 topYaw，
 * 真实蓝图里顶端朝向与主体独立（9 台里 4 台不同），不写就默认跟主体一致。
 */
export function buildLift(schema, { level, bottom, top, serial, yaw = 0, topYaw = yaw, reversed = false }) {
  const sample = schema.buildings?.[LIFT_PATH(level)];
  if (!sample) throw new Error(`schema 里没有 ConveyorLiftMk${level} 的样本`);
  const { objects, instanceName, className } = cloneSample(sample, { serial, position: bottom, yaw });
  const actor = objects[0];
  const dz = top.z - bottom.z;
  const topTransform = actor.properties.mTopTransform.value;
  topTransform.properties.Translation.value = { x: 0, y: 0, z: dz };
  // 顶端朝向：样本里的 Rotation 是"折返段"的朝向，不能照抄；按 topYaw 相对主体 yaw 转过去
  if (topTransform.properties.Rotation) {
    topTransform.properties.Rotation.value = yawMul(actor.transform.rotation, topYaw - yaw);
  }
  // 默认"下端进、上端出"；reversed 时物料从上端（ConveyorAny1）进、下端出
  if (reversed) {
    const props = actor.properties;
    const rebuilt = {};
    let done = false;
    for (const [k, v] of Object.entries(props)) {
      if (k === 'mIsReversed') continue;
      rebuilt[k] = v;
      if (k === 'mTopTransform') {
        rebuilt.mIsReversed = { type: 'BoolProperty', name: 'mIsReversed', propertyTagType: { name: 'BoolProperty', children: [] }, value: true };
        done = true;
      }
    }
    if (!done) rebuilt.mIsReversed = { type: 'BoolProperty', name: 'mIsReversed', propertyTagType: { name: 'BoolProperty', children: [] }, value: true };
    actor.properties = rebuilt;
  } else {
    delete actor.properties.mIsReversed;
  }

  const facing = yawFacing(yaw);
  // 下行（mIsReversed）时高端是 ConveyorAny0：两端对调，位置不再加水平偏移
  const head = reversed ? top : bottom;
  const tail = reversed ? bottom : top;

  return {
    objects,
    instanceName,
    className,
    level,
    kind: 'lift',
    ports: {
      inp: { name: 'ConveyorAny0', pos: { x: head.x, y: head.y, z: head.z }, dir: facing.dir },
      out: { name: 'ConveyorAny1', pos: { x: tail.x, y: tail.y, z: tail.z }, dir: facing.dir },
    },
  };
}

/** 地板孔：盖在地板砖中心，上下面各接一段升降机（真实样本 z = 地板中心，厚度 100）。 */
export function placePassthrough(schema, { position, serial, yaw = 0, below, above }) {
  const sample = schema.buildings?.[PASSTHROUGH_PATH];
  if (!sample) throw new Error('schema 里没有地板孔样本，先跑 npm run extract');
  const { objects, instanceName, className } = cloneSample(sample, { serial, position, yaw });
  const actor = objects[0];
  const ref = (e, port) => ({ levelName: 'Persistent_Level', pathName: `${e.instanceName}.${port}` });
  actor.properties.mBottomSnappedConnection.value = ref(below.entity, below.port);
  actor.properties.mTopSnappedConnection.value = ref(above.entity, above.port);
  return { objects, instanceName, className, kind: 'passthrough' };
}

/** 升降机两端各登记一个地板孔（真实样本：values[0] 下端、values[1] 上端，空槽留空路径）。 */
export function setLiftPassthroughs(schema, lift, { under = null, over = null } = {}) {
  if (!under && !over) return;
  if (!schema.liftSnap) throw new Error('schema 里没有 mSnappedPassthroughs 模板，先跑 npm run extract');
  const node = structuredClone(schema.liftSnap);
  const val = (p) => (p ? { levelName: 'Persistent_Level', pathName: p.instanceName } : { levelName: '', pathName: '' });
  node.values = [val(under), val(over)];
  // 字段顺序照真实样本：紧跟在 mTopTransform 后面
  const props = lift.objects[0].properties;
  const rebuilt = {};
  for (const [k, v] of Object.entries(props)) {
    rebuilt[k] = v;
    if (k === 'mTopTransform') rebuilt.mSnappedPassthroughs = node;
  }
  lift.objects[0].properties = rebuilt;
}
