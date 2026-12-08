/**
 * 对话路由（含 SSE 流式）
 */
import {
  createRouter,
  fail,
  handleError,
  longRunning,
  parseBody,
  rateLimit,
  success,
} from '@ventostack/core';
import type { Middleware, Router } from '@ventostack/core';
import { createConverter } from '@ventostack/file2md';
import type { AgentLoop } from '../agent-engine/agent-loop';
import { type RunRegistry, createRunRegistry } from '../agent-engine/run-registry';
import { createFileValidator } from '../knowledge-base/file-security';
import { RUN_MODES } from '../llm-gateway/types';
import type { RunMode, ThinkingLevel } from '../llm-gateway/types';
import type { MemoryService } from '../memory/types';
import { createSSEResponse } from '../stream-engine/sse';
import type { ToolRegistry } from '../tool-registry';
import { routeDoc } from './schema';

export interface ConversationService {
  create(params: {
    agentId: string;
    userId: string;
    tenantId: string;
  }): Promise<{ id: string }>;
  getById(id: string, userId: string, tenantId: string): Promise<unknown | null>;
  list(params: {
    userId: string;
    agentId?: string;
    tenantId: string;
    limit?: number;
    before?: string;
  }): Promise<unknown[]>;
  delete(id: string, userId: string, tenantId: string): Promise<void>;
  /** 获取会话历史消息（供前端切换会话时回显；assistant 消息带生成模型与思考内容） */
  getMessages(
    id: string,
    userId: string,
    tenantId: string,
    limit?: number,
  ): Promise<Array<{ role: string; content: string; model?: string; reasoning?: string }>>;
}

/** 聊天内嵌审批所需的最小服务接口（请求者自确认） */
export interface ChatApprovalService {
  confirmByRequester(
    id: string,
    userId: string,
    tenantId: string,
    approved: boolean,
    reason?: string,
  ): Promise<unknown | null>;
}

export function createChatRoutes(
  agentLoop: AgentLoop,
  conversationService: ConversationService,
  authMiddleware: Middleware,
  perm: (resource: string, action: string) => Middleware,
  memoryService?: MemoryService,
  options?: {
    /**
     * 按请求 tenantId 构建请求级工具注册表（KB 等租户相关工具绑定请求租户）。
     * 允许返回 Promise：扩展工具是否存在取决于会话级设置（如渠道通知开关）。
     */
    createTenantToolRegistry?: (
      tenantId: string,
      userId?: string,
      sessionId?: string,
    ) => ToolRegistry | Promise<ToolRegistry>;
    /** 审批服务：聊天内嵌审批的请求者自确认 */
    approvalService?: ChatApprovalService;
    scheduleMemoryConsolidation?: (params: {
      sessionId: string;
      tenantId: string;
      userId: string;
    }) => Promise<void>;
    /**
     * 会话运行租约：与后台任务/渠道共用同一把锁，保证同一会话同一时刻只有一个 run 写历史。
     * 缺省使用进程内实现（单机部署/测试），生产由 AI 模块注入 DB 租约实现。
     */
    runRegistry?: RunRegistry;
    /** 会话标题生成：对话结束后由总结模型产出 ≤20 字标题（Agent 未配置总结模型时返回 null） */
    generateSessionTitle?: (params: {
      sessionId: string;
      agentId: string;
      tenantId: string;
      userId: string;
    }) => Promise<string | null>;
    /**
     * 一轮对话结束后的平台钩子（渠道自动推送等）。
     * 与 generateSessionTitle 并列；失败只记日志，不影响对话本身。
     */
    onRunFinished?: (params: {
      sessionId: string;
      agentId: string;
      tenantId: string;
      userId: string;
      finalContent: string;
    }) => Promise<void>;
  },
): Router {
  const router = createRouter();
  /**
   * 会话运行租约：刷新/断开不再等于停止（断开后仍要把本轮跑完并落盘，见 sse.ts），
   * 因此流内 signal 与 HTTP 请求 signal 解耦。注入时与后台任务共享同一把锁；
   * 未注入时退化为进程内实现（单机/测试），语义不变：新消息抢占旧运行。
   */
  const runRegistry: RunRegistry =
    options?.runRegistry ?? createRunRegistry({ instanceId: `chat-local-${process.pid}` });
  const attachmentValidator = createFileValidator({ maxFileSize: 20 * 1024 * 1024 });
  const thinkingLevels = new Set<ThinkingLevel>([
    'off',
    'minimal',
    'low',
    'medium',
    'high',
    'xhigh',
  ]);
  const runModes = new Set<RunMode>(RUN_MODES);

  function requestOptions(body: Record<string, unknown>):
    | {
        thinkingLevel?: ThinkingLevel;
        runMode?: RunMode;
        attachmentPaths?: string[];
      }
    | Response {
    const thinkingLevel = body.thinkingLevel;
    if (
      thinkingLevel !== undefined &&
      (typeof thinkingLevel !== 'string' || !thinkingLevels.has(thinkingLevel as ThinkingLevel))
    ) {
      return fail('thinkingLevel 不合法', 400, 400);
    }
    const runMode = body.runMode;
    if (
      runMode !== undefined &&
      (typeof runMode !== 'string' || !runModes.has(runMode as RunMode))
    ) {
      return fail('runMode 不合法', 400, 400);
    }
    const attachmentPaths = body.attachmentPaths;
    if (
      attachmentPaths !== undefined &&
      (!Array.isArray(attachmentPaths) ||
        attachmentPaths.length > 10 ||
        attachmentPaths.some((path) => {
          if (
            typeof path !== 'string' ||
            !path ||
            path.startsWith('/') ||
            path.startsWith('\\') ||
            path.includes('\0')
          )
            return true;
          return path.split(/[/\\]/).includes('..');
        }))
    ) {
      return fail('attachmentPaths 不合法', 400, 400);
    }
    return {
      ...(thinkingLevel === undefined ? {} : { thinkingLevel: thinkingLevel as ThinkingLevel }),
      ...(runMode === undefined ? {} : { runMode: runMode as RunMode }),
      ...(attachmentPaths === undefined ? {} : { attachmentPaths: attachmentPaths as string[] }),
    };
  }

  /**
   * 编辑重发截断：校验 truncateUserMessages 并在发送前截断会话历史
   * （仅保留前 N 轮用户消息及其回复，模型看不到被编辑掉的消息与旧回复）。
   */
  async function truncateHistoryForResend(
    sessionId: string,
    tenantId: string,
    userId: string,
    body: Record<string, unknown>,
  ): Promise<Response | null> {
    const keep = body.truncateUserMessages;
    if (keep === undefined) return null;
    if (typeof keep !== 'number' || !Number.isInteger(keep) || keep < 0 || keep > 10_000) {
      return fail('truncateUserMessages 必须是 0-10000 的整数', 400, 400);
    }
    await memoryService?.truncateSessionHistory(sessionId, { tenantId, userId }, keep);
    return null;
  }

  async function validateAttachments(
    sessionId: string,
    tenantId: string,
    userId: string,
    attachmentPaths?: string[],
  ): Promise<Response | undefined> {
    if (!attachmentPaths?.length) return undefined;
    const artifacts = (await memoryService?.listArtifacts(sessionId, { tenantId, userId })) ?? [];
    const available = new Set(artifacts.map((item) => item.path));
    if (attachmentPaths.some((path) => !available.has(path))) {
      return fail('附件不存在或不属于当前会话', 400, 400);
    }
    return undefined;
  }
  router.use(authMiddleware);

  // 对话端点限流：按「租户:用户」维度限流（在认证之后执行，键来自已验证身份，不信任代理头）。
  // 仅作用于真正调用 LLM 的两个消息端点，防止单用户高频请求放大 LLM 成本
  const chatLimiter = rateLimit({
    windowMs: 60_000,
    max: 30,
    message: 'AI 对话请求过于频繁，请稍后再试',
    keyFn: (ctx) => {
      const user = ctx.user as { id?: string; tenantId?: string } | undefined;
      return `ai-chat:${user?.tenantId ?? 'unknown'}:${user?.id ?? 'unknown'}`;
    },
  });

  /** 请求级工具注册表：有租户标识且配置了工厂时构建，否则使用 agentLoop 的默认注册表 */
  async function buildRequestToolRegistry(
    ctx: { user?: unknown },
    sessionId?: string,
  ): Promise<ToolRegistry | undefined> {
    const tenantId = (ctx.user as { tenantId?: string } | undefined)?.tenantId ?? '';
    const userId = (ctx.user as { id?: string } | undefined)?.id ?? '';
    if (!tenantId || !options?.createTenantToolRegistry) return undefined;
    return options.createTenantToolRegistry(tenantId, userId, sessionId);
  }

  // 聊天内嵌审批：请求者对自己的 pending 审批请求做出 decision（允许/拒绝）
  // decision 通过事件总线唤醒等待中的 SSE 流，工具在同轮内继续执行或按拒绝处理
  router.post(
    '/api/ai/chat/approvals/:id/confirm',
    routeDoc('聊天内确认工具审批', {
      body: {
        decision: {
          type: 'string',
          enum: ['approved', 'rejected'],
          required: true,
          description: '审批决定',
        },
        reason: { type: 'string', description: '备注原因（可选）' },
      },
    }),
    async (ctx) => {
      try {
        if (!options?.approvalService) return fail('审批服务未配置', 503, 503);
        const id = (ctx.params as Record<string, string>).id!;
        const userId = (ctx.user as { id?: string })?.id ?? '';
        const tenantId = (ctx.user as { tenantId?: string })?.tenantId ?? '';
        const body = await parseBody(ctx.request);
        const decision = body.decision as string | undefined;
        if (decision !== 'approved' && decision !== 'rejected') {
          return fail('decision 必须是 approved 或 rejected', 400, 400);
        }
        const result = await options.approvalService.confirmByRequester(
          id,
          userId,
          tenantId,
          decision === 'approved',
          body.reason as string | undefined,
        );
        if (!result) return fail('审批请求不存在、已处理或非本人请求', 404, 404);
        return success(result);
      } catch (e) {
        return handleError(e);
      }
    },
    perm('ai:chat', 'use'),
  );

  // 查询会话当前是否有运行（后台任务面板据此展示「执行中」并避免重复触发）
  router.get(
    '/api/ai/chat/sessions/:id/run',
    routeDoc('查询会话当前运行状态'),
    async (ctx) => {
      const id = (ctx.params as Record<string, string>).id!;
      const userId = (ctx.user as { id?: string })?.id ?? '';
      const tenantId = (ctx.user as { tenantId?: string })?.tenantId ?? '';
      const run = runRegistry.get(id);
      if (!run || run.tenantId !== tenantId || run.userId !== userId) {
        return success({ running: false });
      }
      return success({ running: true, kind: run.kind, startedAt: new Date(run.startedAt).toISOString() });
    },
    perm('ai:chat', 'use'),
  );

  // 停止会话进行中的回复（显式停止）：断开/刷新不会取消运行，只有这里会
  router.post(
    '/api/ai/chat/sessions/:id/stop',
    routeDoc('停止会话进行中的回复'),
    async (ctx) => {
      try {
        const id = (ctx.params as Record<string, string>).id!;
        const userId = (ctx.user as { id?: string })?.id ?? '';
        const tenantId = (ctx.user as { tenantId?: string })?.tenantId ?? '';
        const run = runRegistry.get(id);
        // 归属校验：非本人/本租户的运行一律按"不存在"处理，避免探测他人会话
        if (!run || run.tenantId !== tenantId || run.userId !== userId) {
          return fail('该会话没有进行中的回复', 404, 404);
        }
        runRegistry.abort(id, { tenantId, userId });
        return success({ stopped: true });
      } catch (e) {
        return handleError(e);
      }
    },
    perm('ai:chat', 'use'),
  );

  // 创建会话
  router.post(
    '/api/ai/conversations',
    routeDoc('创建会话', {
      body: {
        agentId: { type: 'string', required: true, description: 'Agent ID' },
      },
      responses: { 200: { id: { type: 'string', description: '会话 ID' } } },
    }),
    async (ctx) => {
      try {
        const body = await parseBody(ctx.request);
        const userId = (ctx.user as { id?: string })?.id ?? '';
        const tenantId = (ctx.user as { tenantId?: string })?.tenantId ?? '';
        const result = await conversationService.create({
          agentId: body.agentId as string,
          userId,
          tenantId,
        });
        return success(result);
      } catch (e) {
        return handleError(e);
      }
    },
    perm('ai:chat', 'use'),
  );

  // 获取会话列表
  router.get(
    '/api/ai/conversations',
    routeDoc('获取会话列表', {
      query: {
        agentId: { type: 'string', description: '按 Agent 过滤' },
        limit: { type: 'int', description: '每页数量（默认 50，最大 100）' },
        before: {
          type: 'string',
          description: '游标分页：只返回 updated_at 早于该 ISO 时间的记录',
        },
      },
    }),
    async (ctx) => {
      const userId = (ctx.user as { id?: string })?.id ?? '';
      const tenantId = (ctx.user as { tenantId?: string })?.tenantId ?? '';
      const q = ctx.query as Record<string, unknown>;
      const conversations = await conversationService.list({
        userId,
        agentId: q.agentId as string | undefined,
        tenantId,
        limit: q.limit != null ? Number(q.limit) : undefined,
        before: q.before as string | undefined,
      });
      return success(conversations);
    },
    perm('ai:chat', 'use'),
  );

  // 回收站列表
  router.get(
    '/api/ai/conversations/trash',
    routeDoc('回收站列表', {
      responses: {
        200: {
          type: 'array',
          description: '回收站会话列表（标题 + 删除时间）',
          items: {
            type: 'object',
            properties: {
              sessionId: { type: 'string', description: '会话 ID' },
              title: { type: 'string', description: '会话标题' },
              deletedAt: { type: 'string', description: '删除时间（ISO）' },
            },
          },
        },
      },
    }),
    async (ctx) => {
      try {
        if (!memoryService) return fail('记忆服务未配置', 503, 503);
        const userId = (ctx.user as { id?: string })?.id ?? '';
        const tenantId = (ctx.user as { tenantId?: string })?.tenantId ?? '';
        const list = await memoryService.listTrashedSessions({ tenantId, userId });
        return success(list);
      } catch (e) {
        return handleError(e);
      }
    },
    perm('ai:chat', 'use'),
  );

  // 从回收站恢复（支持批量）
  router.post(
    '/api/ai/conversations/trash/restore',
    routeDoc('从回收站恢复会话', {
      body: {
        sessionIds: {
          type: 'array',
          items: { type: 'string' },
          required: true,
          description: '会话 ID 列表',
        },
      },
    }),
    async (ctx) => {
      try {
        if (!memoryService) return fail('记忆服务未配置', 503, 503);
        const userId = (ctx.user as { id?: string })?.id ?? '';
        const tenantId = (ctx.user as { tenantId?: string })?.tenantId ?? '';
        const body = await parseBody(ctx.request);
        const ids = body.sessionIds;
        if (!Array.isArray(ids) || ids.length === 0 || ids.length > 100) {
          return fail('sessionIds 必须是 1-100 个会话 ID', 400, 400);
        }
        for (const id of ids) {
          await memoryService.restoreSession(String(id), { tenantId, userId });
        }
        return success(null);
      } catch (e) {
        return handleError(e);
      }
    },
    perm('ai:chat', 'use'),
  );

  // 彻底删除回收站会话（支持批量；sessionIds 缺省或为空数组表示清空回收站）
  router.post(
    '/api/ai/conversations/trash/purge',
    routeDoc('彻底删除回收站会话', {
      body: {
        sessionIds: {
          type: 'array',
          items: { type: 'string' },
          description: '会话 ID 列表（缺省清空全部）',
        },
      },
    }),
    async (ctx) => {
      try {
        if (!memoryService) return fail('记忆服务未配置', 503, 503);
        const userId = (ctx.user as { id?: string })?.id ?? '';
        const tenantId = (ctx.user as { tenantId?: string })?.tenantId ?? '';
        const body = await parseBody(ctx.request);
        const ids = body.sessionIds;
        if (ids === undefined || (Array.isArray(ids) && ids.length === 0)) {
          await memoryService.purgeAllTrash({ tenantId, userId });
          return success(null);
        }
        if (!Array.isArray(ids) || ids.length > 100) {
          return fail('sessionIds 最多 100 个会话 ID', 400, 400);
        }
        for (const id of ids) {
          await memoryService.purgeSession(String(id), { tenantId, userId });
        }
        return success(null);
      } catch (e) {
        return handleError(e);
      }
    },
    perm('ai:chat', 'use'),
  );

  router.post(
    '/api/ai/conversations/:id/attachments',
    routeDoc('上传会话附件'),
    async (ctx) => {
      try {
        if (!memoryService) return fail('记忆服务未配置', 503, 503);
        const id = (ctx.params as Record<string, string>).id!;
        const userId = (ctx.user as { id?: string })?.id ?? '';
        const tenantId = (ctx.user as { tenantId?: string })?.tenantId ?? '';
        const form = await ctx.request.formData();
        const file = form.get('file');
        if (!(file instanceof File)) return fail('file 字段必填', 400, 400);
        const validation = attachmentValidator.validateFile(file);
        if (!validation.valid) return fail(validation.error ?? '附件不合法', 400, 400);
        const fileName = attachmentValidator.sanitizeFileName(file.name);
        if (!fileName) return fail('附件文件名不合法', 400, 400);
        const path = `attachments/${fileName}`;
        await memoryService.writeArtifact(
          id,
          { tenantId, userId },
          path,
          new Uint8Array(await file.arrayBuffer()),
        );
        return success({ path, name: file.name, size: file.size });
      } catch (e) {
        return handleError(e);
      }
    },
    perm('ai:chat', 'use'),
  );

  // 删除会话（移入回收站，可在回收站恢复或彻底删除）
  router.delete(
    '/api/ai/conversations/:id',
    routeDoc('删除会话（移入回收站）'),
    async (ctx) => {
      try {
        const id = (ctx.params as Record<string, string>).id!;
        const userId = (ctx.user as { id?: string })?.id ?? '';
        const tenantId = (ctx.user as { tenantId?: string })?.tenantId ?? '';
        await conversationService.delete(id, userId, tenantId);
        return success(null);
      } catch (e) {
        return handleError(e);
      }
    },
    perm('ai:chat', 'use'),
  );

  // 重命名会话（用户手动命名；命名后会话总结不再覆盖）
  router.patch(
    '/api/ai/conversations/:id',
    routeDoc('重命名会话', {
      body: {
        title: { type: 'string', required: true, description: '会话标题（1-60 字）' },
      },
    }),
    async (ctx) => {
      try {
        if (!memoryService) return fail('记忆服务未配置', 503, 503);
        const id = (ctx.params as Record<string, string>).id!;
        const userId = (ctx.user as { id?: string })?.id ?? '';
        const tenantId = (ctx.user as { tenantId?: string })?.tenantId ?? '';
        const body = await parseBody(ctx.request);
        if (typeof body.title !== 'string') return fail('title 必须是字符串', 400, 400);
        const title = body.title.trim();
        if (title.length === 0 || title.length > 60) {
          return fail('title 长度必须在 1-60 字之间', 400, 400);
        }
        await memoryService.renameSession(id, { tenantId, userId }, title);
        return success(null);
      } catch (e) {
        return handleError(e);
      }
    },
    perm('ai:chat', 'use'),
  );

  // 获取会话历史消息（切换会话时回显）
  router.get(
    '/api/ai/conversations/:id/messages',
    routeDoc('获取会话历史消息', {
      query: {
        limit: { type: 'int', description: '最大消息数（默认 50）' },
      },
    }),
    async (ctx) => {
      try {
        const id = (ctx.params as Record<string, string>).id!;
        const userId = (ctx.user as { id?: string })?.id ?? '';
        const tenantId = (ctx.user as { tenantId?: string })?.tenantId ?? '';
        // limit 上限保护：防止一次性拉取超大历史导致内存/IO 压力
        const rawLimit = Number((ctx.query as Record<string, unknown>)?.limit ?? 50);
        const limit = Number.isFinite(rawLimit)
          ? Math.min(Math.max(1, Math.floor(rawLimit)), 200)
          : 50;
        const messages = await conversationService.getMessages(id, userId, tenantId, limit);
        return success(messages);
      } catch (e) {
        return handleError(e);
      }
    },
    perm('ai:chat', 'use'),
  );

  router.get(
    '/api/ai/conversations/:id/artifacts',
    routeDoc('获取会话产物文件列表'),
    async (ctx) => {
      try {
        if (!memoryService) return fail('记忆服务未配置', 503, 503);
        const id = (ctx.params as Record<string, string>).id!;
        const userId = (ctx.user as { id?: string })?.id ?? '';
        const tenantId = (ctx.user as { tenantId?: string })?.tenantId ?? '';
        return success(await memoryService.listArtifacts(id, { tenantId, userId }));
      } catch (e) {
        return handleError(e);
      }
    },
    perm('ai:chat', 'use'),
  );

  // 会话产物预览：按扩展名返回 text / markdown（file2md 转换）/ image（data URL）/ binary
  router.get(
    '/api/ai/conversations/:id/artifacts/preview',
    routeDoc('预览会话产物文件', {
      query: {
        path: { type: 'string', required: true, description: '产物相对路径' },
      },
      responses: {
        200: {
          type: 'object',
          description: 'kind: text | markdown | image | binary；content 为文本或 data URL',
          properties: {
            kind: { type: 'string', description: '内容类型：text / markdown / image / binary' },
            name: { type: 'string', description: '文件名' },
            content: { type: 'string', description: '文本内容或图片 data URL' },
          },
        },
      },
    }),
    async (ctx) => {
      try {
        if (!memoryService) return fail('记忆服务未配置', 503, 503);
        const id = (ctx.params as Record<string, string>).id!;
        const userId = (ctx.user as { id?: string })?.id ?? '';
        const tenantId = (ctx.user as { tenantId?: string })?.tenantId ?? '';
        const path = (ctx.query as Record<string, unknown>).path;
        if (typeof path !== 'string' || !path) return fail('path 参数必填', 400, 400);

        const bytes = await memoryService.readArtifactBytes(id, { tenantId, userId }, path);
        if (!bytes) return fail('文件不存在或超出大小限制', 404, 404);
        const name = path.split('/').pop() ?? path;
        const ext = name.includes('.') ? (name.split('.').pop() ?? '').toLowerCase() : '';

        // 图片：base64 data URL
        const imageTypes: Record<string, string> = {
          png: 'image/png',
          jpg: 'image/jpeg',
          jpeg: 'image/jpeg',
          gif: 'image/gif',
          webp: 'image/webp',
          svg: 'image/svg+xml',
          ico: 'image/x-icon',
          bmp: 'image/bmp',
        };
        if (ext in imageTypes) {
          const b64 = Buffer.from(bytes).toString('base64');
          return success({ kind: 'image', name, content: `data:${imageTypes[ext]};base64,${b64}` });
        }

        // 纯文本类：直接 utf-8 输出；Markdown 单独标记以便前端渲染
        const markdownExts = new Set(['md', 'markdown']);
        const textExts = new Set([
          'txt',
          'log',
          'json',
          'jsonl',
          'js',
          'jsx',
          'ts',
          'tsx',
          'py',
          'java',
          'go',
          'rs',
          'c',
          'h',
          'cpp',
          'hpp',
          'css',
          'scss',
          'less',
          'html',
          'htm',
          'xml',
          'yml',
          'yaml',
          'toml',
          'ini',
          'env',
          'sh',
          'bash',
          'sql',
          'csv',
          'gitignore',
          'dockerfile',
          'lock',
        ]);
        if (markdownExts.has(ext)) {
          return success({
            kind: 'markdown',
            name,
            content: new TextDecoder('utf-8').decode(bytes),
          });
        }
        if (!ext || textExts.has(ext) || name.toLowerCase() === 'dockerfile') {
          return success({ kind: 'text', name, content: new TextDecoder('utf-8').decode(bytes) });
        }

        // Office / PDF / EPUB 等：file2md 转 Markdown 预览
        const convertibleExts = new Set([
          'docx',
          'pdf',
          'xlsx',
          'xls',
          'pptx',
          'ppt',
          'epub',
          'doc',
          'rtf',
          'odt',
          'ods',
          'odp',
        ]);
        if (convertibleExts.has(ext)) {
          try {
            const converter = createConverter({ maxFileSize: 10 * 1024 * 1024 });
            const result = await converter.convertFile(Buffer.from(bytes), name);
            const markdown = result.outputs.map((o) => o.content).join('\n\n');
            return success({ kind: 'markdown', name, content: markdown });
          } catch {
            return fail('文件转换失败，暂不支持预览该文件', 422, 422);
          }
        }

        return success({ kind: 'binary', name, content: '' });
      } catch (e) {
        return handleError(e);
      }
    },
    perm('ai:chat', 'use'),
  );

  router.get(
    '/api/ai/conversations/:id/memory',
    routeDoc('获取会话记忆'),
    async (ctx) => {
      try {
        if (!memoryService) return fail('记忆服务未配置', 503, 503);
        const id = (ctx.params as Record<string, string>).id!;
        const userId = (ctx.user as { id?: string })?.id ?? '';
        const tenantId = (ctx.user as { tenantId?: string })?.tenantId ?? '';
        const state = await memoryService.getSessionMemory(id, { tenantId, userId });
        return state ? success(state) : fail('会话不存在', 404, 404);
      } catch (e) {
        return handleError(e);
      }
    },
    perm('ai:chat', 'use'),
  );

  router.post(
    '/api/ai/conversations/:id/memory/consolidate',
    routeDoc('异步整理会话记忆'),
    async (ctx) => {
      try {
        if (!options?.scheduleMemoryConsolidation) return fail('Memory Agent 未配置', 503, 503);
        const id = (ctx.params as Record<string, string>).id!;
        const userId = (ctx.user as { id?: string })?.id ?? '';
        const tenantId = (ctx.user as { tenantId?: string })?.tenantId ?? '';
        if (!memoryService || !(await memoryService.getSession(id, { tenantId, userId })))
          return fail('会话不存在', 404, 404);
        await options.scheduleMemoryConsolidation({ sessionId: id, tenantId, userId });
        return success({ status: 'pending' });
      } catch (e) {
        return handleError(e);
      }
    },
    perm('ai:chat', 'use'),
  );

  router.get(
    '/api/ai/conversations/:id/artifact',
    routeDoc('预览会话产物文件', {
      query: { path: { type: 'string', required: true, description: '会话产物相对路径' } },
    }),
    async (ctx) => {
      try {
        if (!memoryService) return fail('记忆服务未配置', 503, 503);
        const id = (ctx.params as Record<string, string>).id!;
        const userId = (ctx.user as { id?: string })?.id ?? '';
        const tenantId = (ctx.user as { tenantId?: string })?.tenantId ?? '';
        const path = String((ctx.query as Record<string, unknown>).path ?? '');
        const artifact = await memoryService.readArtifact(id, { tenantId, userId }, path);
        return artifact ? success(artifact) : fail('文件不存在或路径不合法', 404, 404);
      } catch (e) {
        return handleError(e);
      }
    },
    perm('ai:chat', 'use'),
  );

  // 分叉会话：从历史消息开启新的独立对话分支
  router.post(
    '/api/ai/conversations/:id/fork',
    routeDoc('分叉会话', {
      body: {
        entryId: { type: 'string', description: '分叉入口消息 ID' },
        position: { type: 'string', enum: ['before', 'at'], description: '分叉位置' },
        scope: { type: 'string', enum: ['tree', 'branch'], description: '分叉范围' },
      },
      responses: { 200: { sessionId: { type: 'string', description: '新会话 ID' } } },
    }),
    async (ctx) => {
      try {
        if (!memoryService) throw new Error('Memory service is not configured');
        const id = (ctx.params as Record<string, string>).id!;
        const userId = (ctx.user as { id?: string })?.id ?? '';
        const tenantId = (ctx.user as { tenantId?: string })?.tenantId ?? '';
        const body = await parseBody(ctx.request);
        const { sessionId } = await memoryService.forkSession(
          id,
          { tenantId, userId },
          {
            sessionId: crypto.randomUUID(),
            options: {
              ...(body.entryId === undefined ? {} : { entryId: body.entryId as string }),
              ...(body.position === undefined
                ? {}
                : { position: body.position as 'before' | 'at' }),
              ...(body.scope === undefined ? {} : { scope: body.scope as 'tree' | 'branch' }),
            },
          },
        );
        return success({ sessionId });
      } catch (e) {
        return handleError(e);
      }
    },
    perm('ai:chat', 'use'),
  );

  // 发送消息（非流式）
  router.post(
    '/api/ai/chat',
    routeDoc('发送消息（非流式）', {
      body: {
        agentId: { type: 'string', required: true, description: 'Agent ID' },
        sessionId: { type: 'string', description: '会话 ID（缺省自动创建）' },
        message: { type: 'string', required: true, description: '用户消息' },
        model: { type: 'string', description: '用户选择的模型 ID（须在 Agent 白名单内）' },
        tools: { type: 'array', items: { type: 'string' }, description: '工具过滤' },
        skillIds: { type: 'array', items: { type: 'string' }, description: '技能过滤' },
        expertId: {
          type: 'string',
          description: '会话级专家（Role Override，本次对话覆盖 Agent 人设）',
        },
        mcpServerIds: { type: 'array', items: { type: 'string' }, description: 'MCP 过滤' },
        knowledgeBaseIds: { type: 'array', items: { type: 'string' }, description: '知识库过滤' },
        attachmentPaths: {
          type: 'array',
          items: { type: 'string' },
          description: '当前会话附件路径',
        },
        thinkingLevel: {
          type: 'string',
          enum: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'],
          description: '思考强度',
        },
        runMode: {
          type: 'string',
          enum: ['ask', 'auto', 'trust'],
          description:
            '审批策略：ask=需人工审批（默认）、auto=子智能体审批、trust=跳过审批（critical 工具仍人工审批）',
        },
        truncateUserMessages: {
          type: 'int',
          description: '编辑重发：仅保留前 N 轮用户消息及其回复，丢弃其后全部历史',
        },
      },
      responses: {
        200: {
          content: { type: 'string', description: '回复内容' },
          sessionId: { type: 'string', description: '会话 ID' },
        },
      },
    }),
    async (ctx) => {
      try {
        const body = await parseBody(ctx.request);
        const userId = (ctx.user as { id?: string })?.id ?? '';
        const tenantId = (ctx.user as { tenantId?: string })?.tenantId ?? '';

        // 输入校验：message 必填 + 长度上限（防超大输入拖垮 LLM 与内存）
        const rawMessage = body.message as string | undefined;
        if (!rawMessage || typeof rawMessage !== 'string') {
          return fail('message 字段必填', 400, 400);
        }
        if (rawMessage.length > 200_000) {
          return fail('message 长度超出上限（200000 字符）', 400, 400);
        }

        // 缺省会话时先创建会话，保证 runStream 能按 sessionId 持久化消息并返回真实会话 ID
        let returnedSessionId = body.sessionId as string | undefined;
        if (!returnedSessionId) {
          const conv = await conversationService.create({
            agentId: body.agentId as string,
            userId,
            tenantId,
          });
          returnedSessionId = conv.id;
        }
        const truncateError = await truncateHistoryForResend(
          returnedSessionId,
          tenantId,
          userId,
          body,
        );
        if (truncateError) return truncateError;
        const toolRegistry = await buildRequestToolRegistry(ctx, returnedSessionId);
        const runOptions = requestOptions(body);
        if (runOptions instanceof Response) return runOptions;
        const attachmentError = await validateAttachments(
          returnedSessionId,
          tenantId,
          userId,
          runOptions.attachmentPaths,
        );
        if (attachmentError) return attachmentError;

        const stream = agentLoop.runStream({
          agentId: body.agentId as string,
          userId,
          sessionId: returnedSessionId,
          message: rawMessage,
          tenantId,
          toolRegistry,
          // 能力过滤器
          tools: body.tools as string[] | undefined,
          skillIds: body.skillIds as string[] | undefined,
          expertId: body.expertId as string | undefined,
          mcpServerIds: body.mcpServerIds as string[] | undefined,
          knowledgeBaseIds: body.knowledgeBaseIds as string[] | undefined,
          model: body.model as string | undefined,
          ...runOptions,
        });

        // 收集流式结果
        let content = '';
        for await (const chunk of stream) {
          if (chunk.type === 'content') {
            content += chunk.delta ?? '';
          }
        }

        return success({ content, sessionId: returnedSessionId });
      } catch (e) {
        return handleError(e);
      }
    },
    chatLimiter,
    perm('ai:chat', 'use'),
  );

  // 发送消息（SSE 流式）
  router.post(
    '/api/ai/chat/stream',
    routeDoc('发送消息（SSE 流式）', {
      body: {
        agentId: { type: 'string', required: true, description: 'Agent ID' },
        sessionId: { type: 'string', description: '会话 ID（缺省自动创建）' },
        message: { type: 'string', required: true, description: '用户消息' },
        model: { type: 'string', description: '用户选择的模型 ID（须在 Agent 白名单内）' },
        tools: { type: 'array', items: { type: 'string' }, description: '工具过滤' },
        skillIds: { type: 'array', items: { type: 'string' }, description: '技能过滤' },
        expertId: {
          type: 'string',
          description: '会话级专家（Role Override，本次对话覆盖 Agent 人设）',
        },
        mcpServerIds: { type: 'array', items: { type: 'string' }, description: 'MCP 过滤' },
        knowledgeBaseIds: { type: 'array', items: { type: 'string' }, description: '知识库过滤' },
        attachmentPaths: {
          type: 'array',
          items: { type: 'string' },
          description: '当前会话附件路径',
        },
        thinkingLevel: {
          type: 'string',
          enum: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'],
          description: '思考强度',
        },
        runMode: {
          type: 'string',
          enum: ['ask', 'auto', 'trust'],
          description:
            '审批策略：ask=需人工审批（默认）、auto=子智能体审批、trust=跳过审批（critical 工具仍人工审批）',
        },
        truncateUserMessages: {
          type: 'int',
          description: '编辑重发：仅保留前 N 轮用户消息及其回复，丢弃其后全部历史',
        },
      },
      responses: {
        200: {
          contentType: 'text/event-stream',
          schema: { type: 'string' },
          description:
            'SSE 流（session / content / tool_call_start / tool_result / stage / sources / usage / error / done）',
        },
      },
    }),
    async (ctx) => {
      try {
        const body = await parseBody(ctx.request);
        const userId = (ctx.user as { id?: string })?.id ?? '';
        const tenantId = (ctx.user as { tenantId?: string })?.tenantId ?? '';

        // 输入校验：message 必填 + 长度上限（与 /api/ai/chat 保持一致）
        const rawMessage = body.message as string | undefined;
        if (!rawMessage || typeof rawMessage !== 'string') {
          return fail('message 字段必填', 400, 400);
        }
        if (rawMessage.length > 200_000) {
          return fail('message 长度超出上限（200000 字符）', 400, 400);
        }

        // 如果没有 sessionId，创建新会话
        let sessionId = body.sessionId as string | undefined;
        if (!sessionId) {
          const conv = await conversationService.create({
            agentId: body.agentId as string,
            userId,
            tenantId,
          });
          sessionId = conv.id;
        }
        const truncateError = await truncateHistoryForResend(sessionId, tenantId, userId, body);
        if (truncateError) return truncateError;
        const toolRegistry = await buildRequestToolRegistry(ctx, sessionId);
        const runOptions = requestOptions(body);
        if (runOptions instanceof Response) return runOptions;
        const attachmentError = await validateAttachments(
          sessionId,
          tenantId,
          userId,
          runOptions.attachmentPaths,
        );
        if (attachmentError) return attachmentError;

        // 同一会话已有进行中的运行：先中断旧的，避免两个 run 同时写一份会话历史
        const runHandle = await runRegistry.begin({
          sessionId,
          tenantId,
          userId,
          kind: 'web',
        });
        const runController = runHandle.controller;

        const stream = agentLoop.runStream({
          agentId: body.agentId as string,
          userId,
          sessionId,
          message: rawMessage,
          tenantId,
          // 运行级 signal（不是请求 signal）：断开不取消，只有显式停止才取消
          signal: runController.signal,
          toolRegistry,
          // 能力过滤器
          tools: body.tools as string[] | undefined,
          skillIds: body.skillIds as string[] | undefined,
          expertId: body.expertId as string | undefined,
          mcpServerIds: body.mcpServerIds as string[] | undefined,
          knowledgeBaseIds: body.knowledgeBaseIds as string[] | undefined,
          model: body.model as string | undefined,
          ...runOptions,
        });

        // 在流开头下发 session 事件，前端据此绑定会话 ID（新建会话时前端无 sessionId）
        const streamWithSession = (async function* () {
          // 聚合本轮最终回复：渠道自动推送要把「最后一次完整内容」交给摘要子智能体
          let finalContent = '';
          try {
            yield { type: 'session' as const, sessionId } as const;
            for await (const chunk of stream) {
              if (chunk.type === 'content' && typeof chunk.delta === 'string') {
                finalContent += chunk.delta;
              }
              yield chunk;
            }
            // 对话结束后：Agent 配置了会话总结模型时生成 ≤20 字标题（失败不影响对话）
            if (options?.generateSessionTitle) {
              try {
                const title = await options.generateSessionTitle({
                  sessionId,
                  agentId: body.agentId as string,
                  tenantId,
                  userId,
                });
                if (title) yield { type: 'title' as const, title } as const;
              } catch {
                // 标题生成失败静默忽略
              }
            }
            // 平台钩子（渠道自动推送）：此时 done 已下发，用户无感知；
            // 加超时上限，避免推送链路异常拖住连接释放
            if (options?.onRunFinished && finalContent) {
              try {
                await Promise.race([
                  options.onRunFinished({
                    sessionId,
                    agentId: body.agentId as string,
                    tenantId,
                    userId,
                    finalContent,
                  }),
                  new Promise<void>((resolve) => setTimeout(resolve, 8_000)),
                ]);
              } catch (err) {
                console.error('[ai] 会话结束钩子失败（不影响对话）:', err);
              }
            }
          } finally {
            // 运行真正结束（正常 / 停止 / 断开后后台跑完）才释放会话租约
            await runHandle.release();
          }
        })();

        return createSSEResponse(streamWithSession, {
          // 请求 signal 只用于"客户端断开后停止写流"，不取消运行
          signal: ctx.request.signal,
        });
      } catch (e) {
        return handleError(e);
      }
    },
    chatLimiter,
    perm('ai:chat', 'use'),
    // SSE 流可长连接：声明豁免全局 30s 请求超时（原为 app 层硬编码白名单）
    longRunning(),
  );

  return router;
}
