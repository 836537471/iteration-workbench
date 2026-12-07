import { DatabaseSync } from 'node:sqlite';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';

export const ACTIVITY_POLL_MS = 5000;
export const ACTIVITY_STALE_MS = 120000;
const threadIdPattern = /^[a-f0-9-]{36}$/;

// Runtime activity is independent of delivery completion. Never infer a completed workflow step here.
export function describeActivity(turn, lastActivityAt, now = Date.now()) {
  const ended = {completed:['idle','本轮已结束'],interrupted:['interrupted','本轮已中断'],failed:['failed','本轮执行失败']};
  if (ended[turn?.status]) { const [status,label]=ended[turn.status]; return {status,label}; }
  if (turn?.status !== 'inProgress') return {status:'unknown',label:'运行状态待确认'};
  if (!Number.isFinite(lastActivityAt) || lastActivityAt > now + 5000 || now - lastActivityAt > ACTIVITY_STALE_MS) {
    return {status:'stale',label:'暂未收到新活动'};
  }
  return {status:'running',label:'Codex 正在执行'};
}

export class CodexActivityReader {
  constructor({codexHome=join(homedir(),'.codex'),now=()=>Date.now(),cacheMs=2000}={}) {
    this.codexHome=codexHome;this.now=now;this.cacheMs=cacheMs;
  }

  read(requirements=[]) {
    const now=this.now();
    const linked=requirements.filter(item=>threadIdPattern.test(item.threadId || ''));
    const key=linked.map(item=>`${item.id}:${item.threadId}`).sort().join(',');
    if(this.cached && this.cacheKey===key && now-this.cachedAt<this.cacheMs) return this.cached;
    let history,metadata;
    const base={source:'local_codex_activity',checkedAt:new Date(now).toISOString(),pollIntervalMs:ACTIVITY_POLL_MS,staleAfterMs:ACTIVITY_STALE_MS};
    try {
      // Read-only connections: never load/resume a thread or change the client's state.
      history=new DatabaseSync(join(this.codexHome,'thread_history_1.sqlite'),{readOnly:true});
      metadata=new DatabaseSync(join(this.codexHome,'state_5.sqlite'),{readOnly:true});
      history.exec('PRAGMA busy_timeout=250');metadata.exec('PRAGMA busy_timeout=250');
      const active=history.prepare(`SELECT thread_id FROM thread_turns t WHERE status='inProgress'
        AND NOT EXISTS (SELECT 1 FROM thread_turns newer WHERE newer.thread_id=t.thread_id AND newer.rollout_ordinal>t.rollout_ordinal)
        ORDER BY started_at DESC LIMIT 100`).all();
      const ids=new Set([...linked.map(item=>item.threadId),...active.map(row=>row.thread_id).filter(id=>threadIdPattern.test(id))]);
      const findThread=metadata.prepare('SELECT title,name,rollout_path FROM threads WHERE id=? AND archived=0');
      const hasSpawnEdges=Boolean(metadata.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='thread_spawn_edges'").get());
      const findParent=hasSpawnEdges ? metadata.prepare('SELECT parent_thread_id FROM thread_spawn_edges WHERE child_thread_id=? LIMIT 1') : null;
      const resolveRootId=(threadId)=>{
        if(!findParent) return threadId;
        let current=threadId;
        const visited=new Set([threadId]);
        for(let depth=0;depth<10;depth+=1) {
          const edge=findParent.get(current);
          const parentId=edge?.parent_thread_id;
          if(!parentId || !threadIdPattern.test(parentId) || visited.has(parentId)) return current;
          visited.add(parentId);
          current=parentId;
        }
        return current;
      };
      const findTurn=history.prepare('SELECT turn_id,status,started_at,completed_at FROM thread_turns WHERE thread_id=? ORDER BY rollout_ordinal DESC LIMIT 1');
      // Each lookup can use the desktop's existing ordinal index. Ordering by
      // MAX(created, updated) forces SQLite to sort every item in a long turn.
      const itemColumns='rollout_ordinal,updated_at_ordinal,COALESCE(completed_at_ms,started_at_ms,created_at_ms) AS activity_at';
      const findCreated=history.prepare(`SELECT ${itemColumns} FROM thread_items WHERE thread_id=? AND turn_id=? ORDER BY rollout_ordinal DESC LIMIT 1`);
      const findUpdated=history.prepare(`SELECT ${itemColumns} FROM thread_items WHERE thread_id=? AND turn_id=? ORDER BY updated_at_ordinal DESC LIMIT 1`);
      const inspectThread=(threadId)=>{
        const thread=findThread.get(threadId);
        if(!thread) return {thread:null,turn:null,activityAt:0,state:{status:'unknown',label:'会话暂不可读'}};
        const turn=findTurn.get(threadId);
        const created=turn && findCreated.get(threadId,turn.turn_id);
        const updated=turn && findUpdated.get(threadId,turn.turn_id);
        const ordinal=item=>Math.max(item?.rollout_ordinal ?? -1,item?.updated_at_ordinal ?? -1);
        const item=ordinal(updated)>ordinal(created) ? updated : created;
        let activityAt=Math.max(turn?.started_at*1000 || 0,turn?.completed_at*1000 || 0,item?.activity_at || 0);
        if(turn?.status==='inProgress' && thread.rollout_path) {
          const rollout=resolve(thread.rollout_path);
          const allowed=['sessions','archived_sessions'].some(folder=>rollout.startsWith(resolve(this.codexHome,folder)+sep));
          if(allowed && rollout.endsWith(`${threadId}.jsonl`)) {
            try{activityAt=Math.max(activityAt,statSync(rollout).mtimeMs);}catch{ /* Persisted activity still provides a bounded fallback. */ }
          }
        }
        return {thread,turn,activityAt,state:describeActivity(turn,activityAt || NaN,now)};
      };
      const activeChildrenByRoot=new Map();
      const rootIds=new Set(linked.map(item=>item.threadId));
      for(const threadId of ids) {
        const rootId=resolveRootId(threadId);
        if(rootId===threadId) {
          rootIds.add(threadId);
          continue;
        }
        const child=inspectThread(threadId);
        if(child.state.status==='running') {
          const existing=activeChildrenByRoot.get(rootId) || {count:0,latestActivityAt:0};
          existing.count+=1;
          existing.latestActivityAt=Math.max(existing.latestActivityAt,child.activityAt);
          activeChildrenByRoot.set(rootId,existing);
          rootIds.add(rootId);
        }
      }
      const threads=[];
      for(const threadId of rootIds) {
        const requirement=linked.find(item=>item.threadId===threadId);
        const inspected=inspectThread(threadId);
        const {thread,turn}=inspected;
        if(!thread) {
          if(requirement) threads.push({threadId,requirementId:requirement.id,status:'unknown',label:'会话暂不可读',title:requirement.threadTitle || '原会话'});
          continue;
        }
        const childInfo=activeChildrenByRoot.get(threadId);
        const activityAt=Math.max(inspected.activityAt,childInfo?.latestActivityAt || 0);
        let state=inspected.state;
        if(state.status!=='running' && childInfo?.count > 0 && state.status!=='interrupted' && state.status!=='failed') {
          state={status:'running',label:childInfo.count > 1 ? `Codex 子代理执行中 (${childInfo.count})` : 'Codex 子代理执行中'};
        }
        if(!requirement && state.status!=='running') continue;
        // Only status metadata leaves this adapter. No messages, reasoning, commands, arguments, or outputs.
        threads.push({threadId,requirementId:requirement?.id || null,title:thread.name || thread.title || requirement?.threadTitle || 'Codex 会话',
          ...state,lastActivityAt:activityAt ? new Date(activityAt).toISOString() : null,
          startedAt:turn?.started_at ? new Date(turn.started_at*1000).toISOString() : null,
          completedAt:state.status==='idle' && turn?.completed_at ? new Date(turn.completed_at*1000).toISOString() : null});
      }
      this.cached={...base,status:'available',threads};
    } catch {
      this.cached={...base,status:'unavailable',threads:linked.map(item=>({threadId:item.threadId,requirementId:item.id,title:item.threadTitle || '原会话',status:'unknown',label:'运行状态暂不可读'}))};
    } finally { history?.close();metadata?.close(); }
    this.cachedAt=now;this.cacheKey=key;
    return this.cached;
  }
}
