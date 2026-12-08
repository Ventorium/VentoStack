/**
 * 入站限流器（inbound-rate-limit）单元测试
 *
 * 锁定三条核心语义：
 * 1. 滑动窗口配额：窗口内超限拒绝，窗口滑过后恢复；
 * 2. key 隔离：不同 channel+IP 组合互不影响；
 * 3. maxKeys 内存硬上限：打满且无可过期 key 时新 key 放行但不跟踪，过期清理后可重新跟踪。
 */

import { describe, expect, test } from 'bun:test';
import { createInboundRateLimiter } from '../routes/inbound-rate-limit';

const WINDOW = 60_000;

function makeLimiter(options: { maxPerWindow?: number; maxKeys?: number } = {}) {
  let t = 0;
  const limiter = createInboundRateLimiter({
    maxPerWindow: options.maxPerWindow ?? 120,
    windowMs: WINDOW,
    maxKeys: options.maxKeys ?? 10_000,
    now: () => t,
  });
  const advance = (ms: number): void => {
    t += ms;
  };
  return { limiter, advance };
}

describe('createInboundRateLimiter', () => {
  test('窗口内超出配额后拒绝，窗口滑过后恢复', () => {
    const { limiter, advance } = makeLimiter({ maxPerWindow: 3 });

    expect(limiter.allow('ch-a:1.2.3.4')).toBe(true);
    expect(limiter.allow('ch-a:1.2.3.4')).toBe(true);
    expect(limiter.allow('ch-a:1.2.3.4')).toBe(true);
    // 第 4 次：窗口内已达 3 次
    expect(limiter.allow('ch-a:1.2.3.4')).toBe(false);

    // 窗口滑过，历史全部过期
    advance(WINDOW + 1);
    expect(limiter.allow('ch-a:1.2.3.4')).toBe(true);
  });

  test('不同 key 互不影响', () => {
    const { limiter } = makeLimiter({ maxPerWindow: 2 });

    expect(limiter.allow('ch-a:1.1.1.1')).toBe(true);
    expect(limiter.allow('ch-a:1.1.1.1')).toBe(true);
    expect(limiter.allow('ch-a:1.1.1.1')).toBe(false);

    expect(limiter.allow('ch-b:1.1.1.1')).toBe(true);
    expect(limiter.allow('ch-a:2.2.2.2')).toBe(true);
  });

  test('maxKeys 硬上限：打满后新 key 放行但不跟踪，过期清理后可重新跟踪', () => {
    const { limiter, advance } = makeLimiter({ maxPerWindow: 100, maxKeys: 10 });

    for (let i = 0; i < 10; i++) {
      expect(limiter.allow(`ch-${i}:${i}.0.0.1`)).toBe(true);
    }
    expect(limiter.size).toBe(10);

    // 全部 key 都在窗口内、无可过期：新 key 放行但不跟踪
    expect(limiter.allow('ch-new:9.9.9.9')).toBe(true);
    expect(limiter.size).toBe(10);

    // 窗口滑过，旧 key 全部过期并被清理，新 key 重新可被跟踪
    advance(WINDOW + 1);
    expect(limiter.allow('ch-new:9.9.9.9')).toBe(true);
    expect(limiter.size).toBe(1);
  });
});
