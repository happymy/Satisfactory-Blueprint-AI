// 输入指示牌：每个分块的进料口旁边立一块 4×1 标牌，写"输入什么、每分钟多少"。
//
// 标牌样本来自真实蓝图（src/data/sign.json），文本写在预制件的 Name / Label 两个槽位里：
//   Name  → 这一块做什么（产品名）
//   Label → 逐行列出输入物料 ×用量
import { cloneSample } from './blueprint.js';

export const SIGN_PATH = 'Build_StandaloneWidgetSign_SmallVeryWide_C';
export const SIGN_SIZE = { hx: 200, hy: 60 }; // 4×1 m 的标牌，扣掉立柱后占地
// 标牌原点是牌面中心，脚下那截立柱在原点下方：直接放在地板顶面（z=0）牌面就埋进地基。
// 游戏里立在平地上的标牌，牌面原点比脚下地面高 100 cm（存档里 Medium 牌 + 立柱实测），
// 所以这里统一抬高，传进来的 position.z 当"地面高度"用。
export const SIGN_STAND = 100;

/** 一块标牌。lines 里的每个元素是标牌上的一行。 */
export function addSign(sign, { position, yaw = 0, name = '', label = '', serial }) {
  if (!sign?.sample) throw new Error('缺少标牌样本，先跑 npm run extract:sign');
  const at = { x: position.x, y: position.y, z: position.z + SIGN_STAND };
  const { objects, instanceName, className } = cloneSample({ objects: [sign.sample] }, { serial, position: at, yaw });
  const actor = objects[0];
  const set = (element, text) => {
    const v = actor.properties?.mPrefabTextElementSaveData?.values?.find(
      (x) => x.properties?.ElementName?.value === element,
    );
    if (v) v.properties.Text.value = text;
    else throw new Error(`标牌样本里没有 ${element} 文本槽位`);
  };
  set('Name', name);
  set('Label', label);
  return { objects, instanceName, className, kind: 'sign', name, label };
}
