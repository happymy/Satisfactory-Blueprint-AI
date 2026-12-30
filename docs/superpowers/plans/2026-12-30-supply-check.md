# 首列成品供料检查实施计划

**目标**：缺料图只留在本地排查，阻止误投放。按[已确认的口径](../specs/2026-12-30-supply-check-design.md)，由当前会话用 Node.js 及已有回读器完成，不改变首产首消或写入游戏目录。

## Task 1：输入与供需

- [x] `tests/unit/material-flow.test.mjs`：复现同配方不同产量、重复工段、错误时钟及空 Item 混合配方；验证原料与副产物、全厂缺料和已接主干不足分开统计。
- [x] `src/lib/spec.js`、`material-flow.js`、`csv.js`：拒绝歧义工段与实物时钟不符；标记空 Item 的补充配方。`machine-audit.js` 从用口计算全厂产耗和首列需求，对照原料声明，差额阈值 0.01/分。`scripts/check-csv.mjs` 明示现有换算风险。
- [x] `node --test tests/unit/material-flow.test.mjs`：先复现漏报再验证各边界。

## Task 2：成品与复制

- [x] `tests/generation.test.mjs`：缺重油、主干供给不足、原料不足时退出 9，旧目标不变，保留本地清单。过期清单拒绝复审；完整样本和手接核电通过。
- [x] `scripts/blueprint-output.mjs`、`gen-cross.mjs`、`check-cross.mjs`：只对首列复制强制 `--require-supply`，先导出逐机报告再判供料。`check-machine-supply.mjs` 拒绝与成品、线路或报告内容不符的旧记录。
- [x] `node --test`；两张实物同名本地成品严格检查须拒绝，正常复审仍能出表。同步 `doc/生成指南.md`、`CHANGELOG.md` 和项目规则，执行 `git diff --check`。
