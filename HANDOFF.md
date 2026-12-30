# 任务交接单（2026-12-30，已投放）

## 1. 任务目标与验收口径
- 用户原要求：先原子化提交上一阶段，再修复石油焦缺料和其他 CSV 同类问题，生成两张蓝图供进游戏检查。用户补充：二级泵额定 50 m，实际按 45 m。上阶段提交已完成，勿自动提交本轮新改动。

## 2. 已完成改动
- 当前分支 `feature/cross-layer-routing-next`，原提交到 `81ddc87`。本轮未提交代码已完成并验证，保留工作区。CSV 按 Outputs 分摊主行与补充配方，逐配方校钟；首列版按总线分流、合流、回收水抵扣，支持多弯绕障，严格核对实物供需。默认与 --all-layers 保留首产首消。
- 首列版所有新液管（含厂内及出口）装 Mk.2 泵，首泵起点上方 4 m，接力 ≤45 m，避开穿孔，气体免泵。选轴先验首泵同层电杆距离；修复核电重油泵距杆 60.45 m 超限。生成、回读、用例、README、AGENTS、布局布线规则、生成指南均已更新。

## 3. 已验证状态
- `node --test` 212/212 通过，0 失败、0 跳过，日志 `tmp/edge-flow-pumps-tests.log`；`git -c core.safecrlf=false diff --check` 通过。无后台任务。
- 原始 `demo/factoriolab_list 核电优化配方.csv` 和 `doc/factoriolab_list.csv` 均通过 check-csv；已各自从 gen-group --dump、gen-wire 到 gen-cross --edge-ports --dir 全程重建。严格审计通过，**两张蓝图对已放入游戏测试目录 `satble test2`，旧图保留**。`check-machine-supply` 已逐字节比对实际副本与本地成品，独立追踪 393/737 口，缺口、直接和连锁风险、主干短缺均为 0。
- `edge-flow-nuke-edge-cross`：110 机、43 泵、46 网，指纹 84988ef50518。重油分供燃料 92.12 和石油焦 69.43 m³/min，石油焦 208.29 件/min 分至两组铝渣。`edge-flow-standard-edge-cross`：264 机、52 泵、57 网，指纹 5ddf67f50a01。报告在 `tmp/gen/` 各成品旁。未进游戏实测，核电燃料和废料仍需手接。

## 4. 下一步立刻执行
1. 只需补 `CHANGELOG.md` 本轮结果（以上数据），再 `git -c core.safecrlf=false diff --check`。不必重新生成、投放或重跑全测。
2. 直接向用户交付：在 `satble test2` 搜索 `edge-flow`，用独立测试存档检查重油→石油焦→铝渣、冷启动、回收液优先级与持续流量；外部原料、收料及核电燃料废料手接。静态复审通过不保证实机运行。

## 5. 关键约束与已排雷事项
- 不读 OpenCode 配置，不调用子代理，不清理或覆盖测试图。不要把旧 `edge-grid` 的 70/158 个缺口、旧 `tmp/edge-flow-suite.log` 的退出码失败当成最新结果。新图检查已经完成，无需推倒重来。
