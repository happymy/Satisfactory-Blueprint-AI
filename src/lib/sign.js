// 大提示牌：每组机器上方一块大牌，标"输入/输出各物料 × 每分钟数量 + 输出几路"。
//
// 样本来自真实蓝图（src/data/sign-huge.json，Huge 16×8m；旧的 4×1 小牌在 sign.json）。
// 牌面主文字写在 Name 槽（支持 \r\n 多行，参考"告示牌 示例.sbp"实测）；
// 不同尺寸的槽位名不同（Huge=Name/Other_0/Other_1，4×1=Name/Label），只写存在的槽位。
import { cloneSample } from './blueprint.js';

export const SIGN_PATH = 'Build_StandaloneWidgetSign_Huge_C';
export const SIGN_SIZE = { hx: 800, hy: 400 }; // Huge 牌面 16×8m 的半宽/半高（cm）
// 标牌原点是牌面中心。悬空摆放时 position.z 直接当牌面中心高度。
export const SIGN_STAND = 0;

/** 一块标牌。name = 牌面主文字（\r\n 分行的多行文本）。 */
export function addSign(sign, { position, yaw = 0, name = '', label = '', serial }) {
  if (!sign?.sample) throw new Error('缺少标牌样本');
  const at = { x: position.x, y: position.y, z: position.z + SIGN_STAND };
  const { objects, instanceName, className } = cloneSample({ objects: [sign.sample] }, { serial, position: at, yaw });
  const actor = objects[0];
  const slots = actor.properties?.mPrefabTextElementSaveData?.values ?? [];
  const v = slots.find((x) => x.properties?.ElementName?.value === 'Name');
  if (!v) throw new Error('标牌样本里没有 Name 文本槽位');
  v.properties.Text.value = [name, label].filter(Boolean).join('\r\n');
  return { objects, instanceName, className, kind: 'sign', name };
}
