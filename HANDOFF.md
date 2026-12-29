# 项目交接单（HANDOFF）

2026-12-29，分支 `feature/project-completion`。`test-p` 小样已完成静态验收并投放，待玩家进游戏验证。未推送，未操作正式存档。

## 1. 任务目标与验收口径

复现 `test-p.sbp` 手工水平转竖直的上弯，保留原管并排对照，另在双层水样中只替换上下两个弯头。不改完整产线的选路及半径要求。见[实测记录](docs/superpowers/specs/2026-12-29-test-p-design.md)和[计划](docs/superpowers/plans/2026-12-29-test-p.md)。

## 2. 已完成改动

- `1ed99f8`、`ab7abd3`：水平转竖直的 3 m 对照版 `routing-sample-hv`。
- `dbe6fe1`：`scripts/gen-routing-samples.mjs` 增加 `--test-p`，`src/lib/cross-audit.js` 按调用方指定的实验弯头尺寸验水样；普通产线清单不能更改审计要求。回归覆盖 `tests/generation.test.mjs` 和 `tests/routing.test.mjs`。
- `satble test2` 已有 `routing-sample-hv-min-bend` 和 `routing-sample-hv-min-water` 各一对 `.sbp` / `.sbpcfg`。保留 `routing-sample-hv-*` 和 `routing-sample-report-*`；铁锭样本仅投放原版。无需重复复制。

## 3. 已验证状态

- `node --test --test-name-pattern='test-p|三张游戏验证小样' tests/generation.test.mjs tests/routing.test.mjs`：3/3。`node --test`：119/119，失败、跳过、取消均为 0。
- 游戏目录 7 对小样重新解析，14 个文件逐字节和 SHA-256 均与 `tmp/gen/` 及相应 `-meta.json` 一致。默认三张蓝图对与 `hv` 一致，实验铁锭与原版一致。
- 并排图保留原有 7 个对象，两根管分别 4、6 点。实测管合并重合点、对齐轴向后，对照玩家样本平移后的节点最大偏差 0.019 cm，最小采样曲率半径 96.03 cm。水样 68 个对象仅两根管的样条有变化，管段点数为 4、2、4；泵、穿孔、供电和两机位置不变。`gameVerified` 仍为 `false`。

## 4. 下一步立刻执行

1. 等待玩家反馈。按[游戏验证小样](doc/生成指南.md#游戏验证小样)在独立测试存档先验 `-min-bend` 的四个端口和两路通水，再验 `-min-water` 的泵、穿孔、连续产量。水样两机默认都是 100%；连续输送对照时下层调至 50%、上层保持 100%，供需均为 60 m³/分。
2. 单源通过后再按[竞争水源对照](doc/生成指南.md#竞争水源对照待游戏实测)验证优先消耗。记录游戏与模组版本、实际流量和异常点。未获新指示前不改主干规则。

## 5. 关键约束与已排雷事项

`test-p` 只读。其手工管竖直段有两个重合点，整管直接采样会得到 0，须单测弯头或在内存中合并重合点。这一上弯的可见半径不能确定通用建造下限。完整产线仍按标称 300 cm、采样至少 280 cm 核验。若需另出小样，使用未占用的前缀，避免重写现有生成记录。
