/**
 * @ventostack/system - 客户端 IP 提取工具
 *
 * operation-log（审计日志）、auth（登录/刷新）、passkey（通行密钥登录）三处
 * 都从 core wrapHandler 注入的 x-real-ip 读取直接连接 IP。统一在此剥离
 * IPv4-mapped IPv6 前缀，保证同一客户端在三处得到同一 IP 字符串，
 * 审计日志、登录日志与限流桶不会把 `::ffff:1.2.3.4` 与 `1.2.3.4` 拆成两个。
 */

/** 去掉 IPv6 映射前缀，如 ::ffff:192.168.1.1 → 192.168.1.1 */
export function stripIPv6Mapping(ip: string): string {
  if (ip.startsWith('::ffff:')) return ip.slice(7);
  return ip;
}
