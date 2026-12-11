/**
 * 匿名入站路由
 *
 * 唯一凭证是平台签名（各 adapter 内验签），因此**不能**挂在全局 authMiddleware 下。
 * 防护：channelId 必须存在且启用（否则统一 404 不泄露存在性）、body 大小上限在
 * adapter 内校验、按真实客户端 IP + channelId 粗限流。
 *
 * 客户端 IP 取 `x-real-ip` 请求头：核心层 wrapHandler 用 server.requestIP() 的结果
 * **无条件覆写**该头（Bun 1.4.x 的 request.conn 不可用），客户端无法伪造；
 * x-forwarded-for 可被客户端任意伪造，故不读取。头缺失（如测试直连路由）时
 * 回退 'unknown'，退化为按渠道限流。
 */

import { createRouter } from '@ventostack/core';
import type { Router } from '@ventostack/core';
import type { InboundService } from '../services/inbound';
import { createInboundRateLimiter } from './inbound-rate-limit';
import { routeDoc } from './schema';

export function createInboundRoutes(deps: { inbound: InboundService }): Router {
  const router = createRouter();
  // 入站限流：单渠道单 IP 每分钟 120 次，GET（URL 验证）与 POST（消息推送）分桶
  const rateLimiter = createInboundRateLimiter();

  async function handler(ctx: {
    request: Request;
    params: Record<string, string>;
  }): Promise<Response> {
    const channelId = ctx.params.channelId ?? '';
    if (!channelId) return new Response('not found', { status: 404 });
    // 限流 key 用真实客户端 IP（x-real-ip，核心层无条件覆写、客户端不可伪造），
    // 不再依赖从不注入的 ctx.ip——那会使所有 IP 共用一个桶，限流失效。
    // key 含请求方法：GET（URL 验证）与 POST（消息推送）分桶，
    // URL 验证的高频重试不会挤占消息推送配额（各端点独立 120 次/分钟）
    const ip = ctx.request.headers.get('x-real-ip') ?? 'unknown';
    if (!rateLimiter.allow(`${channelId}:${ip}:${ctx.request.method}`)) {
      return new Response('too many requests', { status: 429 });
    }
    return deps.inbound.handleWebhook(channelId, ctx.request);
  }

  // GET 用于企微/飞书的 URL 验证，POST 用于消息推送
  // 响应体由各平台约定（明文 echostr / 平台 JSON），不纳入统一 JSON 契约
  router.get('/api/ai/channels/inbound/:channelId', routeDoc('渠道入站回调（URL 验证）'), handler);

  router.post(
    '/api/ai/channels/inbound/:channelId',
    routeDoc('渠道入站回调（消息推送，验签即认证）'),
    handler,
  );

  return router;
}
