/**
 * @ventostack/workflow — 定义服务辅助函数
 *
 * cloneDef 和 deleteDef 的实现，从 definition.ts 中提取以控制文件行数。
 */

import type { Database } from "@ventostack/database";
import {
  WorkflowDefModel, WorkflowNodeModel, WorkflowEdgeModel,
  WorkflowInstanceModel, WorkflowTaskModel,
} from "../models";
import { workflowErrors } from "../engine/errors";
import { DefStatus } from "./constants";

/** 级联删除流程定义及其所有关联数据 */
export async function cascadeDeleteDefinition(db: Database, id: string): Promise<void> {
  const def = await db.query(WorkflowDefModel).where("id", "=", id).select("id", "status").get();
  if (!def) throw workflowErrors.defNotFound();
  if (def.status !== DefStatus.DRAFT) throw workflowErrors.invalidGraph("只有草稿状态的定义可以删除");

  const instances = await db.query(WorkflowInstanceModel).where("definition_id", "=", id).select("id").list();
  // 批量删除任务 — 一次 IN 查询，避免逐实例 hardDelete 的 N+1
  const instanceIds = instances.map((inst) => inst.id);
  if (instanceIds.length > 0) {
    await db.query(WorkflowTaskModel).where("instance_id", "IN", instanceIds).hardDelete();
  }
  await db.query(WorkflowInstanceModel).where("definition_id", "=", id).hardDelete();
  await db.query(WorkflowEdgeModel).where("definition_id", "=", id).hardDelete();
  await db.query(WorkflowNodeModel).where("definition_id", "=", id).hardDelete();
  await db.query(WorkflowDefModel).where("id", "=", id).hardDelete();
}

/** 克隆流程定义（含节点和边） */
export async function cloneDefinition(db: Database, id: string): Promise<{ id: string }> {
  const def = await db.query(WorkflowDefModel).where("id", "=", id)
    .select("id", "name", "code", "version", "description", "category", "form_config", "settings", "created_by", "tenant_id")
    .get();
  if (!def) throw workflowErrors.defNotFound();

  const newId = crypto.randomUUID();
  await db.query(WorkflowDefModel).insert({
    id: newId, name: `${def.name} (副本)`, code: `${def.code}_copy_${Date.now()}`,
    version: 1, description: def.description, category: def.category, status: DefStatus.DRAFT,
    form_config: def.form_config, settings: def.settings, created_by: def.created_by, tenant_id: def.tenant_id,
  });

  const nodes = await db.query(WorkflowNodeModel).where("definition_id", "=", id)
    .select("id", "name", "type", "config", "position_x", "position_y", "sort").list();
  // 先建立完整的新旧节点 ID 映射，再一次批量插入，避免逐节点 insert 的 N+1
  const nodeIdMap = new Map<string, string>();
  const nodeRows = nodes.map((node) => {
    const newNid = crypto.randomUUID();
    nodeIdMap.set(node.id, newNid);
    return {
      id: newNid, definition_id: newId, name: node.name, type: node.type,
      config: node.config, position_x: node.position_x, position_y: node.position_y, sort: node.sort,
    };
  });
  if (nodeRows.length > 0) {
    await db.query(WorkflowNodeModel).batchInsert(nodeRows);
  }

  const edges = await db.query(WorkflowEdgeModel).where("definition_id", "=", id)
    .select("id", "source_node_id", "target_node_id", "name", "sort", "config").list();
  // 按新旧节点映射过滤孤儿边（保留原语义），再一次批量插入
  const edgeRows = edges
    .map((edge) => {
      const newSrc = nodeIdMap.get(edge.source_node_id);
      const newTgt = nodeIdMap.get(edge.target_node_id);
      return newSrc && newTgt
        ? {
            id: crypto.randomUUID(), definition_id: newId, source_node_id: newSrc,
            target_node_id: newTgt, name: edge.name, sort: edge.sort, config: edge.config,
          }
        : null;
    })
    .filter((row): row is NonNullable<typeof row> => row !== null);
  if (edgeRows.length > 0) {
    await db.query(WorkflowEdgeModel).batchInsert(edgeRows);
  }

  return { id: newId };
}
