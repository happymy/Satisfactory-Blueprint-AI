// 45° 切角自检：拐点沿两边各退 200 cm，斜边 283 cm（2×2 m 对角线）。
import assert from 'node:assert/strict';
import { chamferCorners } from '../src/lib/transport.js';

const z = 1000;

// 直角、两边都够长 → 拐点换成两个切点，中间是 45° 斜线
const right = chamferCorners([
  { x: 0, y: 0, z },
  { x: 1000, y: 0, z },
  { x: 1000, y: 1000, z },
]);
assert.equal(right.length, 4);
assert.deepEqual([right[1].x, right[1].y], [800, 0]);
assert.deepEqual([right[2].x, right[2].y], [1000, 200]);
assert.equal(Math.round(Math.hypot(right[2].x - right[1].x, right[2].y - right[1].y)), 283);

// 一侧直段只有 250 cm（< 200 + 100）→ 不切，拐点保留
const short = chamferCorners([
  { x: 0, y: 0, z },
  { x: 250, y: 0, z },
  { x: 250, y: 1000, z },
]);
assert.equal(short.length, 3);

// 一段 300 cm 两头都是直角：只能切一头（另一头只剩 100 cm 直段），不能两头都切
const shared = chamferCorners([
  { x: 0, y: 0, z },
  { x: 0, y: 300, z },
  { x: 300, y: 300, z },
  { x: 300, y: 0, z },
]);
assert.equal(shared.length, 5);
for (let i = 1; i < shared.length; i++) {
  const dx = shared[i].x - shared[i - 1].x;
  const dy = shared[i].y - shared[i - 1].y;
  assert.ok(dx * dy >= 0, `第 ${i} 段不能倒退`);
}

// 竖直段旁边的拐点不切（升降机要落在直段中间）
const vert = chamferCorners([
  { x: 0, y: 0, z },
  { x: 0, y: 0, z: z + 500 },
  { x: 1000, y: 0, z: z + 500 },
]);
assert.equal(vert.length, 3);

// 直线上没有拐点
const straight = chamferCorners([
  { x: 0, y: 0, z },
  { x: 1000, y: 0, z },
  { x: 2000, y: 0, z },
]);
assert.equal(straight.length, 3);

console.log('chamferCorners OK');
