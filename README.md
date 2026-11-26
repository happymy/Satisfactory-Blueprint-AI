# Satisfactory 蓝图生成器

> [!WARNING]
> **本项目仍是半成品**：前两步（布局 + 组内布线）已达到可用状态，跨组/跨层布线问题多，请勿把后者用于正式存档。
>
> **✅ 可用（经过验证，两版 CSV 全审计通过）**：
> ①布局生成（`scripts/gen-group.mjs`）——整块搬模板、地板、电力、超频+碎片、按运力组出大提示牌；
> ②组内布线（`scripts/gen-wire.mjs`）——同组紧邻机器的正交带/管连接，含多层地基机器
> （粒子加速器 / 量子编码器 / 转化站，2026-11-26 起用 A 版模板、贴地走、无升降机）。
> 审计：`check-blueprint` + `check-layout` + `check-wire`（12 项）全通过。
>
> **⚠️ 问题多 / 未验证**：跨组/跨层布线（`scripts/gen-cross.mjs`）——跨层垂直段直接穿地基未打孔
> （游戏可能拒绝建造）、入口并线方向靠游戏自适应（可能倒流）、副产物泵未接电（`PowerInput.mWires=0`，
> 副产物优先消耗实际不生效）。**这些产物仅作实验，不要进正式存档。**
>
> 把 **FactorioLab 导出的 CSV** 变成能在《幸福工厂》里加载的 `.sbp` / `.sbpcfg` 布局蓝图是本项目目标，
> 目前布局 + 组内布线已完成且可用，跨组/跨层仍在实验阶段。
>
> 唯一规则依据是 [`doc/布局布线规则-重写.md`](doc/布局布线规则-重写.md)；踩坑见 [`doc/踩坑与排查经验.md`](doc/踩坑与排查经验.md)；
> 操作手册见 [`doc/生成指南.md`](doc/生成指南.md)；进度见 [`doc/实施路线图.md`](doc/实施路线图.md)。

## 快速开始

```powershell
# 生成布局（只布局，不布线）
node scripts/gen-group.mjs "<CSV 路径>" --name <名字> --dump
```

产物写到 `tmp/gen/<名字>.sbp` + `.sbpcfg`，脚本自检通过后自动复制到游戏目录
`%LOCALAPPDATA%\FactoryGame\Saved\SaveGames\blueprints\satble test2\`。
`--dump` 额外写出 `tmp/<名字>-layout.json`（每组机器/布局映射，排查用）。

### 参数

| 参数 | 默认 | 说明 |
|---|---|---|
| `--name X` | `group` | 产物名（带空格加引号） |
| `--size N` | `120` | 每层宽度上限（米），当前 CSV 用 120 |
| `--tpl-dir 目录` | `blueprints/satble test2` | 模板蓝图目录（相对仓库根） |
| `--dir 目录` | 游戏蓝图目录 | 产物复制目标 |
| `--dump` | 关 | 额外写出布局 JSON 映射 |

## 生成物是什么

- **机器布局**：同产品按运力拆组（固体 >1200/min、液体 >600/min 才拆）、整组同一排横向紧挨、
  下对齐、`mustBottom`（有液体输出/吃中间液体）沉底、核电+粒子加速器同在最顶层（层高每层 +16m）。
- **模板自带连接**：块内带子/管道/升降机/分流合流原样保留并升到最高档；删除配方无对应物料的物流链。
- **每层一张地板**（跳过模板自带地砖）、**电线杆+电线**（按层联网、杆脚有砖、不侵入机器）。
- **超频+能量碎片**（>100% 时钟必须写碎片）。
- **大提示牌**：每个运力组在机器上方各 1 块输入牌、输出牌（Huge 原尺寸 16×8m、按参考蓝图堆叠数据摆放），
  牌面单行标物料名+数量（省略单位），输出牌末尾 `Nx` = 供给下游几组机器。
- **不做**：跨组/跨产品/跨层连线由 gen-cross.mjs 单独产出；组内由 gen-wire.mjs 产出。

## 自检

生成后脚本自动回读蓝图，检查：悬空引用、时钟/配方、电线杆脚地板、NaN。自检不通过则不写文件。
另可跑 `node scripts/check-layout.mjs <蓝图.sbp>` 独立复核布局。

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
  sign.js               大提示牌（Name 槽多行）
  power.js              电线杆与电线
  layout-redo.js        分档判定（mustBottom）+ 流体表
  template-block.js     整块搬模板（旋转/落位/规范化）
  version-normalize.js  v60 → v46 规范化
src/data/               game.json / schema.json / ports.json / pipe.json / sign-huge.json / item-zh.json
```

## 常用命令

```bash
npm run check:csv   # 只解析 CSV，打印工段/机器数，不出图
node scripts/gen-group.mjs "C:\Users\GAME\Downloads\factoriolab_list 核电优化配方.csv" --name group-nuke --dump
node scripts/gen-wire.mjs tmp/gen/group-nuke.sbp --name group-nuke   # 组内布线（产出 *-wired.sbp）
node scripts/gen-cross.mjs tmp/gen/group-nuke-wired.sbp --name group-nuke --csv "C:\Users\GAME\Downloads\factoriolab_list 核电优化配方.csv"  # 跨组/跨层布线（产出 *-cross.sbp）
node scripts/extract-sign.mjs "<参考蓝图.sbp>" Build_StandaloneWidgetSign_Huge_C src/data/sign-huge.json
node scripts/check-blueprint.mjs tmp/gen/<名字>.sbp   # 布局蓝图全维度自检（换机复用）
node scripts/check-wire.mjs tmp/gen/<名字>-wired.sbp tmp/gen/<名字>.sbp tmp/<名字>-layout.json  # 组内布线自检（换机复用）
node scripts/check-cross.mjs tmp/gen/<名字>-cross.sbp tmp/gen/<名字>-wired.sbp tmp/<名字>-layout.json "<CSV>"  # 跨组自检（换机复用）

# 布线铁律：带/管只走 X/Y 正交；结构朝向仅 0/90/180/270；每对相邻块只连一条线；
# 输入总线只连 splitter、输出只连 merger；液体按端口 index 分物料、颜色统一 FLUID_COLOR；
# 核电不布线；粒子/量子编码器/转化站用 A 版模板（无自带砖、端口引到块边界），与普通块一样贴地布线、不走空中航道。
# 跨组：每种物料主产→主消各一条总线；带高航道/管低航道错位；跨层垂直段直接穿地基（不打孔）；
# 副产物液体接消费组并加泵优先消耗。布局/组内/跨组后都必须审计，失败不写游戏目录。
```
