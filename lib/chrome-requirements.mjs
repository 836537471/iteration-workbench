import { fileURLToPath } from 'node:url';
import { SCOPE } from './workflow.mjs';
import { getProfile } from './profile.mjs';
import { isIterationVersion, iterationVersion, requirementVersions, upcomingIterations } from './iterations.mjs';
import { readProjectListDOM, readProjectDetailDOM, readProjectQANodeDOM, clickVisibleQANode, clickVisibleIterationOption, clickVisibleProjectControl } from './project-list-dom.mjs';

export const PROJECT_URL = getProfile().feishuProjectUrl;
const ownerMatches = (currentUserID) => (SCOPE.ownerId ? currentUserID === SCOPE.ownerId : Boolean(currentUserID));
const mcpEntry = fileURLToPath(new URL('../node_modules/chrome-devtools-mcp/build/src/bin/chrome-devtools-mcp.js', import.meta.url));
const textOf = result => (result.content || []).filter(item => item.type === 'text').map(item => item.text).join('\n');
const browserPages = result => Array.isArray(result.structuredContent?.pages) ? result.structuredContent.pages : textOf(result).split('\n').flatMap(line=>{
  const match=line.match(/^(\d+):[^\n]*?(https?:\/\/[^\s)]*)/);
  return match?[{id:Number(match[1]),url:match[2],selected:line.includes('[selected]')}]:[];
});
const projectPages = result => {
  const pages = result.structuredContent?.pages;
  if (Array.isArray(pages) && pages.some(p => p.url?.startsWith(PROJECT_URL))) return pages.filter(p => p.url?.startsWith(PROJECT_URL));
  return textOf(result).split('\n').flatMap(line => {
    const match = line.match(/^(\d+):[^\n]*?(https:\/\/project\.feishu\.cn\/xlb\/story\/homepage[^\s)]*)/);
    return match ? [{id:Number(match[1]),url:match[2],selected:line.includes('[selected]')}] : [];
  });
};

export class RefreshError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const readListDOM = readProjectListDOM.toString();
const comboValues = snapshot => {
  const lines=snapshot.split('\n');
  return lines.flatMap((line,index)=>{
    if(!/combo\s?box/i.test(line))return [];
    let value=line.match(/value="([^"]*)"/i)?.[1] ?? line.match(/Value: (.*?)(?:, ID:|, Secondary Actions:|$)/)?.[1];
    const indent=line.match(/^\s*/)[0].length, selected=[];
    for(let i=index+1;i<lines.length && lines[i].match(/^\s*/)[0].length>indent;i++) {
      const label=lines[i].match(/\bbutton "([^"]+)"/)?.[1];
      if(label && !/^(?:close|clear|关闭)$/.test(label))selected.push(label);
    }
    // Feishu sometimes leaves the combobox value at its placeholder while
    // the actual selected tags already expose their names as child buttons.
    if(selected.length)value=selected.join(' ');
    const hiddenCount=Number(line.match(/(?:value="[^"]*|Value: [^\n]*)\+\s*(\d+)/i)?.[1] ?? 0);
    return [{line,value:value?.trim(),hiddenCount}];
  });
};

function scopeControls(snapshot, dom = {}) {
  if (!/筛选\s*·\s*2/.test(snapshot) || !snapshot.includes('后端负责人') || !snapshot.includes('规划迭代')) throw new RefreshError('SCOPE_MISMATCH', `请保留两个筛选条件：后端负责人仅${SCOPE.owner}（或已核实的当前登录用户），规划迭代选择 ${SCOPE.department} 部门迭代。`);
  const start = snapshot.indexOf('设置筛选条件');
  if (start < 0) throw new RefreshError('SCOPE_NOT_CONFIRMED', '请展开筛选条件后重试，旧记录已保留。');
  const panel = snapshot.slice(start), combos = comboValues(panel);
  if (!/(?:"且"|text 且)/.test(panel) || /(?:"或"|text 或)/.test(panel) || combos.filter(c => c.value === '存在选项属于').length !== 2 || combos.length !== 4) {
    throw new RefreshError('SCOPE_MISMATCH', '筛选条件需要同时满足负责人和迭代，请使用“且”和“存在选项属于”。');
  }
  const navigationEnd = snapshot.indexOf('收起导航');
  const navigationIdentity = Boolean(SCOPE.ownerId) && navigationEnd > 0 && navigationEnd < start && new RegExp(`\\bimage\\s+"?${SCOPE.ownerId}"?(?:\\s|$)`).test(snapshot.slice(0, navigationEnd));
  const currentUserVerified = ownerMatches(dom.currentUserID) || (!dom.currentUserID && navigationIdentity);
  const owner = combos.find(c => {
    const value = c.value?.replaceAll('Closable Tag:', '').trim();
    return (SCOPE.owner && SCOPE.owner !== '本人' && value === SCOPE.owner) || (value === '当前登录用户' && currentUserVerified);
  });
  if (/checkbox[^\n]*显示已终止数据[^\n]*(?:checked|Value: 1)/.test(snapshot) || !/tab[^\n]*(?:"全部"[^\n]*selected|selected[^\n]*全部)/.test(snapshot)) throw new RefreshError('SCOPE_MISMATCH', '请选择“全部”页签，并关闭“显示已终止数据”，再刷新。');
  return {combos, owner, currentUserVerified};
}

function emptyIterationControl(snapshot, dom) {
  const {combos, owner} = scopeControls(snapshot, dom);
  if (!owner) return null;
  const empty = combos.filter(c => c !== owner && c.value === '请选择目标值');
  return empty.length === 1 ? empty[0] : null;
}

export function confirmedScope(snapshot, dom = {}) {
  const {combos, owner, currentUserVerified} = scopeControls(snapshot, dom);
  const iteration = combos.find(c => c.value?.includes('SOM-'));
  let labels = iteration?.value?.replaceAll('Closable Tag:', '').replace(/\s*\+\s*\d+\s*$/,'').trim().split(/\s+/) ?? [];
  if (!owner || !labels.length || labels.some(label => !iterationVersion(label))) {
    const error = new RefreshError('SCOPE_NOT_CONFIRMED', `无法确认${SCOPE.owner}本人和 ${SCOPE.department} 迭代；其他部门或多负责人筛选不会导入。`);
    error.diagnostics = {filterValues: combos.map(c => c.value?.slice(0, 300)), currentUserVerified};
    throw error;
  }
  if(iteration.hiddenCount) {
    const selection=dom.iterationSelection;
    if(!selection?.complete || !Array.isArray(selection.labels) || new Set(selection.labels).size!==labels.length+iteration.hiddenCount || !labels.every(label=>selection.labels.includes(label))) {
      throw new RefreshError('ITERATION_SELECTION_INCOMPLETE','规划迭代有折叠选项，尚未核实全部已勾选迭代；旧记录已保留。');
    }
    if(selection.labels.some(label=>!iterationVersion(label)))throw new RefreshError('SCOPE_MISMATCH','已勾选迭代包含其他部门或无效日期，旧记录已保留。');
    labels=selection.labels;
  }
  return {versions: [...new Set(labels.map(iterationVersion))].sort(), ownerId: SCOPE.ownerId, iterationUID: iteration.line.match(/uid=([^\s]+)/)?.[1]};
}

export function parseProjectSnapshot(snapshot, dom, recordedAt = new Date().toISOString()) {
  if (dom?.wrongPage || dom?.url !== PROJECT_URL) throw new RefreshError('PROJECT_PAGE_REQUIRED', '请在 Chrome 打开飞书项目的研发需求列表。');
  const scope = confirmedScope(snapshot, dom);
  const records = new Map();
  for (const row of dom.links || []) {
    if (!/^\d{6,20}$/.test(row.id) || row.url !== `https://project.feishu.cn/xlb/story/detail/${row.id}`) throw new RefreshError('INVALID_RECORD', '需求链接不完整，本次没有覆盖旧记录。');
    if (!row.title || /(?:\.{3}|…)\s*$/.test(row.title)) throw new RefreshError('INCOMPLETE_TITLE', '需求名称被截断，请展开 Chrome 列表名称列后重试。');
    if (records.has(row.id) && records.get(row.id).title !== row.title) throw new RefreshError('INCONSISTENT_LIST', '列表仍在加载，请稍后再刷新。');
    const version = row.version ?? (scope.versions.length === 1 ? scope.versions[0] : null);
    if (!isIterationVersion(version) || !scope.versions.includes(version)) throw new RefreshError('ITERATION_UNCONFIRMED', '列表包含多个迭代，但部分需求的迭代归属无法核实；请按“规划迭代”分组后重试。');
    if (records.has(row.id) && records.get(row.id).version !== version) throw new RefreshError('INCONSISTENT_LIST', '同一需求出现不同迭代归属，旧记录已保留。');
    records.set(row.id, {id:row.id,title:row.title,version,department:SCOPE.department,ownerId:SCOPE.ownerId,
      source:{url:row.url,recordedAt,method:`飞书项目列表刷新：全部需求，后端负责人${SCOPE.owner}，规划迭代 SOM-${version}；未显示已终止数据。按实际分组核实归属，完整分组用于同步迭代范围，保留历史记录。`}});
  }
  // Absence is evidence only for a group whose declared count matches every
  // unique row. Virtual scrolling, missing groups and unknown counts stay partial.
  const completeVersions = scope.versions.filter(version => {
    const groups=(dom.groups ?? []).filter(group=>group.version===version);
    return groups.length===1 && Number.isInteger(groups[0].count) && groups[0].count>=0 &&
      [...records.values()].filter(row=>row.version===version).length===groups[0].count;
  });
  if (!records.size && !completeVersions.length) throw new RefreshError('EMPTY_LIST', '没有读到需求，可能尚未登录或列表正在加载。旧数据已保留。');
  const partial = (dom.groups ?? []).some(g => scope.versions.includes(g.version) && Number.isFinite(g.count) && [...records.values()].filter(r => r.version === g.version).length < g.count);
  return {items:[...records.values()],recordedAt,coverage:partial ? 'visible_list' : 'current_list',completeVersions,scope:{versions:scope.versions,ownerId:SCOPE.ownerId,department:SCOPE.department}};
}

export function parseSelectedProjectSnapshot(snapshot, dom, details, recordedAt = new Date().toISOString(), knownRequirements = []) {
  if (dom?.wrongPage || dom?.url !== PROJECT_URL) throw new RefreshError('PROJECT_PAGE_REQUIRED','请在 Chrome 选好飞书研发需求列表，再点击刷新。');
  if (!ownerMatches(dom.currentUserID)) throw new RefreshError('SCOPE_NOT_CONFIRMED',`当前页面尚未核实为${SCOPE.owner}登录的需求列表，旧记录已保留。`);
  const candidates=new Map((dom.candidateLinks ?? dom.links ?? []).map(row=>[row.id,row]));
  const known=new Map(knownRequirements.map(row=>[row.id,row]));
  const items=[];
  const skippedItems=[];
  for(const [id,row] of candidates) {
    if(!/^\d{6,20}$/.test(id) || row.url!==`https://project.feishu.cn/xlb/story/detail/${id}`)throw new RefreshError('INVALID_RECORD','当前列表需求链接不完整，旧记录已保留。');
    const detail=details.find(value=>value.id===id);
    const rawVersions=[...new Set(detail?.versions ?? (detail?.version?[detail.version]:[]))];
    const invalidVersions=rawVersions.filter(v=>!isIterationVersion(v));
    const validVersions=rawVersions.filter(isIterationVersion).sort();
    if(detail?.url!==row.url || !detail.title?.trim() || /(?:\.{3}|…)\s*$/.test(detail.title)) {
      const titleSnippet=detail?.title?.trim()?`「${detail.title.trim().slice(0,28)}」`:'';
      const reason=detail?.url!==row.url?'详情页链接不匹配':'标题为空或被截断';
      throw new RefreshError('ITERATION_UNCONFIRMED',`需求 #${id}${titleSnippet}${reason}，旧记录已保留。`);
    }
    if(invalidVersions.length) {
      const titleSnippet=`「${detail.title.trim().slice(0,28)}」`;
      throw new RefreshError('ITERATION_UNCONFIRMED',`需求 #${id}${titleSnippet}迭代日期无效（${invalidVersions.join(' / ')}），旧记录已保留。`);
    }
    if(!validVersions.length) {
      const titleSnippet=`「${detail.title.trim().slice(0,28)}」`;
      const reason=`未识别到 SOM 规划迭代${detail?.rawIteration?`（实际值：${String(detail.rawIteration).slice(0,40)}）`:'（规划迭代为空）'}`;
      skippedItems.push({id,title:detail.title.trim(),versions:[],reason,message:`需求 #${id}${titleSnippet}${reason}`});
      continue;
    }
    const version=validVersions.includes(known.get(id)?.version)?known.get(id).version:validVersions[validVersions.length-1];
    const iterText=validVersions.map(v=>`${SCOPE.department}-${v}`).join(' / ');
    items.push({id,title:detail.title,version,versions:validVersions,department:SCOPE.department,ownerId:dom.currentUserID || SCOPE.ownerId,
      source:{url:row.url,recordedAt,selectionMode:'current_page',method:`按用户在 Chrome 手动选好的当前需求列表读取；已核实${SCOPE.owner}登录身份，并逐项从同编号详情核实完整名称和 ${iterText} 迭代。`}});
  }
  if(!items.length && skippedItems.length) {
    throw new RefreshError('ITERATION_UNCONFIRMED',`${skippedItems[0].message}，旧记录已保留。`);
  }
  if(!items.length)throw new RefreshError('EMPTY_LIST','当前页面没有读到需求，请展开需要读取的分组后重试。旧记录已保留。');
  // Status filters and “我参与的” may hide valid historical requirements.
  // Absence in a user-selected view is never evidence of leaving an iteration.
  return {items,skippedItems,recordedAt,coverage:'visible_list',completeVersions:[],scope:{versions:[...new Set(items.flatMap(requirementVersions))].sort(),ownerId:dom.currentUserID || SCOPE.ownerId,department:SCOPE.department,selectionMode:'current_page'},
    discovery:{status:'user_selected',added:[],message:'已沿用 Chrome 当前筛选，未调整迭代选择。'}};
}

export class ChromeRequirementReader {
  constructor({now = () => Date.now(), mode = 'current_page'} = {}) { this.now = now; this.mode=mode; }
  async connect() {
    if (this.client) return;
    // Browser tooling is needed only for an explicit requirement refresh.
    const [{ Client }, { StdioClientTransport }] = await Promise.all([
      import('@modelcontextprotocol/sdk/client/index.js'),
      import('@modelcontextprotocol/sdk/client/stdio.js'),
    ]);
    const transport = new StdioClientTransport({command:process.execPath,args:[mcpEntry,'--autoConnect','--no-usage-statistics','--no-performance-crux','--no-category-network','--no-category-performance','--no-category-memory','--no-category-emulation'],stderr:'pipe'});
    // Do not forward browser URLs or diagnostics to HTTP clients or persistent logs.
    transport.stderr?.on('data',()=>{});
    const client = new Client({name:'iteration-workbench-refresh',version:'0.2.0'});
    // Shutdown must also be able to stop a worker still waiting to connect.
    this.transport=transport;
    try { await client.connect(transport); }
    catch (error) {
      if(this.transport===transport)this.transport=null;
      await client.close().catch(()=>{});await transport.close().catch(()=>{});throw error;
    }
    if(this.transport!==transport) { await client.close().catch(()=>{});throw new RefreshError('CHROME_UNAVAILABLE','浏览器连接已关闭，请重试。'); }
    this.client=client;
  }
  async call(name,args={}) {
    const result=await this.client.callTool({name,arguments:args},undefined,{timeout:90000});
    if(result.isError) {
      const connecting = name === 'list_pages';
      const error = new RefreshError(connecting ? 'CHROME_UNAVAILABLE' : 'CHROME_READ_FAILED', connecting
        ? '连接 Chrome 未成功。请确认远程调试已开启，并在连接提示中选择 Allow；旧数据已保留。'
        : '飞书页面或筛选面板未完成读取，请保持列表打开，稍后重试。旧数据已保留。');
      error.diagnostics = {operation: name, phase: this.phase,
        ...(name==='click'?{reason:textOf(result).split('\n').find(line=>/stale|click|interact|Timeout|not found/i.test(line))?.replace(/https?:\/\/\S+/g,'[page]').slice(0,400)}:{})}; throw error;
    }
    return result;
  }
  async read(onProgress=()=>{}, options={}) {
    return this.mode==='automatic_scope' ? this.readAutomatic(onProgress,options) : this.readSelected(onProgress,options);
  }
  async readSelected(onProgress=()=>{}, {knownRequirements=[]}={}) {
    onProgress('正在读取 Chrome 中已选好的需求列表…');
    try {
      await this.connect();
      const pages=projectPages(await this.call('list_pages'));
      const page=pages.find(value=>value.selected || value.isActive) ?? (pages.length===1?pages[0]:null);
      if(!page)throw new RefreshError('PROJECT_PAGE_REQUIRED','请在 Chrome 将筛选好的飞书研发需求列表切到当前标签页，再刷新。');
      await this.call('select_page',{pageId:page.id,bringToFront:false});
      this.phase='read-selected-list';
      const snapshot=textOf(await this.call('take_snapshot',{pageId:page.id,verbose:true}));
      let dom=await this.readDOM(page.id);
      if(!ownerMatches(dom.currentUserID))throw new RefreshError('SCOPE_NOT_CONFIRMED',`当前页面尚未核实为${SCOPE.owner}登录的需求列表，旧记录已保留。`);
      // A canvas updates its hyperlink overlays asynchronously. Read once more
      // after settling, without reloading the page or changing any filter.
      await new Promise(resolve=>setTimeout(resolve,250));
      dom=await this.readDOM(page.id);
      const candidates=[...new Map((dom.candidateLinks ?? dom.links ?? []).map(row=>[row.id,row])).values()];
      const details=[];
      for(const [index,row] of candidates.entries()) {
        onProgress(`正在读取当前列表 ${index+1}/${candidates.length}：核实名称和迭代…`);
        details.push(await this.readSelectedDetail(page.id,row));
      }
      const settled=await this.readDOM(page.id);
      const settledCandidates=[...new Map((settled.candidateLinks ?? settled.links ?? []).map(row=>[row.id,row])).values()];
      if(settled.currentUserID!==dom.currentUserID || settled.url!==dom.url) {
        throw new RefreshError('INCONSISTENT_LIST','读取期间页面身份发生变化，旧记录已保留。');
      }
      for(const row of settledCandidates.filter(row=>!candidates.some(value=>value.id===row.id))) {
        onProgress('正在补充核对列表新显示的需求…');
        details.push(await this.readSelectedDetail(page.id,row));
      }
      // A virtual canvas may unload rows while background details are read.
      // Keep links actually observed in this run; this mode never removes work.
      dom={...settled,candidateLinks:[...new Map([...candidates,...settledCandidates].map(row=>[row.id,row])).values()]};
      const parsed=parseSelectedProjectSnapshot(snapshot,dom,details,new Date().toISOString(),knownRequirements);
      const visibleIDs=new Set(parsed.items.map(item=>item.id));
      const knownVisible=knownRequirements.filter(item=>visibleIDs.has(item.id));
      const qa=await this.readQAStatuses(page.id,{...parsed,items:parsed.items.filter(item=>knownVisible.some(known=>known.id===item.id))},knownVisible,onProgress);
      return {...parsed,...qa};
    } catch(error) {
      if(error instanceof RefreshError)throw error;
      throw new RefreshError('CHROME_UNAVAILABLE','无法读取 Chrome 当前页面，请保持已筛选的飞书列表打开并允许连接。旧记录已保留。');
    }
  }
  async readSelectedDetail(listPageId,row) {
    if(!/^\d{6,20}$/.test(row.id) || row.url!==`https://project.feishu.cn/xlb/story/detail/${row.id}`)throw new RefreshError('INVALID_RECORD','当前列表需求链接不完整，旧记录已保留。');
    let detailPageId;
    try {
      detailPageId=await this.openOwnedDetail(row.url);
      await this.call('select_page',{pageId:detailPageId,bringToFront:false});
      // Poll the detail DOM directly instead of wait_for, whose locator + full
      // accessibility snapshot can stall for 30s on Chrome background tabs.
      let detail;
      for(let attempt=0;attempt<40;attempt++) {
        const result=await this.call('evaluate_script',{pageId:detailPageId,function:`function () { return (${readProjectDetailDOM.toString()})(${JSON.stringify(row.id)}); }`});
        const match=textOf(result).match(/```json\s*([\s\S]*?)\s*```/);
        detail=match?JSON.parse(match[1]):null;
        if(detail?.id===row.id && detail.url===row.url && detail.title && (detail.version || detail.versions?.length))return detail;
        if(attempt>=12 && detail?.id===row.id && detail.url===row.url && detail.title)return detail;
        await new Promise(resolve=>setTimeout(resolve,350));
      }
      const error=new RefreshError('ITERATION_UNCONFIRMED',`需求 ${row.id} 尚未读到完整名称和 SOM 迭代，旧记录已保留。`);
      error.diagnostics={id:row.id,detail};throw error;
    } finally {
      if(Number.isInteger(detailPageId))await this.call('close_page',{pageId:detailPageId});
      await this.call('select_page',{pageId:listPageId,bringToFront:false});
    }
  }
  async openOwnedDetail(url) {
    const before=new Set(browserPages(await this.call('list_pages')).map(page=>page.id));
    const opened=await this.call('new_page',{url,background:true,timeout:30000});
    const created=browserPages(opened).filter(page=>!before.has(page.id) && page.url===url);
    if(created.length!==1)throw new RefreshError('DETAIL_UNAVAILABLE','未能确认本次新建的详情标签，原有标签已保留。');
    return created[0].id;
  }
  async readAutomatic(onProgress=()=>{}, {knownRequirements}={}) {
    onProgress('正在连接 Chrome；首次连接请在浏览器弹窗选择 Allow。');
    try {
      await this.connect();
      const listing=await this.call('list_pages');
      let page=projectPages(listing)[0];
      if(!page) {
        const created=await this.call('new_page',{url:PROJECT_URL,background:true,timeout:30000});
        page=projectPages(created)[0];
      }
      if(!page) throw new RefreshError('PROJECT_PAGE_REQUIRED','请在 Chrome 打开飞书项目研发需求列表，再点击刷新。');
      // Most Chrome tools operate on the selected page; passing an optional
      // pageId alone is not sufficient with every connector version.
      await this.call('select_page', {pageId:page.id,bringToFront:false});
      onProgress('正在重新读取飞书需求列表，校验负责人和迭代。');
      this.phase='load-project-list';
      await this.call('navigate_page',{pageId:page.id,type:'reload',ignoreCache:false,handleBeforeUnload:'dismiss',timeout:30000});
      await this.call('wait_for',{pageId:page.id,text:['筛选','登录'],timeout:30000});
      let snapshot=textOf(await this.call('take_snapshot',{pageId:page.id}));
      const filterLine=snapshot.split('\n').find(line=>/button "筛选/.test(line));
      const uid=filterLine?.match(/uid=([^\s]+)/)?.[1];
      let dom = await this.readDOM(page.id);
      // Feishu keeps faded filter controls in its accessibility tree. Verify
      // actual DOM visibility before using their UIDs.
      if (dom.filterOpen === false || !snapshot.includes('设置筛选条件')) {
        snapshot = textOf(await this.call('take_snapshot', {pageId: page.id}));
        const filterUID = snapshot.split('\n').find(line => /button "筛选/.test(line))?.match(/uid=([^\s]+)/)?.[1];
        if (!filterUID) throw new RefreshError('SCOPE_NOT_CONFIRMED', '未找到筛选入口，旧数据已保留。');
        this.phase = 'open-filter';
        await this.clickControl(page.id,'filter',filterUID);
        await this.call('wait_for', {pageId: page.id, text: ['设置筛选条件'], timeout: 15000});
        snapshot = textOf(await this.call('take_snapshot', {pageId: page.id,verbose:true}));
        dom = await this.readDOM(page.id);
      }
      if (comboValues(snapshot.slice(snapshot.indexOf('设置筛选条件'))).some(c => /^(?:\d[\d\s]*|\[\])$/.test(c.value ?? ''))) {
        this.phase = 'wait-for-filter-labels';
        await this.call('wait_for', {pageId:page.id,text:[SCOPE.owner,'当前登录用户'].filter(Boolean),timeout:15000});
        snapshot = textOf(await this.call('take_snapshot', {pageId:page.id,verbose:true}));
        dom = await this.readDOM(page.id);
      }
      let scope, discovery;
      for(let attempt=0; ;attempt++) {
        try { scope=confirmedScope(snapshot,dom);break; }
        catch(error) {
          // A Feishu view may retain grouped results after its iteration value
          // disappears. Restore only an explicitly empty control after the
          // owner, conjunction, tab and terminated-data checks have passed.
          const empty=error.code==='SCOPE_NOT_CONFIRMED' ? emptyIterationControl(snapshot,dom) : null;
          if(empty) {
            const restoreVersions=[...new Set((knownRequirements ?? []).filter(item=>(!SCOPE.ownerId || item.ownerId===SCOPE.ownerId) && isIterationVersion(item.version)).map(item=>item.version))];
            discovery=await this.discoverIterations(page.id,snapshot,{versions:[],iterationUID:empty.line.match(/uid=([^\s]+)/)?.[1]},onProgress,{restoreEmpty:true,restoreVersions});
            snapshot=textOf(await this.call('take_snapshot',{pageId:page.id,verbose:true}));dom=await this.readDOM(page.id);
            if(comboValues(snapshot.slice(snapshot.indexOf('设置筛选条件'))).some(c=>c.hiddenCount))({snapshot,dom}=await this.resolveCollapsedScope(page.id,snapshot));
            scope=confirmedScope(snapshot,dom);break;
          }
          if(error.code==='ITERATION_SELECTION_INCOMPLETE') {
            ({snapshot,dom}=await this.resolveCollapsedScope(page.id,snapshot));
            scope=confirmedScope(snapshot,dom);break;
          }
          if(error.code!=='SCOPE_NOT_CONFIRMED' || attempt>=5)throw error;
          await new Promise(resolve=>setTimeout(resolve,350));
          snapshot=textOf(await this.call('take_snapshot',{pageId:page.id,verbose:true}));
          dom=await this.readDOM(page.id);
        }
      }
      discovery ??= await this.discoverIterations(page.id, snapshot, scope, onProgress);
      snapshot = textOf(await this.call('take_snapshot', {pageId: page.id,verbose:true}));
      if (!snapshot.includes('设置筛选条件') && uid) {
        const currentFilter = snapshot.split('\n').find(line => /button "筛选/.test(line))?.match(/uid=([^\s]+)/)?.[1];
        if (currentFilter) await this.call('click', {pageId: page.id, uid: currentFilter});
        snapshot = textOf(await this.call('take_snapshot', {pageId: page.id}));
      }
      dom = await this.readDOM(page.id);
      if(comboValues(snapshot.slice(snapshot.indexOf('设置筛选条件'))).some(c=>c.hiddenCount)) {
        ({snapshot,dom}=await this.resolveCollapsedScope(page.id,snapshot));
      }
      scope=confirmedScope(snapshot,dom);
      ({snapshot,dom}=await this.waitForScopedList(page.id,snapshot,dom,scope.versions));
      if(comboValues(snapshot.slice(snapshot.indexOf('设置筛选条件'))).some(c=>c.hiddenCount) && !dom.iterationSelection?.complete) {
        ({snapshot,dom}=await this.resolveCollapsedScope(page.id,snapshot));
      }
      confirmedScope(snapshot,dom);
      dom=await this.resolveTruncatedTitles(page.id,dom,onProgress);
      const parsed=parseProjectSnapshot(snapshot,dom);
      if(discovery.added?.some(version=>!parsed.scope.versions.includes(version)))throw new RefreshError('ITERATION_SELECTION_NOT_APPLIED','新迭代尚未加入飞书筛选，旧记录已保留，请重试。');
      const qa=Array.isArray(knownRequirements) ? await this.readQAStatuses(page.id,parsed,knownRequirements,onProgress) : {};
      return {...parsed, discovery,...qa};
    } catch(error) {
      if(error instanceof RefreshError) throw error;
      await this.close();
      throw new RefreshError('CHROME_UNAVAILABLE','连接 Chrome 未成功。请确认远程调试已开启，并在连接提示中选择 Allow；旧数据已保留。');
    }
  }
  async readDOM(pageId) {
    const result = await this.call('evaluate_script', {pageId, function: readListDOM, waitForStableDom: false, dialogAction: 'dismiss'});
    const match = textOf(result).match(/```json\s*([\s\S]*?)\s*```/);
    if (!match) throw new RefreshError('INVALID_BROWSER_RESPONSE', '浏览器未返回可读取的需求列表，旧记录已保留。');
    return JSON.parse(match[1]);
  }
  async waitForScopedList(pageId,snapshot,dom,versions) {
    this.phase='wait-for-filtered-list';
    for(let attempt=0;attempt<15;attempt++) {
      const rows=dom.links ?? [];
      if((rows.length && rows.every(row=>versions.includes(row.version) || (!row.version && versions.length===1))) ||
        (!rows.length && dom.groups?.some(group=>versions.includes(group.version) && group.count===0)))return {snapshot,dom};
      await new Promise(resolve=>setTimeout(resolve,350));
      snapshot=textOf(await this.call('take_snapshot',{pageId,verbose:true}));dom=await this.readDOM(pageId);
    }
    throw new RefreshError('ITERATION_LIST_PENDING','迭代筛选已核对，但列表尚未更新到所选迭代；旧记录已保留，请稍后刷新。');
  }
  async commitIterationSelection(pageId) {
    let snapshot=textOf(await this.call('take_snapshot',{pageId,verbose:true}));
    const dom=await this.readDOM(pageId);
    if(dom.filterOpen!==true)return;
    // Feishu applies a changed selection when the filter panel loses focus.
    // Close and reopen through its visible button before reading table results.
    const filterUID=snapshot.split('\n').find(line=>/button "筛选/.test(line))?.match(/uid=([^\s]+)/)?.[1];
    if(!filterUID)throw new RefreshError('SCOPE_NOT_CONFIRMED','未找到筛选入口，旧记录已保留。');
    await this.clickControl(pageId,'filter',filterUID);
    snapshot=textOf(await this.call('take_snapshot',{pageId,verbose:true}));
    if((await this.readDOM(pageId)).filterOpen!==false)throw new RefreshError('ITERATION_SELECTION_NOT_APPLIED','筛选面板尚未应用新的迭代选择，旧记录已保留。');
    const reopenUID=snapshot.split('\n').find(line=>/button "筛选/.test(line))?.match(/uid=([^\s]+)/)?.[1];
    await this.clickControl(pageId,'filter',reopenUID);
    await this.call('take_snapshot',{pageId,verbose:true});
    if((await this.readDOM(pageId)).filterOpen!==true)throw new RefreshError('SCOPE_NOT_CONFIRMED','无法重新核对已应用的筛选，旧记录已保留。');
  }
  async resolveCollapsedScope(pageId,snapshot) {
    const control=comboValues(snapshot.slice(snapshot.indexOf('设置筛选条件'))).find(c=>c.hiddenCount && c.value?.includes('SOM-'));
    if(!control)return {snapshot,dom:await this.readDOM(pageId)};
    this.phase='resolve-selected-iterations';
    await this.clickControl(pageId,'iteration',control.line.match(/uid=([^\s]+)/)?.[1]);
    let selected;
    try {
      for(let attempt=0;attempt<10;attempt++) {
        selected=(await this.readDOM(pageId)).iterationSelection;
        if(selected?.complete)break;
        await new Promise(resolve=>setTimeout(resolve,350));
      }
    } finally { await this.call('press_key',{pageId,key:'Escape'}); }
    snapshot=textOf(await this.call('take_snapshot',{pageId,verbose:true}));
    return {snapshot,dom:{...await this.readDOM(pageId),iterationSelection:selected}};
  }
  async resolveTruncatedTitles(listPageId,dom,onProgress=()=>{}) {
    const rows=dom.links ?? [];
    const truncated=rows.filter(row=>/(?:\.{3}|…)\s*$/.test(row.title ?? ''));
    if(!truncated.length)return dom;
    onProgress(`正在从需求详情核实 ${truncated.length} 个完整名称…`);
    const resolved=new Map();
    for(const row of truncated) {
      if(!/^\d{6,20}$/.test(row.id) || row.url!==`https://project.feishu.cn/xlb/story/detail/${row.id}`)throw new RefreshError('INVALID_RECORD','需求链接不完整，本次没有覆盖旧记录。');
      let detailPageId;
      try {
        this.phase='read-full-requirement-title';
        detailPageId=await this.openOwnedDetail(row.url);
        if(!Number.isInteger(detailPageId))throw new RefreshError('INCOMPLETE_TITLE','未能打开需求详情核实完整名称，旧记录已保留。');
        await this.call('select_page',{pageId:detailPageId,bringToFront:false});
        let detail;
        for(let attempt=0;attempt<30;attempt++) {
          const result=await this.call('evaluate_script',{pageId:detailPageId,function:`function () { return (${readProjectDetailDOM.toString()})(${JSON.stringify(row.id)}); }`});
          const match=textOf(result).match(/```json\s*([\s\S]*?)\s*```/);
          detail=match ? JSON.parse(match[1]) : null;
          if(detail?.title && detail.version)break;
          await new Promise(resolve=>setTimeout(resolve,350));
        }
        const prefix=row.title.replace(/(?:\.{3}|…)\s*$/,'');
        if(detail?.id!==row.id || detail.url!==row.url || detail.version!==row.version || !detail.title?.startsWith(prefix) || /(?:\.{3}|…)\s*$/.test(detail.title)) {
          throw new RefreshError('INCOMPLETE_TITLE','需求详情的完整名称或迭代尚未核实，旧记录已保留。');
        }
        resolved.set(row.id,detail.title);
      } finally {
        if(Number.isInteger(detailPageId))await this.call('close_page',{pageId:detailPageId});
        await this.call('select_page',{pageId:listPageId,bringToFront:false});
      }
    }
    return {...dom,links:rows.map(row=>resolved.has(row.id)?{...row,title:resolved.get(row.id)}:row)};
  }
  async readQAStatuses(listPageId,parsed,knownRequirements,onProgress=()=>{}) {
    const known=new Map(knownRequirements.map(item=>[item.id,item]));
    const candidates=new Map(knownRequirements.filter(item=>parsed.scope.versions.includes(item.version) && (!SCOPE.ownerId || item.ownerId===SCOPE.ownerId) && !item.skipQa && !item.qaDone && !item.completed)
      .map(item=>[item.id,{id:item.id,version:item.version,url:`https://project.feishu.cn/xlb/story/detail/${item.id}`} ]));
    for(const item of parsed.items) {
      if(known.get(item.id)?.skipQa || known.get(item.id)?.qaDone || known.get(item.id)?.completed)continue;
      candidates.set(item.id,{id:item.id,version:item.version,url:item.source.url});
    }
    const qaChecks=[],qaWarnings=[];
    let index=0;
    // Open one background detail at a time and release it immediately. This
    // also checks saved QA-stage requirements below the virtual list viewport.
    for(const row of candidates.values()) {
      if(!/^\d{6,20}$/.test(row.id) || row.url!==`https://project.feishu.cn/xlb/story/detail/${row.id}`)continue;
      onProgress(`正在核对 QA测试节点 ${++index}/${candidates.size}…`);
      let detailPageId;
      try {
        this.phase='read-qa-node';
        detailPageId=await this.openOwnedDetail(row.url);
        if(!Number.isInteger(detailPageId))throw new Error('DETAIL_UNAVAILABLE');
        await this.call('select_page',{pageId:detailPageId,bringToFront:false});
        let qaClicked=false;
        for(let attempt=0;attempt<25;attempt++) {
          const clicked=await this.call('evaluate_script',{pageId:detailPageId,function:`function () { return (${clickVisibleQANode.toString()})(${JSON.stringify(row.id)}); }`});
          if(/```json\s*true\s*```/.test(textOf(clicked))) { qaClicked=true; break; }
          await new Promise(resolve=>setTimeout(resolve,350));
        }
        if(!qaClicked)throw new Error('QA_NODE_UNAVAILABLE');
        let detail;
        for(let attempt=0;attempt<10;attempt++) {
          const result=await this.call('evaluate_script',{pageId:detailPageId,function:`function () { return (${readProjectQANodeDOM.toString()})(${JSON.stringify(row.id)}); }`});
          const match=textOf(result).match(/```json\s*([\s\S]*?)\s*```/);
          detail=match?JSON.parse(match[1]):null;
          if(detail?.node==='QA测试' && detail.status && detail.version)break;
          await new Promise(resolve=>setTimeout(resolve,350));
        }
        if(detail?.id!==row.id || detail.url!==row.url || detail.version!==row.version || detail.node!=='QA测试' || !detail.status)throw new Error('QA_STATUS_UNCONFIRMED');
        qaChecks.push({...detail,recordedAt:parsed.recordedAt,method:'feishu_qa_node_detail'});
      } catch {
        qaWarnings.push({id:row.id,version:row.version,reason:'QA测试节点未能核实，保留原进度。'});
      } finally {
        if(Number.isInteger(detailPageId))await this.call('close_page',{pageId:detailPageId});
        await this.call('select_page',{pageId:listPageId,bringToFront:false});
      }
    }
    return {qaChecks,qaWarnings};
  }
  async clickControl(pageId,control,uid) {
    // Feishu's virtual accessibility buttons can time out in a physical
    // locator. Use the visible, named HTML control's ordinary mouse events.
    const result=await this.call('evaluate_script',{pageId,function:`function () { return (${clickVisibleProjectControl.toString()})(${JSON.stringify(control)}); }`});
    if(/```json\s*true\s*```/.test(textOf(result)))return;
    await this.call('click',{pageId,uid});
  }
  async discoverIterations(pageId, snapshot, scope, onProgress, {restoreEmpty=false,restoreVersions=[]}={}) {
    if (!scope.iterationUID) return {status: 'unavailable', message: '迭代选项入口未读取，已按当前筛选读取。'};
    onProgress(restoreEmpty ? '迭代筛选为空，正在核对飞书可选项并恢复 SOM 迭代…' : '正在识别 SOM 当前及下一迭代…');
    this.phase = 'open-iteration-selector';
    await this.clickControl(pageId,'iteration',scope.iterationUID);
    try {
    let options = textOf(await this.call('take_snapshot', {pageId,verbose:true}));
    const searchUID = options.split('\n').filter(line => /textbox/.test(line)).at(-1)?.match(/uid=([^\s]+)/)?.[1];
    if (searchUID) {
      await this.call('fill', {pageId, uid: searchUID, value: 'SOM-'});
      await this.call('wait_for', {pageId, text: ['工作项id:'], timeout: 15000});
      options = textOf(await this.call('take_snapshot', {pageId,verbose:true}));
    }
    // Feishu paints its listbox before updating the accessibility text. DOM
    // wait_for can finish while the listbox snapshot still has no options.
    const catalogPattern = /SOM-20\d{6}(?=\s+(?:工作项id:|ID[：:]))/g;
    let optionDOM=await this.readDOM(pageId);
    for (let attempt=0; attempt<10 && ![...options.matchAll(catalogPattern)].length && !optionDOM.iterationLabels?.length; attempt++) {
      await new Promise(resolve=>setTimeout(resolve,500));
      options = textOf(await this.call('take_snapshot', {pageId,verbose:true}));
      optionDOM=await this.readDOM(pageId);
    }
    const optionLabels = [...new Set([...options.matchAll(catalogPattern)].map(m => m[0]).concat(optionDOM.iterationLabels??[]))].filter(iterationVersion);
    const catalog = [...new Set([...scope.versions.map(v => `SOM-${v}`), ...optionLabels])];
    const recommended = upcomingIterations(catalog, this.now());
    if(restoreEmpty && (!optionDOM.iterationSelection?.complete || optionDOM.iterationSelection.labels?.length)) {
      throw new RefreshError('ITERATION_SELECTION_INCOMPLETE','迭代标签尚未加载完整，无法确认筛选为空；旧记录已保留，请稍后重试。');
    }
    if(restoreEmpty && !optionLabels.length) {
      throw new RefreshError('ITERATION_OPTIONS_UNAVAILABLE','迭代筛选为空，暂未读到可选的 SOM 迭代；旧记录已保留，请稍后重试。');
    }
    const targets=[...new Set([...(restoreEmpty?restoreVersions.filter(v=>optionLabels.includes(`SOM-${v}`)):[]),...recommended])];
    const added = [];
    for (const version of targets) {
      if (scope.versions.includes(version)) continue;
      // Select only an actual option read from this dropdown, never a date guess.
      const line = options.split('\n').find(line => new RegExp(`SOM-${version}\\s+(?:工作项id:|ID[：:])`).test(line) && /uid=/.test(line));
      const optionUID = line?.match(/uid=([^\s]+)/)?.[1];
      this.phase = 'select-next-iteration';
      if(optionUID)await this.call('click', {pageId, uid: optionUID});
      else {
        const result=await this.call('evaluate_script',{pageId,function:`function () { return (${clickVisibleIterationOption.toString()})(${JSON.stringify('SOM-'+version)}); }`});
        if(!/```json\s*true\s*```/.test(textOf(result)))throw new RefreshError('ITERATION_OPTION_UNAVAILABLE', `已发现 SOM-${version}，但尚未核实可选中的选项，请稍后重试。`);
      }
      added.push(version);
      options = textOf(await this.call('take_snapshot', {pageId,verbose:true}));
    }
    if(added.length)await this.commitIterationSelection(pageId);
    return {status: optionLabels.length ? 'verified' : 'unavailable', catalog, recommended, added,...(restoreEmpty?{restoredEmptySelection:true,message:'已从飞书实际选项恢复 SOM 迭代筛选。'}:{}),
      ...(!optionLabels.length ? {message: '未读到迭代目录，已按当前选定的 SOM 迭代读取。'} : {})};
    } finally { await this.call('press_key', {pageId, key: 'Escape'}); }
  }
  async close() {
    const client=this.client, transport=this.transport;
    this.client=null; this.transport=null;
    try { await client?.close(); } catch { /* The transport still needs releasing. */ }
    try { await transport?.close(); } catch { /* Already closed or disconnected. */ }
  }
}
