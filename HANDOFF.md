# 任务交接单（2026-12-30）

## 1. 任务目标与验收口径

- 按 `docs/superpowers/specs/2026-12-30-supply-check-design.md` 和 `docs/superpowers/plans/2026-12-30-supply-check.md` 完成首列成品复制前的供料检查。上轮已确认：保留首产首消和核电手接，不修线、不换配方、不写游戏目录。
- `gen-cross --edge-ports --dir <目录>` 必须先检查供料。缺来源、缺去向，或主干、全厂内部物料、首列原料任一缺额超过 0.01/分时返回 9，保留本地逐机清单、旧目标不变。单独执行 `check-cross --edge-ports --require-supply` 失败返回 1。仅生成本地首列图时只告警。

## 2. 已完成改动

- 当前 `feature/cross-layer-routing-next`，基线 `a8e5482`，存在上轮大量未提交修改和未跟踪文件，保留原状，不要回退、清理或自动提交。计划 Task 1 已打勾，Task 2 代码与测试均已完成，剩文档和收尾。
- `src/lib/csv.js` 区分补充配方与副产物，记录主行 Outputs 份额；`scripts/check-csv.mjs` 提示换算风险。`src/lib/spec.js` 统一拒绝重复主工段和无效产量，删除两个生成脚本的重复判断；`src/lib/material-flow.js` 按产品匹配实物台数和时钟分布，容差沿用 `blueprint.js` 的 1e-5。
- `src/lib/machine-audit.js` 新增 `supplyReport`，各物料用口独立汇总，备用与核电手接口豁免，不用未回收副产水抵扣。`scripts/blueprint-output.mjs`、`gen-cross.mjs`、`check-cross.mjs` 实现复制门禁、输入文件保护和先出表后判供料；`scripts/check-machine-supply.mjs` 核对同名蓝图对与逐机 JSON 中含成品、线路和报告内容的 checksum，过期拒绝。
- 新增 `tests/unit/material-flow.test.mjs`、`tests/generation.test.mjs` 用例，校准 `tests/routing.test.mjs` 三处旧模拟数据。已更新 `AGENTS.md`、`README.md`、`CHANGELOG.md`、`doc/布局布线规则-重写.md`、`doc/edge-grid-逐机复审.md`；**本轮 `doc/生成指南.md` 的补丁尚未应用**，其中已有的上轮内容保留。

## 3. 已验证状态

- 单元新增 6 例先失败再通过，物料流与布线 83/83。复制相关 5 例先失败，修后含核电对照 6/6。完整 `node --test` 已结束 **198/198 通过，0 失败，0 跳过**，约 89 秒，日志 `.superpowers/sdd/2026-12-30-supply-check/task-2-tests.log`。之后只改文档。两套 CSV 的 `check-csv` 均通过且有预期风险提示。
- 同一批 `tmp/gen/edge-grid-{nuke,standard}-edge-cross.sbp`：`check-cross --edge-ports --require-supply` 均返回 1，普通 `--edge-ports --machines` 均返回 0。两个本地文件分别作为 `check-machine-supply` 的双参数独立追踪，核电 70 个缺口、通用 158 个；主干不足 3/4、全厂不足 2/1、原料不足 2/4。核电 g6 重油残渣仍处于 isolated。两图原有 16 项生成记录哈希一致，6 份排查表 UTF-8 BOM、行数正确。未重新读取游戏目录或进游戏试产。
- `git -c core.safecrlf=false diff --check` 在最后文档修改前通过，收尾再执行一次。没有待完成的后台任务。

## 4. 下一步立刻执行

1. 修改 `doc/生成指南.md`：第 2 节补主行折算与空 Item 补充配方警告；退出码表 3 补台数和时钟、9 补供料检查。第 7 节「首列接线版」约 152 行写清复制拒绝条件、独立严格复审命令（沿用上方命令加 `--require-supply`，隐含 `--machines`），目录须与 `tmp/gen/` 分开。`-machines.json` 中 `balances` 为已接主干，`supply.factory` 为全厂产耗，`supply.raw` 为原料声明与首列入口需求，`supply.problems` 为原因。严格失败先留表。约 187 行补旧清单要先用 `--machines` 重导和校验范围。约 200 行注明旧图是在门禁启用前投放，现均不能通过严格复审。
2. 核查本轮变更与计划；补 `CHANGELOG.md` 测试总数，执行 `git -c core.safecrlf=false diff --check`、`git status --short`，将计划 Task 2 三项打勾，更新忽略目录中的 `progress.md`。无代码变更无需重复跑 89 秒的完整测试。若改代码需重新验证。
3. 给用户简体中文交付结果，说明是静态拦截，两图缺口仍在，未写游戏目录、未进游戏实测。不要擅自提交。

## 5. 关键约束与已排雷事项

- 当前会话已执行测试先行，使用当前工作区完成，无需创建其他会话、代理或工作树。执行计划技能的 `task-start` / `task-done` 依赖未安装的 `sdd-repo`，已直接调用 `task-brief` 和 `node --test` 并手工记录。按项目规则自行复核，禁止子代理。
- 不要读取 OpenCode 配置。不要触碰其他任务已有改动。根目录交接文件由插件管理。只需完成上面的剩余文档工作，别重跑布局或自动修订首产首消。
