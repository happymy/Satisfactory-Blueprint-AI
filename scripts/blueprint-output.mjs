import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { createHash } from 'node:crypto';

const exits = {'参数或前置输入':2, CSV:3, '模板':4, '布局':5, '组内布线':6, '跨组布线':7, '写回或复制':8, '审计':9};

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const fingerprint = (file,bytes) => ({name:path.basename(file),sha256:sha256(bytes)});
const pair = file => [file,file.replace(/\.sbp$/i,'.sbpcfg')];

export function machineReportHash(sbp,cfg,links,report) {
  return sha256(JSON.stringify([sha256(sbp),sha256(cfg),sha256(links),report]));
}

function directoryName(dir) {
  const relative = path.relative('.',dir);
  if (path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) return path.basename(dir);
  return relative.split(path.sep).join('/') || '.';
}

export function outputName(name) {
  if (!name?.trim() || /[\\/:]/.test(name) || name === '.' || name === '..') {
    throw new Error('--name 只接受蓝图名称，复制目录请用 --dir 指定');
  }
  return name;
}

export function runGenerator(kind, generate) {
  let phase = '参数或前置输入';
  const stage = value => { phase = value; };
  try {
    const string = {type:'string'}, flag = {type:'boolean'};
    const extra = {group:{size:string,'tpl-dir':string,dump:flag}, wire:{}, cross:{csv:string,'all-layers':flag,'edge-ports':flag}};
    const {values,positionals} = parseArgs({options:{name:string,dir:string,...extra[kind]},allowPositionals:true});
    const [input] = positionals, group = kind === 'group';
    const name = outputName(values.name ?? (group ? 'group' : 'wired'));
    const edge = values['edge-ports'] ?? false;
    const all = edge || !!values['all-layers'];
    const suffix = group ? '' : kind === 'wire' ? '-wired' : edge ? '-edge-cross' : all ? '-all-cross' : '-cross';
    const out = `tmp/gen/${name}${suffix}`;
    const layoutPath = `tmp/${name}-layout.json`;
    const csv = group ? input : values.csv ?? 'demo/factoriolab_list 核电优化配方.csv';
    const size = Math.round(Number(values.size ?? 120)*100);
    if (positionals.length !== 1 || !input || (!group && !/\.sbp$/i.test(input)))
      throw new Error(`用法：gen-${kind}.mjs ${group ? '<CSV>' : '<蓝图.sbp>'} --name <布局名>`);
    if (!Number.isSafeInteger(size) || size <= 0) throw new Error('--size 需要正数（米）');
    for (const [key,value] of Object.entries(values)) {
      if (typeof value === 'string' && !value.trim()) throw new Error(`--${key} 缺值`);
    }
    const dump = values.dump ?? false, tplDir = values['tpl-dir'] ?? 'blueprints/satble test2';
    if (group && !dump && fs.existsSync(layoutPath))
      throw new Error(`已有 ${layoutPath}，请加 --dump 同步更新布局映射，或改用新的 --name`);
    const files = group ? [input] : [...pair(input),layoutPath];
    if (kind === 'cross') files.push(csv);
    const requireSupply = edge && !!values.dir;
    const extraOutputs = dump ? [layoutPath] : kind === 'cross' ? [`${out}-links.json`,`${out}-flow.json`] : [];
    if (requireSupply) extraOutputs.push(`${out}-machines.json`,`${out}-machines.csv`);
    const targets = [...pair(`${out}.sbp`),...extraOutputs,`${out}-meta.json`];
    if (values.dir) targets.push(...pair(path.join(values.dir,path.basename(out)+'.sbp')));
    const resolved = file => fs.existsSync(file) ? fs.realpathSync(file) : path.resolve(file);
    const destinations = targets.map(resolved);
    if (requireSupply && (path.relative(resolved(values.dir),resolved(path.dirname(out)))==='' ||
        destinations.slice(-2).some((target,i)=>path.relative(target,destinations[i])==='')))
      throw new Error('首列复制目录与本地排查文件重合，请指定其他 --dir');
    function protect(sources) {
      for (const source of sources) {
        const file = resolved(source);
        if (destinations.some(target=>path.relative(file,target)==='')) {
          stage('参数或前置输入');
          throw new Error(`输出会覆盖输入文件：${source}`);
        }
      }
    }
    protect(files);
    stage('写回或复制');
    fs.rmSync(`${out}-meta.json`,{force:true});
    stage('参数或前置输入');
    if (!group && !fs.existsSync(layoutPath)) throw new Error(`缺少 ${layoutPath}，请先跑 gen-group --name ${name} --dump`);
    for (const file of files) if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) throw new Error(`缺少输入文件 ${file}`);
    if (kind === 'cross') console.warn('跨组及跨层布线仍属实验，请勿用于正式存档。');
    const sources = new Map();
    const read = file => {
      const bytes = fs.readFileSync(file);
      sources.set(file,fingerprint(file,bytes));
      return bytes;
    };
    const result = generate({input,name,out,layoutPath,csv,all,edge,requireSupply,size,stage,dump,tplDir,read,protectTemplates:files=>protect(files.flatMap(pair))});
    const parameters = {name,copy:!!values.dir};
    if (group) Object.assign(parameters,{size:size/100,dump,tplDir:directoryName(tplDir)});
    if (kind === 'cross') parameters.allLayers = all;
    if (edge) parameters.edgePorts = true;
    if (requireSupply) parameters.requireSupply = true;
    const inputs = files.map(f=>sources.get(f));
    const templates = (result.templates ?? []).flatMap(pair).map(f=>sources.get(f));
    publish(out,{...result,kind,parameters,inputs,templates,extraOutputs},values.dir,stage);
    console.log(`审计通过，已写出 ${out}.sbp`);
  } catch (error) {
    process.exitCode = exits[phase];
    console.error(`${phase}失败（${process.exitCode}）：${error.message}`);
  }
}

export function publish(out,{kind,parameters,gameVersion,blueprint,checks,audits=[],inputs=[],templates=[],extraOutputs=[]},dir,stage = () => {}) {
  const file = `${out}.sbp`, meta = `${out}-meta.json`;
  stage('审计');
  for (const [script,...args] of checks) {
    const check = spawnSync(process.execPath, [`scripts/${script}.mjs`,...args], {stdio:'inherit'});
    if (check.status !== 0) throw new Error(`${script} 审计失败，未复制蓝图：${check.error?.message ?? file}`);
  }
  stage('写回或复制');
  const {saveVersion,buildVersion} = blueprint.header;
  const outputs = [...pair(file),...extraOutputs].map(f=>fingerprint(f,fs.readFileSync(f)));
  const record = {stage:kind,parameters,gameVersion,blueprint:{saveVersion,buildVersion},objectCount:blueprint.objects.length,
    inputs,templates,outputs,audits:[...audits,...checks.map(([script])=>script)],gameVerified:false,experimental:kind==='cross'||kind==='sample'};
  try {
    fs.writeFileSync(meta,JSON.stringify(record,null,2));
    if (dir && path.relative(dir,path.dirname(file)) !== '') copyPair(file,dir);
  } catch (error) {
    fs.rmSync(meta,{force:true});
    throw error;
  }
}

function copyPair(file,dir) {
  fs.mkdirSync(dir, {recursive:true});
  const temp = fs.mkdtempSync(path.join(dir,'.blueprint-'));
  const backups = [], installed = [];
  try {
    const stagedFiles = pair(file).map(source => {
      const target = path.join(dir,path.basename(source)), staged = path.join(temp,path.basename(source));
      if (fs.existsSync(target) && fs.statSync(target).isDirectory()) throw new Error(`目标是目录：${target}`);
      fs.copyFileSync(source,staged);
      return {target,staged};
    });
    for (const {target,staged} of stagedFiles) {
      if (fs.existsSync(target)) {
        fs.renameSync(target,`${staged}.old`);
        backups.push({target,backup:`${staged}.old`});
      }
      fs.renameSync(staged,target);
      installed.push(target);
    }
  } catch (error) {
    for (const target of installed) fs.rmSync(target);
    for (const {target,backup} of backups) fs.renameSync(backup,target);
    fs.rmSync(temp,{recursive:true});
    throw error;
  }
  try { fs.rmSync(temp,{recursive:true}); }
  catch (error) { console.warn(`蓝图对已复制，临时目录清理失败：${temp}（${error.message}）`); }
  console.log(`已复制蓝图到 ${dir}`);
}
