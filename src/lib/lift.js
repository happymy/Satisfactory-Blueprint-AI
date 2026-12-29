// 垂直传送带升降机：跨层搬运。
//
// 嘴的位置由真实存档反推（1762 台升降机 + 828 处带子接嘴）：
//   · 嘴就在 actor 的竖轴上（**没有**水平偏移），z 分别是 origin.z 与 origin.z + mTopTransform.Translation.z；
//   · ConveyorAny0 在 origin 端（入口）、ConveyorAny1 在另一端（出口）；
//   · 下行机不是倒着建：origin 在高端、dz 为负（存档里 mIsReversed 一台都没有）。
//   · 下端嘴朝 yaw，上端嘴朝 topYaw；存盘时顶端写相对旋转。
import { cloneSample } from './blueprint.js';

export const MIN_LIFT = 400;
export const MAX_LIFT = 4800;
export const LIFT_RELAY = 600;
export function validLiftHeight(dz, snaps = 0) {
  const h = Math.abs(dz);
  // tempz1.sbp：仅一端接 1 m 厚楼板中心时，轴长带半米，最短样本 150 cm。
  if (snaps===1) return h>=150 && h<=MAX_LIFT && h%100===50;
  return h >= MIN_LIFT && h <= MAX_LIFT && h % 100 === 0;
}

const LIFT_PATH = (n) =>
  `/Game/FactoryGame/Buildable/Factory/ConveyorLiftMk${n}/Build_ConveyorLiftMk${n}.Build_ConveyorLiftMk${n}_C`;

export const PASSTHROUGH_PATH =
  '/Game/FactoryGame/Buildable/Factory/FoundationPassthrough/Build_FoundationPassthrough_Lift.Build_FoundationPassthrough_Lift_C';
export const PIPE_HOLE_PATH=PASSTHROUGH_PATH.replaceAll('Passthrough_Lift','Passthrough_Pipe');
export const PIPE_HOLE_OFFSET=25;

export function holePoints({points,passthroughs=[]}) {
  const holes=new Map();
  for (const h of passthroughs) {
    const {x,y,z}=h.position;
    const i=points.findIndex(p=>p.x===x && p.y===y && p.z===z);
    const a=points[i-1],b=points[i+1];
    if (!a || !b || holes.has(points[i]) || h.floorZ!==z || a.x!==x || b.x!==x || a.y!==y || b.y!==y ||
        (z-a.z)*(b.z-z)<=0 || ![0,90,180,270].includes(h.yaw)) throw new Error('穿孔必须位于连续竖轴上');
    holes.set(points[i],h);
  }
  return holes;
}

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

/**
 * 一台升降机：从入口端 bottom 通到出口端 top（top 可以比 bottom 低，dz 就是负的）。
 *
 * 真实存档 1762 台升降机实测：`mIsReversed` 一台都没有；下行机就是 origin 在高端、
 * mTopTransform.Translation.z 为负（schema 里这台样本本身就是 dz=-800）。所以这里
 * 一律「origin = 入口」，不再用 mIsReversed 把机器倒过来建。
 *
 * 两端嘴的朝向：嘴朝「接在这头的带子往外延伸」的方向，两端同一个规矩，dz 正负不影响。
 * （2026-11-11 游戏内复测：下行机照早先的「dz<0 翻 180°」建，出口嘴正对着带子反方向、
 * 差 180°；井里的接缝两段嘴也会互相拧着。真实蓝图里 yawT 与带子同向/反向各占一半，
 * 说明存档里的朝向是玩家自己转的，不能拿来当规矩，以肉眼看到的连续性为准。）
 * yaw / topYaw 都按「带子向外延伸」给，函数内不再做任何翻转。
 */
export function buildLift(schema, { level, bottom, top, serial, yaw = 0, topYaw = yaw, snaps = 0 }) {
  const dz = top.z - bottom.z;
  if (!validLiftHeight(dz,snaps)) throw new Error(`升降机高度异常（普通段须为 4～48 整米）：${dz} cm`);
  const sample = schema.buildings?.[LIFT_PATH(level)];
  if (!sample) throw new Error(`schema 里没有 ConveyorLiftMk${level} 的样本`);
  const { objects, instanceName, className } = cloneSample(sample, { serial, position: bottom, yaw });
  const actor = objects[0];
  const topTransform = actor.properties.mTopTransform.value;
  topTransform.properties.Translation.value = { x: 0, y: 0, z: dz };
  // 顶端朝向：样本里的 Rotation 是"折返段"的朝向，不能照抄；按 topYaw 相对主体 yaw 转过去。
  // Mk1/3/4 的样本里 mTopTransform 只有 Translation（UE 省了默认值）——缺 Rotation 时必须补上，
  // 否则 topYaw 被静默丢掉，顶端嘴永远跟着主体朝来源侧，接上去的带子从井背穿出来
  // （实测 总线18：1172 个顶端嘴里 1098 个差 180°）。
  if (!topTransform.properties.Rotation) {
    topTransform.properties.Rotation = {
      type: 'StructProperty',
      name: 'Rotation',
      propertyTagType: { name: 'StructProperty', children: [{ name: 'Quat', children: [] }] },
      value: { x: 0, y: 0, z: 0, w: 1 },
    };
  }
  const half = (topYaw - yaw) * Math.PI / 360;
  topTransform.properties.Rotation.value = {x:0, y:0, z:Math.sin(half), w:Math.cos(half)};
  delete actor.properties.mIsReversed;

  return {
    objects,
    instanceName,
    className,
    level,
    kind: 'lift',
    ports: {
      inp: { name: 'ConveyorAny0', pos: { ...bottom }, dir: yawFacing(yaw).dir },
      out: { name: 'ConveyorAny1', pos: { ...top }, dir: yawFacing(topYaw).dir },
    },
  };
}

/** 地板孔：盖在地板砖中心，上下面各接一段升降机（真实样本 z = 地板中心，厚度 100）。 */
export function placePassthrough(schema, { position, serial, yaw = 0, below, above, fluid=false }) {
  let sample = schema.buildings?.[PASSTHROUGH_PATH];
  if (!sample) throw new Error('schema 里没有地板孔样本，先跑 npm run extract');
  // tempz1.sbp 两种孔去掉外部引用和涂装后，仅类型、实例和建造配方的后缀不同。
  if (fluid) sample=JSON.parse(JSON.stringify(sample).replaceAll('Passthrough_Lift','Passthrough_Pipe'));
  const { objects, instanceName, className } = cloneSample(sample, { serial, position, yaw });
  const actor = objects[0];
  const ref = (e, port) => ({ levelName: 'Persistent_Level', pathName: `${e.instanceName}.${port}` });
  actor.properties.mBottomSnappedConnection.value = ref(below.entity, below.port);
  actor.properties.mTopSnappedConnection.value = ref(above.entity, above.port);
  return { objects, instanceName, className, kind: 'passthrough' };
}

/** 无反向标记时槽位按入口/出口排列，下行时入口在高处。 */
export function setLiftPassthroughs(schema, lift, { under = null, over = null } = {}) {
  if (!under && !over) return;
  if (!schema.liftSnap) throw new Error('schema 里没有 mSnappedPassthroughs 模板，先跑 npm run extract');
  const props = lift.objects[0].properties;
  const node = props.mSnappedPassthroughs ?? structuredClone(schema.liftSnap);
  for (const [i,p] of [under,over].entries()) if (p) {
    if (node.values[i].pathName) throw new Error('穿孔槽已占用');
    node.values[i]={levelName:'Persistent_Level',pathName:p.instanceName};
  }
  if (props.mSnappedPassthroughs) return;
  // 字段顺序照真实样本：紧跟在 mTopTransform 后面
  const rebuilt = {};
  for (const [k, v] of Object.entries(props)) {
    rebuilt[k] = v;
    if (k === 'mTopTransform') rebuilt.mSnappedPassthroughs = node;
  }
  lift.objects[0].properties = rebuilt;
}

export function attachPassthrough(schema,{position,serial,yaw,ascending,before,after,fluid=false}) {
  const exit={entity:before,port:fluid?'PipelineConnection1':before.ports.out.name};
  const entry={entity:after,port:fluid?'PipelineConnection0':after.ports.inp.name};
  const hole=placePassthrough(schema,{position,serial,yaw,fluid,below:ascending?exit:entry,above:ascending?entry:exit});
  setLiftPassthroughs(schema,before,{over:hole});
  setLiftPassthroughs(schema,after,{under:hole});
  return hole;
}
