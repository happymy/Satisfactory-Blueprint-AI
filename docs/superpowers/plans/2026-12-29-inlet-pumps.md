# 首列原料液体泵 Implementation Plan

> 在当前分支内按 executing-plans 逐项验证，不委派，不提交。

**Goal:** 首列每路原料液体从入口起逐级加压，所有气体免泵。

**Architecture:** 按本机游戏 `en-US.json` 中的 `mForm` 区分气液；复用原有竖轴、Mk.2 泵样本和同层供电。按第一根上升管的净高布泵，回读按真实管段验证。

**Tech Stack:** Node.js、node:test、现有蓝图解析器。

**Spec:** [布局布线规则](../../../doc/布局布线规则-重写.md)及本轮玩家追加的原料入口加泵要求。

## Global Constraints

Mk.2 标称 50 m，按 45 m 接力；首泵中心距入口 4 m，距上下弯均至少 4 m。原料入口泵可用同层 90 m 内的电杆（游戏上限 100 m），其他泵保留 60 m。每杆最多 10 线。只在 `tmp/` 用新名称生成。

## Review Focus

检查气体误加泵、冷却水漏泵、接力泵挤入上弯、超长引线及旧图缺泵被误放行。

### 1. 首列加泵和回读

- [x] 在 `tests/routing.test.mjs` 和 `tests/generation.test.mjs` 复现漏泵、气体误判及远杆接电失败。覆盖 49 m、50 m、58 m 及多次接力。
- [x] 修改物态判定、首列请求、引线预留、管道分段与电源接线。`check-cross` 沿真实管线核对泵、供电与扬程；保留原副产泵和出口行为。
- [x] `node --test` 182/182。用原核电及通用输入分别执行 `gen-cross --edge-ports` 和成品审计，复核 42 路入口、25 路冷却水、气体零新增泵及旧图拒绝原因，结果见 [CHANGELOG](../../../CHANGELOG.md)。
