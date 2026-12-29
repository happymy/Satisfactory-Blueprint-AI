# 跨层主干与首列接线 Implementation Plan

> **For agentic workers:** 在当前会话按 executing-plans 顺序实施，禁止委派。

**Goal:** 跨层双端避障、航道复审和通用 CSV 首列进出料。

**Architecture:** 用组内物料网和楼板构造首列候选，复用带管生成与空间审计，沿实物流向核对自由端。全层接线版与旧成品分开命名。

**Tech Stack:** Node.js、node:test、仓库已有蓝图样本及解析器。

**Spec:** [跨层主干与首列接线](../specs/2026-12-29-edge-ports-design.md)

## Global Constraints

左上红砖留空；一格一路一牌；固体 1200/min、流体 600/min；厂内首产首消。只在 `tmp/` 下生成，保留旧归档与实验标记。

## Review Focus

跨层两端均受阻、切件接缝高度漂移、同物料多组、无砖或无口、牌错或外端被接占。

### 1. 跨层规划与回读

- [x] `tests/unit/cross-optimization.test.mjs` 覆盖上下层各有障碍、长管带中段偏移 4 cm 的反例。
- [x] `src/lib/layer-assign.js` 的 `planRoutes` 共用有界双端候选，组合用尽后继续跨层单端搜索；`src/lib/cross-audit.js` 的 `auditSpace` 复核两层实物水平段，排除中继。`node --test tests/unit/cross-optimization.test.mjs tests/routing.test.mjs` 通过 89/89。

### 2. 首列请求、生成与审计

- [x] `tests/generation.test.mjs` 以独立 CSV 检查多组原料、末端出口、首格留空和错牌拒绝。复现并修复原料标记掩盖副产出口，以及厂内端口未登记和类型错误仍被放行的问题。
- [x] 从 `src/lib/routing-ports.js` 的 `flowReport`、`wiredPorts` 及 `routeSpace` 推导端口，验证真实核电水口、无口和缺格。`scripts/blueprint-output.mjs`、`scripts/gen-cross.mjs` 增加独立接线版和标牌；`scripts/check-cross.mjs`、`src/lib/cross-audit.js` 独立复核开放端、流向、首列位置与牌。
- [x] `node --test` 通过 177/177。核电和通用分别验证 42、52 条主干及 32 进 2 出、48 进 2 出，旧归档回读通过。详见 [CHANGELOG](../../../CHANGELOG.md) 和[生成指南](../../../doc/生成指南.md#首列接线版)。
