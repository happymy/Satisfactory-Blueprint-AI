import test from 'node:test';
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { Parser } from '@etothepii/satisfactory-file-parser';
import { beltNets } from '../src/lib/prune-empty-nets.js';
import { write } from '../src/lib/blueprint.js';

const csv = `export
Item,Items,Recipe,Machine
aluminum-ingot,600,aluminum-ingot-pure,smelter
uranium-waste,25,uranium-waste,nuclear-power-plant
plutonium-waste,5,plutonium-waste,nuclear-power-plant`;

test('真实布局：五联接三联冶炼器，铀和钚共用核电机型', async t => {
  fs.mkdirSync('tmp',{recursive:true});
  const dir=fs.mkdtempSync('tmp/routing-test-'), name=dir.slice(4);
  const input=`${dir}/plan.csv`, base=`tmp/gen/${name}`;
  const run = (script,...args) => spawnSync(process.execPath,[`scripts/${script}.mjs`,...args],{
    encoding:'utf8',env:{...process.env,LOCALAPPDATA:dir},
  });
  try {
    fs.writeFileSync(input,csv);
    const layout=run('gen-group',input,'--name',name,'--dump','--dir',dir);
    assert.equal(layout.status,0,layout.stdout+layout.stderr);
    const wire=run('gen-wire',`${base}.sbp`,'--name',name,'--dir',dir);
    assert.equal(wire.status,0,wire.stdout+wire.stderr);
    await t.test('复核脚下缺砖的布局必须返回失败状态',()=>{
      const read=ext=>new Uint8Array(fs.readFileSync(`${dir}/${name}.${ext}`)).buffer;
      const bp=Parser.ParseBlueprintFiles('test',read('sbp'),read('sbpcfg'),{throwErrors:true});
      bp.objects=bp.objects.filter(o=>!o.typePath.includes('/Foundation/'));
      const {sbp,cfg}=write(bp);
      fs.writeFileSync(`${dir}/bare.sbp`,sbp);
      fs.writeFileSync(`${dir}/bare.sbpcfg`,cfg);
      const result=run('check-layout',`${dir}/bare.sbp`);
      assert.match(result.stdout,/缺地板 [1-9]/);
      assert.equal(result.status,1);
    });
    await t.test('g194：删空网和组内写回后八台机器各有一条共享进料、出料总线',()=>{
      const read=ext=>new Uint8Array(fs.readFileSync(`${dir}/${name}-wired.${ext}`)).buffer;
      const {objects}=Parser.ParseBlueprintFiles('test',read('sbp'),read('sbpcfg'),{throwErrors:true});
      const buses=beltNets(objects).filter(n=>n.mports.some(m=>m.host.typePath.endsWith('.Build_SmelterMk1_C')));
      assert.deepEqual(buses.map(n=>n.mports.map(m=>m.name)).sort(),[Array(8).fill('Input0'),Array(8).fill('Output2')]);
    });
    await t.test('跨组默认只写临时产物，错误配方不得投放到指定目录',()=>{
      const args=[`${base}-wired.sbp`,'--name',name,'--csv'];
      const result=run('gen-cross',...args,input);
      assert.equal(result.status,0,result.stdout+result.stderr);
      assert.ok(fs.existsSync(`${base}-cross-links.json`));
      assert.equal(fs.existsSync(`${dir}/FactoryGame`),false);
      const failed=run('gen-cross',...args,'doc/factoriolab_list.csv','--dir',dir);
      assert.notEqual(failed.status,0);
      assert.equal(fs.existsSync(`${dir}/${name}-cross.sbp`),false);
      assert.equal(fs.existsSync(`${dir}/${name}-cross.sbpcfg`),false);
    });
    await t.test('同机型的两种核废料按总台数核对',()=>{
      const result=run('audit-redo',input,`${base}.sbp`);
      assert.equal(result.status,0,result.stderr);
      assert.match(result.stdout,/全部核对通过/);
    });
    await t.test('核电台数相同但尾机时钟不符时也必须失败',()=>{
      fs.writeFileSync(input,csv.replace('plutonium-waste,5,','plutonium-waste,4,'));
      const result=run('audit-redo',input,`${base}.sbp`);
      assert.equal(result.status,1);
      assert.match(result.stdout,/nuclear-power-plant: 期望/);
    });
    await t.test('缺少核电机组时审计返回失败状态',()=>{
      fs.writeFileSync(input,csv.replace('plutonium-waste,5,','plutonium-waste,10,'));
      const result=run('audit-redo',input,`${base}.sbp`);
      assert.match(result.stdout,/核电站数不符/);
      assert.equal(result.status,1);
    });
  } finally {
    fs.rmSync(dir,{recursive:true,force:true});
    fs.rmSync(`tmp/${name}-layout.json`,{force:true});
    fs.rmSync(`${base}-cross-links.json`,{force:true});
    for (const suffix of ['','-wired','-cross']) for (const ext of ['sbp','sbpcfg']) fs.rmSync(`${base}${suffix}.${ext}`,{force:true});
  }
});
