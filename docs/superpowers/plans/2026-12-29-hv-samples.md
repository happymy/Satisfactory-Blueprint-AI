# 水平转竖直小样 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 单弯改为向上弯，副产水走同一竖轴。

**Architecture:** 在样本脚本提供固定点列，复用 `addPipes`、穿孔、供电和实物回读。保留完整产线规划器。

**Tech Stack:** Node.js ESM、`node --test`。

**Spec:** [水管小样设计](../specs/2026-12-29-hv-samples-design.md)

## Global Constraints

基线 `6c1b113`。CLI、三张小样后缀、文件格式不变。弯头标称 300 cm，采样半径 ≥280 cm。A01 只读核对真实弯头，A02 只读核对孔位及几何，主会话独占全部修改和提交。

## Review Focus

防止水平假弯、竖管绕行、穿孔错位、移机后电杆悬空和航道误判。

### Task 1: 管道小样

**Files:** `tests/generation.test.mjs`、`scripts/gen-routing-samples.mjs`、`src/lib/cross-audit.js`。

**Interfaces:** 继续以 `points`、`passthroughs` 生成管道，按实物坐标核验。

- [x] `node --test --test-name-pattern=三张游戏 tests/generation.test.mjs`：先断言单弯向上，水管两弯、泵孔同轴，确认旧版失败。
- [x] 调整立面弯头、上层灌装机和电杆地基；区分同轴穿孔与跨轴航道，复跑用例。
- [x] `node scripts/gen-routing-samples.mjs routing-sample-hv` 和 `node --test` 全通过；铁锭对照原件，单独提交修复和说明。
