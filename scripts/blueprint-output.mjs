import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';

const exits = {'参数或前置输入':2, CSV:3, '模板':4, '布局':5, '组内布线':6, '跨组布线':7, '写回或复制':8, '审计':9};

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
    const extra = {group:{size:string,'tpl-dir':string,dump:flag}, wire:{}, cross:{csv:string,'all-layers':flag}};
    const {values,positionals} = parseArgs({options:{name:string,dir:string,...extra[kind]},allowPositionals:true});
    const [input] = positionals, group = kind === 'group';
    const name = outputName(values.name ?? (group ? 'group' : 'wired'));
    const all = values['all-layers'] ?? false;
    const suffix = group ? '' : kind === 'wire' ? '-wired' : all ? '-all-cross' : '-cross';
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
    if (!group && !fs.existsSync(layoutPath)) throw new Error(`缺少 ${layoutPath}，请先跑 gen-group --name ${name} --dump`);
    const files = group ? [input] : [input,input.replace(/\.sbp$/i,'.sbpcfg'),layoutPath];
    if (kind === 'cross') files.push(csv);
    for (const file of files) if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) throw new Error(`缺少输入文件 ${file}`);
    if (kind === 'cross') console.warn('跨组及跨层布线仍属实验，请勿用于正式存档。');
    const {checks} = generate({input,name,out,layoutPath,csv,all,size,stage,
      dump:values.dump ?? false,tplDir:values['tpl-dir'] ?? 'blueprints/satble test2'});
    auditAndCopy(`${out}.sbp`, checks, values.dir, stage);
    console.log(`审计通过，已写出 ${out}.sbp`);
  } catch (error) {
    process.exitCode = exits[phase];
    console.error(`${phase}失败（${process.exitCode}）：${error.message}`);
  }
}

export function auditAndCopy(file, checks, dir, stage = () => {}) {
  stage('审计');
  for (const [script,...args] of checks) {
    const check = spawnSync(process.execPath, [`scripts/${script}.mjs`,...args], {stdio:'inherit'});
    if (check.status !== 0) throw new Error(`${script} 审计失败，未复制蓝图：${check.error?.message ?? file}`);
  }
  if (!dir || path.resolve(dir) === path.dirname(path.resolve(file))) return;
  stage('写回或复制');
  fs.mkdirSync(dir, {recursive:true});
  const temp = fs.mkdtempSync(path.join(dir,'.blueprint-'));
  const backups = [], installed = [];
  try {
    const pair = [file,file.replace(/\.sbp$/i,'.sbpcfg')].map(source => {
      const target = path.join(dir,path.basename(source)), staged = path.join(temp,path.basename(source));
      if (fs.existsSync(target) && fs.statSync(target).isDirectory()) throw new Error(`目标是目录：${target}`);
      fs.copyFileSync(source,staged);
      return {target,staged};
    });
    for (const {target,staged} of pair) {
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
  fs.rmSync(temp,{recursive:true});
  console.log(`已复制蓝图到 ${dir}`);
}
