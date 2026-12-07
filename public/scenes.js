export const SCENES = Object.freeze([
  { id: 'island', name: '暮色海岛', style: '海港微缩景观' },
  { id: 'mountains', name: '云山静境', style: '东方山水微缩景观' },
  { id: 'orbit', name: '星际漫游', style: '月面基地微缩景观' },
  { id: 'forest', name: '森野微光', style: '森林木屋微缩景观' },
].map(scene => Object.freeze({...scene,src:`/assets/diorama-${scene.id}.webp`,thumbnail:`/assets/diorama-${scene.id}-thumb.webp`})));

// Keep one displayed image and at most one incoming image. Superseded loads
// release their source and cannot replace a more recently selected scene.
export function createSceneRenderer({container,createImage=()=>new Image(),onReady=()=>{},onError=()=>{}}) {
  let current, pending, disposed=false;
  const release=image=>{image.onload=null;image.onerror=null;image.removeAttribute('src');};
  function select(scene) {
    if(disposed) return Promise.resolve(false);
    if(pending?.scene.id===scene.id) return pending.promise;
    pending?.cancel();pending=null;
    if(current?.scene.id===scene.id) return Promise.resolve(true);
    const image=createImage();
    image.className='scene-image';image.alt='';image.decoding='async';
    image.width=1536;image.height=1024;
    const request={scene,image};
    const loaded=new Promise(resolve=>{
      image.onload=()=>resolve(true);image.onerror=()=>resolve(false);
      request.cancel=()=>{release(image);resolve(false);};
    });
    pending=request;
    request.promise=(async()=>{
      let ok=await loaded;
      if(ok) { try { await image.decode?.(); } catch { ok=false; } }
      if(disposed || pending!==request) return false;
      pending=null;
      if(!ok) { release(image);onError(scene);return false; }
      const previous=current;
      image.onload=null;image.onerror=null;
      container.replaceChildren(image);current={scene,image};
      if(previous) release(previous.image);
      onReady(scene);return true;
    })();
    image.src=scene.src;
    return request.promise;
  }
  return {select,dispose(){disposed=true;pending?.cancel();pending=null;if(current)release(current.image);current=null;container.replaceChildren();}};
}

const preferenceKey = 'workbench:scenery:v1';

// Appearance preferences are local and never call delivery or continuation APIs.
export function createSceneRotation({ storage, onChange = () => {}, isActive = () => true, schedule = setTimeout, cancel = clearTimeout, intervalMs = 45000 } = {}) {
  let index = 0;
  let automatic = false;
  let timer;
  let disposed = false;
  try {
    const saved = JSON.parse(storage?.getItem(preferenceKey) || 'null');
    const savedIndex = SCENES.findIndex(scene => scene.id === saved?.scene);
    if (savedIndex >= 0) { index = savedIndex; automatic = saved.automatic === true; }
  } catch { /* A blocked or corrupt preference must not stop the workbench. */ }

  const state = () => ({ scene: SCENES[index], automatic });
  function save() {
    try { storage?.setItem(preferenceKey, JSON.stringify({ scene: SCENES[index].id, automatic })); } catch { /* Browsing without storage is supported. */ }
  }
  function arm() {
    if (timer !== undefined) cancel(timer);
    timer = undefined;
    if (!automatic || disposed) return;
    timer = schedule(() => {
      timer = undefined;
      if (disposed || !automatic) return;
      if (isActive()) { index = (index + 1) % SCENES.length; save(); onChange(state()); }
      arm();
    }, intervalMs);
  }
  function select(id) {
    const next = SCENES.findIndex(scene => scene.id === id);
    if (next < 0 || disposed) return false;
    index = next; save(); onChange(state()); arm(); return true;
  }
  onChange(state());
  arm();
  return {
    state,
    select,
    next: () => select(SCENES[(index + 1) % SCENES.length].id),
    setAutomatic(value) {
      if (disposed) return;
      automatic = value === true; save(); onChange(state()); arm();
    },
    dispose() { disposed = true; if (timer !== undefined) cancel(timer); timer = undefined; },
  };
}
