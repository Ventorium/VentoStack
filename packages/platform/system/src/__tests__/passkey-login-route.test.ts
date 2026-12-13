/**
 * @ventostack/system - Passkey 登录限流客户端 IP 回归测试
 *
 * 回归背景：
 * 1. (#9①) 路由从 core wrapHandler 注入的 x-real-ip 读取直接连接 IP 时未剥离
 *    IPv4-mapped 前缀（::ffff:1.2.3.4），同一客户端按是否带前缀被拆进两个限流桶，
 *    限流阈值实际翻倍；
 * 2. (#9②) X-Forwarded-For 首段为空串（如 ",1.2.3.4"）时原样返回空 IP，
 *    限流 key 退化为 passkey_ip:（空 IP），不同代理后的客户端共享一个桶。
 */

import { describe, expect, mock, test } from 'bun:test';
import type { Middleware } from '@ventostack/core';
import { createPasskeyRoutes } from '../routes/passkey';
import type { AuthService } from '../services/auth';
import type { PasskeyService } from '../services/passkey';
import { createMockConfigService, createTestCache } from './helpers';

const passThrough: Middleware = async (_ctx, next) => next();

/** 与 passkey.ts MAX_IP_REQUESTS_PER_MINUTE 保持一致：每分钟每 IP 20 次 */
const MAX_IP_REQUESTS_PER_MINUTE = 20;

function setup(trustedProxies: string[] = []) {
  const passkeyService = {
    beginAuthentication: mock(async (_username: string) => ({
      challengeId: 'challenge-1',
      challenge: 'challenge-data',
    })),
  } as unknown as PasskeyService;
  const authService = {} as unknown as AuthService;
  const cache = createTestCache();
  const configService = createMockConfigService();
  const router = createPasskeyRoutes(
    passkeyService,
    authService,
    passThrough,
    cache,
    configService,
    trustedProxies,
  );
  return { router, compiled: router.compile() };
}

function beginRequest(headers: Record<string, string>) {
  return new Request('http://localhost/api/auth/passkey/login-begin', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ username: 'admin' }),
  });
}

describe('POST /api/auth/passkey/login-begin IP 限流', () => {
  test('剥离直接连接 IP 的 IPv4-mapped 前缀，同一客户端共享限流桶', async () => {
    const s = setup();
    const handler = s.compiled['/api/auth/passkey/login-begin']?.POST;
    expect(handler).toBeDefined();

    // 前 20 次使用 IPv4-mapped 形式
    for (let i = 0; i < MAX_IP_REQUESTS_PER_MINUTE; i++) {
      const response = await handler!(beginRequest({ 'x-real-ip': '::ffff:1.2.3.4' }));
      expect(response.status).toBe(200);
    }
    // 第 21 次为同一客户端的纯 IPv4 形式：修复前两种形式命中不同桶（第 21 次放行），
    // 修复后统一映射到 passkey_ip:1.2.3.4，必须限流。
    // 既有契约：fail(msg, 429) 仅设业务 code=429，HTTP 状态沿用默认 400（与 auth 登录限流一致）
    const response = await handler!(beginRequest({ 'x-real-ip': '1.2.3.4' }));
    expect(response.status).toBe(400);
    expect((await response.json()).code).toBe(429);

    // 其他 IP 不受该桶影响
    const other = await handler!(beginRequest({ 'x-real-ip': '1.2.3.5' }));
    expect(other.status).toBe(200);
  });

  test('X-Forwarded-For 首段为空时回退直接连接 IP，防止限流桶退化', async () => {
    const s = setup(['10.0.0.1']);
    const handler = s.compiled['/api/auth/passkey/login-begin']?.POST;
    expect(handler).toBeDefined();

    // XFF 首段为空串（",1.2.3.4"）：修复前限流 key 退化为 passkey_ip:（空 IP）
    for (let i = 0; i < MAX_IP_REQUESTS_PER_MINUTE; i++) {
      const response = await handler!(
        beginRequest({ 'x-real-ip': '10.0.0.1', 'x-forwarded-for': ',1.2.3.4' }),
      );
      expect(response.status).toBe(200);
    }
    // 修复后空段回退直接连接 IP 10.0.0.1，与上方 20 次共享同一桶 → 限流（code=429，HTTP 状态 400，见上）
    const response = await handler!(beginRequest({ 'x-real-ip': '10.0.0.1' }));
    expect(response.status).toBe(400);
    expect((await response.json()).code).toBe(429);
  });
});
