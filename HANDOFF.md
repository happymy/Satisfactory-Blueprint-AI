# 任务交接单（HANDOFF）

2026-12-28，用户要求立即交接并开新会话。分支 `feature/project-completion`，HEAD `88ba4f1`，本轮改动均未提交。保留工作区，不要重置、提交或推送。

## 1. 任务目标与验收口径

修复 90° 弯管及跨层主干，保持组内与同层布线不退化。v46 新增完整样条 294 字节/点，普通管道两端各一个空穿孔槽，最小曲率半径 ≥200 cm；普通升降机 4～48 整米。按回读对象核对真实链路、方向、端口互指、穿楼板/机器、物流冲突和泵供电。静态通过不等于游戏内可用。

## 2. 已完成改动

- `src/lib/version-normalize.js`、`belt.js`、`pipe.js`：统一写 v46 样条和检查结构，保留真实管道样本两个槽。管弯标称 210 cm、切线 346.5 cm，双弯共享腿最少 480 cm，居中装泵上升段最少 540 cm。
- `src/lib/lift.js`、`layer-assign.js`：筛选合法航道，跨层外围井超 48 m 时整米均分，按真实 `blueprints/satble test2/tempz1.sbp` 样本错轴 6 m 加水平带中继。候选及已占用空间按实际弯曲样条计算。保留量子编码站本机绕管带的专门核验，避免二次误拦；竖轴仍查所有机器。
- `src/lib/cross-audit.js`、`scripts/check-wire.mjs`：拦截错误样条长度、槽位和升降机高度。`tests/routing.test.mjs`、`tests/generation.test.mjs` 已覆盖故障、上下行、宽中层、绕行、插泵、回读。接手时两份测试已有未提交改动，已保留并扩展。
- 新增 `scripts/gen-routing-samples.mjs` 和 `CHANGELOG.md`；更新 `AGENTS.md`、`doc/生成指南.md`、`doc/项目完善路线图.md`、`doc/项目完善TODO.md`、`doc/布局布线规则-重写.md`、`doc/踩坑与排查经验.md`。

## 3. 已验证状态

- 最新 `node --test`：61/61，无跳过。`git diff --check` 退出 0，只有 LF/CRLF 提示。`node scripts/gen-routing-samples.mjs` 三张小样回读和自检通过，文件在 `tmp/gen/routing-sample-{bend,solid,water}.sbp` 及同名 `.sbpcfg`。
- 已执行三个 CSV 的 check-csv、gen-group --dump、gen-wire、gen-cross 两种模式及回读审计。名称 `routing-nuke-fix` 对应 `demo/factoriolab_list 核电优化配方.csv`，`routing-multi-fix` 对应 `doc/factoriolab_list.csv`，`routing-round-fix` 对应本机下载目录的 `多一轮测试.csv`（已找到，不入库）。机器数 110/266/364，组内 135/227/532，同层 29/32/31，全层 42/52/56，其中跨层 13/20/25。
- 三份全层共 150 条主干，新旧物料和组号一致。新增样条字节错误 274→0，穿孔槽错误 60→0，超高升降机 49→0；358 台新升降机全合规，93 个弯头最小曲率半径 207.57 cm。多轮燃料线少一个弯。最终装泵筛选调整后全套测试通过，六份产物实测最短引出升高 1125 cm，均不受此调整影响。

## 4. 下一步立刻执行

1. 先核对 `git status --short --branch`。只读审查刚返回，以下 4 项由审查者用内存反例复现，尚未修复。不要重复派发审查，依次独立复核，先写失败测试再改：
   - 高：`src/lib/layer-assign.js` 同层同朝 +X 的两个水口 `(0,0,100)`、`(0,450,100)`，首选竖轴间距 450 小于双弯要求 480，报无解。第二条引线延至 800 cm 有可行绕路，需回退重选引线。
   - 高：`routeSpace` 未纳入已有分合流器，分流器在 `(200,0,100)` 时新升降机能落在同位置且 `auditSpace` 通过。需核实真实净空，保留合法接入。
   - 中：`src/lib/cross-audit.js` 52 m 高井的中继带改为 100 或 1000 cm 并同步改清单仍通过；核对 600 cm 错轴接续约束，避免误伤普通水平段。
   - 中：`src/lib/version-normalize.js` 的 `v46SplineIssue` 未检查完整点属性。删除两点带末点 `ArriveTangent` 但保留 588 字节声明可绕过组内检查。
2. 修复后运行 `node --test`、`git diff --check` 并重建受影响样本，更新记录。`git diff` 不含未跟踪的小样脚本和变更记录。
3. 剩余为游戏内验证：按 `doc/生成指南.md` 第 7 节在独立测试存档验证水平单弯、双层铁锭、带泵副产水。用户尚未授权投放或修改游戏目录；先告知静态结果和路径，等待用户确认实测安排或提供反馈。不得声称游戏可建造或运行正常。

## 5. 关键约束与已排雷事项

- 按 `AGENTS.md`、`doc/布局布线规则-重写.md`、`doc/踩坑与排查经验.md` 执行。正交、四向、航道 400 cm；只给副产液体新增泵，气体不加。默认只写 `tmp/`，失败不投放。未经授权不提交、不推送，不读取 OpenCode 配置。
- 旧交接所称 180 cm 半径、49 台超高和通用样本间距失败均是历史状态；勿以旧 `-verify` 蓝图代替新 `-fix` 成品。跨层已走外围井，游戏内扬程、物流、建造、模组兼容及副产物优先级仍未验证。
