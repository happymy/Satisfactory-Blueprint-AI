// 管道：**一条折线一根 Build_Pipeline_C**（Mk2 600/min）。
//
// 骨架来自 src/data/pipe.json（真实蓝图里的 1 根 4 m 直管），样条点与连接关系由这里重建：
// 首点落在 actor 原点，PipelineConnection0 = 样条首点、PipelineConnection1 = 末点。
// 超过单根上限（实测 5600 cm）时按段切开，段间首尾相接。
import fs from 'node:fs';
import { cloneSample } from './blueprint.js';
import { connect, splinePath, splitPolyline, splitVertical } from './belt.js';

const SAMPLE = (() => {
  // 统一升到 Mk2（600/min）：低档管在 250% 时钟下会卡流量
  const s = JSON.parse(fs.readFileSync(new URL('../data/pipe.json', import.meta.url), 'utf8'));
  const from = s.objects[0].instanceName;
  const to = from.replace('Build_Pipeline_C_', 'Build_PipelineMK2_C_');
  s.objects = JSON.parse(JSON.stringify(s.objects).split(from).join(to));
  for (const o of s.objects) {
    if (o.typePath === '/Game/FactoryGame/Buildable/Factory/Pipeline/Build_Pipeline.Build_Pipeline_C') {
      o.typePath = '/Game/FactoryGame/Buildable/Factory/PipelineMk2/Build_PipelineMK2.Build_PipelineMK2_C';
    }
    if (o.properties?.mBuiltWithRecipe) {
      o.properties.mBuiltWithRecipe.value.pathName =
        '/Game/FactoryGame/Recipes/Buildings/Recipe_PipelineMK2.Recipe_PipelineMK2_C';
    }
  }
  return s;
})();
const MAX_PIPE = 5000;
const START = 'PipelineConnection0';
const END = 'PipelineConnection1';

const dist = (a, b) => Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);

/**
 * 一根（或一串）管道铺在 points 上，并接到两端端口。
 * link 的 from/to 可以为 null —— 那是留在蓝图边上的对外接口（比如外部进水）。
 * @param {{points: {x:number,y:number,z:number}[], from: ?{entity: object, port: string}, to: ?{entity: object, port: string}}} link
 */
export function addPipes(schema, { links, serial }) {
  const pipes = [];
  const problems = [];

  for (const link of links) {
    const points = dedupe(link.points);
    if (points.length < 2) {
      problems.push('管道走线不足两个点');
      continue;
    }
    // 横平竖直：水平段一根根直管，竖直段单独一根竖管（游戏里就是竖着走的管）
    let prev = link.from?.entity ? { entity: link.from.entity, port: link.from.port } : null;
    for (const piece of splitVertical(points)) {
      const chain =
        piece.kind === 'lift'
          ? [buildPipe(schema, { path: splinePath([piece.a, piece.b]), serial: serial() })]
          : splitPolyline(piece.pts, MAX_PIPE, { corners: false }).map((pts) =>
              buildPipe(schema, { path: splinePath(pts, { radius: 200 }), serial: serial() }),
            );
      if (!chain.length) continue;
      for (let i = 0; i < chain.length - 1; i++) connect(schema, chain[i], END, chain[i + 1], START);
      if (prev) connect(schema, prev.entity, prev.port, chain[0], START);
      prev = { entity: chain.at(-1), port: END };
      pipes.push(...chain);
    }
    if (prev && link.to?.entity) connect(schema, prev.entity, prev.port, link.to.entity, link.to.port);
  }

  return {
    pipes,
    problems,
    stats: {
      pipes: pipes.length,
      length: pipes.reduce((n, p) => n + p.length, 0),
      open: links.filter((l) => !l.from?.entity || !l.to?.entity).length,
    },
  };
}

const dedupe = (points) =>
  points.filter(
    (p, i) =>
      i === 0 ||
      Math.hypot(p.x - points[i - 1].x, p.y - points[i - 1].y, p.z - points[i - 1].z) > 25,
  );

function buildPipe(schema, { path, serial }) {
  const origin = path[0].p;
  const { objects, instanceName, className } = cloneSample(SAMPLE, { serial, position: origin });
  const actor = objects[0];
  const tpl = actor.properties.mSplineData.values[0];
  actor.properties.mSplineData.values = path.map((node) => {
    const p = structuredClone(tpl);
    p.properties.Location.value = { x: node.p.x - origin.x, y: node.p.y - origin.y, z: node.p.z - origin.z };
    p.properties.LeaveTangent.value = node.leave;
    p.properties.ArriveTangent.value = node.arrive;
    return p;
  });
  // 穿孔表要和样条点一一对应（本阶段不用穿孔件，全部留空）
  if (actor.properties.mSnappedPassthroughs) {
    actor.properties.mSnappedPassthroughs.values = path.map(() => ({ levelName: '', pathName: '' }));
  }
  return {
    objects,
    instanceName,
    className,
    length: path.slice(1).reduce((n, node, i) => n + dist(path[i].p, node.p), 0),
  };
}
