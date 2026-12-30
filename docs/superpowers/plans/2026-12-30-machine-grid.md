# 逐机检查与总进线杆 Implementation Plan

> 当前工作区按 executing-plans 自行执行，保留已有加泵修改，不提交或委派。

**Goal:** 审计原图 110 + 266 台机器，生成物流一致、单点供电的新图。

**Architecture:** 以 `check-cross` 回读的实物和已验证开放端追踪每路物料。在布局阶段补接总杆，成品阶段验证电网。

**Tech Stack:** Node.js、node:test、现有蓝图解析器。

**Spec:** [设计与验收范围](../specs/2026-12-30-machine-grid-design.md)

## Global Constraints

原图只读，核电固体口列为手接；保留现有物流、模板、泵及旧归档。电杆至多 10 线，总杆至多 9 线，线长至多 100 m。

## Review Focus

验证模板反向升降机、泵逆流、支路漏接、总杆被泵接满、删掉跨层电线两端登记的情况。

### Task 1: 逐机物流

- [x] `tests/generation.test.mjs` 用现有拆组、裸机和首列样例验证方向、用口和未接分支，先观察失败。
- [x] `src/lib/machine-audit.js` 按实际端口有向追踪；`scripts/check-cross.mjs` 输出缺口数并支持 `--machines` 生成完整清单。核电 g6 缺重油、g7 收到石油焦、g8 缺料。

### Task 2: 供电与对照

- [x] `tests/unit/power.test.mjs` 覆盖断线、错位、外接余量和孤立机器。`src/lib/power.js`、`scripts/gen-group.mjs`、`scripts/gen-cross.mjs`、`scripts/check-cross.mjs` 实现落地杆互联和整网审计，兼容旧图。
- [x] 用 `edge-grid-{nuke,standard}` 生成布局、组内和首列版，比较物流及清单，验证所有机器、泵和外接余量。运行 `node --test`、`git diff --check`。更新项目规则、生成指南、变更记录和交接单。见[验收记录](../../../CHANGELOG.md)。
