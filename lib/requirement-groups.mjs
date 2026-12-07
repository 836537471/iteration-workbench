export const isRequirementGroup = item => item?.kind === 'requirement_group';

export function groupContext(item) {
  if (!isRequirementGroup(item)) return '';
  return `这是工作台本地合并任务，任务编号 ${item.id}，统一维护 SOM-${item.version} 的一套交付进度和会话。下列 ${item.members.length} 项是实际飞书需求，逐项读取，不把本地任务编号当作飞书需求编号，也不合并或修改飞书需求。其他迭代的同名合并任务独立跟踪；单个子需求完成不代表本任务完成，测试收尾须核实全部成员在当前迭代的 QA测试已完成。\n${item.members.map((member,index)=>`${index+1}. ${member.title}（#${member.id}）：${member.url}`).join('\n')}\n`;
}
