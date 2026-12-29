# 跨层物流与 90° 管道修复 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 使用真实地基穿孔生成可审计的跨层物流，同时增大管道圆角并补齐跨层路由的几何、净空和样条结构约束。

**Architecture:** 保留 `planRoutes()` 负责几何路线，扩展路线结果携带楼板穿越点；`addBelts()` 负责按路线生成升降机、穿孔和端点登记。`routeSpace()`、`auditRoutes()` 和 `auditSpace()` 共用穿越元数据与占用模型，避免规划和回读审计各自推断。

**Tech Stack:** Node.js ESM、Node built-in test runner、`@etothepii/satisfactory-file-parser`、仓库现有 v46 schema。

**Spec:** `docs/superpowers/specs/2026-12-28-cross-layer-routing-design.md`

**执行记录（2026-12-29）：** 四项任务静态验收已完成，见[回归结果](../../../doc/项目完善路线图.md#2026-12-29-穿孔及加大弯管复验)。游戏建造和输送待验。执行时依据 300 cm 圆角重新计算双弯直段下限，按真实样本区分单端接孔和普通升降机。

## Global Constraints

- 管道圆角半径提高到 `PIPE_RADIUS = 300` cm；静态最小曲率半径提高到不低于 `PIPE_MIN_R = 280` cm。
- 普通升降机仍只允许 4～48 m、100 cm 整米高度；超高井使用 600 cm 水平错轴中继。
- 穿过楼板时每个穿越点必须有对应的 `Build_FoundationPassthrough_Lift_C` 或 `Build_FoundationPassthrough_Pipe_C`，并双向登记实际端口引用。
- 组内布线和同层跨组路线的物料、端口、排序和已通过审计保持不变。
- 完整 CSV 产物只写 `tmp/`；静态审计通过不等于游戏内验证通过。
- 生产代码先有能失败的测试；不提交或推送未验证的产物。

## Review Focus

- **弯管仍按旧半径生成**：测试必须断言水平转竖直和竖直转水平的回读曲率都达到 280 cm。
- **双弯共享短腿**：测试必须断言 660 cm 以下的共享腿被拒绝或换路，不能只检查单个圆角。
- **穿孔引用只写一侧**：测试必须检查穿孔的上下引用和升降机的两端槽位都互相指向存在对象。
- **升降机跨板但没有穿孔**：测试必须让跨层成品审计拒绝缺失或错位的穿孔。
- **样条删除单个切线字段仍能通过**：测试必须删除一个点的 `ArriveTangent` 或 `LeaveTangent` 后让审计失败。

---

### Task 1: 先固定新几何和穿孔契约

**Files:**
- Modify: `tests/routing.test.mjs`
- Modify: `src/lib/pipe.js`
- Modify: `src/lib/lift.js`

**Interfaces:**
- `pipe.js` exports `PIPE_RADIUS`, `PIPE_MIN_R`, `pipePath()` and `addPipes()`。
- `lift.js` exports `buildLift()`, `placePassthrough()` and `setLiftPassthroughs()`。

- [x] **Step 1: 写失败测试**
  - 把现有管道曲率测试的目标值改成 `PIPE_RADIUS = 300`、最小值 `280`。
  - 增加短共享腿测试：两次 90° 转弯共用不足 660 cm 的中间段时，`pipePath()` 抛出半径/空间错误。
  - 增加升降机穿孔契约测试：给一台升降机设置上下穿孔后，检查 `mSnappedPassthroughs` 两槽和穿孔的 `mBottomSnappedConnection`、`mTopSnappedConnection` 都指向有效端口。

- [x] **Step 2: 运行失败测试**

  Run: `node --test tests/routing.test.mjs`

  Expected: 新增半径和穿孔断言失败，现有测试保留可诊断的失败信息。

- [x] **Step 3: 实现最小底层支持**
  - 将 `src/lib/pipe.js` 的 `PIPE_RADIUS` 改为 300、`PIPE_MIN_R` 改为 280，两个弯头共享段至少 660 cm，扣除两端圆角后保留 60 cm 直段。
  - 在 `src/lib/lift.js` 保持现有真实样本复制方式，补充一个由升降机端点和楼板位置创建穿孔并双向登记的最小辅助函数；不得手写属性节点，继续复用 `schema.liftSnap` 和穿孔样本。

- [x] **Step 4: 运行测试确认契约通过**

  Run: `node --test tests/routing.test.mjs`

  Expected: 新增底层契约测试通过。

### Task 2: 补齐净空与样条结构审计

**Files:**
- Modify: `src/lib/layer-assign.js`
- Modify: `src/lib/version-normalize.js`
- Modify: `src/lib/cross-audit.js`
- Modify: `scripts/check-cross.mjs`
- Test: `tests/routing.test.mjs`

**Interfaces:**
- `routeSpace(layout, game, objects)` continues to return `boxes`, `occupied`, `lanes`, and adds attachment occupancy and passthrough metadata without removing existing fields.
- `auditSpace(routes, space)` accepts routes carrying `passthroughs` and permits only a lift crossing that matches a real passthrough at the same x/y and floor.
- `v46SplineIssue(actor)` remains the single v46 样条结构校验入口。

- [x] **Step 1: 写失败测试**
  - 构造一个已有 splitter/merger 位于竖井候选点的 fixture，断言 `routeSpace()` 产生的路线不允许升降机占用该位置。
  - 构造跨楼板升降机但没有穿孔的路线，断言 `auditSpace()` 失败；加入正确穿孔对象后通过。
  - 删除样条点的 `ArriveTangent`、`LeaveTangent` 或 `Location`，断言 `v46SplineIssue()` 返回错误。
  - 将 `FoundationPassthrough` 作为新增对象加入审计，断言它不会被误报为“清单外物流”，但错误引用仍会失败。

- [x] **Step 2: 运行失败测试**

  Run: `node --test tests/routing.test.mjs`

  Expected: 新增净空、穿孔和字段缺失测试失败。

- [x] **Step 3: 实现净空和样条审计**
  - 在 `routeSpace()` 中从 `Build_ConveyorAttachmentSplitter/Merger` 的真实 transform 和 `ports.json` 端口范围建立附件占用盒；与机器和既有物流一起进入规划阻挡集合。
  - 让 `auditSpace()` 对楼板 box 保持严格拦截，只有在路线的穿孔位置、楼板高度和升降机竖轴同时匹配时放行垂直段；水平段仍不得穿越地板实体。
  - 扩展 `v46SplineIssue()` 检查每个样条点的 `Location`、`ArriveTangent`、`LeaveTangent` 属性、数值有限性和可写值，再检查点数对应的 `binarySize`；普通新增管道仍要求两个空穿孔槽。
  - 在 `auditProduct()`/`check-cross.mjs` 中把穿孔对象纳入结构审计，检查穿孔上下引用、升降机槽位和对象存在性；穿孔不作为独立物流链参与物料流匹配。

- [x] **Step 4: 运行测试确认审计通过**

  Run: `node --test tests/routing.test.mjs`

  Expected: 新增净空、穿孔和字段删除测试通过，原有测试全部通过。

### Task 3: 让跨层规划按楼板穿越生成合法升降机链

**Files:**
- Modify: `src/lib/layer-assign.js`
- Modify: `src/lib/belt.js`
- Modify: `scripts/gen-cross.mjs`
- Modify: `scripts/gen-routing-samples.mjs`
- Test: `tests/routing.test.mjs`
- Test: `tests/generation.test.mjs`

**Interfaces:**
- `planRoutes()` returns each route with `points` and `passthroughs`；每个穿孔描述至少包含 `{position, floorZ, yaw}`，并能定位相邻升降机的上下端。
- `addBelts()` consumes the route’s passthrough descriptors and returns `{ belts, lifts, passthroughs, problems, stats }`。
- `gen-cross.mjs` merges returned passthrough objects into the final blueprint before writing and includes them in its sidecar intent/structure audit.

- [x] **Step 1: 写失败测试**
  - 两层 fixture：路线跨越一个楼板时，断言 `planRoutes()` 返回一个穿孔描述、`addBelts()` 返回一个穿孔实体、升降机高度仍合法。
  - 三层 fixture：路线跨越两个楼板时，断言每个楼板各有一个穿孔，升降机按楼板区间拆分，不能有一台升降机跨越两个楼板。
  - 超过 48 m fixture：断言 600 cm 错轴中继保持不变，且每个竖直段都能绑定到最近的楼板穿孔。
  - 反向下行 fixture：断言穿孔引用方向、升降机入口/出口方向和上行路径对称成立。

- [x] **Step 2: 运行失败测试**

  Run: `node --test tests/routing.test.mjs tests/generation.test.mjs`

  Expected: 现有路线没有穿孔描述，新增跨层断言失败。

- [x] **Step 3: 实现跨层穿孔规划**
  - 在 `layer-assign.js` 中按 `layout.layers` 的楼板高度切分竖直路径；每一段只跨相邻楼板区间，普通升降机高度继续由 `validLiftHeight()` 审核。
  - 保留已有 600 cm 水平错轴中继，并把中继点作为下一段升降机的端口，不允许把错轴带改成任意高度或任意长度。
  - 规划阶段将穿孔位置当作已占用的楼板开口，避开机器、已有物流和附件；跨层候选失败时继续尝试另一侧/另一条航道。
  - 在 `belt.js` 中按相邻升降机端点创建穿孔，使用 `placePassthrough()` 和 `setLiftPassthroughs()` 双向登记，不改变现有带子分段和连接顺序。
  - 在 `gen-cross.mjs` 中收集穿孔实体、生成对象边界，并让最终审计看到穿孔和升降机的完整结构。
  - 更新 `gen-routing-samples.mjs`，生成单弯、两层固体和带泵跨层液体样本时使用穿孔。

- [x] **Step 4: 运行最小跨层验证**

  Run: `node --test tests/routing.test.mjs tests/generation.test.mjs`

  Expected: 全部测试通过；小样回读后穿孔数量、引用和升降机高度均符合断言。

### Task 4: 完整回归、样本和文档状态

**Files:**
- Modify: `tests/routing.test.mjs`
- Modify: `tests/generation.test.mjs`
- Modify: `doc/生成指南.md`
- Modify: `doc/项目完善TODO.md`
- Modify: `doc/项目完善路线图.md`
- Modify: `doc/布局布线规则-重写.md`
- Modify: `doc/踩坑与排查经验.md`
- Modify: `CHANGELOG.md`

- [x] **Step 1: 运行完整自动测试**

  Run: `node --test`

  Expected: 所有测试通过，包含新增弯管、附件净空、样条字段、单层穿孔、多层穿孔、上下行和泵样本回归。

- [x] **Step 2: 运行差异和样本检查**

  Run: `git diff --check`

  Run: `node scripts/gen-routing-samples.mjs routing-sample-passthrough`

  Expected: 三个小样写入 `tmp/gen/`，可由 parser 回读，穿孔结构审计通过；不复制到游戏目录。

- [x] **Step 3: 更新文档**
  - 把跨层实现从“直接穿地基”改为“地基穿孔 + 升降机端口登记”。
  - 记录管道半径 300 cm、最小静态曲率半径 280 cm、双弯共享腿 660 cm 和 600 cm 中继约束。
  - 保留“静态通过不等于游戏内可用”的状态，明确最小样本仍需游戏内加载、建造和物流运行验证。

- [x] **Step 4: 复查并交付**
  - 检查 `git status --short --branch`、`git diff --stat` 和敏感信息模式。
  - 在项目根目录更新 `HANDOFF.md`，写明已完成文件、验证命令、剩余游戏内验证和下一步。
  - 提交前不自动推送远程；若需要提交，按原子功能分提交。
