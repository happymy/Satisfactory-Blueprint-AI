// 染色测试蓝图：每种液体颜色 3 根管道，排成网格，方便进游戏看颜色/双色相间效果。
// 用法: node scripts/gen-color-demo.mjs
import fs from 'node:fs';
import path from 'node:path';
import { assemble, write, cloneSample } from '../src/lib/blueprint.js';
import { paintPipe } from '../src/lib/pipe.js';
import { FLUID_COLOR } from '../src/lib/paint-fluids.js';

const schema = JSON.parse(fs.readFileSync('src/data/schema.json', 'utf8'));
const game = JSON.parse(fs.readFileSync('src/data/game.json', 'utf8'));
// 管道样本从 pipe.json 构造并升 Mk2（同 pipe.js 的 SAMPLE 逻辑）
const pipeSample = JSON.parse(fs.readFileSync('src/data/pipe.json', 'utf8'));
const from = pipeSample.objects[0].instanceName;
const to = from.replace('Build_Pipeline_C_', 'Build_PipelineMK2_C_');
pipeSample.objects = JSON.parse(JSON.stringify(pipeSample.objects).split(from).join(to));
for (const o of pipeSample.objects) {
  if (o.typePath === '/Game/FactoryGame/Buildable/Factory/Pipeline/Build_Pipeline.Build_Pipeline_C')
    o.typePath = '/Game/FactoryGame/Buildable/Factory/PipelineMk2/Build_PipelineMK2.Build_PipelineMK2_C';
}

const COLS = 3; // 每行 3 根管
let serial = 700000;
const objects = [];
const entries = [];
const colors = Object.entries(FLUID_COLOR); // [slug, {name,rgb,pair}]
// 每种颜色 3 根管，横向并排（管长 5m，间距 800cm）
let row = 0;
for (const [slug, info] of colors) {
  for (let k = 0; k < COLS; k++) {
    const x = k * 800;
    const y = row * 800;
    const c = cloneSample(pipeSample, { serial: serial++, position: { x, y, z: 100 } });
    paintPipe(c.objects[0], info.rgb, info.pair);
    objects.push(...c.objects);
    entries.push({ objects: c.objects });
  }
  row++;
}
const bounds = { minX: -400, minY: -400, maxX: COLS * 800 + 400, maxY: row * 800 + 400 };
const blueprint = assemble(schema, game, entries, { bounds, z: Math.ceil(bounds.maxY / 800) + 2 });
const { sbp, cfg } = write(blueprint);
fs.mkdirSync('tmp/gen', { recursive: true });
fs.writeFileSync('tmp/gen/染色测试.sbp', sbp);
fs.writeFileSync('tmp/gen/染色测试.sbpcfg', cfg);
const GAME_DIR = 'C:\\Users\\GAME\\AppData\\Local\\FactoryGame\\Saved\\SaveGames\\blueprints\\satble test2';
fs.copyFileSync('tmp/gen/染色测试.sbp', path.join(GAME_DIR, '染色测试.sbp'));
fs.copyFileSync('tmp/gen/染色测试.sbpcfg', path.join(GAME_DIR, '染色测试.sbpcfg'));
console.log(`染色测试蓝图: ${colors.length}种颜色 × ${COLS}根 = ${objects.length/ (pipeSample.objects.length)} 根管`);
for (const [slug, info] of colors) console.log(`  ${info.name.padEnd(8)} ${slug}${info.pair?' [双色]':''}`);
console.log('已放入游戏目录:', GAME_DIR);
