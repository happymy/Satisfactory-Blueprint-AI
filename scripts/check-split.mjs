// 分料树自检：叶子数不变、每个节点 2~3 叉、兄弟支叶子数最多差 1、深度不超过 ceil(log2 N) 的量级。
import assert from 'node:assert/strict';
import { splitTree, treeStats } from '../src/lib/splitter.js';

const sizes = (node) => (node.leaf !== undefined ? [1] : node.children.map((c) => treeStats(c).leaves));

for (let n = 1; n <= 60; n++) {
  const leaves = Array.from({ length: n }, (_, i) => i);
  const tree = splitTree(leaves);
  const stats = treeStats(tree);
  assert.equal(stats.leaves, n, `N=${n} 叶子数丢了`);
  if (n > 1) {
    const kids = sizes(tree);
    assert.ok(kids.length >= 2 && kids.length <= 3, `N=${n} 分叉数 ${kids.length}`);
    assert.ok(Math.max(...kids) - Math.min(...kids) <= 1, `N=${n} 兄弟支不均: ${kids.join(',')}`);
  }
  // 深度：每次至少砍半，所以不超过 ceil(log2 N)
  assert.ok(stats.depth <= Math.ceil(Math.log2(Math.max(2, n))), `N=${n} 太深 ${stats.depth}`);
  // 叶子顺序保持不变（去重后与输入一致）
  const flat = [];
  const walk = (node) => (node.leaf !== undefined ? flat.push(node.leaf) : node.children.forEach(walk));
  walk(tree);
  assert.deepEqual(flat, leaves, `N=${n} 叶子顺序变了`);
}

console.log('分料树自检通过（N=1..60）');
