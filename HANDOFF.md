# 项目交接单（HANDOFF）

2026-12-29 · `feature/cross-layer-routing-next` · 基线 `5c5f468`

任务状态：跨层主干与首列接线功能已实现，静态验收通过，尚未提交，游戏内运行效果未验证。

## 任务目标与验收口径

完成跨层主干布线优化和独立首列接线版蓝图生成：

1. 跨层线路两端同时受阻时，允许同时调整两端引线，保留原有远距离单端搜索能力。
2. 回读蓝图实物，逐段检查上下层水平航道、切件接缝、穿孔、中继、建筑侵入及物流冲突。
3. 实现独立的 `--edge-ports` 模式，自动包含全层主干布线。
4. 每层左上角红砖保留，首列从第二格开始，一格一路开放端和一块朝左的小牌。
5. CSV 原料按消费总线分别引入，包含气体和核电冷却水；没有消费组的产物按生产总线分别引出，包含末端副产物。
6. 兼容合法 CSV，禁止写死物料清单、楼层数量、样本名称或固定坐标。
7. 保留原有同层、全层生成命令及旧归档。
8. 先写失败测试再实现，完成完整测试、差异检查、核电和通用 CSV 的生成与独立回读审计。
9. 生成阶段只写 `tmp/`。验收后用户另行授权将核电与通用两对首列蓝图复制到 `satble test2`，保留旧图，不改存档，不提交或推送。

设计与计划：

- `docs/superpowers/specs/2026-12-29-edge-ports-design.md`
- `docs/superpowers/plans/2026-12-29-edge-ports.md`

两份文件已存在，实施计划中的任务均已勾选完成。

## 已完成改动

### 1. 跨层双端避障

`src/lib/layer-assign.js`

- 同层和跨层共用双端备用引线搜索。
- 每端最多选择 16 个有效候选进行双端组合。
- 双端组合用尽后，跨层继续搜索剩余单端引线。
- 修复了双端候选预算意外截断远距离单端搜索的问题，已覆盖只有 38 m 处存在安全出口的反例。
- 支持首列预留区域，避免新增穿孔占用首列。
- 规划和审计复用相同的空间信息。

### 2. 跨层逐段空间审计

`src/lib/cross-audit.js`

- 按真实物流实体和样条划分连续竖轴。
- 分别检查跨层线路起点楼层和终点楼层的水平航道。
- 检查长传送带、长管道分段后的实际高度。
- 井内中继短带独立验证。
- 新增首列开放端、方向、空闲状态、位置、流量、标牌及实际链路检查。

### 3. 首列进出料规划

`src/lib/routing-ports.js`

- 新增 `crossPlan()`，统一构造厂内主干请求、首列请求、物料流报告和空间信息。
- 从真实组内物流网、机器配方、时钟和地砖推导首列接线。
- 支持核电裸机实际冷却水入口。
- 核对端口组件登记、所属实体和完整组件类型。
- 按楼层实际地砖分配首列位置，保留左上红砖，跳过电杆所在格。
- 修复原料标记导致无下游副产水出口遗漏的问题。
- 缺少端口、地砖不足或超出运力时拒绝生成。

### 4. 生成命令与标牌

涉及文件：

- `scripts/blueprint-output.mjs`
- `scripts/gen-cross.mjs`
- `scripts/check-cross.mjs`
- `src/lib/sign.js`

新增 `--edge-ports` 参数，生成独立的 `-edge-cross` 成品。

首列接线要求：

- 开放端朝左，方向为 −X。
- 开放端距地基左边缘 100 cm。
- 传送带口高出地面 100 cm。
- 管道口高出地面 200 cm。
- 小牌采用真实 4×1 m 样本，位于开放端上方 200 cm。
- 牌面朝左，显示进出方向、中文物料名和每分钟流量。
- `-links.json` 新增 `edge`、`rate`、`sign`、`openPort` 信息。
- `-meta.json` 保留实验标记和游戏验证状态。

### 5. 测试

`tests/unit/cross-optimization.test.mjs`

新增覆盖：

- 跨层两端同时受阻。
- 超出双端候选预算的远距离单端出口。
- 上下层长管和长带切件偏移 4 cm。

`tests/generation.test.mjs`

新增覆盖：

- 同一种原料多个运力组。
- 末端产品及副产物出口。
- 左上红砖和首列独占砖位。
- 开放端方向、占用和组件缺失。
- 错误牌面、错误朝向和流量篡改。
- 原料标记与无下游副产水同时存在。
- 核电冷却水实际裸机接口。
- 厂内端口未登记、完整类型错误和地砖不足。

### 6. 文档

当前已修改：

- `CHANGELOG.md`
- `README.md`
- `doc/布局布线规则-重写.md`
- `doc/生成指南.md`
- `doc/项目完善TODO.md`
- `doc/项目完善路线图.md`

`CHANGELOG.md` 已记录本轮实现、177 项测试结果和两套成品逐层复核结果。

## 已验证状态

### 1. Git 状态

当前分支为 `feature/cross-layer-routing-next`，与父分支 `feature/project-completion` 当前提交相同，均指向 `5c5f468`。

已核对工作区：

- 16 个已跟踪文件存在未提交修改，包含 `HANDOFF.md`。
- 2 个新增设计和计划文件尚未跟踪。
- 未执行 `git commit`。
- 未执行 `git push`。
- 未删除旧工作树。
- 未覆盖 `demo/` 旧归档。

`git diff --check` 已通过，仅出现 Git 换行格式提示，无空白错误。

### 2. 自动化测试

本次接棒后重新执行：

`node --test`

| 指标 | 结果 |
|---|---:|
| 测试总数 | 177 |
| 通过 | 177 |
| 失败 | 0 |
| 取消 | 0 |
| 跳过 | 0 |
| 待办 | 0 |

完整测试耗时约 36.2 秒。

此前跨层定向测试：

`node --test tests/unit/cross-optimization.test.mjs tests/routing.test.mjs`

已记录通过 89/89。

### 3. 两套首列接线版成品

两套成品均存在，生成时间晚于最近一次生成器代码修改。本次接棒已重新独立回读并审计，未重复覆盖已有成品。

| 指标 | 核电版 | 通用版 |
|---|---:|---:|
| 对象数量 | 10531 | 19977 |
| 厂内主干 | 42 | 52 |
| 其中跨层 | 14 | 19 |
| 首列入口 | 32 | 48 |
| 首列出口 | 2 | 2 |
| 核电冷却水入口 | 7 | 18 |
| 实际检查线路 | 76 | 102 |
| 穿孔 | 15 | 23 |
| 泵 | 9 | 13 |
| 电杆 | 47 | 91 |
| 最大电杆接线数 | 10 | 10 |

**首列实物点位**：每层以左上红砖为第 1 格，沿首列向下数，空格也计入。以下流量为牌面设定值。

| 版本 | 底层 | 中层 | 顶层 | 出口格位与流量 |
|---|---|---|---|---|
| 核电 | 23 进 1 出 | 2 进 1 出 | 7 进 | 底层第 7 格聚合树脂 80.774/min；中层第 4 格钚燃料棒 4.3637/min |
| 通用 | 28 进 2 出 | 1 进 | 19 进 | 底层第 14 格重油残渣 48/min；底层第 16 格镄燃料棒 7.5/min |

以实际红砖和样条端点复核，84 个开放端均在不同的首列地砖上，各配一块小牌。通用版重油残渣出口 X 坐标回读为 −700.00000245 cm，标称 −700 cm，符合 `checkEdge` 的 0.1 cm 容差。独立核对坐标时也应使用该容差。

两套新图均通过：

- `check-blueprint`
- `check-cross --edge-ports`

回读确认：

- 178 条实际线路通过审计。
- 84 个开放端分别具有独立端口和标牌。
- 38 个穿孔通过检查。
- 22 台泵通过同层供电引用检查。
- 悬空引用、NaN、非法朝向、物料错误、自环及重复边均为 0。
- 物流交叉、管带重叠、穿机器及无孔穿板均为 0。

两份生成记录中的 16 项输入输出 SHA-256 已重新核对，全部一致。

两套记录反映生成时的参数。后续经授权单独复制文件，未改写生成记录：

- `copy: false`
- `experimental: true`
- `gameVerified: false`

### 4. 生成文件位置

核电版：

- `tmp/gen/edge-verify-nuke-edge-cross.sbp`
- `tmp/gen/edge-verify-nuke-edge-cross.sbpcfg`
- `tmp/gen/edge-verify-nuke-edge-cross-meta.json`
- `tmp/gen/edge-verify-nuke-edge-cross-links.json`
- `tmp/gen/edge-verify-nuke-edge-cross-flow.json`
- `tmp/gen/edge-verify-nuke-wired.sbp`
- `tmp/gen/edge-verify-nuke-wired.sbpcfg`
- `tmp/edge-verify-nuke-layout.json`

通用版：

- `tmp/gen/edge-verify-standard-edge-cross.sbp`
- `tmp/gen/edge-verify-standard-edge-cross.sbpcfg`
- `tmp/gen/edge-verify-standard-edge-cross-meta.json`
- `tmp/gen/edge-verify-standard-edge-cross-links.json`
- `tmp/gen/edge-verify-standard-edge-cross-flow.json`
- `tmp/gen/edge-verify-standard-wired.sbp`
- `tmp/gen/edge-verify-standard-wired.sbpcfg`
- `tmp/edge-verify-standard-layout.json`

### 5. 旧归档兼容性

本次接棒重新执行了两套旧归档的 `check-blueprint` 和 `check-cross --all-layers`，全部通过。

- `demo/opt-final-nuke-all-cross.sbp`
- `demo/opt-final-standard-all-cross.sbp`

新旧版本逐条比对结果：

- 94 条厂内主干的物料、起止组号和实际接口全部一致。
- 核电版有 3 条线路调整路径：重油残渣、石英晶体、钢锭。
- 通用版有 2 条线路调整路径：氧化铝溶液、钢锭。
- 首列接线版没有改变厂内主干的供需接口关系。

### 6. 尚未验证

以下项目仍为未验证：

- 首列接线版在游戏中的实际建造。
- 开放端在游戏中的吸附。
- 小牌实际显示、文字可读性及朝向。
- 每层供电后的持续输送。
- 跨层升降机和管道穿孔的实际运行。
- 液体外部供给所需扬程。
- 副产液体在竞争水源存在时是否优先消耗。
- 完整生产线保存退出及重载后的运行稳定性。
- 所有可能的合法 CSV 组合；当前已有两套完整 CSV 和独立测试样本验证。

旧全层归档及三张小样此前仅有玩家目视反馈，尚未完成通电生产验收。

## 下一步

### 1. 当前进度

计划内开发、静态验收和两套首列图投放已完成。等待玩家反馈[独立测试存档验收](#4-游戏内验收阶段)结果。下列复审及重建命令留作复现使用。

### 2. 如需复审现有成品

核电版：

`node scripts/check-blueprint.mjs tmp/gen/edge-verify-nuke-edge-cross.sbp`

`node scripts/check-cross.mjs tmp/gen/edge-verify-nuke-edge-cross.sbp tmp/gen/edge-verify-nuke-wired.sbp tmp/edge-verify-nuke-layout.json 'demo/factoriolab_list 核电优化配方.csv' --edge-ports`

通用版：

`node scripts/check-blueprint.mjs tmp/gen/edge-verify-standard-edge-cross.sbp`

`node scripts/check-cross.mjs tmp/gen/edge-verify-standard-edge-cross.sbp tmp/gen/edge-verify-standard-wired.sbp tmp/edge-verify-standard-layout.json doc/factoriolab_list.csv --edge-ports`

完整测试：

`node --test`

### 3. 如需重新生成

当前已有有效成品，仅在代码或输入发生变化、产物丢失或用户明确要求时重新生成。

核电版：

`node scripts/gen-group.mjs 'demo/factoriolab_list 核电优化配方.csv' --name edge-verify-nuke --size 120 --dump`

`node scripts/gen-wire.mjs tmp/gen/edge-verify-nuke.sbp --name edge-verify-nuke`

`node scripts/gen-cross.mjs tmp/gen/edge-verify-nuke-wired.sbp --name edge-verify-nuke --csv 'demo/factoriolab_list 核电优化配方.csv' --edge-ports`

通用版：

`node scripts/gen-group.mjs doc/factoriolab_list.csv --name edge-verify-standard --size 120 --dump`

`node scripts/gen-wire.mjs tmp/gen/edge-verify-standard.sbp --name edge-verify-standard`

`node scripts/gen-cross.mjs tmp/gen/edge-verify-standard-wired.sbp --name edge-verify-standard --csv doc/factoriolab_list.csv --edge-ports`

每一步须确认退出码为 0 后再继续。不得添加 `--dir` 投放参数。

### 4. 游戏内验收阶段

2026-12-29 19:03 经用户授权，两对首列接线版已复制到 `satble test2`，搜索 `edge-verify`。4 个文件 SHA-256 与原件一致，两份游戏目录副本均通过 `check-blueprint`，无需重复投放。尚未收到新图游戏内反馈。

参考 `doc/生成指南.md` 中的章节：

- 首列接线版
- 游戏验证小样
- 竞争水源对照
- 全层归档的游戏验收点位

建议按以下顺序进行：

1. 确认独立测试存档、游戏版本和模组版本。
2. 使用已有 `routing-sample-hv-min-bend` 检查弯管吸附和通水。
3. 使用已有 `routing-sample-report-solid` 检查上下层供电、铁锭穿孔方向及持续生产。
4. 使用已有 `routing-sample-hv-min-water` 检查泵、扬程、竖管和包装水持续产出。
5. 验证单一水源和竞争水源下的副产液体消耗顺序。
6. 小样通过后，验证两套首列接线版的标牌、开放端、实际供收料和跨层输送。
7. 保存退出并重载，记录稳定流量、观测时长和首个异常点。

发现异常时保留失败蓝图，补充能复现问题的失败测试，再修改生成器。

## 关键约束与已排雷事项

### 项目规则

- 布局与布线的现行依据：`doc/布局布线规则-重写.md`。
- 修改生成器或排查问题前阅读：`doc/踩坑与排查经验.md`。
- 生成及审计命令参考：`doc/生成指南.md`。
- 未完成事项参考：`doc/项目完善TODO.md`。
- 阶段性验收记录参考：`doc/项目完善路线图.md`。
- 保留原有 `main`、父分支、远端及旧工作树，不覆盖其他工作树的未提交改动。
- 本次投放授权仅限上述两对首列蓝图。未经另行授权不再投放、不改存档、不提交或推送。
- 禁止使用子代理，所有工作在当前会话执行。

### 跨层与首列

- 默认模式只布同层主干。
- `--all-layers` 从组内成品重新规划全部主干。
- `--edge-ports` 从组内成品独立生成全层接线版。
- 厂内仍按每种物料首个生产组接首个消费组。
- 原料入口按实际消费总线分别生成。
- 无消费组的产物按实际生产总线分别生成出口。
- CSV 标记为原料但只有生产组的物料仍须生成出口。
- 核电裸机冷却水纳入首列接线。
- 核电燃料、废料及额外厂内支路仍由玩家手接。
- 固体运力上限 1200/min，液体和气体 600/min。
- 首列红砖留空，一格一路一牌，跳过电杆所在格，不新增穿孔。
- 首列不额外加泵；外部供液必须具备足够扬程。
- 双端组合每端最多 16 个候选，跨层单端搜索必须保留更远位置的可达性。

### 管道与升降机

- 新增管道弯头只参考 `blueprints/satble test2/test-p.sbp` 中玩家手建的 7 点管，从 0 起第 2→3 点。
- 同图 4 点管为旧版大弯对照，禁止用于新弯头取参。
- 单弯腿至少 160 cm。
- 双弯共享段至少 260 cm。
- 居中插泵上升段至少 320 cm。
- 采样曲率半径至少 96 cm。
- 保留模板自带管道。
- 新增物流沿 X/Y 正交布置，结构朝向限制为 0°、90°、180°、270°。
- 传送带从高到低选航道，管道从低到高选航道。
- 优先在真实 1 m 厚地基上使用穿孔，无合法孔位时才绕外围。
- 普通升降机轴长 4～48 整米，单端接孔按板中心处理半米尾数，超高井使用 6 m 水平短带错轴接续。
- 只给需要优先消耗的副产液体新增泵，保留有效模板泵，并检查同层供电。

### 已排除的问题

1. **跨层单端搜索被截断**：已修复，38 m 安全出口反例通过。
2. **长管带切件偏移漏检**：上下层分别偏移 4 cm 的反例通过。
3. **副产水出口遗漏**：已修复，120 m³/min 副产水出口回归通过。
4. **组件登记缺失**：厂内接入口未登记时拒绝生成。
5. **核电水口错误类型**：完整类型路径不符时拒绝生成。
6. **首列牌面异常**：错字、朝向错误、流量不符均有回归。
7. **开放端异常**：端口缺失、被占用或位置方向错误均须拒绝。
8. **旧归档兼容性**：两套旧归档已使用当前代码重新审计通过。

### 仍需注意

- 物料口名称中的数字不等于配方数组索引。
- 跨组审计必须检查真实实体、组件登记、双向引用和实际几何，不能只信任 JSON 清单。
- 通用版副产硫酸首组设定产出 120 m³/min，首个消费组只消耗 90 m³/min，剩余 30 m³/min 需要另行安排去向。
- 静态供电引用通过不能证明泵实际运行、扬程充足或副产液体优先消耗。
- 两套首列接线版继续保留 `experimental: true` 和 `gameVerified: false`。
- 当前代码及文档尚未提交，未经用户授权不得执行提交、合并、推送、删除工作树或修改游戏存档。
