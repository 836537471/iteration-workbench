// This function is serialized into the browser's read-only DOM evaluator.
// It reads visible UI metadata, not cookies, application state or network data.
export function readProjectListDOM() {
  if (location.origin !== 'https://project.feishu.cn' || location.pathname !== '/xlb/story/homepage') return {wrongPage: true};
  const visible=e=>{
    const rect=e.getBoundingClientRect();
    return rect.width>0 && rect.height>0 && (typeof e.checkVisibility!=='function' || e.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}));
  };
  // Canvas rows often expose their href before their accessible text. In
  // current-page mode the matching detail must verify every such candidate.
  const candidateLinks = [...document.querySelectorAll('a[href]')].flatMap(a => {
    const u = new URL(a.href, location.href), match = u.pathname.match(/^\/xlb\/story\/detail\/(\d+)$/);
    return u.origin === location.origin && match && visible(a)
      ? [{id: match[1], url: u.origin + u.pathname}] : [];
  });
  const links = [...document.querySelectorAll('a[href]')].flatMap(a => {
    const u = new URL(a.href, location.href), match = u.pathname.match(/^\/xlb\/story\/detail\/(\d+)$/);
    if (u.origin !== location.origin || !match) return [];
    const rect = a.getBoundingClientRect();
    const title = (a.innerText || a.textContent || a.getAttribute('aria-label') || '').trim();
    // Canvas recycling leaves empty anchors with an old href. They are not
    // readable rows; declared group counts still prevent incomplete removals.
    if (!rect.width || !rect.height || !visible(a) || !title) return [];
    return [{id: match[1], title, url: u.origin + u.pathname, x: rect.x, y: rect.y}];
  });
  const cells = [...document.querySelectorAll('.rdk-a11y-element-block')].map(e => ({text: e.textContent.trim(), x: e.getBoundingClientRect().x, y: e.getBoundingClientRect().y}));
  const nameX = links.length ? Math.min(...links.map(row => row.x)) : cells.find(cell => cell.text === '名称')?.x;
  const groups = cells.filter(e => /^[A-Za-z][A-Za-z0-9_-]*-20\d{6}$/.test(e.text) && e.x <= nameX && nameX - e.x < 100)
    .map(e => ({name: e.text, version: e.text.startsWith('SOM-') ? e.text.slice(4) : null, y: e.y,
      count: Number(cells.find(c => /^共\s*\d+\s*个$/.test(c.text) && Math.abs(c.y - e.y) < 12)?.text.match(/\d+/)?.[0] ?? NaN)})).sort((a, b) => a.y - b.y);
  for (const row of links) {
    const group = groups.filter(g => g.y < row.y).at(-1);
    row.version = group?.version ?? null;
    delete row.x; delete row.y;
  }
  // Newer Feishu Project builds render list rows on an RDK ParkTable canvas
  // without DOM <a href="/xlb/story/detail/..."> anchors. When no DOM anchors
  // exist, read only the rows currently rendered in the visible RDK canvas.
  if (!candidateLinks.length && !links.length) {
    const stage = [...document.querySelectorAll('.rdk-web-bindings--stage')].find(s => {
      const r = s.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && visible(s);
    });
    const fk = stage ? Object.keys(stage).find(k => k.startsWith('__reactFiber$')) : null;
    if (stage && fk) {
      let cur = stage[fk], parkProps = null, tableProps = null;
      for (let depth = 0; depth < 30 && cur; depth++, cur = cur.return) {
        const mp = cur.memoizedProps;
        if (!mp) continue;
        if (!parkProps && typeof mp.getRelationInfo === 'function') parkProps = mp;
        if (!tableProps && Array.isArray(mp.originGroupInfo)) tableProps = mp;
      }
      const overlay = stage.querySelector?.('.rdk-web-bindings--stage-overlay-container');
      let rdk = null;
      if (overlay) {
        const probeNodes = [
          overlay.querySelector?.('[id^="a11y_"], [id^="overlay_"]'),
          ...[...(overlay.children || [])].map(c => c.firstElementChild),
        ].filter(Boolean);
        for (const node of probeNodes) {
          let rdkCur = node[fk];
          for (let depth = 0; depth < 12 && rdkCur; depth++, rdkCur = rdkCur.return) {
            if (rdkCur.memoizedProps?.fiber?.instances) { rdk = rdkCur.memoizedProps.fiber; break; }
          }
          if (rdk) break;
        }
      }
      if (parkProps && rdk?.instances) {
        const renderedRowKeys = [];
        const seenKeys = new Set();
        const iter = typeof rdk.instances.values === 'function' ? rdk.instances.values() : Object.values(rdk.instances);
        for (const inst of iter) {
          const rk = inst?.props?.data?.rowKey;
          if (typeof rk === 'string' && rk && !seenKeys.has(rk)) {
            seenKeys.add(rk);
            renderedRowKeys.push(rk);
          }
        }
        const groupByNodeId = new Map();
        const canvasGroups = [];
        for (const g of tableProps?.originGroupInfo ?? []) {
          const info = g?.group_info?.[0];
          const name = String(info?.display_name ?? '').trim();
          const nodeId = info?.struct_node_id;
          if (name && nodeId != null) {
            const version = /^SOM-(20\d{6})$/.test(name) ? name.slice(4) : null;
            const entry = { name, version, count: Number(g.work_item_count) };
            groupByNodeId.set(String(nodeId), entry);
            if (seenKeys.has(String(nodeId))) canvasGroups.push(entry);
          }
        }
        if (!groups.length && canvasGroups.length) {
          for (const g of canvasGroups) groups.push({ ...g, y: 0 });
        }
        const seenIds = new Set();
        for (const rowKey of renderedRowKeys) {
          let rel;
          try { rel = parkProps.getRelationInfo({ rowKey }); } catch { continue; }
          if (!rel || typeof rel !== 'object') continue;
          const id = String(rel.work_item_id ?? rel.storyID ?? '');
          const typeKey = rel.work_item_type_key ?? rel.workItemTypeKey;
          if (!/^\d{6,20}$/.test(id) || typeKey !== 'story' || seenIds.has(id)) continue;
          const uiMap = rel.uiDataMap || {};
          const nameKey = rel.uuidMap?.name;
          const nameField = (nameKey && uiMap[nameKey]) || Object.values(uiMap).find(v => v?.uiType === 'nameWithComment');
          const nameVal = nameField?.uiValue?.nameWithComment;
          if (nameVal?.projectSimpleName && nameVal.projectSimpleName !== 'xlb') continue;
          seenIds.add(id);
          const url = location.origin + '/xlb/story/detail/' + id;
          candidateLinks.push({ id, url });
          const title = String(nameVal?.value ?? '').trim();
          if (title) {
            const parentKey = rowKey.includes('/') ? rowKey.split('/')[0] : null;
            let version = parentKey ? (groupByNodeId.get(parentKey)?.version ?? null) : null;
            if (!version) {
              const sprintField = Object.values(uiMap).find(v => v?.uiValue?.workItemSelect?.fieldKey === 'planning_sprint');
              const sprints = (sprintField?.uiValue?.workItemSelect?.value || [])
                .map(s => String(s?.name || '').match(/^SOM-(20\d{6})$/)?.[1])
                .filter(Boolean);
              const uniq = [...new Set(sprints)];
              if (uniq.length === 1) version = uniq[0];
            }
            links.push({ id, title, url, version });
          }
        }
      }
    }
  }
  // Different Feishu builds put the avatar class on either the image or its
  // parent. The signed-in avatar is in the bottom left navigation, outside
  // the requirement table; row assignees must never establish our identity.
  const avatarName = e => e.getAttribute('alt') || e.getAttribute('aria-label') || e.getAttribute('title') || '';
  const avatar = [...document.querySelectorAll('[alt], [role="img"][aria-label], [role="img"][title]')].find(e => {
    const rect = e.getBoundingClientRect();
    return /^\d{10,25}$/.test(avatarName(e)) && rect.width > 0 && rect.height > 0 && rect.left >= 0 && rect.left < 100 && rect.bottom > innerHeight - 120;
  });
  const filterOpen = [...document.querySelectorAll('*')].some(e => e.childElementCount === 0 && e.textContent.trim() === '设置筛选条件' && (typeof e.checkVisibility === 'function'
    ? e.checkVisibility({checkOpacity: true, checkVisibilityCSS: true}) : e.getClientRects().length > 0));
  const iterationLabels = [...document.querySelectorAll('[role="listbox"]')].filter(visible)
    .flatMap(e=>[...e.textContent.matchAll(/SOM-20\d{6}/g)].map(m=>m[0]));
  const iterationControls = [...document.querySelectorAll('[role="combobox"]')].filter(e=>visible(e) &&
    (e.textContent.includes('SOM-') || (e.classList.contains('filter-value-comp') && e.classList.contains('semi-select-multiple') && e.textContent.trim()==='请选择目标值')));
  const iterationControl = iterationControls.length===1 ? iterationControls[0] : null;
  let iterationSelection;
  if(iterationControl) {
    const tags=[...iterationControl.querySelectorAll('[aria-label^="Closable Tag:"]')].map(e=>e.getAttribute('aria-label').replace('Closable Tag:','').trim());
    const hiddenCount=Number(iterationControl.textContent.match(/\+\s*(\d+)\s*$/)?.[1] ?? 0);
    const popup=document.getElementById(iterationControl.getAttribute('aria-controls'));
    const options=popup && visible(popup)
      ? [...popup.querySelectorAll('.semi-select-option')].filter(e=>e.getAttribute('aria-selected')==='true' || e.classList.contains('semi-select-option-selected')) : [];
    const selected=options.map(e=>e.textContent.trim().match(/^(\S+-20\d{6})(?=\s|工作项|ID)/)?.[1]).filter(Boolean);
    const labels=[...new Set([...tags,...selected])];
    // A catalog option is not selection evidence. Require all folded tags to
    // be accounted for by the dropdown's explicit selected state.
    iterationSelection={labels,complete:labels.length===tags.length+hiddenCount && selected.length===options.length};
  }
  return {url: location.origin + location.pathname, links, candidateLinks, groups: groups.map(({y, ...group}) => group), filterOpen, currentUserID: avatar ? avatarName(avatar) : null, iterationLabels:[...new Set(iterationLabels)],iterationSelection};
}

// Only a rendered detail field belonging to this exact requirement can
// replace a canvas-truncated list title. Never read application internals.
export function readProjectDetailDOM(expectedId) {
  if(location.origin!=='https://project.feishu.cn' || location.pathname!==`/xlb/story/detail/${expectedId}`)return {wrongPage:true};
  const wrapper=document.getElementById(`workitem-detail-wrapper-${expectedId}`);
  if(!wrapper)return {loading:true};
  const fields=[...wrapper.querySelectorAll('.semi-form-field')];
  const fieldText=label=>fields.find(e=>e.querySelector('label')?.textContent.trim()===label)?.querySelector('.semi-form-field-main')?.textContent.trim();
  const rawIteration=String(fieldText('规划迭代') ?? '');
  const versions=[...new Set([...rawIteration.matchAll(/(?:^|[^A-Za-z])SOM-(20\d{6})(?!\d)/g)].map(match=>match[1]))];
  return {id:expectedId,url:location.origin+location.pathname,title:fieldText('名称'),version:versions.length===1?versions[0]:undefined,versions,rawIteration};
}

// Read the selected workflow node's own header, never an unrelated completed
// badge elsewhere in the requirement. The caller opens QA测试 through the UI.
export function readProjectQANodeDOM(expectedId) {
  if(location.origin!=='https://project.feishu.cn' || location.pathname!==`/xlb/story/detail/${expectedId}`)return {wrongPage:true};
  const wrapper=document.getElementById(`workitem-detail-wrapper-${expectedId}`);
  if(!wrapper)return {loading:true};
  const fields=[...wrapper.querySelectorAll('.semi-form-field')];
  const rawIter=String(fields.find(e=>e.querySelector('label')?.textContent.trim()==='规划迭代')?.querySelector('.semi-form-field-main')?.textContent.trim() ?? '');
  const somVersions=[...new Set([...rawIter.matchAll(/(?:^|[^A-Za-z])SOM-(20\d{6})(?!\d)/g)].map(match=>match[1]))];
  const version=somVersions.length===1?somVersions[0]:undefined;
  const headers=[...wrapper.querySelectorAll('[class*="left-module__content--"]')].filter(e=>{
    const rect=e.getBoundingClientRect();
    return rect.width>0 && rect.height>0 && (typeof e.checkVisibility!=='function' || e.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}));
  });
  const header=headers.find(e=>e.querySelector('[class*="left-module__displayName--"]')?.textContent.trim()==='QA测试');
  return {id:expectedId,url:location.origin+location.pathname,version,node:header?'QA测试':null,status:header?.querySelector('.table-enum-wrapper')?.textContent.trim() ?? null};
}

export function clickVisibleQANode(expectedId) {
  if(location.origin!=='https://project.feishu.cn' || location.pathname!==`/xlb/story/detail/${expectedId}`)return false;
  const wrapper=document.getElementById(`workitem-detail-wrapper-${expectedId}`);
  const nodes=[...wrapper?.querySelectorAll('.knotx-node__name') ?? []].filter(e=>{
    const rect=e.getBoundingClientRect();
    return e.textContent.trim()==='QA测试' && rect.width>0 && rect.height>0 && (typeof e.checkVisibility!=='function' || e.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}));
  });
  if(nodes.length!==1)return false;
  nodes[0].click();return true;
}

// Product UI fallback for Feishu's custom options, whose text is sometimes
// omitted by Chrome's accessibility snapshot. Only a visible option may fire
// its ordinary click event; callers must verify the resulting selected scope.
export function clickVisibleIterationOption(label) {
  if(!/^SOM-20\d{6}$/.test(label))return false;
  const boxes=[...document.querySelectorAll('[role="listbox"]')].filter(e=>e.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}));
  const candidates=boxes.flatMap(box=>[...box.querySelectorAll('*')].filter(e=> {
    const text=e.textContent.trim();
    return (text===label || (text.startsWith(label) && /^(?:\s|ID|工作项)/.test(text.slice(label.length)))) && e.checkVisibility({checkOpacity:true,checkVisibilityCSS:true});
  })).sort((a,b)=>a.textContent.length-b.textContent.length);
  if(!candidates.length)return false;
  candidates[0].click();return true;
}

export function clickVisibleProjectControl(control) {
  if(!['filter','iteration'].includes(control))return false;
  const selector=control==='filter'?'button, [role="button"]':'[role="combobox"]';
  const target=[...document.querySelectorAll(selector)].find(e=> {
    const text=(e.innerText || e.textContent || '').trim();
    return (control==='filter'?/^筛选\s*·\s*2$/.test(text):/SOM-20\d{6}/.test(text) ||
      (e.classList.contains('filter-value-comp') && e.classList.contains('semi-select-multiple') && text==='请选择目标值')) && e.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}) && e.getBoundingClientRect().width>0;
  });
  if(!target)return false;
  target.dispatchEvent(new MouseEvent('mousedown',{bubbles:true}));
  target.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}));
  target.click();return true;
}
