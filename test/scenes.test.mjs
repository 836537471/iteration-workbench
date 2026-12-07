import test from 'node:test';
import assert from 'node:assert/strict';
import { createSceneRotation, createSceneRenderer, SCENES } from '../public/scenes.js';

function clock() {
  let next = 0;
  const pending = new Map();
  return {
    pending,
    schedule(fn, delay) { const id = next++; pending.set(id, { fn, delay }); return id; },
    cancel(id) { pending.delete(id); },
    tick() { const [id, task] = pending.entries().next().value; pending.delete(id); task.fn(); },
  };
}

test('background rotation waits while inactive, wraps four scenes, and stops immediately when paused', () => {
  const timer = clock();
  let active = false;
  const changes = [];
  const rotation = createSceneRotation({ ...timer, isActive: () => active, onChange: value => changes.push(value.scene.id) });
  assert.equal(timer.pending.size, 0);
  rotation.setAutomatic(true);
  assert.equal([...timer.pending.values()][0].delay, 45000);
  timer.tick();
  assert.equal(rotation.state().scene.id, 'island');
  active = true;
  for (let count = 0; count < SCENES.length; count++) timer.tick();
  assert.deepEqual(changes.slice(-4), ['mountains', 'orbit', 'forest', 'island']);
  rotation.setAutomatic(false);
  assert.equal(timer.pending.size, 0);
  rotation.dispose();
});

test('scene preferences restore across sessions and invalid or blocked storage cannot break the page', () => {
  let saved;
  const storage = { getItem: () => saved, setItem: (_, value) => { saved = value; } };
  const first = createSceneRotation({ storage });
  assert.equal(first.select('forest'), true);
  assert.equal(first.select('https://untrusted.example/asset.png'), false);
  first.dispose();
  const restored = createSceneRotation({ storage });
  assert.equal(restored.state().scene.id, 'forest');
  assert.equal(restored.state().automatic, false);
  restored.dispose();
  for (const value of ['not json', '{"scene":"unknown","automatic":true}']) {
    saved = value;
    const fallback = createSceneRotation({ storage });
    assert.equal(fallback.state().scene.id, 'island');
    assert.equal(fallback.state().automatic, false);
    fallback.dispose();
  }
  const unavailable = createSceneRotation({ storage: { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } } });
  assert.doesNotThrow(() => unavailable.next());
  assert.equal(unavailable.state().scene.id, 'mountains');
  unavailable.dispose();
});

function sceneFixture() {
  const images=[],ready=[],errors=[];
  const container={children:[],replaceChildren(...children){this.children=children;}};
  const renderer=createSceneRenderer({container,onReady:scene=>ready.push(scene.id),onError:scene=>errors.push(scene.id),createImage(){
    const image={removeAttribute(){delete this.src;},decode:async()=>{}};images.push(image);return image;
  }});
  return {images,ready,errors,container,renderer};
}

test('scene rendering loads only the selected image and releases the previous source after switching',async()=>{
  const f=sceneFixture();
  for(const scene of SCENES) {
    const loaded=f.renderer.select(scene);
    assert.ok(f.images.filter(image=>image.src).length<=2);
    f.images.at(-1).onload();assert.equal(await loaded,true);
    assert.equal(f.container.children.length,1);
    assert.equal(f.container.children[0].src,scene.src);
    assert.equal(f.images.filter(image=>image.src).length,1);
  }
  const count=f.images.length;
  assert.equal(await f.renderer.select(SCENES.at(-1)),true);
  assert.equal(f.images.length,count);
  f.renderer.dispose();assert.equal(f.images.filter(image=>image.src).length,0);
});

test('rapid selection cancels superseded loading and failed images preserve the visible scene',async()=>{
  const f=sceneFixture();
  const first=f.renderer.select(SCENES[0]);f.images[0].onload();await first;
  const old=f.renderer.select(SCENES[1]);
  const staleLoad=f.images[1].onload;
  const latest=f.renderer.select(SCENES[2]);
  assert.equal(f.images[1].src,undefined);
  staleLoad();f.images[2].onload();
  assert.equal(await old,false);assert.equal(await latest,true);
  assert.deepEqual(f.ready,['island','orbit']);
  const failed=f.renderer.select(SCENES[3]);f.images[3].onerror();
  assert.equal(await failed,false);assert.equal(f.container.children[0].src,SCENES[2].src);
  assert.deepEqual(f.errors,['forest']);
  // Cancelling during decode must also reject a stale replacement.
  let finishDecode;
  const decoding=f.renderer.select(SCENES[1]);
  f.images[4].decode=()=>new Promise(resolve=>{finishDecode=resolve;});
  f.images[4].onload();await Promise.resolve();
  await f.renderer.select(SCENES[2]);finishDecode();
  assert.equal(await decoding,false);assert.deepEqual(f.ready,['island','orbit']);
  f.renderer.dispose();
});
