// 大提示牌：每组机器上方输入、输出各一块，标"物料名 × 每分钟数量 + 输出几路"。
//
// 样本来自真实蓝图（src/data/sign-huge.json，Huge 16×8m；旧的 4×1 小牌在 sign.json）。
// 牌面主文字写在 Name 槽（支持 \r\n 多行，参考"告示牌 示例.sbp"实测 5 行大字）；
// 不同尺寸的槽位名不同（Huge=Name/Other_0/Other_1，4×1=Name/Label），只写存在的槽位。
import fs from 'node:fs';
import { cloneSample } from './blueprint.js';

export const smallSign = JSON.parse(fs.readFileSync(new URL('../data/sign.json',import.meta.url),'utf8'));
const names = JSON.parse(fs.readFileSync(new URL('../data/item-zh.json',import.meta.url),'utf8'));

export function edgeSign({edge,item,rate},pos) {
  const name=`${edge==='in'?'进':'出'} ${names[item]??item} ${+rate.toFixed(4)}/min`;
  return {name,yaw:90,position:{...pos,z:pos.z+200}};
}

export const SIGN_PATH = 'Build_StandaloneWidgetSign_Huge_C';
// 严格按参考蓝图「告示牌 示例.sbp」：Huge 牌 scale=1，4 块牌中心 X 间距 1600cm、Z 间距 800cm。
// 这就是牌体真实占位（牌面 16×8m + 边框），不要再缩放或猜尺寸。
export const SIGN_SCALE = 1;
export const SIGN_SIZE = { hx: 800 * SIGN_SCALE, hy: 400 * SIGN_SCALE }; // 半宽/半高（cm）
// 标牌原点是牌面中心。悬空摆放时 position.z 直接当牌面中心高度。
export const SIGN_STAND = 0;

/** 一块标牌。name = 牌面主文字（\r\n 分行的多行文本）。 */
export function addSign(sign, { position, yaw = 0, name = '', label = '', serial, scale = SIGN_SCALE }) {
  if (!sign?.sample) throw new Error('缺少标牌样本');
  const at = { x: position.x, y: position.y, z: position.z + SIGN_STAND };
  const { objects, instanceName, className } = cloneSample({ objects: [sign.sample] }, { serial, position: at, yaw });
  const actor = objects[0];
  actor.transform.scale3d = { x: scale, y: scale, z: scale };
  const slots = actor.properties?.mPrefabTextElementSaveData?.values ?? [];
  const v = slots.find((x) => x.properties?.ElementName?.value === 'Name');
  if (!v) throw new Error('标牌样本里没有 Name 文本槽位');
  v.properties.Text.value = [name, label].filter(Boolean).join('\r\n');
  return { objects, instanceName, className, kind: 'sign', name };
}
