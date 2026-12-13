/**
 * @ventostack/system - 认证路由
 *
 * 公开端点（login/register/forgot-password/reset-password-by-token）直接在 router 上注册。
 * 需认证端点（logout/reset-password/MFA）在子 router 上通过 use(authMiddleware) 保护。
 */

import {
  VentoStackError,
  createRouter,
  fail,
  parseBody,
  safeErrorMessage,
  success,
} from '@ventostack/core';
import type { Middleware, Router } from '@ventostack/core';
import type { AuthService } from '../services/auth';
import { stripIPv6Mapping } from '../utils/client-ip';

/**
 * 从请求中提取客户端 IP（安全版本）
 * 直接连接 IP 取 core wrapHandler 注入的 x-real-ip（服务端 requestIP 覆写，
 * 客户端无法伪造；requestIP 不可解析时该头被删除 → 'unknown'）。
 * 仅当对端 IP 在可信代理列表中时，才读取 X-Forwarded-For 代理头；无 XFF 时回退直接连接 IP。
 */
function extractClientIP(request: Request, trustedProxies: string[] = []): string {
  // 剥离 IPv4-mapped 前缀（::ffff:1.2.3.4 → 1.2.3.4），与 operation-log 审计日志保持一致
  const directIP = stripIPv6Mapping(request.headers.get('x-real-ip') ?? 'unknown');

  // 没有可信代理配置，返回直接连接 IP
  if (trustedProxies.length === 0) {
    return directIP;
  }

  // 直接连接 IP 不在可信代理列表中，返回直接连接 IP（防止伪造）
  if (!trustedProxies.includes(directIP)) {
    return directIP;
  }

  // 来自可信代理，读取代理头获取真实客户端 IP
  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return first;
  }
  return directIP;
}

const tokenPairSchema = {
  accessToken: { type: 'string' as const, description: '访问令牌' },
  refreshToken: { type: 'string' as const, description: '刷新令牌' },
  expiresIn: { type: 'int' as const, description: '过期时间（秒）' },
  tokenType: { type: 'string' as const, description: '令牌类型' },
};

interface TokenCookiePair {
  accessToken: string;
  refreshToken?: string;
  expiresIn?: number;
  refreshExpiresIn?: number;
}

function parseCookieHeader(cookieHeader: string | null): Record<string, string> {
  if (!cookieHeader) return {};
  const cookies: Record<string, string> = {};
  for (const part of cookieHeader.split(';')) {
    const [rawName, ...rawValue] = part.trim().split('=');
    if (!rawName || rawValue.length === 0) continue;
    cookies[rawName] = decodeURIComponent(rawValue.join('='));
  }
  return cookies;
}

function getCookie(request: Request, name: string): string | undefined {
  return parseCookieHeader(request.headers.get('Cookie'))[name];
}

function cookieSecureAttribute(secureCookies: boolean): string {
  return secureCookies ? '; Secure' : '';
}

function appendCookie(
  response: Response,
  request: Request,
  name: string,
  value: string,
  maxAge: number,
  secureCookies: boolean,
): Response {
  response.headers.append(
    'Set-Cookie',
    `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${cookieSecureAttribute(secureCookies)}`,
  );
  return response;
}

function appendClearedCookie(
  response: Response,
  request: Request,
  name: string,
  secureCookies: boolean,
): Response {
  response.headers.append(
    'Set-Cookie',
    `${name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict${cookieSecureAttribute(secureCookies)}`,
  );
  return response;
}

function withTokenCookies(
  response: Response,
  request: Request,
  pair: TokenCookiePair,
  secureCookies: boolean,
): Response {
  if (pair.accessToken) {
    appendCookie(
      response,
      request,
      'vs_access_token',
      pair.accessToken,
      pair.expiresIn ?? 900,
      secureCookies,
    );
  }
  if (pair.refreshToken) {
    appendCookie(
      response,
      request,
      'vs_refresh_token',
      pair.refreshToken,
      pair.refreshExpiresIn ?? 604800,
      secureCookies,
    );
  }
  return response;
}

function clearTokenCookies(response: Response, request: Request, secureCookies: boolean): Response {
  appendClearedCookie(response, request, 'vs_access_token', secureCookies);
  appendClearedCookie(response, request, 'vs_refresh_token', secureCookies);
  return response;
}

/** 提取业务错误携带的 HTTP 状态码（如 parseBody 抛出的 413），异常未携带时回退默认值 */
function errorStatus(e: unknown, fallback: number): number {
  if (e instanceof VentoStackError && e.code >= 400 && e.code < 600) return e.code;
  return fallback;
}

export function createAuthRoutes(
  authService: AuthService,
  authMiddleware: Middleware,
  perm: (resource: string, action: string) => Middleware,
  trustedProxies: string[] = [],
  secureCookies = false,
): Router {
  const router = createRouter();

  // ---- 公开端点 ----
  router.post(
    '/api/auth/login',
    {
      body: {
        username: { type: 'string' as const, required: true, description: '用户名' },
        password: { type: 'string' as const, required: true, description: '密码' },
        remember: { type: 'boolean' as const, description: '记住登录' },
        deviceType: { type: 'string' as const, description: '设备类型' },
      },
      responses: {
        200: {
          accessToken: { type: 'string' as const, description: '访问令牌' },
          refreshToken: { type: 'string' as const, description: '刷新令牌' },
          expiresIn: { type: 'int' as const, description: '过期时间（秒）' },
          tokenType: { type: 'string' as const, description: '令牌类型' },
        },
        401: {
          contentType: 'application/json',
          description:
            '登录失败；账号锁定（account_locked）时 data.retryAfterMinutes 为剩余分钟数，阈值由 sys_login_max_attempts 控制',
          schema: {
            code: { type: 'number' as const, description: '业务错误码' },
            message: { type: 'string' as const, description: '错误消息' },
          },
        },
      },
      openapi: {
        summary: '用户登录',
        description:
          '连续失败达到 sys_login_max_attempts 后锁定账号，锁定期间返回 account_locked 与 retryAfterMinutes。',
        tags: ['auth'],
        operationId: 'login',
      },
    },
    async (ctx) => {
      try {
        const body = await parseBody(ctx.request);
        const loginParams: Parameters<AuthService['login']>[0] = {
          username: body.username as string,
          password: body.password as string,
          ip: extractClientIP(ctx.request, trustedProxies),
          userAgent: ctx.request.headers.get('user-agent') ?? 'unknown',
        };
        if (typeof body.deviceType === 'string') loginParams.deviceType = body.deviceType;
        const result = await authService.login(loginParams);
        return withTokenCookies(success(result), ctx.request, result, secureCookies);
      } catch (e: unknown) {
        const err = e as Error & {
          code?: string;
          data?: { tempToken?: string; retryAfterMinutes?: number };
        };
        if (err.code === 'account_locked') {
          const minutes = err.data?.retryAfterMinutes ?? 1;
          return fail(`账号登录失败已锁定，请等待 ${minutes} 分钟后重试`, 401, 401, {
            code: 'account_locked',
            retryAfterMinutes: minutes,
          });
        }
        if (err.code === 'password_expired' && err.data?.tempToken) {
          return fail('密码已过期', 403, 403, {
            code: 'password_expired',
            tempToken: err.data.tempToken,
          });
        }
        const msg = safeErrorMessage(e, '登录失败');
        const loginStatus = errorStatus(e, 401);
        return fail(msg, loginStatus, loginStatus);
      }
    },
  );

  router.post(
    '/api/auth/register',
    {
      body: {
        username: {
          type: 'string' as const,
          required: true,
          min: 3,
          max: 50,
          description: '用户名',
        },
        password: { type: 'string' as const, required: true, min: 6, description: '密码' },
        email: { type: 'string' as const, format: 'email', description: '邮箱' },
        phone: { type: 'string' as const, format: 'phone', description: '手机号' },
      },
      responses: {
        200: { userId: { type: 'uuid' as const, description: '新注册用户 ID' } },
      },
      openapi: {
        summary: '用户注册',
        description: '仅当系统参数 sys_register_enabled 开启时可用',
        tags: ['auth'],
        operationId: 'register',
      },
    },
    async (ctx) => {
      try {
        const body = await parseBody(ctx.request);
        const registerParams: Parameters<AuthService['register']>[0] = {
          username: body.username as string,
          password: body.password as string,
        };
        if (typeof body.email === 'string') registerParams.email = body.email;
        if (typeof body.phone === 'string') registerParams.phone = body.phone;
        const result = await authService.register(registerParams);
        return success(result);
      } catch (e) {
        // 注册开关关闭时返回 403，并附带明确错误码便于前端识别
        const err = e as Error & { code?: string };
        if (err.code === 'register_disabled') {
          return fail('注册已关闭', 403, 403, { code: 'register_disabled' });
        }
        const msg = safeErrorMessage(e, '注册失败');
        const regStatus = errorStatus(e, 400);
        return fail(msg, regStatus, regStatus);
      }
    },
  );

  router.post(
    '/api/auth/forgot-password',
    {
      body: {
        email: {
          type: 'string' as const,
          required: true,
          format: 'email',
          description: '注册邮箱',
        },
      },
      responses: {
        200: {
          message: {
            type: 'string' as const,
            description: '固定提示（不区分邮箱是否存在，防枚举）',
          },
        },
      },
      openapi: { summary: '忘记密码', tags: ['auth'], operationId: 'forgotPassword' },
    },
    async (ctx) => {
      try {
        const body = await parseBody(ctx.request);
        const email = body.email as string;
        if (!email) return fail('请输入邮箱', 400);
        // 重置令牌仅经事件通道投递给通知层（邮件），禁止进入 HTTP 响应
        await authService.forgotPassword(email);
        return success({ message: '如果该邮箱已注册，密码重置链接将发送至邮箱' });
      } catch (e) {
        const msg = safeErrorMessage(e, '找回密码失败');
        const forgotStatus = errorStatus(e, 400);
        return fail(msg, forgotStatus, forgotStatus);
      }
    },
  );

  router.post(
    '/api/auth/reset-password-by-token',
    {
      body: {
        token: { type: 'string' as const, required: true, description: '重置令牌' },
        newPassword: { type: 'string' as const, required: true, min: 6, description: '新密码' },
      },
      openapi: { summary: '通过令牌重置密码', tags: ['auth'], operationId: 'resetPasswordByToken' },
    },
    async (ctx) => {
      try {
        const body = await parseBody(ctx.request);
        await authService.resetPasswordByToken(body.token as string, body.newPassword as string);
        return success(null);
      } catch (e) {
        const msg = safeErrorMessage(e, '重置失败');
        const status = errorStatus(e, 400);
        return fail(msg, status, status);
      }
    },
  );

  router.post(
    '/api/auth/refresh',
    {
      body: {
        refreshToken: {
          type: 'string' as const,
          description: '刷新令牌；浏览器端可省略并使用 HttpOnly Cookie',
        },
      },
      responses: { 200: tokenPairSchema },
      openapi: { summary: '刷新令牌', tags: ['auth'], operationId: 'refreshToken' },
    },
    async (ctx) => {
      try {
        const body = await parseBody(ctx.request);
        const refreshToken =
          (body.refreshToken as string | undefined) ?? getCookie(ctx.request, 'vs_refresh_token');
        const result = await authService.refreshToken(refreshToken ?? '', {
          ip: extractClientIP(ctx.request, trustedProxies),
          userAgent: ctx.request.headers.get('user-agent') ?? 'unknown',
        });
        return withTokenCookies(success(result), ctx.request, result, secureCookies);
      } catch (e) {
        const msg = safeErrorMessage(e, '刷新令牌失败');
        return fail(msg, 401, 401);
      }
    },
  );

  router.post(
    '/api/auth/mfa/login',
    {
      body: {
        mfaToken: { type: 'string' as const, required: true, description: 'MFA 临时令牌' },
        code: { type: 'string' as const, required: true, description: 'TOTP 验证码' },
        deviceType: { type: 'string' as const, description: '设备类型' },
      },
      responses: { 200: tokenPairSchema },
      openapi: { summary: 'MFA 登录验证', tags: ['auth'], operationId: 'mfaLogin' },
    },
    async (ctx) => {
      try {
        const body = await parseBody(ctx.request);
        const deviceType = typeof body.deviceType === 'string' ? body.deviceType : undefined;
        const result = deviceType
          ? await authService.completeMFALogin(
              body.mfaToken as string,
              body.code as string,
              extractClientIP(ctx.request, trustedProxies),
              ctx.request.headers.get('user-agent') ?? 'unknown',
              deviceType,
            )
          : await authService.completeMFALogin(
              body.mfaToken as string,
              body.code as string,
              extractClientIP(ctx.request, trustedProxies),
              ctx.request.headers.get('user-agent') ?? 'unknown',
            );
        return withTokenCookies(success(result), ctx.request, result, secureCookies);
      } catch (e) {
        const msg = safeErrorMessage(e, 'MFA 验证失败');
        const status = errorStatus(e, 401);
        return fail(msg, status, status);
      }
    },
  );

  // ---- 需认证端点 ----
  const protectedRouter = createRouter();
  protectedRouter.use(authMiddleware);

  protectedRouter.post(
    '/api/auth/logout',
    {
      body: {
        refreshToken: { type: 'string' as const, description: '刷新令牌' },
        sessionId: { type: 'string' as const, description: '会话 ID' },
      },
      openapi: { summary: '退出登录', tags: ['auth'], operationId: 'logout' },
    },
    async (ctx) => {
      const user = ctx.user as { id: string } | undefined;
      if (user) {
        try {
          const body = await parseBody(ctx.request);
          await authService.logout(
            user.id,
            (body.sessionId as string) || '',
            (body.refreshToken as string) || undefined,
          );
        } catch {
          // 即使 refreshToken 解析失败也要执行基本登出
          await authService.logout(user.id, '');
        }
      }
      return clearTokenCookies(success(null), ctx.request, secureCookies);
    },
  );

  // 管理员重置密码（需认证 + 权限校验）
  protectedRouter.post(
    '/api/auth/reset-password',
    {
      body: {
        userId: { type: 'uuid' as const, required: true, description: '用户 ID' },
        newPassword: { type: 'string' as const, required: true, min: 6, description: '新密码' },
      },
      openapi: { summary: '重置密码（管理员）', tags: ['auth'], operationId: 'resetPassword' },
    },
    async (ctx) => {
      try {
        const body = await parseBody(ctx.request);
        await authService.resetPassword(body.userId as string, body.newPassword as string);
        return success(null);
      } catch (e) {
        const msg = safeErrorMessage(e, '重置失败');
        return fail(msg, 400);
      }
    },
    perm('system:user', 'resetPwd'),
  );

  // MFA
  protectedRouter.post(
    '/api/auth/mfa/enable',
    {
      responses: {
        200: {
          secret: { type: 'string' as const, description: 'TOTP 密钥' },
          qrCodeUri: { type: 'string' as const, description: '二维码数据 URL' },
          recoveryCodes: { type: 'array' as const, description: '备用恢复码' },
        },
      },
      openapi: { summary: '启用 MFA', tags: ['auth'], operationId: 'enableMFA' },
    },
    async (ctx) => {
      const user = ctx.user as { id: string };
      const result = await authService.enableMFA(user.id);
      return success(result);
    },
  );

  protectedRouter.post(
    '/api/auth/mfa/verify',
    {
      body: {
        code: { type: 'string' as const, required: true, description: 'TOTP 验证码' },
      },
      responses: { 200: { valid: { type: 'boolean' as const, description: '验证结果' } } },
      openapi: { summary: '验证 MFA 码', tags: ['auth'], operationId: 'verifyMFA' },
    },
    async (ctx) => {
      const user = ctx.user as { id: string };
      const body = await parseBody(ctx.request);
      const valid = await authService.verifyMFA(user.id, body.code as string);
      return success({ valid });
    },
  );

  protectedRouter.post(
    '/api/auth/mfa/disable',
    {
      body: {
        code: { type: 'string' as const, required: true, description: 'TOTP 验证码' },
      },
      openapi: { summary: '禁用 MFA', tags: ['auth'], operationId: 'disableMFA' },
    },
    async (ctx) => {
      const user = ctx.user as { id: string };
      const body = await parseBody(ctx.request);
      await authService.disableMFA(user.id, body.code as string);
      return success(null);
    },
  );

  router.merge(protectedRouter);

  return router;
}
