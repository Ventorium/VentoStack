/**
 * 入站路由限流 IP keying 回归测试
 *
 * 背景：限流 key 曾取 `ctx.ip`，但核心从未注入该字段（恒为 undefined），
 * 导致所有客户端共用 `channelId:unknown` 一个桶——不同 IP 的配额互相挤占，
 * "按 IP 限流"名存实亡。
 *
 * 现在 key 为 `channelId:x-real-ip:method`：核心层 wrapHandler 用 server.requestIP()
 * 的结果**无条件覆写** x-real-ip 头（Bun 1.4.x 的 request.conn 不可用），客户端无法伪造；
 * x-forwarded-for 可被客户端任意伪造，故不读取。头缺失（如测试直连路由）时
 * IP 部分回退 'unknown'，退化为按渠道限流。方法并入 key 后 GET / POST 各自独立
 * 配额，防 URL 验证（GET 高频重试）挤占消息推送（POST）的配额。
 */

import { describe, expect, test } from 'bun:test';
import { createInboundRoutes } from '../routes/inbound';
import type { InboundService } from '../services/inbound';

const ROUTE_PATH = '/api/ai/channels/inbound/:channelId';

/** 直连路由 handler 的最小 ctx：request + params（限流 key 只依赖这两者与 method） */
function makeCtx(
  ip?: string,
  method: 'GET' | 'POST' = 'POST',
): { request: Request; params: Record<string, string> } {
  return {
    request: new Request('http://test/api/ai/channels/inbound/ch-1', {
      method,
      headers: ip ? { 'x-real-ip': ip } : {},
    }),
    params: { channelId: 'ch-1' },
  };
}

/** 假 InboundService：记录到达验签层前的调用，未知渠道返回 404（与真实行为一致） */
function makeInbound(existingChannels: string[] = ['ch-1']) {
  const calls: string[] = [];
  const inbound = {
    async handleWebhook(channelId: string): Promise<Response> {
      calls.push(channelId);
      return existingChannels.includes(channelId)
        ? new Response('ok', { status: 200 })
        : new Response('not found', { status: 404 });
    },
  } as unknown as InboundService;
  return { inbound, calls };
}

async function call(
  handler: (ctx: never) => Promise<Response>,
  ip?: string,
  method: 'GET' | 'POST' = 'POST',
): Promise<Response> {
  return handler(makeCtx(ip, method) as never);
}

describe('入站路由限流 IP keying', () => {
  test('不同 IP 各自独立配额：A 超限后 B 仍放行', async () => {
    const { inbound } = makeInbound();
    const router = createInboundRoutes({ inbound });
    const route = router.routes().find((r) => r.method === 'POST' && r.path === ROUTE_PATH)!;
    expect(route).toBeDefined();

    for (let i = 0; i < 120; i++) {
      expect((await call(route.handler, '203.0.113.1')).status).toBe(200);
    }
    // 第 121 次：A 的窗口内配额用尽
    expect((await call(route.handler, '203.0.113.1')).status).toBe(429);
    // 不同 IP 不共享桶（旧实现 ctx.ip 恒 undefined，这里会被 429）
    expect((await call(route.handler, '198.51.100.7')).status).toBe(200);
  });

  test('x-forwarded-for 可伪造不信任：换 XFF 不能绕开限额', async () => {
    const { inbound } = makeInbound();
    const router = createInboundRoutes({ inbound });
    const route = router.routes().find((r) => r.method === 'POST' && r.path === ROUTE_PATH)!;

    for (let i = 0; i < 120; i++) {
      expect((await call(route.handler, '203.0.113.1')).status).toBe(200);
    }
    // 客户端伪造任意 XFF 不能开新桶：key 只由服务端覆写的 x-real-ip 决定
    const forged = makeCtx('203.0.113.1');
    forged.request.headers.set('x-forwarded-for', '9.9.9.9');
    expect((await route.handler(forged as never)).status).toBe(429);
  });

  test('x-real-ip 缺失时退化为 unknown 桶（按渠道限流）', async () => {
    const { inbound } = makeInbound();
    const router = createInboundRoutes({ inbound });
    const route = router.routes().find((r) => r.method === 'POST' && r.path === ROUTE_PATH)!;

    for (let i = 0; i < 120; i++) {
      expect((await call(route.handler)).status).toBe(200);
    }
    expect((await call(route.handler)).status).toBe(429);
  });

  test('429 判定先于 404 存在性检查（不泄露渠道存在性）', async () => {
    const { inbound, calls } = makeInbound([]); // ch-1 不存在
    const router = createInboundRoutes({ inbound });
    const route = router.routes().find((r) => r.method === 'POST' && r.path === ROUTE_PATH)!;

    for (let i = 0; i < 120; i++) {
      expect((await call(route.handler, '192.0.2.9')).status).toBe(404);
    }
    // 超限后返回 429 而非 404，且验签层只被调用 120 次
    expect((await call(route.handler, '192.0.2.9')).status).toBe(429);
    expect(calls).toHaveLength(120);
  });

  test('GET（URL 验证）与 POST（消息推送）分桶：GET 打满不影响 POST', async () => {
    const { inbound } = makeInbound();
    const router = createInboundRoutes({ inbound });
    const getRoute = router.routes().find((r) => r.method === 'GET' && r.path === ROUTE_PATH)!;
    const postRoute = router.routes().find((r) => r.method === 'POST' && r.path === ROUTE_PATH)!;
    expect(getRoute).toBeDefined();
    expect(postRoute).toBeDefined();

    // 120 次 GET（URL 验证高频重试）用尽 GET 桶
    for (let i = 0; i < 120; i++) {
      expect((await call(getRoute.handler, '203.0.113.1', 'GET')).status).toBe(200);
    }
    expect((await call(getRoute.handler, '203.0.113.1', 'GET')).status).toBe(429);
    // 同 IP 的 POST（消息推送）独立分桶：旧共享桶实现下这里会是 429
    expect((await call(postRoute.handler, '203.0.113.1', 'POST')).status).toBe(200);
  });

  test('GET（URL 验证）与 POST（消息推送）分桶：POST 打满不影响 GET', async () => {
    const { inbound } = makeInbound();
    const router = createInboundRoutes({ inbound });
    const getRoute = router.routes().find((r) => r.method === 'GET' && r.path === ROUTE_PATH)!;
    const postRoute = router.routes().find((r) => r.method === 'POST' && r.path === ROUTE_PATH)!;

    // 120 次 POST（消息推送）用尽 POST 桶
    for (let i = 0; i < 120; i++) {
      expect((await call(postRoute.handler, '203.0.113.1', 'POST')).status).toBe(200);
    }
    expect((await call(postRoute.handler, '203.0.113.1', 'POST')).status).toBe(429);
    // 同 IP 的 GET（URL 验证）独立分桶：旧共享桶实现下这里会是 429
    expect((await call(getRoute.handler, '203.0.113.1', 'GET')).status).toBe(200);
  });
});
