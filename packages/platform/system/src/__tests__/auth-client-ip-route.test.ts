/**
 * @ventostack/system - auth 路由客户端 IP 提取回归测试
 *
 * 回归背景：(#9①) core wrapHandler 注入的 x-real-ip 在 auth 路由的
 * extractClientIP 中未剥离 IPv4-mapped 前缀（::ffff:10.0.0.1），导致
 * 登录/刷新日志记录的 IP 与审计日志（operation-log 已剥离）不一致，
 * 跨模块的 IP 聚合与限流对不上同一客户端。
 */

import { describe, expect, mock, test } from 'bun:test';
import type { Middleware } from '@ventostack/core';
import { createAuthRoutes } from '../routes/auth';
import type { AuthService } from '../services/auth';

const passThrough: Middleware = async (_ctx, next) => next();

describe('auth 路由客户端 IP 提取', () => {
  test('传给 service 的直接连接 IP 已剥离 IPv4-mapped 前缀', async () => {
    const captured: Array<{ ip: string; userAgent: string }> = [];
    const authService = {
      refreshToken: mock(async (_token: string, ctx: { ip: string; userAgent: string }) => {
        captured.push(ctx);
        return {
          accessToken: 'access-token',
          refreshToken: 'refresh-token',
          expiresIn: 3600,
          tokenType: 'Bearer',
        };
      }),
    } as unknown as AuthService;

    // 可信代理列表包含 10.0.0.1，但请求未携带 X-Forwarded-For，走直接连接 IP 分支
    const router = createAuthRoutes(authService, passThrough, () => passThrough, ['10.0.0.1']);
    const handler = router.compile()['/api/auth/refresh']?.POST;
    expect(handler).toBeDefined();

    const response = await handler!(
      new Request('http://localhost/api/auth/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-real-ip': '::ffff:10.0.0.1' },
        body: JSON.stringify({ refreshToken: 'valid-refresh-token' }),
      }),
    );

    expect(response.status).toBe(200);
    expect(captured).toHaveLength(1);
    // 修复前为 '::ffff:10.0.0.1'，与审计日志的 '10.0.0.1' 不一致
    expect(captured[0]?.ip).toBe('10.0.0.1');
  });
});
