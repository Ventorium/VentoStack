/**
 * 入站 webhook 限流（按 key 的滑动窗口计数）
 *
 * 入站路由是匿名端点（平台签名是唯一凭证，在各 adapter 内验签），限流放在验签**之前**：
 * 攻击者的无效签名同样消耗配额，抬高对同一个 channelId 探测与重放的代价。
 *
 * 状态是进程内 Map（重启即清零，与渠道缓存同生命周期）。key 集合受 maxKeys 硬上限
 * 约束：打满且无可过期 key 时，新 key 放行但不记录，保证内存有界。
 */

export interface InboundRateLimiterOptions {
  /** 每个 key 每窗口允许的最大请求数（默认 120） */
  maxPerWindow?: number;
  /** 窗口长度，毫秒（默认 60_000） */
  windowMs?: number;
  /** 最多跟踪的 key 数，内存硬上限（默认 10_000） */
  maxKeys?: number;
  /** 时钟来源，测试可注入（默认 Date.now） */
  now?: () => number;
}

export interface InboundRateLimiter {
  /** 放行返回 true；超出窗口配额返回 false */
  allow(key: string): boolean;
  /** 当前跟踪的 key 数（监控与测试用） */
  readonly size: number;
}

export function createInboundRateLimiter(
  options: InboundRateLimiterOptions = {},
): InboundRateLimiter {
  const maxPerWindow = options.maxPerWindow ?? 120;
  const windowMs = options.windowMs ?? 60_000;
  const maxKeys = options.maxKeys ?? 10_000;
  const now = options.now ?? Date.now;
  const hits = new Map<string, number[]>();

  function allow(key: string): boolean {
    const t = now();
    const list = (hits.get(key) ?? []).filter((ts) => ts > t - windowMs);

    if (list.length >= maxPerWindow) {
      hits.set(key, list);
      return false;
    }

    // 只对新 key 做容量检查；已有 key 原地更新，不扩大 key 集合
    if (!hits.has(key) && hits.size >= maxKeys) {
      for (const [k, v] of hits) {
        if (v.every((ts) => ts <= t - windowMs)) hits.delete(k);
      }
      if (hits.size >= maxKeys) return true; // 打满且无可过期：放行但不跟踪
    }

    list.push(t);
    hits.set(key, list);
    return true;
  }

  return {
    allow,
    get size() {
      return hits.size;
    },
  };
}
