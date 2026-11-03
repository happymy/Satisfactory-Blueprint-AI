// 分料树：分流器是**均分**的（接通的出口各拿一份，某口堵住才轮到别的口），
// 所以一条带子串多台机器（主干 manifold）会让末端机器长期吃不满。
// 正确形态是树：每层把叶子均分成 2~3 组，末端叶子各喂一台机器。
//
// 叶子数除不尽时组间会差 1 片叶子，靠分流的溢出行为兜底：
// 某支吃不完就堵住，份额被分流器转给还有余量的兄弟支；总供给 ≥ 总需求时最终会稳定在需求上。

/**
 * @param {any[]} leaves 依次要喂的下游（通常是一台台机器的端口）
 * @returns {{leaf: any} | {children: object[]} | null}
 */
export function splitTree(leaves) {
  if (leaves.length === 0) return null;
  if (leaves.length === 1) return { leaf: leaves[0] };
  // 能整除 3 就三叉，能整除 2 就二叉，否则三叉并在组间均摊
  const arity = leaves.length % 3 === 0 ? 3 : leaves.length % 2 === 0 ? 2 : 3;
  const base = Math.floor(leaves.length / arity);
  const rem = leaves.length % arity;
  const children = [];
  let at = 0;
  for (let i = 0; i < arity; i++) {
    const n = base + (i < rem ? 1 : 0);
    children.push(splitTree(leaves.slice(at, at + n)));
    at += n;
  }
  return { children };
}

/** 统计树：叶子总数、分流器个数、深度。 */
export function treeStats(node) {
  if (!node) return { leaves: 0, splitters: 0, depth: 0 };
  if (node.leaf !== undefined) return { leaves: 1, splitters: 0, depth: 0 };
  let leaves = 0;
  let splitters = 1;
  let depth = 0;
  for (const c of node.children) {
    const s = treeStats(c);
    leaves += s.leaves;
    splitters += s.splitters;
    depth = Math.max(depth, s.depth + 1);
  }
  return { leaves, splitters, depth };
}
