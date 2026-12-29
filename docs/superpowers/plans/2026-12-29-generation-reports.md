# 生成记录及失败诊断 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 从每份生成结果追到输入、物料决策及审计，失败时能定位环节。

**Architecture:** 沿用三个生成命令和独立回读审计。跨组输出可读的中间报告；通过公共输出模块统一写成功记录和报告错误。

**Tech Stack:** Node.js ESM、内置文件和校验接口、`node --test`。

**Spec:** [项目完善路线图](../../../doc/项目完善路线图.md) 阶段 1、6；[项目完善 TODO](../../../doc/项目完善TODO.md)。

## Global Constraints

- 保持布局、布线、审计判据和 `-links.json` 不变。只写 `tmp/`；显式 `--dir` 只复制通过审计的蓝图对。游戏验证单列。
- 在 `483cb3c` 的功能分支上按任务提交；不推送。任务共享生成脚本和测试文件，按顺序执行。

## Review Focus

- 多块同组只累加真实机器，保留副产流量和原料跳过原因。
- 两种跨组模式保留各自的报告，不能混用计划块号和实物端口。
- 模板缺失不能静默转裸机，核电例外保留。
- 校验值对应实际输入，文件名不带本机绝对路径。
- 同名重跑失败不能给新文件留下旧的成功证明，审计失败不得投放。

### Task 1: 物料流

**Files:** `src/lib/material-flow.js`、`src/lib/routing-ports.js`、`scripts/gen-cross.mjs`、`tests/generation.test.mjs`、`tests/unit/material-flow.test.mjs`。

**Interfaces:** `*-cross-flow.json` 按物料列出供需组、每分钟产耗、加泵请求、选中或跳过原因。沿用 `buildMaterialFlow` 和 `crossRequests`，实际端口仍查 `-links.json`。

- [ ] 测试八台冶炼器合计 600 铝锭、消耗 1200 铝渣，副产水循环与原料跳过、跨层筛选。先确认报告缺失时失败。
- [ ] 实现并运行 `node --test tests/unit/material-flow.test.mjs tests/generation.test.mjs tests/integration/routing-ports.test.mjs`，全部通过后本地提交。

### Task 2: 失败分类

**Files:** `scripts/blueprint-output.mjs`、`scripts/gen-{group,wire,cross}.mjs`、`tests/generation.test.mjs`。

**Interfaces:** 三个生成命令成功 0，参数或前置输入 2，CSV 3，模板 4，布局 5，组内 6，跨组 7，写回或复制 8，审计 9。独立检查命令维持原约定。

- [ ] 先测试参数缺值、缺布局、CSV 错误、缺模板、反接、写回和审计失败的退出码及不复制行为。
- [ ] 统一命令错误出口。`node --test tests/generation.test.mjs` 全通过后本地提交。

### Task 3: 输入及版本记录

**Files:** 上述生成和输出脚本、`scripts/gen-routing-samples.mjs`、`src/lib/template-block.js`、`tests/generation.test.mjs`。

**Interfaces:** `*-meta.json` 记录数据与蓝图版本、参数、对象数、输入输出 SHA-256 和已通过检查。组内通过输入文件校验值关联布局；兼容没有记录的旧输入。

- [ ] 先测真实文件字节、模板对、同名失败、两种模式和小样。审计前不发布成功记录。
- [ ] 实现并运行 `node --test`；两份固定 CSV 用新名称生成，对照 `-hole` 蓝图和主干清单，验证通过后本地提交。
- [ ] 更新生成指南、README、路线图、TODO、变更记录与交接单。`git diff --check` 无错误。
