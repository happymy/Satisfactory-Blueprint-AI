import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export function outputName(name) {
  if (!name?.trim() || /[\\/:]/.test(name) || name === '.' || name === '..') {
    throw new Error('--name 只接受蓝图名称，复制目录请用 --dir 指定');
  }
  return name;
}

export function auditAndCopy(file, checks, dir) {
  for (const [script,...args] of checks) {
    const check = spawnSync(process.execPath, [`scripts/${script}.mjs`,...args], {stdio:'inherit'});
    if (check.status !== 0) {
      console.error(`${script} 审计失败，未复制蓝图：${check.error?.message ?? file}`);
      process.exit(2);
    }
  }
  if (!dir) return;
  fs.mkdirSync(dir, {recursive:true});
  for (const source of [file,file.replace(/\.sbp$/i,'.sbpcfg')]) {
    fs.copyFileSync(source,path.join(dir,path.basename(source)));
  }
  console.log(`已复制蓝图到 ${dir}`);
}
