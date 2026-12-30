# Satisfactory 蓝图生成器

从 FactorioLab CSV 生成《幸福工厂》蓝图（`.sbp` 和 `.sbpcfg`）。可分别生成布局、组内布线、同层跨组和全层主干线。

> [!WARNING]
> **跨组和跨层仍属实验，请勿用于正式存档。** 目前只确认静态审计和目视初检。穿孔吸附、通电生产、持续输送、泵扬程、副产液体优先消耗和存档重载仍待实测。
> 跨层优先用地基穿孔，无可用孔位时绕楼板外围。默认与 `--all-layers` 只接首产首消。`--edge-ports` 连通多组产耗、核电燃料和废料，将外供和末端引到首列。新增液管在起点上方 4 m 装 Mk.2 泵，按最多 45 m 高差接力，气体免泵。外部供料须送到首泵。旧图要从布局开始重建。

[生成指南](doc/生成指南.md) · [当前规则](doc/布局布线规则-重写.md) · [排查经验](doc/踩坑与排查经验.md) · [验收记录](doc/项目完善路线图.md) · [待办](doc/项目完善TODO.md)

## 全层蓝图归档（实验）

| 样本与生成记录 | 运力组 | 组内连接 | 同层主干 | 全层主干（其中跨层） | 升降机孔 / 管道孔 |
|---|---:|---:|---:|---:|---:|
| [核电](demo/opt-final-nuke-all-cross-meta.json) | 52 | 141 | 28 | 42（14） | 15 / 0 |
| [通用](demo/opt-final-standard-all-cross-meta.json) | 81 | 227 | 33 | 52（19） | 21 / 2 |

在独立测试存档使用 [demo/](demo/) 中同名的 `-all-cross.sbp` 和 `-all-cross.sbpcfg`。仓库保留了[静态复审所需的文件和命令](doc/项目完善路线图.md#全层蓝图归档与复审)，可直接对照[游戏验收点位](doc/生成指南.md#全层归档的游戏验收点位)。

## 快速开始

```powershell
npm ci
node scripts/gen-group.mjs "demo/factoriolab_list 核电优化配方.csv" --name group-nuke --dump
node scripts/gen-wire.mjs tmp/gen/group-nuke.sbp --name group-nuke
```

从仓库根目录执行，逐步确认退出码为 0。三个生成命令默认只写 `tmp/`。布局和组内成品在 `tmp/gen/`，后者以 `-wired` 结尾；`--dump` 生成后续布线所需的 `tmp/<名字>-layout.json`。仅在目标步骤显式指定 `--dir` 才会在审计通过后复制蓝图文件对。

### 参数

| 参数 | 默认 | 说明 |
|---|---|---|
| `--name X` | 布局 `group`，其余 `wired` | 各阶段显式使用同一个名称（带空格加引号） |
| `--size N` | `120` | 每层宽度上限（米），当前 CSV 用 120 |
| `--tpl-dir 目录` | `blueprints/satble test2` | 模板蓝图目录（相对仓库根） |
| `--dir 目录` | 不复制 | 审计通过后额外复制到此目录 |
| `--dump` | 关 | 写出布局映射；已有同名映射时须带此参数或更换名称 |

## 生成物是什么

- **机器布局**：按实际时钟逐路核算输入、主产物和副产物，任一路将超过固体 1200/min、流体 600/min 时另起一组。普通机器同组同行、下对齐；`mustBottom` 工段沉底，核电和粒子加速器可分行，放在最顶层。
- **模板自带连接**：块内带子/管道/升降机/分流合流原样保留并升到最高档；删除配方无对应物料的物流链。
- **地板与供电**：每层一张地板，跳过模板自带地砖。各层左上红砖中心的 Mk.3 电杆逐层相连，底层总杆预留外接位。
- **超频+能量碎片**（>100% 时钟必须写碎片）。
- **大提示牌**：每个运力组在机器上方各 1 块输入牌、输出牌（Huge 原尺寸 16×8m、按参考蓝图堆叠数据摆放），
  牌面单行标物料名+数量（省略单位），输出牌末尾 `Nx` = 供给下游几组机器。
- **布线**：`gen-wire.mjs` 在组内按物料分开连接输入、输出总线；`gen-cross.mjs` 从组内成品生成同层或全层主干。

## 自检

布局自动执行 `auditPower`、`check-blueprint`、`check-layout` 和 `audit-redo`；组内执行 `check-wire`；跨组执行 `check-blueprint` 和 `check-cross`。失败返回非零，停止复制。`tmp/` 可能保留失败样本或上一次同名产物，不能只凭文件存在判断成功。

用 `check-cross.mjs --machines` 导出[逐机清单](doc/生成指南.md#逐机检查与总进线杆)，按端口查物料来源、去向和供电。**`gen-cross --edge-ports --dir` 复制前强制检查供料**：在用口缺来源或去向、供给不足、回水混入外供或消纳不足、空库存启动受阻、制棒上游依赖本级核废料时返回 9，保留本地报告和旧副本。仅在本地生成首列图时会告警，可用[严格复审](doc/生成指南.md#首列接线版)查看明细。

首列版按配方依赖选择回水去向。CSV 声明外供水时，给使用回水的每个耗水配方保留独立外供机；无法安全消纳的副产水引到首列，需持续接走。核电燃料的理论分流量与单站需求相差超过 0.01 根/分时拒绝复制。两套 `edge-share` 的启动检查点和固体分流告警见[生成指南](doc/生成指南.md#首列接线版)。

每个通过静态审计的成品在 `tmp/gen/` 旁附 `*-meta.json`，记录版本、参数、对象数、审计和文件 SHA-256。跨组的 `*-flow.json` 解释各物料的产耗、加泵请求和跳过原因，`*-links.json` 列出选中的实际端口。详见[生成记录与退出码](doc/生成指南.md#生成记录与退出码)。

## 目录结构

```
scripts/
  gen-group.mjs         布局出图：地板/电力/碎片 + 大提示牌
  gen-wire.mjs          组内布线：同组紧邻机器正交带/管连接（需先 gen-group --dump）
  gen-cross.mjs         跨组/跨层布线：按物料流把 producer 组输出接 consumer 组输入（需先 gen-wire）
  check-blueprint.mjs   布局蓝图全维度自检（NaN/引用/砖对齐/牌/杆/时钟/重叠，失败退出码1）
  check-wire.mjs        组内布线自检（跨组/斜段/混接/染色/悬空/朝向，gen-wire 自动调用）
  check-cross.mjs       跨组布线自检（物料流/自环/重复边/悬空/NaN/朝向/管带重叠，gen-cross 自动调用）
  check-layout.mjs      独立复核一张产物（层分布/地板/压占/净空/电线）
  check-csv.mjs         只解析 CSV 打印工段
  extract.mjs           en-US.json → game.json（机器/配方/净空）
  extract-schema.mjs    真实蓝图 → schema.json（机器实体与组件样本）
  extract-ports.mjs     蓝图样条反推端口坐标 → ports.json
  extract-pipe.mjs      管道颜色/半径样本
  extract-sign.mjs      真实蓝图 → 标牌样本（sign-huge.json）
src/lib/
  csv.js spec.js        CSV → 生产计划（工段、台数、时钟、依赖）
  material-flow.js      跨组布线的物料流：物料 → producer/consumer 组映射
  blueprint.js          机器构造 / 属性补写 / 组装 / 写入 / 自检
  foundation.js         整层地板（8 m 网格，可跳过穿孔砖）
  ports.js pipe.js      端口/管网判定、管道构造与样条重建
  paint-fluids.js       管道按液体染色
  prune-empty-nets.js   删除配方无对应物料的物流链
  sign.js               大提示牌（Name 槽单行）
  routing-ports.js      组内实物总线、端口选取
  layer-assign.js       航道、地基穿孔和外围绕行
  cross-audit.js        成品链路、样条、碰撞审计
  power.js              电线杆与电线
  layout-redo.js        分档判定（mustBottom）+ 流体表
  template-block.js     整块搬模板（旋转/落位/规范化）
  version-normalize.js  v60 → v46 规范化
src/data/               game.json / schema.json / ports.json / pipe.json / sign-huge.json / item-zh.json
```

## 常用命令

```powershell
node --test
npm run check:csv

# 三种模式都从快速开始生成的组内蓝图出发
$csv = 'demo/factoriolab_list 核电优化配方.csv'
node scripts/gen-cross.mjs tmp/gen/group-nuke-wired.sbp --name group-nuke --csv $csv
node scripts/gen-cross.mjs tmp/gen/group-nuke-wired.sbp --name group-nuke --csv $csv --all-layers
node scripts/gen-cross.mjs tmp/gen/group-nuke-wired.sbp --name group-nuke --csv $csv --edge-ports
```

默认生成 `group-nuke-cross.sbp`；`--all-layers` 另存 `group-nuke-all-cross.sbp`；`--edge-ports` 另存 `group-nuke-edge-cross.sbp`。三种模式各有一套报告。复核时保留同目录的 `.sbpcfg` 和 `*-cross-links.json`，详见[生成指南](doc/生成指南.md#首列接线版)。
