# 组内布线 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 为布局蓝图里同产品、同运力组、同排且净空盒紧贴的相邻机器生成正交走向的带子/管道连接。

**Architecture:** 分两阶段——①改 `gen-group.mjs --dump` 给 layout.json 的 entries/groups 补 `runGroup`/`row` 字段并写出 `machineMinX/MaxX`（同组判定的权威数据来源）；②新建 `scripts/gen-wire.mjs` 读布局蓝图+layout.json，用 `collectPorts` 找自由端口，每对相邻块连一条带/一条管，路径为 X/Y 正交折线，复用 `belt.js`/`pipe.js` 的构造函数，自检通过后写产物。

**Tech Stack:** Node.js ES modules；`@etothepii/satisfactory-file-parser`（读写 .sbp）；项目内 `src/lib/*`（blueprint/belt/pipe/ports/layout-redo）。

**Spec:** `doc/superpowers/specs/2026-11-21-intragroup-routing-design.md`

## Global Constraints

- 带子/管道路径**只走 X/Y 正交直线段**，拐弯直角（样条弧度允许）——用户铁律。
- 所有新建结构 yaw ∈ {0, 90, 180, 270}——用户铁律。
- 只连同组（同 item + 同 runGroup + 同 row + x 相邻且净空盒 gap≤0）；不跨组、不跨产品、不跨层；核电不布线。
- 每对相邻块**只连一条**（固体带一条、液体管一条分别处理），不遍历所有端口。
- 端口背对背时严格按端口朝向出 lead、直角长绕行；不走端口背面、不穿机器净空盒。
- 保留布局蓝图全部内容（机器/地板/电力/超频/提示牌），只增加连接；自检不通过不写文件。

## Review Focus

- **核电 entry（无配方、端口全 fluidIn）**：必须被排除，否则按配方配对无从下手 → Task 2 测试里断言核电不在连接清单。
- **跨行同 item 但 bbox 在 x 重叠（粒子 2×2、核电多行的 5 对）**：必须不连 → Task 2 测试用 layout.json 的 row/runGroup 字段断言 row 不同不连。
- **背对背端口（out 朝 −X / in 朝 +X）**：路径必须所有段 X 或 Y 固定，不允许斜段 → Task 3 测试断言每段正交。
- **液体口 facing 非 X（Y 方向口）**：必须被筛掉（斜管坑）→ Task 2 测试断言液体口只选 facing.x≠0。
- **同 item 不同运力组（如 copper-ingot 7 台拆多组）**：必须不连 → Task 2 测试断言 runGroup 不同不连。

---

### Task 1: layout.json 补分组字段

**Files:**
- Modify: `scripts/gen-group.mjs:579-589`（entryMap / groups 写出）

**Interfaces:**
- Consumes: `placed[]` 里的 `g.runGroup`、`g.rowIdx`、`g.machineMinX`、`g.machineMaxX`、`g.dx`、`g.w`（布局阶段已存在）
- Produces: layout.json 的 `entries[]` 每项新增 `runGroup`（number）、`row`（number）、`machineMinX`/`machineMaxX`（number，相对块 bbox minX）；`groups[]` 每项新增 `runGroup`、`row`

- [ ] **Step 1: 改 entryMap 与 groups 写出，补字段**

在 `scripts/gen-group.mjs` 的 `--dump` 段，把 entryMap 每项改为包含：
`runGroup: g.runGroup ?? 0, row: g.rowIdx, machineMinX: g.machineMinX, machineMaxX: g.machineMaxX`；
groups 每项补 `runGroup: g.runGroup ?? 0, row: g.rowIdx`。其余字段不变。

- [ ] **Step 2: 重跑布局生成，验证字段出现且布局结果不变**

Run: `node scripts/gen-group.mjs "C:\Users\GAME\Downloads\factoriolab_list 核电优化配方.csv" --name group-nuke --dump`
Expected: 输出仍是「44 产品 / 92 组 / 3 层 / 8915 对象 / 自检通过」；
`tmp/group-nuke-layout.json` 的 entries[0] 含 `runGroup`/`row`/`machineMinX`/`machineMaxX` 四个数字字段。

- [ ] **Step 3: 提交**

```bash
git add scripts/gen-group.mjs && git commit -m "feat: layout dump 补 runGroup/row/机器净空盒字段供布线识别同组"
```

### Task 2: 同组识别与端口配对（纯函数 + 测试）

**Files:**
- Create: `scripts/gen-wire.mjs`（骨架 + 本任务导出 `findGroupLinks`）
- Test: `tmp/test-wire-groups.mjs`（一次性断言脚本，放 tmp 不入库）

**Interfaces:**
- Consumes: layout.json 的 entries（含 Task 1 新字段，每项有 `bounds`、`objects` instanceName 列表）；布局蓝图解析出的完整 objects（供 `collectPorts` 用）；`collectPorts(entry)`（`src/lib/ports.js`，返回 `{solidIn,solidOut,fluidIn,fluidOut,fluidAny}`，端口含 `{name,host,pos:{x,y,z},facing:{x,y},kind,dir,index}`）
- Produces: `findGroupLinks(entries, allObjects) → links[]`，每个 link = `{from:{entry,port}, to:{entry,port}, kind:'solid'|'fluid', item}`。`collectPorts` 需要 `{bounds, objects:完整对象}`——由 entries 的 instanceName 列表从 allObjects 映射得到

- [ ] **Step 1: 写失败断言脚本 `tmp/test-wire-groups.mjs`**

断言（用真实 `tmp/group-nuke-layout.json`，但端口可先用 fake 注入测纯逻辑）：
1. 同 item、同 runGroup、同 row、x 相邻且 machineMinX/MaxX 净空盒贴合（gap≤0）的两 entry → 产生 1 条 link；
2. row 不同（如粒子 2×2）→ 0 条；runGroup 不同 → 0 条；item 不同 → 0 条；
3. slug === 'nuclear-power-plant' 的 entry → 不出现在任何 link；
4. 液体端口 facing.x === 0 的被筛掉，只保留 facing.x≠0。

- [ ] **Step 2: 运行断言脚本确认失败**

Run: `node tmp/test-wire-groups.mjs`
Expected: FAIL（`findGroupLinks` 未定义）

- [ ] **Step 3: 实现 `findGroupLinks`**

规则：按 (item, runGroup, row) 分桶，桶内按 x 排序；相邻两块的世界净空盒右/左边界 = `a.bounds.minX + a.machineMaxX`、`b.bounds.minX + b.machineMinX`，gap = 后者 − 前者；gap ≤ 0 且 `a.layer===b.layer` 则配对。（注意 machineMinX/MaxX 是相对块 bbox minX 的值，必须加 bounds.minX 才得世界坐标）
排除 `slug==='nuclear-power-plant'`。端口配对：`collectPorts(a).solidOut` × `collectPorts(b).solidIn`、
`fluidOut` × `fluidIn`；液体口筛 `facing.x!==0`；每对只取一条（按 y 排序第一条）。

- [ ] **Step 4: 运行断言脚本确认通过**

Run: `node tmp/test-wire-groups.mjs`
Expected: PASS（4 项断言全过）

- [ ] **Step 5: 提交**

```bash
git add scripts/gen-wire.mjs && git commit -m "feat: 组内布线同组识别与端口配对（排除核电/跨行/跨运力组）"
```

### Task 3: 正交路径规划

**Files:**
- Modify: `scripts/gen-wire.mjs`（新增 `orthogonalPath(from, to, obstacles)`）

**Interfaces:**
- Consumes: 端口 `{pos, facing}`；障碍物 = 所有 entry 的 machine 净空盒 AABB（由 layout.json 的 bounds + machineMin/MaxX 推）
- Produces: `points[]`（`{x,y,z}` 数组，每段 x 或 y 固定）

- [ ] **Step 1: 写失败断言 `tmp/test-wire-path.mjs`**

1. 同 y、out 朝 +X / in 朝 −X、x 差 1200 → 路径只是 `[p1, p1+lead, p2-lead, p2]`，每段 X 或 Y 固定；
2. 背对背（out 朝 −X、in 朝 +X，x 更近）→ 路径首段沿 −X、末段沿 +X，所有段正交，且**不穿过障碍物 AABB**；
3. 两端 y 不同 → 路径含一条水平 X 段 + 一条垂直 Y 段（L 形），无斜段。

- [ ] **Step 2: 运行断言确认失败**（`node tmp/test-wire-path.mjs`，FAIL：函数未定义）

- [ ] **Step 3: 实现 `orthogonalPath`**

算法：从 from.pos 沿 from.facing 走 lead；从 to.pos 沿 to.facing 反向走 lead；
用 L 形（先 X 后 Y）或 Z 形（X-Y-X）连接两个 lead 点，选不穿越障碍物且不逆行端口朝向的一种；
全部点 z 用端口 z（同层）；返回去重后的 points。若所有候选都穿障碍，选穿障碍最少的。

- [ ] **Step 4: 运行断言确认通过**（`node tmp/test-wire-path.mjs`，3 项 PASS）

- [ ] **Step 5: 提交**

```bash
git add scripts/gen-wire.mjs && git commit -m "feat: 组内布线正交折线路径规划（含背对背端口绕行）"
```

### Task 4: 组装产物 + 自检 + 端到端

**Files:**
- Modify: `scripts/gen-wire.mjs`（main：读蓝图+layout.json → findGroupLinks → orthogonalPath → addBelts/addPipes → 组装写出 → 自检）

**Interfaces:**
- Consumes: Task 2 `findGroupLinks`、Task 3 `orthogonalPath`；`addBelts(schema, game, {links, serial})`、`addPipes(schema, {links, serial})`；`assemble/write/verify`（`src/lib/blueprint.js`）
- Produces: `tmp/gen/<name>-wired.sbp(+cfg)` + 游戏目录副本

- [ ] **Step 1: 写失败断言 `tmp/test-wire-e2e.mjs`**

对 `tmp/gen/group-nuke.sbp` 跑端到端后解析产物：
1. 对象数 = 原 8915 + 新增带/管数（正数）；
2. 所有新增带/管的 transform.rotation 对应的 yaw ∈ {0,90,180,270}；
3. 所有新增带/管的样条相邻点证正交（相邻两点 x 相同或 y 相同）；
4. 悬空引用 0；5. 连接数 = findGroupLinks 返回的 link 数。

- [ ] **Step 2: 运行断言确认失败**（`node tmp/test-wire-e2e.mjs`，FAIL：产物不存在）

- [ ] **Step 3: 实现 main**

读 `tmp/<name>-layout.json` 与布局蓝图（Parser.ParseBlueprintFiles）；
`findGroupLinks(entries, allObjects)` → 每个 link 生成 `orthogonalPath`；
固体 link 组装成 `addBelts` 的 links（`{from:{entity,port},to:{entity,port},points,flow:1200}`），
液体 link 组装成 `addPipes` 的 links（`{...,item}`），port 用 `collectPorts` 返回的组件 host/name；
`assemble(schema, game, [...布局原有 entries, ...belts, ...pipes], {bounds,z})` → `write` → 自检（verify + 正交 + yaw + 悬空）→ 通过后写 `tmp/gen/<name>-wired.sbp` 并复制到游戏目录。

- [ ] **Step 4: 运行端到端断言确认通过**

Run: `node scripts/gen-wire.mjs "C:\Users\GAME\Downloads\factoriolab_list 核电优化配方.csv" --name group-nuke` 然后 `node tmp/test-wire-e2e.mjs`
Expected: 生成器输出连接数/自检通过；断言 5 项 PASS。

- [ ] **Step 5: 提交**

```bash
git add scripts/gen-wire.mjs && git commit -m "feat: 组内布线脚本落地（正交带管+自检+产物）"
```

### Task 5: 文档更新

**Files:**
- Modify: `doc/实施路线图.md`（步骤2 状态改为已实现）、`AGENTS.md`、`doc/布局布线规则-重写.md`（布线段）、`README.md`、`doc/生成指南.md`

- [ ] **Step 1: 更新文档**

路线图步骤2 改 ✅；规则把"布线（未开始）"段改为组内布线已实现（含铁律）；README/生成指南加 gen-wire 用法；AGENTS 同步。

- [ ] **Step 2: 提交**

```bash
git add doc/实施路线图.md AGENTS.md doc/布局布线规则-重写.md README.md doc/生成指南.md && git commit -m "docs: 同步组内布线实现与铁律"
```
