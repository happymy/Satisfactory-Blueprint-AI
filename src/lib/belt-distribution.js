import { cloneSample } from './blueprint.js';
import { collectPorts, SPLITTER_PATH, MERGER_PATH } from './ports.js';
import { intersects } from './layer-assign.js';
import { TILE } from './foundation.js';

const sum=xs=>xs.reduce((n,x)=>n+x.rate,0);
const equal=(a,b)=>Math.abs(a-b)<0.0001;
const largest=(a,b)=>b.rate-a.rate;

// 负组号只用于独立分合流器。生成和复审从同一组内成品重算位置与端口。
export function junctions(schema,layout,space,objects) {
  let group=0;
  const slots=new Map();
  return (source,split=true)=>{
    const {item,layer}=source, base=layout.layers[layer].base;
    if (!slots.has(layer)) {
      const floor=[...space.floors.values()].find(f=>f.maxZ===base && f.maxZ-f.minZ===100);
      const free=(x,y)=>{
        const box={minX:x-450,maxX:x+450,minY:y-450,maxY:y+450,minZ:base+1,maxZ:base+500};
        return !space.boxes.some(b=>intersects(box,b)) && !space.occupied.some(b=>intersects(box,b,200)) &&
          !space.poles.some(p=>p.z===base && Math.abs(p.x-x)<600 && Math.abs(p.y-y)<600);
      };
      slots.set(layer,floor?.tiles.filter(t=>t.x>floor.minX+TILE && free(t.x,t.y))??[]);
    }
    const available=slots.get(layer), ref=source.ports[0].pos;
    const dist=p=>Math.hypot(p.x-ref.x,p.y-ref.y);
    available.sort((a,b)=>dist(a)-dist(b));
    if (!available.length) throw new Error(`${item} 第 ${layer} 层无空砖放分合流器`);
    const {x,y}=available[0];
    slots.set(layer,available.filter(p=>Math.abs(p.x-x)>=1200 || Math.abs(p.y-y)>=1200));
    const path=split?SPLITTER_PATH:MERGER_PATH;
    const node=cloneSample(schema.buildings[path],{serial:805000-group,position:{x,y,z:base+100}});
    objects.push(...node.objects);
    const entry={group:--group,item,layer,objects:node.objects.map(o=>o.instanceName)};
    const free=collectPorts({objects:node.objects,bounds:{minX:x,maxX:x,minY:y,maxY:y}},{branches:true});
    const bus=split?'in':'out';
    const ports=[...free.solidIn,...free.solidOut].map(p=>({...p,entry,bus,material:item,fluid:false}));
    return {item,groups:[entry.group],layer,bus,ports};
  };
}

export function distributeBelts(sources,sinks,connect,add,bare) {
  if (sinks.length<2) return false;
  const fuel=sinks.every(b=>bare.has(b.groups[0]));
  if (!fuel && sum(sources)>1200.0001) {
    const pairs=[], remaining=sinks.slice(), paired=new Set();
    for (const source of sources) {
      if (source.rate>1200.0001) continue;
      const index=remaining.findIndex(sink=>sink.rate<=1200.0001 && equal(source.rate,sink.rate));
      if (index<0) continue;
      pairs.push([source,remaining[index]]);
      paired.add(source);
      remaining.splice(index,1);
    }
    const rest=sources.filter(source=>!paired.has(source));
    if (sum(rest)>1200.0001 || !equal(sum(rest),sum(remaining)) || Boolean(rest.length)!==Boolean(remaining.length)) return false;
    for (const [source,sink] of pairs) connect(source,sink,source.rate);
    if (!rest.length) return true;
    sources=rest;
    sinks=remaining;
  } else if (sum(sources)>1200.0001 || !equal(sum(sources),sum(sinks))) return false;
  function divide(a,rate,needs) {
    if (needs.length===1) return connect(a,needs[0],rate);
    const sorted=needs.slice().sort(largest);
    const equalParts=sorted.every(b=>equal(b.rate,sorted[0].rate));
    const thirds=sorted.length===3 && sorted[0].rate<=1.5*sorted[2].rate;
    const n=(equalParts && sorted.length%3===0) || thirds ? 3 : 2;
    if (sorted.length===3 && sorted[0].rate<=1.25*sorted[1].rate && sorted[1].rate>=3*sorted[2].rate) {
      // 先均分三路，再把其中一路三分，给两条大支路各补一份，实物比例 4:4:1。
      const main=add(a), tail=add(main);
      connect(a,main,rate);
      connect(main,tail,rate/3);
      for (const b of sorted.slice(0,2)) {
        const merge=add(main,false);
        connect(main,merge,rate/3);
        connect(tail,merge,rate/9);
        connect(merge,b,rate*4/9);
      }
      connect(tail,sorted[2],rate/9);
      return;
    }
    if (sorted.length===2 && sorted[0].rate>1.5*sorted[1].rate) {
      const fraction=sorted[1].rate/sum(sorted);
      const choices=[[3],[2,2],[2,3]];
      const error=ds=>Math.abs(fraction-1/ds.reduce((x,y)=>x*y,1));
      const factors=choices.sort((x,y)=>error(x)-error(y))[0];
      const merge=add(a,false);
      let branch=a, part=rate;
      for (const d of factors) {
        const split=add(branch);
        connect(branch,split,part);
        part/=d;
        for (let i=1;i<d;i++) connect(split,merge,part);
        branch=split;
      }
      connect(branch,sorted[1],part);
      connect(merge,sorted[0],rate-part);
      return;
    }
    const split=add(a);
    connect(a,split,rate);
    const groups=Array.from({length:n},()=>[]);
    for (const b of sorted) groups.reduce((x,y)=>sum(x)<=sum(y)?x:y).push(b);
    for (const group of groups) divide(split,rate/n,group);
  }
  const feeds=sources.slice().sort(largest), needs=sinks.slice().sort(largest);
  if (fuel) {
    // 只有整批制棒机均能独供等耗电站才拆网，避免先配走一站、剩余五站无法均分。
    let start=0;
    const groups=feeds.map(a=>{
      const count=Math.round(a.rate/needs[start]?.rate);
      const group=needs.slice(start,start+count);
      start+=count;
      return group;
    });
    if (start===needs.length && groups.every((g,i)=>equal(sum(g),feeds[i].rate) && g.every(b=>equal(b.rate,g[0].rate)))) {
      for (const [i,a] of feeds.entries()) divide(a,a.rate,groups[i]);
      return true;
    }
  }
  if (!fuel) for (const a of feeds.slice()) {
    const i=needs.findIndex(b=>equal(a.rate,b.rate));
    if (i<0) continue;
    connect(a,needs.splice(i,1)[0],a.rate);
    feeds.splice(feeds.indexOf(a),1);
  }
  if (!feeds.length) return true;
  while (feeds.length>1) {
    const a=feeds.shift();
    connect(a,feeds[0],a.rate);
    feeds[0].rate+=a.rate;
  }
  divide(feeds[0],feeds[0].rate,needs);
  return true;
}
