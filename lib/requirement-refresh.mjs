import { SCOPE, STEPS, stepNumber, isStepResolved } from './workflow.mjs';
import { RefreshError } from './chrome-requirements.mjs';
import { isIterationVersion, isInIteration, requirementVersions } from './iterations.mjs';
import { isRequirementGroup } from './requirement-groups.mjs';

export class RequirementRefresh {
  constructor(store,reader) {
    this.store=store; this.reader=reader;
    const last=store.lastEvent('requirements_refreshed');
    this.state={status:'idle',lastSuccessAt:last?.at || null,lastResult:last?.data || null};
  }
  start() {
    if(this.pending) return this.state;
    this.state={...this.state,status:'running',startedAt:new Date().toISOString(),message:'正在刷新需求列表…',errorCode:null};
    this.pending=this.run().finally(()=>{this.pending=null;});
    return this.state;
  }
  async run() {
    try {
      // Group members establish known iteration metadata, but a member's QA
      // cannot resolve the group's shared workflow. Group closure is explicit.
      const knownRequirements=this.store.list().filter(isInIteration).flatMap(item=>isRequirementGroup(item)
        ? item.members.map(member=>({id:member.id,version:item.version,ownerId:item.ownerId,skipQa:true}))
        : [{id:item.id,version:item.version,ownerId:item.ownerId,qaDone:item.steps.find(step=>step.key==='qa')?.status==='done',completed:item.category==='completed'}]);
      const snapshot=await this.reader.read(message=>{this.state={...this.state,message};},{knownRequirements});
      const versions = snapshot.scope?.versions ?? [snapshot.scope?.version];
      const completeVersions = snapshot.completeVersions ?? [];
      if((SCOPE.ownerId && snapshot.scope?.ownerId!==SCOPE.ownerId) || !versions.length || versions.some(v => !isIterationVersion(v)) ||
        !Array.isArray(completeVersions) || completeVersions.some(v=>!versions.includes(v)) || !Array.isArray(snapshot.items) ||
        (!snapshot.items.length && !completeVersions.length) || snapshot.items.some(row => !requirementVersions(row).every(v => versions.includes(v)) || (SCOPE.ownerId && row.ownerId !== SCOPE.ownerId) || (row.department && row.department !== SCOPE.department))) throw new RefreshError('SCOPE_MISMATCH','读取范围不匹配，旧数据已保留。');
      const previous=this.store.list();
      const previousById=new Map(previous.map(item=>[item.id,item]));
      const memberKeys=new Set(previous.filter(isRequirementGroup).flatMap(item=>item.members.map(member=>`${item.version}:${member.id}`)));
      const isGroupedMember=item=>memberKeys.has(`${item.version}:${item.id}`);
      const rows=snapshot.items.filter(item=>!isGroupedMember(item));
      const before=new Set(previous.map(i=>i.id));
      const addedRows=rows.filter(i=>!before.has(i.id));
      const added=addedRows.length;
      const seen=new Set(snapshot.items.map(item=>item.id));
      const removed=previous.filter(item=>!isRequirementGroup(item) && !isGroupedMember(item) && isInIteration(item) && completeVersions.includes(item.version) && !seen.has(item.id) && item.deliveryMode !== 'frontend' && item.source?.method !== 'efficiency_mcp_feishu_work_item');
      const restoredRows=rows.filter(item=>before.has(item.id) && !isInIteration(this.store.get(item.id)));
      const restored=restoredRows.length;
      const versionChanges=rows
        .filter(row=>previousById.has(row.id) && previousById.get(row.id).version!==row.version)
        .map(row=>({id:row.id,title:row.title,from:previousById.get(row.id).version,to:row.version}));
      // List rows import metadata only. QA is the sole node-based progress
      // exception and requires a separate, exact requirement/node proof below.
      const items=rows.map(row=>{
        const prevItem=previousById.get(row.id);
        const prevPrd=prevItem?.prdReview || null;
        const incomingPrdUrl=row.productDoc || row.source?.productDoc || null;
        const incomingPm=row.productManager || null;
        const seededPrdReview=(incomingPrdUrl || incomingPm)
          ? {
              ...(prevPrd || {}),
              prdUrl: prevPrd?.prdUrl || incomingPrdUrl || '',
              pmName: prevPrd?.pmName || incomingPm || '',
            }
          : undefined;
        return {
          id:row.id,
          title:row.title,
          version:row.version,
          ...(Array.isArray(row.versions)&&row.versions.length?{versions:row.versions}:{}),
          department:SCOPE.department,
          ownerId:row.ownerId,
          ...(row.priority?{priority:row.priority}:{}),
          ...(incomingPm?{productManager:incomingPm}:{}),
          ...(row.qaOwner?{qaOwner:row.qaOwner}:{}),
          ...(incomingPrdUrl?{productDoc:incomingPrdUrl}:{}),
          ...(row.minutesUrl?{minutesUrl:row.minutesUrl}:{}),
          ...(seededPrdReview?{prdReview:seededPrdReview}:{}),
          source:row.source,
          iterationMembership:{status:'active',version:row.version,checkedAt:snapshot.recordedAt},
          ...(!before.has(row.id)?{category:'unverified',currentStep:'等待关联原会话',attention:'本次刷新发现的新需求，原会话和执行进度待核对。',repos:[],...(row.source?.techDoc?{links:[{label:'技术设计文档',url:row.source.techDoc}]}:{}),steps:{sync:{status:'done',evidence:row.source?.selectionMode==='efficiency_mcp'?`已通过轻舟 MCP 按后端负责人${SCOPE.owner}核实需求编号、名称及 ${requirementVersions(row).map(v=>`${SCOPE.department}-${v}`).join(' / ')} 迭代归属。`:(row.source?.selectionMode==='current_page'?`已读取用户在 Chrome 选好的需求列表，核实${SCOPE.owner}登录身份，并从同编号详情核实需求名称及 ${requirementVersions(row).map(v=>`${SCOPE.department}-${v}`).join(' / ')} 迭代。`:`已按后端负责人${SCOPE.owner}和 ${SCOPE.department}-${row.version} 核对需求编号、名称及迭代归属。`)}}}:{}),
        };
      });
      const excluded=removed.map(item=>({...this.store.get(item.id),iterationMembership:{status:'out_of_scope',version:item.version,checkedAt:snapshot.recordedAt,
        reason:`已不在 ${SCOPE.department}-${item.version}、后端负责人${SCOPE.owner}的有效需求范围中。`,evidence:'已核对完整迭代分组的数量及全部需求编号；保留历史进度和原会话。'}}));
      const updates=new Map(items.map(item=>[item.id,item]));
      const excludedIDs=new Set(excluded.map(item=>item.id));
      const qaCompleted=[];
      const qaCompletedItems=[];
      for(const proof of snapshot.qaChecks ?? []) {
        if(isGroupedMember(proof))continue;
        const old=this.store.get(proof.id);
        const incoming=updates.get(proof.id);
        const current=incoming ? {...old,...incoming,steps:{...old?.steps,...incoming.steps}} : old;
        if(!current || excludedIDs.has(proof.id) || !isInIteration(current) || (SCOPE.ownerId && current.ownerId && current.ownerId!==SCOPE.ownerId) ||
          !versions.includes(proof.version) || !requirementVersions(current).includes(proof.version) || proof.url!==`https://project.feishu.cn/xlb/story/detail/${current.id}` ||
          proof.node!=='QA测试' || proof.status!=='已完成' || proof.method!=='feishu_qa_node_detail' || proof.recordedAt!==snapshot.recordedAt ||
          !Number.isFinite(Date.parse(proof.recordedAt)) || current.steps?.qa?.status==='done')continue;
        const evidence=`${proof.recordedAt} 核实飞书需求 ${current.id}（SOM-${current.version}）的“QA测试”节点明确显示“已完成”。来源：${proof.url}。按用户规则完成第${stepNumber('qa')}步测试收尾。`;
        const qa={...current.steps?.qa,status:'done',evidence,completedAt:proof.recordedAt};
        const allDone=STEPS.every(step=>step.key==='qa' || isStepResolved(step.key,current.steps?.[step.key]));
        const base=incoming ?? {id:current.id,title:current.title,version:current.version,department:current.department,ownerId:current.ownerId,source:current.source};
        updates.set(current.id,{...base,steps:{...base.steps,qa},qaCompletion:{...proof,previousStep:current.steps?.qa ?? null},
          ...(allDone?{category:'completed',statusLabel:'已完成',currentStep:`第${stepNumber('qa')}步 · 测试收尾已完成`,attention:'飞书 QA测试已完成，等待用户发起正式上线。',nextAction:'测试收尾已完成，等待用户发起正式上线。'}:{})});
        qaCompleted.push(current.id);
        qaCompletedItems.push({id:current.id,title:current.title,version:current.version});
      }
      this.store.import([...updates.values(),...excluded]);
      const grouped=snapshot.items.length-rows.length;
      const titleLookup=id=>updates.get(id)?.title ?? previousById.get(id)?.title ?? snapshot.items.find(item=>item.id===id)?.title ?? id;
      const qaWarnings=(snapshot.qaWarnings ?? []).map(warning=>({
        ...warning,
        title: warning.title || titleLookup(warning.id),
      }));
      const addedItems=addedRows.map(({id,title,version})=>({id,title,version}));
      const removedItems=removed.map(({id,title,version})=>({id,title,version}));
      const restoredItems=restoredRows.map(({id,title,version})=>({id,title,version}));
      const result={
        read:snapshot.items.length,
        grouped,
        added,
        updated:items.length-added,
        removed:removed.length,
        restored,
        completeVersions,
        coverage:snapshot.coverage,
        versions,
        selectionMode:snapshot.scope?.selectionMode,
        discovery:snapshot.discovery,
        qaCompleted,
        qaWarnings,
        addedItems,
        removedItems,
        restoredItems,
        qaCompletedItems,
        skippedItems: snapshot.skippedItems ?? [],
        versionChanges,
        recordedAt:snapshot.recordedAt,
      };
      this.store.event('requirements_refreshed',result);
      const skippedText = result.skippedItems.length
        ? ` 已跳过 ${result.skippedItems.length} 项迭代待确认的需求（${result.skippedItems.map((s) => `#${s.id}`).join('、')}）。`
        : '';
      this.state={status:'succeeded',startedAt:this.state.startedAt,lastSuccessAt:snapshot.recordedAt,lastResult:result,message:`已读取${snapshot.coverage === 'visible_list' ? '当前可见的' : ''} ${result.read} 条需求，新增 ${added} 条，移出 ${removed.length} 条${restored ? `，恢复 ${restored} 条` : ''} · ${versions.map(v => 'SOM-'+v).join('、')}。${qaCompleted.length?`已根据 QA测试完成 ${qaCompleted.length} 项测试收尾。`:''}${result.qaWarnings.length?`${result.qaWarnings.length} 项 QA状态未能核实，原进度已保留。`:''}${skippedText}${grouped?`其中 ${grouped} 条沿用已有合并任务。`:''}${snapshot.discovery?.message ?? ''}`};
    } catch(error) {
      if (!(error instanceof RefreshError)) {
        console.error('[requirement-refresh] unexpected error:', error?.stack || error?.message || error);
      }
      const message = error instanceof RefreshError ? error.message : '刷新失败，旧数据已保留，请重试。';
      const diagnostics = error instanceof RefreshError
        ? error.diagnostics
        : { detail: String(error?.message || error || '').slice(0, 300) };
      this.state = { ...this.state, status: 'failed', message, errorCode: error?.code || 'REFRESH_FAILED', diagnostics };
    } finally {
      // Release our MCP subprocess after each refresh; user browser tabs stay open.
      try { await this.reader.close?.(); } catch { /* Cleanup cannot undo a successful import. */ }
    }
  }
}
