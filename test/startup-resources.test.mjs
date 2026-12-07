import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkbench } from '../server.mjs';
import { Store } from '../lib/store.mjs';

test('opening the workbench reads local data; external connections run only on an explicit check',async()=>{
 const store=new Store(':memory:');let probes=0,reads=0;
 const app=createWorkbench({store,probe:async()=>{probes++;return [];},requirementReader:{read(){reads++;}},activityReader:{read:()=>({status:'available',threads:[]})}});
 await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
 const base=`http://127.0.0.1:${app.server.address().port}`;
 try {
  const overview=await fetch(`${base}/api/overview`).then(r=>r.json());
  assert.equal(overview.checkedAt,null);assert.deepEqual(overview.connections,[]);
  assert.equal(probes,0);assert.equal(reads,0);
  await fetch(`${base}/api/refresh`,{method:'POST',headers:{Origin:base}});
  assert.equal(probes,1);assert.equal(reads,0);
 }finally{await new Promise(resolve=>app.server.close(resolve));store.close();}
});

test('unchanged assets revalidate without retransmitting; APIs are never cached',async()=>{
 const store=new Store(':memory:');const app=createWorkbench({store,activityReader:{read:()=>({threads:[]})}});
 await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
 const base=`http://127.0.0.1:${app.server.address().port}`;
 try {
  for(const path of ['/app.js','/assets/diorama-island.webp','/assets/diorama-island-thumb.webp']) {
   const first=await fetch(base+path);assert.equal(first.status,200);
   const bytes=await first.arrayBuffer();assert.equal(Number(first.headers.get('content-length')),bytes.byteLength);
   const etag=first.headers.get('etag');assert.ok(etag);
   const cached=await fetch(base+path,{headers:{'If-None-Match':etag}});
   assert.equal(cached.status,304);assert.equal((await cached.arrayBuffer()).byteLength,0);
   const changed=await fetch(base+path,{headers:{'If-None-Match':'W/"old-version"'}});
   assert.equal(changed.status,200);await changed.arrayBuffer();
  }
  const data=await fetch(`${base}/api/overview`,{headers:{'If-None-Match':'*'}});
  assert.equal(data.status,200);assert.equal(data.headers.get('cache-control'),'no-store');
 }finally{await new Promise(resolve=>app.server.close(resolve));store.close();}
});
