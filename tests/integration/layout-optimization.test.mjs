import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { buildMaterialFlow, primaryLinks } from '../../src/lib/material-flow.js';

function generate(t, rows, size = 120) {
  fs.mkdirSync('tmp', { recursive: true });
  const dir = fs.mkdtempSync('tmp/layout-opt-'), name = dir.slice(4);
  const map = `tmp/${name}-layout.json`, base = `tmp/gen/${name}`;
  t.after(() => {
    for (const file of [map, `${base}.sbp`, `${base}.sbpcfg`, `${base}-meta.json`]) fs.rmSync(file, { force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.writeFileSync(`${dir}/plan.csv`, `export\nItem,Items,Recipe,Machine\n${rows.join('\n')}`);
  const result = spawnSync(process.execPath, ['scripts/gen-group.mjs', `${dir}/plan.csv`, '--name', name, '--dump', '--size', String(size)], { encoding: 'utf8' });
  return { ...result, base, map };
}

function layout(t, rows, size) {
  const { status, stdout, stderr, map } = generate(t, rows, size);
  assert.equal(status, 0, stdout + stderr);
  return JSON.parse(fs.readFileSync(map, 'utf8'));
}

function materialFlow(rows, entries) {
  const game = JSON.parse(fs.readFileSync('src/data/game.json', 'utf8'));
  const { flow, problems } = buildMaterialFlow(`export\nItem,Items,Recipe,Machine\n${rows.join('\n')}`, game, entries);
  assert.deepEqual(problems, []);
  return flow;
}

test('按时钟逐路拆组：固体和液体输入、副产气体、混合输出、核电裸机', t => {
  const { groups, layers, machines } = layout(t, [
    'copper-powder,250,copper-powder,constructor-id',
    'nitric-acid,151,nitric-acid,blender',
    'empty-fluid-tank,180,unpackage-nitrogen-gas,packager',
    'non-fissile-uranium,625,non-fissile-uranium-fertile,blender',
    'uranium-waste,50,uranium-waste,nuclear-power-plant',
  ]);
  const runs = item => groups.filter(g => g.item === item).flatMap(g => Array(g.count).fill(g.runGroup));
  assert.deepEqual(runs('copper-powder'), [0, 1]);
  assert.deepEqual(runs('nitric-acid'), [0, 0, 1]);
  assert.deepEqual(runs('empty-fluid-tank'), [0, 1]);
  assert.deepEqual(runs('non-fissile-uranium'), [0, 0, 0]);
  assert.deepEqual(runs('uranium-waste'), [0, 1]);
  const nuke = machines.filter(m => m.slug === 'nuclear-power-plant');
  assert.ok(nuke.every(m => m.layer === layers.length - 1));
  assert.equal(nuke[1].pos.x - nuke[0].pos.x, 3600 + 800);
});

test('单台 250% 所需煤炭超过 1200 时拒绝写出，保留物料诊断', t => {
  const result = generate(t, ['diamonds,75,diamonds,particle-accelerator']);
  assert.equal(result.status, 5, result.stdout + result.stderr);
  assert.match(result.stderr, /diamonds.*coal.*1500.*1200/);
  assert.ok(!fs.existsSync(`${result.base}.sbp`) && !fs.existsSync(result.map));
});

test('单台铜锭和五联加三联铁锭可放同排，机器净空组间 8 m，组内贴合', t => {
  const { groups, machines } = layout(t, ['copper-ingot,75,copper-ingot,smelter', 'iron-ingot,600,iron-ingot,smelter'], 64);
  assert.deepEqual(groups.map(g => g.count), [1, 5, 3]);
  assert.ok(groups.every(g => g.layer === 0 && g.row === 0));
  const x = group => machines.filter(m => m.group === group).map(m => m.pos.x);
  assert.ok(Math.abs(Math.min(...x(1)) - Math.max(...x(0)) - 510 - 800) < 1);
  assert.ok(Math.abs(Math.min(...x(2)) - Math.max(...x(1)) - 510) < 1);
});

test('无砖转化站和量子编码站同行对齐，后排间距按机器净空算', t => {
  const { machines, groups } = layout(t, [
    'dark-matter-residue,100,dark-matter-residue,converter',
    'ficsonium-fuel-rod,2.5,ficsonium-fuel-rod,quantum-encoder',
    'nitric-acid,30,nitric-acid,blender',
  ], 60);
  const machine = slug => machines.find(m => m.slug === slug);
  const converter = machine('converter'), encoder = machine('quantum-encoder'), blender = machine('blender');
  assert.deepEqual([converter, encoder, blender].map(m => groups[m.group].row), [0, 0, 1]);
  assert.equal(converter.pos.y, encoder.pos.y);
  const { machines: specs } = JSON.parse(fs.readFileSync('src/data/game.json', 'utf8'));
  const gap = blender.pos.y + specs.blender.clearance.min.y * 100 - encoder.pos.y - specs[encoder.slug].clearance.max.y * 100;
  assert.ok(gap >= 1550 && gap <= 1600, `净空行距 ${gap} cm`);
});

test('不同签名的硫酸产消工段依赖有序且相邻，地图水不打断相邻关系', t => {
  const { groups } = layout(t, [
    'battery,50,battery,blender',
    'fuel,100,fuel,refinery',
    'nitric-acid,75,nitric-acid,blender',
    'petroleum-coke,300,petroleum-coke,refinery',
    'sulfuric-acid,125,sulfuric-acid,refinery',
  ], 40);
  assert.ok(groups.every(g => g.layer === 0));
  const acid = groups.findIndex(g => g.item === 'sulfuric-acid');
  assert.equal(groups[acid + 1]?.item, 'battery');
  assert.ok(groups[acid + 1].row - groups[acid].row <= 1);
});

test('电极铝渣依赖石油焦时，重油残渣仍先供燃料，重油和燃料各分支均相邻', t => {
  const rows = [
    'alumina-solution,625,alumina-solution,refinery',
    'aluminum-scrap,1041,aluminum-scrap-electrode,refinery',
    'petroleum-coke,208,petroleum-coke,refinery',
    'heavy-oil-residue,162,heavy-oil-residue,refinery',
    'fuel,184,fuel-diluted,blender',
    'plastic,144,plastic-recycled,refinery',
    'rubber,178,rubber-recycled,refinery',
    'nitric-acid,133,nitric-acid,blender',
    'fused-modular-frame,4.36,fused-modular-frame-heat,blender',
  ];
  const { entries } = layout(t, rows);
  const flow = materialFlow(rows, entries);
  const link = primaryLinks(flow).find(l => l.item === 'heavy-oil-residue');
  assert.equal(link?.to.item, 'fuel');
  for (const item of ['heavy-oil-residue', 'fuel']) {
    const { producers, consumers } = flow.get(item);
    for (const c of consumers) assert.ok(Math.abs(producers[0].row - c.row) <= 1, `${item} → ${c.item}`);
  }
});

test('双酸工段同时邻接两路硫酸和硝酸，回收硫酸优先接泵且不自环', t => {
  const rows = [
    'sulfuric-acid,570,sulfuric-acid,refinery',
    'encased-uranium-cell,300,encased-uranium-cell,blender',
    'nitric-acid,90,nitric-acid,blender',
    'non-fissile-uranium,300,non-fissile-uranium,blender',
  ];
  const { groups, entries, machines } = layout(t, rows);
  assert.ok(groups.every(g => g.layer === 0));
  const flow = materialFlow(rows, entries);
  for (const acid of ['sulfuric-acid', 'nitric-acid']) {
    const { producers, consumers } = flow.get(acid);
    for (const p of producers) for (const c of consumers) if (p.item !== c.item) {
      assert.ok(Math.abs(p.row - c.row) <= 1, `${p.item} → ${c.item}`);
    }
  }
  const link = primaryLinks(flow).find(l => l.item === 'sulfuric-acid');
  assert.deepEqual([link?.from.item, link?.to.item, link?.byproduct], ['encased-uranium-cell', 'non-fissile-uranium', true]);
  const order = [...new Set(entries.map(e => e.item))].filter(i => i !== 'nitric-acid');
  assert.deepEqual(order, ['non-fissile-uranium', 'encased-uranium-cell', 'sulfuric-acid']);
  const ys = item => [...new Set(machines.filter(m => m.item === item).map(m => m.pos.y))];
  assert.ok(order.every(item => ys(item).length === 1));
  assert.deepEqual(ys('non-fissile-uranium'), ys('sulfuric-acid'));
  assert.notDeepEqual(ys('non-fissile-uranium'), ys('encased-uranium-cell'));
  assert.equal(new Set(groups.map(g => `${g.item}|${g.runGroup}`)).size, rows.length);
});
