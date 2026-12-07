// Fresh processes, identical runtime and local inputs; never probe connectors.
import { cp, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root=dirname(dirname(fileURLToPath(import.meta.url)));
const baseline=process.argv[2] && resolve(process.argv[2]);
let temporary;
const variants={after:root};
const measure=`
 const start=performance.now();
 await import(process.env.BENCH_TARGET+'/server.mjs');
 const serverImportMs=performance.now()-start;
 const serverImportRssMiB=process.memoryUsage().rss/1048576;
 const {CodexActivityReader}=await import(process.env.BENCH_TARGET+'/lib/codex-activity.mjs');
 const {readFile}=await import('node:fs/promises');
 const items=JSON.parse(await readFile(process.env.BENCH_ITEMS,'utf8'));
 const reader=new CodexActivityReader({cacheMs:0});
 const activityReadMs=[];
 for(let n=0;n<3;n++){const t=performance.now();const result=reader.read(items);if(result.status!=='available')throw new Error('Activity data unavailable');activityReadMs.push(performance.now()-t);}
 console.log(JSON.stringify({serverImportMs,serverImportRssMiB,activityReadMs}));
`;
try {
 if(baseline) {
  temporary=await mkdtemp(join(tmpdir(),'workbench-benchmark-'));
  await cp(join(root,'lib'),join(temporary,'lib'),{recursive:true});
  await cp(join(baseline,'lib'),join(temporary,'lib'),{recursive:true});
  await cp(join(baseline,'server.mjs'),join(temporary,'server.mjs'));
  await symlink(join(root,'node_modules'),join(temporary,'node_modules'),'dir');
  variants.before=temporary;
 }
 const samples=Object.fromEntries(Object.keys(variants).map(key=>[key,[]]));
 // Alternate variants to avoid assigning all warm-cache measurements to one.
 for(let round=0;round<5;round++)for(const [name,target] of Object.entries(variants)) {
  const child=spawnSync(process.execPath,['--input-type=module','-e',measure],{encoding:'utf8',env:{...process.env,BENCH_TARGET:target,BENCH_ITEMS:join(root,'data/requirements.json')}});
  if(child.status!==0)throw new Error(child.stderr || 'Benchmark process failed');
  samples[name].push(JSON.parse(child.stdout));
 }
 const median=values=>[...values].sort((a,b)=>a-b)[Math.floor(values.length/2)];
 const summary=Object.fromEntries(Object.entries(samples).map(([key,rows])=>[key,{
  serverImportMs:median(rows.map(r=>r.serverImportMs)),serverImportRssMiB:median(rows.map(r=>r.serverImportRssMiB)),
  firstActivityReadMs:median(rows.map(r=>r.activityReadMs[0])),
  subsequentActivityReadMs:median(rows.flatMap(r=>r.activityReadMs.slice(1))),
 }]));
 console.log(JSON.stringify({measuredAt:new Date().toISOString(),runtime:process.version,rounds:5,summary,samples},null,2));
} finally {if(temporary)await rm(temporary,{recursive:true,force:true});}
