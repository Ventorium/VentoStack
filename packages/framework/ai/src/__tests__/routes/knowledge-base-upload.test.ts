/**
 * 知识库上传端点 HTTP 集成测试
 *
 * 回归锁定（2026-12 round-1 修复后的正确形态）：上传路由声明了 `longRunning()`
 * 豁免全局请求超时（文件转换可能走 OCR，单任务预算 5 分钟，远超全局 30s）。
 * 历史上中间件注册顺序写反过（longRunning 被 router 分发规则错当成链尾 handler
 * 而永不执行），导致慢上传被全局超时误杀成 408。
 *
 * 本测试走真实 HTTP 路径：createApp + 自定义全局 timeout(200ms) + 真实 listen
 * + 真实 multipart 请求：
 * 1. 慢上传（600ms > 200ms）仍 200 返回完整结果 —— 豁免生效；
 * 2. 对照组：未声明 longRunning 的慢路由在同条件下 408 —— 超时中间件确实在工作。
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { createApp, timeout } from '@ventostack/core';
import type { Middleware, VentoStackApp } from '@ventostack/core';
import type { KnowledgeBaseService } from '../../knowledge-base/types';
import { createKnowledgeBaseRoutes } from '../../routes/knowledge-base';

const SLOW_MS = 600;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let appToClose: VentoStackApp | null = null;
afterEach(async () => {
  if (appToClose) {
    await appToClose.close();
    appToClose = null;
  }
});

/** uploadFile 故意慢于全局超时，其余方法不会被本测试触达 */
function slowKbService() {
  const calls: unknown[][] = [];
  const kbService = {
    async uploadFile(
      ...args: unknown[]
    ): Promise<{ contentPath: string; sourcePath: string | null }> {
      calls.push(args);
      await sleep(SLOW_MS);
      return { contentPath: '/kb/note.txt.md', sourcePath: null };
    },
  } as unknown as KnowledgeBaseService;
  return { kbService, calls };
}

const passAuth: Middleware = async (_ctx, next) => next();
const passPerm = (_resource: string, _action: string): Middleware => passAuth;
const noopProvider = { getConfig: async (_key: string): Promise<string | null> => null };

describe('知识库上传端点（HTTP 集成）', () => {
  test('slow upload is exempt from the global request timeout (longRunning)', async () => {
    const { kbService, calls } = slowKbService();
    const app = createApp();
    app.use(timeout({ ms: 200 }));
    app.use(createKnowledgeBaseRoutes(kbService, passAuth, passPerm, noopProvider));
    const port = await app.listen(0);
    appToClose = app;

    const form = new FormData();
    form.set('file', new File([new Uint8Array(64)], 'note.txt', { type: 'text/plain' }));

    const t0 = Date.now();
    const res = await fetch(`http://localhost:${port}/api/ai/knowledge-bases/kb-1/upload`, {
      method: 'POST',
      body: form,
    });
    const elapsed = Date.now() - t0;

    expect(res.status).toBe(200);
    const body = (await res.json()) as { code: number; data: { contentPath: string } };
    expect(body.code).toBe(0);
    expect(body.data.contentPath).toContain('note.txt');
    // handler 完整跑满 600ms（远超 200ms 全局超时）仍正常返回 → 豁免生效
    expect(elapsed).toBeGreaterThanOrEqual(SLOW_MS - 50);
    expect(calls).toHaveLength(1);
    const [kbId, fileName] = calls[0] as [string, string];
    expect(kbId).toBe('kb-1');
    expect(fileName).toBe('note.txt');
  });

  test('control: a slow route without longRunning is cut off with 408', async () => {
    const app = createApp();
    app.use(timeout({ ms: 200 }));
    app.router.post('/slow', async (ctx) => {
      await sleep(SLOW_MS);
      return ctx.json({ ok: true });
    });
    const port = await app.listen(0);
    appToClose = app;

    const res = await fetch(`http://localhost:${port}/slow`, { method: 'POST' });
    expect(res.status).toBe(408);
  });
});
