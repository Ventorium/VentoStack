/**
 * @ventostack/system - 模块聚合
 * 一键创建系统管理模块，注册所有 Service、路由和中间件
 */

import type {
  AuthSessionManager,
  AuthUser,
  JWTManager,
  MultiDeviceManager,
  PasswordHasher,
  RBAC,
  SessionManager,
  TOTPManager,
  TokenRefreshManager,
} from '@ventostack/auth';
import type { Cache } from '@ventostack/cache';
import { createRouter } from '@ventostack/core';
import type { Middleware, Router } from '@ventostack/core';
import type { Database } from '@ventostack/database';
import type { EventBus } from '@ventostack/events';
import type { AuditStore } from '@ventostack/observability';
import { createCacheKeyNamespace } from './services/cache-key';
import type { CacheKeyNamespace } from './services/cache-key';

import { LoginLogModel, OperationLogModel } from './models/log';
import { RoleModel, UserRoleModel } from './models/role';
import { UserModel } from './models/user';
import { createAuthService } from './services/auth';
import { MASKED_CONFIG_VALUE, createConfigService, isSensitiveConfigKey } from './services/config';
import type { CreateConfigParams } from './services/config';
import { createDataScopeResolver } from './services/data-scope';
import { createDeptService } from './services/dept';
import type { CreateDeptParams, UpdateDeptParams } from './services/dept';
import { createDictService } from './services/dict';
import type { CreateDictTypeParams } from './services/dict';
import { createIdentityGovernanceService } from './services/identity-governance';
import { createMenuService } from './services/menu';
import type { CreateMenuParams } from './services/menu';
import { createMenuTreeBuilder } from './services/menu-tree-builder';
import { createNoticeService } from './services/notice';
import type { CreateNoticeParams, UpdateNoticeParams } from './services/notice';
import { createPasskeyService } from './services/passkey';
import { createPermissionLoader } from './services/permission-loader';
import { createPostService } from './services/post';
import type { CreatePostParams, UpdatePostParams } from './services/post';
import { createRoleService } from './services/role';
import type { CreateRoleParams } from './services/role';
import { createTagService } from './services/tag';
import type { CreateTagParams, UpdateTagParams } from './services/tag';
import { createUserService } from './services/user';
import type { UpdateUserParams } from './services/user';

import { createAuthMiddleware, createPermMiddleware } from '@ventostack/auth';
import { fail, pageOf, paginated, parseBody, safeErrorMessage, success } from '@ventostack/core';
import { createLiveSystemAuthMiddleware } from './middlewares/live-auth';
import {
  type OperationLogEntry,
  createOperationLogMiddleware,
  resolveOperationAction,
} from './middlewares/operation-log';
import { createAuthRoutes } from './routes/auth';
import { createCrudRoutes } from './routes/crud';
import { createDictDataAccessMiddleware } from './routes/dict-access';
import { createPasskeyRoutes } from './routes/passkey';
import { createUserRoutes } from './routes/user';
import { validatePassword } from './services/password-policy';

export interface SystemModule {
  services: {
    auth: ReturnType<typeof createAuthService>;
    user: ReturnType<typeof createUserService>;
    role: ReturnType<typeof createRoleService>;
    menu: ReturnType<typeof createMenuService>;
    dept: ReturnType<typeof createDeptService>;
    post: ReturnType<typeof createPostService>;
    dict: ReturnType<typeof createDictService>;
    config: ReturnType<typeof createConfigService>;
    notice: ReturnType<typeof createNoticeService>;
    permissionLoader: ReturnType<typeof createPermissionLoader>;
    menuTreeBuilder: ReturnType<typeof createMenuTreeBuilder>;
    passkey: ReturnType<typeof createPasskeyService>;
    tag: ReturnType<typeof createTagService>;
    governance: ReturnType<typeof createIdentityGovernanceService>;
  };
  /** 供其他平台控制面复用的数据库实时认证中间件。 */
  liveAuthMiddleware: Middleware;
  /** 聚合到平台根路由的全局操作日志中间件。 */
  operationLogMiddleware: Middleware;
  router: Router;
  init(): Promise<void>;
}

export interface FileUploader {
  upload(
    filename: string,
    data: Buffer,
    contentType: string,
    bucket: string,
    uploaderId: string,
  ): Promise<string>;
}

export interface SystemModuleDeps {
  db: Database;
  cache: Cache;
  jwt: JWTManager;
  jwtSecret: string;
  passwordHasher: PasswordHasher;
  totp: TOTPManager;
  rbac: RBAC;
  sessionManager: SessionManager;
  deviceManager: MultiDeviceManager;
  tokenRefresh: TokenRefreshManager;
  authSessionManager: AuthSessionManager;
  auditLog: AuditStore;
  eventBus: EventBus;
  rpID?: string;
  rpName?: string;
  rpOrigins?: string[];
  fileUploader?: FileUploader;
  /** 可信代理 IP/CIDR 列表，用于安全提取客户端真实 IP */
  trustedProxies?: string[];
  /** 当前部署的可信租户 ID，不得从请求参数获取 */
  tenantId: string;
  /** 认证 Cookie 是否附加 Secure 属性（生产环境应设为 true） */
  secureCookies?: boolean;
}

export function createSystemModule(deps: SystemModuleDeps): SystemModule {
  const {
    db,
    cache,
    jwt,
    jwtSecret,
    passwordHasher,
    totp,
    rbac,
    auditLog,
    authSessionManager,
    eventBus,
    fileUploader,
  } = deps;

  const tenantId = deps.tenantId.trim();
  if (!tenantId || tenantId.length > 36) {
    throw new Error('tenantId must contain 1 to 36 characters');
  }
  const ns: CacheKeyNamespace = createCacheKeyNamespace(tenantId);

  // Services
  const configService = createConfigService({ db, cache, tenantId });
  const authService = createAuthService({
    db,
    cache,
    jwt,
    jwtSecret,
    passwordHasher,
    totp,
    authSessionManager,
    auditStore: auditLog,
    eventBus,
    configService,
    tenantId,
  });
  const governance = createIdentityGovernanceService(db, tenantId);
  const userService = createUserService({
    db,
    passwordHasher,
    cache,
    configService,
    governance,
    tenantId,
  });
  const roleService = createRoleService({ db, cache, tenantId });
  const menuService = createMenuService({ db, tenantId });
  const deptService = createDeptService({ db, tenantId });
  const postService = createPostService({ db, tenantId });
  const dictService = createDictService({ db, cache, tenantId });
  const noticeService = createNoticeService({ db, tenantId });
  const permissionLoader = createPermissionLoader({ db, rbac, tenantId });
  const dataScopeResolver = createDataScopeResolver(db, tenantId);
  const invalidateRoleSessions = async (roleId: string): Promise<void> => {
    const links = await db
      .query(UserRoleModel)
      .where('tenant_id', '=', tenantId)
      .where('role_id', '=', roleId)
      .select('user_id')
      .list();
    await Promise.all(links.map((link) => authService.forceLogout(link.user_id)));
  };
  const menuTreeBuilder = createMenuTreeBuilder({ db, tenantId });
  const passkeyService = createPasskeyService({
    db,
    cache,
    rpID: deps.rpID ?? 'localhost',
    rpName: deps.rpName ?? 'VentoStack Admin',
    rpOrigins: deps.rpOrigins ?? ['http://localhost:5173'],
    auditStore: auditLog,
    tenantId,
  });
  const tagService = createTagService({ db, tenantId });

  // Middlewares
  const authMiddleware = createLiveSystemAuthMiddleware({
    tokenAuthMiddleware: createAuthMiddleware(jwt, jwtSecret),
    sessionManager: deps.sessionManager,
    db,
    tenantId,
  });
  const perm = createPermMiddleware(rbac);
  const dictDataAccess = createDictDataAccessMiddleware(dictService, authMiddleware);

  // 操作日志数据库写入函数
  const saveOperationLog = async (entry: OperationLogEntry): Promise<void> => {
    await db.query(OperationLogModel).insert({
      id: entry.id,
      tenant_id: tenantId,
      user_id: entry.user_id,
      username: entry.username,
      module: entry.module,
      action: entry.action,
      method: entry.method,
      url: entry.url,
      ip: entry.ip,
      location: entry.location,
      params: entry.params,
      result: entry.result,
      error_msg: entry.error_msg,
      duration: entry.duration,
      created_at: entry.created_at,
    });
  };

  const opLogMiddleware = createOperationLogMiddleware(auditLog, {
    saveToDb: saveOperationLog,
    // 操作日志自身必须排除以避免查询/清理形成递归；清空登录日志则应留下审计记录。
    excludePathPrefixes: ['/api/system/operation-logs', '/api/auth/refresh'],
    trustedProxies: deps.trustedProxies ?? [],
  });

  // Routes
  const router = createRouter();

  // ---- 公开配置接口（无需认证） ----
  router.get(
    '/api/system/configs/public',
    {
      responses: {
        200: {
          siteName: { type: 'string' as const, description: '站点名称' },
          deptEnabled: { type: 'boolean' as const, description: '是否启用部门' },
          mfaEnabled: { type: 'boolean' as const, description: '是否启用 MFA' },
          mfaForce: { type: 'boolean' as const, description: '是否强制 MFA' },
          passkeyEnabled: { type: 'boolean' as const, description: '是否启用 Passkey' },
          registerEnabled: { type: 'boolean' as const, description: '是否允许用户自注册' },
          passwordMinLength: { type: 'number' as const, description: '密码最小长度' },
          passwordComplexity: {
            type: 'string' as const,
            description: '密码复杂度: low/medium/high',
          },
        },
      },
      openapi: { summary: '获取公开配置', tags: ['config'], operationId: 'getPublicConfig' },
    },
    async () => {
      const [
        siteName,
        deptEnabled,
        mfaEnabled,
        mfaForce,
        passkeyEnabled,
        registerEnabled,
        passwordMinLength,
        passwordComplexity,
      ] = await Promise.all([
        configService.getValue('sys_site_name'),
        configService.getValue('sys_dept_enabled'),
        configService.getValue('sys_mfa_enabled'),
        configService.getValue('sys_mfa_force'),
        configService.getValue('sys_passkey_enabled'),
        configService.getValue('sys_register_enabled'),
        configService.getValue('sys_password_min_length'),
        configService.getValue('sys_password_complexity'),
      ]);
      return success({
        siteName: siteName ?? 'VentoStack',
        deptEnabled: deptEnabled !== 'false',
        mfaEnabled: mfaEnabled !== 'false',
        mfaForce: mfaForce === 'true',
        passkeyEnabled: passkeyEnabled !== 'false',
        registerEnabled: registerEnabled === 'true' || registerEnabled === '1',
        passwordMinLength: Number(passwordMinLength) || 6,
        passwordComplexity:
          passwordComplexity === 'medium' || passwordComplexity === 'high'
            ? passwordComplexity
            : 'low',
      });
    },
  );

  router.get(
    '/api/system/dict/types/:code/data',
    {
      params: { code: { type: 'string' as const, max: 64, description: '字典类型编码' } },
      responses: { 200: { type: 'array' as const, description: '启用的字典数据列表' } },
      openapi: {
        summary: '获取字典数据',
        description:
          '租户由服务端部署配置确定。字典类型启用且配置为公开时允许匿名访问；否则必须提供有效登录会话。客户端不得提交 tenantId。',
        tags: ['dict'],
        operationId: 'getDictData',
      },
    },
    async (ctx) => {
      const code = (ctx.params as Record<string, string>).code!;
      return success(await dictService.listDataByType(code));
    },
    dictDataAccess,
  );

  router.merge(
    createAuthRoutes(
      authService,
      authMiddleware,
      perm,
      deps.trustedProxies ?? [],
      deps.secureCookies ?? false,
    ),
  );
  router.merge(
    createPasskeyRoutes(
      passkeyService,
      authService,
      authMiddleware,
      cache,
      configService,
      deps.trustedProxies ?? [],
    ),
  );
  router.merge(
    createUserRoutes(
      userService,
      authMiddleware,
      perm,
      dataScopeResolver,
      (userId) => authService.forceLogout(userId),
      opLogMiddleware,
    ),
  );

  // CRUD routes for other entities
  router.merge(
    createCrudRoutes({
      basePath: '/api/system/roles',
      resource: 'system:role',
      service: {
        ...roleService,
        create: async (body) => {
          const result = await roleService.create(body as CreateRoleParams);
          // 新角色无菜单权限，但需确保 RBAC 有该角色（避免 hasPermission 对未知角色返回 false）
          await permissionLoader.reloadAll();
          return result;
        },
        update: async (id, body) => {
          const result = await roleService.update(id, body as Partial<CreateRoleParams>);
          const role = await roleService.getById(id);
          if (role?.code) {
            await permissionLoader.reloadRole(role.code);
          }
          await invalidateRoleSessions(id);
          return result;
        },
        delete: async (id) => {
          const role = await roleService.getById(id);
          const result = await roleService.delete(id);
          if (role?.code) {
            await permissionLoader.reloadRole(role.code);
          }
          return result;
        },
      },
      authMiddleware,
      perm,
      operationLogMiddleware: opLogMiddleware,
      mutationGuard: governance.adminOnlyMiddleware,
      schemas: {
        listQuery: { status: { type: 'int' as const, enum: [0, 1], description: '状态' } },
        item: {
          id: { type: 'uuid' as const, description: '角色 ID' },
          name: { type: 'string' as const, description: '角色名称' },
          code: { type: 'string' as const, description: '角色编码' },
          sort: { type: 'int' as const, description: '排序' },
          status: { type: 'int' as const, description: '状态' },
          remark: { type: 'string' as const, description: '备注' },
          createdAt: { type: 'date' as const, description: '创建时间' },
        },
        createBody: {
          name: { type: 'string' as const, required: true, description: '角色名称' },
          code: { type: 'string' as const, required: true, description: '角色编码' },
          sort: { type: 'int' as const, min: 0, max: 9999, default: 0, description: '排序' },
          status: { type: 'int' as const, enum: [0, 1], default: 1, description: '状态' },
          remark: { type: 'string' as const, description: '备注' },
        },
        updateBody: {
          name: { type: 'string' as const, description: '角色名称' },
          sort: { type: 'int' as const, min: 0, max: 9999, description: '排序' },
          status: { type: 'int' as const, enum: [0, 1], description: '状态' },
          remark: { type: 'string' as const, description: '备注' },
        },
      },
      extraRoutes: (r) => {
        r.get(
          '/api/system/roles/:id/menus',
          {
            responses: {
              200: { menuIds: { type: 'array' as const, description: '菜单 ID 列表' } },
            },
            openapi: { summary: '获取角色已分配菜单', tags: ['role'], operationId: 'getRoleMenus' },
          },
          async (ctx) => {
            const id = (ctx.params as Record<string, string>).id!;
            const menuIds = await roleService.getRoleMenuIds(id);
            return success({ menuIds });
          },
          perm('system:role', 'list'),
        );
        r.put(
          '/api/system/roles/:id/menus',
          {
            body: {
              menuIds: {
                type: 'array' as const,
                items: { type: 'uuid' as const },
                max: 500,
                required: true,
                description: '菜单 ID 列表',
              },
            },
            openapi: { summary: '分配角色菜单', tags: ['role'], operationId: 'assignRoleMenus' },
          },
          async (ctx) => {
            const id = (ctx.params as Record<string, string>).id!;
            const body = await parseBody(ctx.request);
            const menuIds = (body.menuIds as string[]) ?? [];
            await roleService.assignMenus(id, menuIds);
            // 角色-菜单变更后立即刷新 RBAC 内存权限，无需重启服务
            const role = await roleService.getById(id);
            if (role?.code) {
              await permissionLoader.reloadRole(role.code);
            }
            await invalidateRoleSessions(id);
            return success(null);
          },
          governance.adminOnlyMiddleware,
          perm('system:role', 'update'),
        );
        r.get(
          '/api/system/roles/:id/data-scope',
          {
            responses: {
              200: {
                scope: { type: 'int' as const, description: '数据范围' },
                deptIds: { type: 'array' as const, description: '自定义部门 ID 列表' },
              },
            },
            openapi: {
              summary: '获取角色数据范围',
              tags: ['role'],
              operationId: 'getRoleDataScope',
            },
          },
          async (ctx) => {
            const id = (ctx.params as Record<string, string>).id!;
            const dataScope = await roleService.getDataScope(id);
            return dataScope ? success(dataScope) : fail('角色不存在', 404);
          },
          perm('system:role', 'list'),
        );
        r.put(
          '/api/system/roles/:id/data-scope',
          {
            body: {
              scope: { type: 'int' as const, required: true, description: '数据范围' },
              deptIds: {
                type: 'array' as const,
                items: { type: 'uuid' as const },
                max: 500,
                description: '部门 ID 列表',
              },
            },
            openapi: {
              summary: '分配角色数据范围',
              tags: ['role'],
              operationId: 'assignRoleDataScope',
            },
          },
          async (ctx) => {
            const id = (ctx.params as Record<string, string>).id!;
            const body = await parseBody(ctx.request);
            const role = await roleService.getById(id);
            if (!role) return fail('角色不存在', 404);
            if (role.code === 'admin' && body.scope !== 1) {
              return fail('超级管理员必须拥有全部数据权限', 400);
            }

            const actor = ctx.user as AuthUser | undefined;
            if (!actor) return fail('未登录或登录已过期', 401);
            const actorScope = await dataScopeResolver.resolve(actor);
            const requestedDeptIds = (body.deptIds as string[] | undefined) ?? [];
            if (!actorScope.all) {
              if (body.scope === 1) return fail('不能授予超出自身范围的数据权限', 403);
              if (
                body.scope === 5 &&
                requestedDeptIds.some((deptId) => !actorScope.departmentIds.includes(deptId))
              ) {
                return fail('不能选择自身数据权限范围外的部门', 403);
              }
            }

            try {
              await roleService.assignDataScope(id, body.scope as number, requestedDeptIds, {
                all: actorScope.all,
                departmentIds: actorScope.departmentIds,
              });
              await invalidateRoleSessions(id);
              return success(null);
            } catch (error) {
              return fail(safeErrorMessage(error, '数据权限设置失败'), 400);
            }
          },
          governance.adminOnlyMiddleware,
          perm('system:role', 'update'),
        );
        // Batch delete roles
        r.post(
          '/api/system/roles/batch-delete',
          {
            body: {
              ids: {
                type: 'array' as const,
                items: { type: 'uuid' as const },
                min: 1,
                max: 100,
                required: true,
                description: '角色 ID 列表',
              },
            },
            openapi: { summary: '批量删除角色', tags: ['role'] },
          },
          async (ctx) => {
            const body = await parseBody(ctx.request);
            const ids = (body.ids as string[]) ?? [];
            if (ids.length > 100) return fail('批量操作数量不能超过 100', 400);
            // 单次租户作用域预取被占用的角色，替代逐条 N+1 计数查询
            const usedLinks = await db
              .query(UserRoleModel)
              .where('tenant_id', '=', tenantId)
              .where('role_id', 'IN', ids)
              .select('role_id')
              .list();
            const usedRoleIds = new Set(usedLinks.map((link) => link.role_id));
            let successCount = 0;
            let skipped = 0;
            for (const id of ids) {
              if (usedRoleIds.has(id)) {
                skipped++;
                continue;
              }
              try {
                await roleService.delete(id);
                successCount++;
              } catch {
                skipped++;
              }
            }
            return success({ success: successCount, skipped });
          },
          governance.adminOnlyMiddleware,
          perm('system:role', 'delete'),
        );
      },
    }),
  );

  router.merge(
    createCrudRoutes({
      basePath: '/api/system/menus',
      resource: 'system:menu',
      service: {
        ...menuService,
        list: async () => {
          const tree = await menuService.getAllTree();
          return { items: tree, total: tree.length, page: 1, pageSize: tree.length };
        },
        create: async (body) => {
          const result = await menuService.create(body as CreateMenuParams);
          // 菜单权限变更后刷新 RBAC（按钮权限来自菜单表）
          await permissionLoader.reloadAll();
          return result;
        },
        update: async (id, body) => {
          const result = await menuService.update(id, body as Record<string, unknown>);
          await permissionLoader.reloadAll();
          return result;
        },
        delete: async (id) => {
          const result = await menuService.delete(id);
          await permissionLoader.reloadAll();
          return result;
        },
      },
      authMiddleware,
      perm,
      operationLogMiddleware: opLogMiddleware,
      mutationGuard: governance.adminOnlyMiddleware,
      schemas: {
        listQuery: {},
        item: {
          id: { type: 'uuid' as const, description: '菜单 ID' },
          parentId: { type: 'uuid' as const, description: '父菜单 ID' },
          name: { type: 'string' as const, description: '菜单名称' },
          path: { type: 'string' as const, description: '路由路径' },
          component: { type: 'string' as const, description: '组件路径' },
          icon: { type: 'string' as const, description: '图标' },
          sort: { type: 'int' as const, description: '排序' },
          type: { type: 'int' as const, description: '菜单类型 1=目录 2=菜单 3=按钮' },
          visible: { type: 'boolean' as const, description: '是否可见' },
          status: { type: 'int' as const, description: '状态' },
          permission: { type: 'string' as const, description: '权限标识' },
        },
        createBody: {
          parentId: { type: 'uuid' as const, description: '父菜单 ID' },
          name: { type: 'string' as const, required: true, description: '菜单名称' },
          path: { type: 'string' as const, description: '路由路径' },
          component: { type: 'string' as const, description: '组件路径' },
          icon: { type: 'string' as const, description: '图标' },
          sort: { type: 'int' as const, min: 0, max: 9999, default: 0, description: '排序' },
          type: {
            type: 'int' as const,
            required: true,
            enum: [1, 2, 3],
            description: '类型 1=目录 2=菜单 3=按钮',
          },
          visible: { type: 'boolean' as const, default: true, description: '是否可见' },
          status: { type: 'int' as const, enum: [0, 1], default: 1, description: '状态' },
          permission: { type: 'string' as const, description: '权限标识' },
        },
        updateBody: {
          parentId: { type: 'uuid' as const, description: '父菜单 ID' },
          name: { type: 'string' as const, description: '菜单名称' },
          path: { type: 'string' as const, description: '路由路径' },
          component: { type: 'string' as const, description: '组件路径' },
          icon: { type: 'string' as const, description: '图标' },
          sort: { type: 'int' as const, min: 0, max: 9999, description: '排序' },
          type: { type: 'int' as const, enum: [1, 2, 3], description: '类型 1=目录 2=菜单 3=按钮' },
          visible: { type: 'boolean' as const, description: '是否可见' },
          status: { type: 'int' as const, enum: [0, 1], description: '状态' },
          permission: { type: 'string' as const, description: '权限标识' },
        },
      },
      extraRoutes: (r) => {
        r.get(
          '/api/system/menus/tree',
          {
            responses: { 200: { type: 'array' as const, description: '菜单树' } },
            openapi: { summary: '获取菜单树', tags: ['menu'], operationId: 'getMenuTree' },
          },
          async () => {
            const tree = await menuService.getTree();
            return success(tree);
          },
          perm('system:menu', 'list'),
        );
      },
    }),
  );

  router.merge(
    createCrudRoutes({
      basePath: '/api/system/depts',
      resource: 'system:dept',
      service: {
        ...deptService,
        list: async () => {
          const tree = await deptService.getTree();
          return { items: tree, total: tree.length, page: 1, pageSize: tree.length };
        },
        create: (body) => deptService.create(body as CreateDeptParams),
        update: (id, body) => deptService.update(id, body as UpdateDeptParams),
      },
      authMiddleware,
      perm,
      operationLogMiddleware: opLogMiddleware,
      mutationGuard: governance.adminOnlyMiddleware,
      schemas: {
        listQuery: {},
        item: {
          id: { type: 'uuid' as const, description: '部门 ID' },
          parentId: { type: 'uuid' as const, description: '父部门 ID' },
          name: { type: 'string' as const, description: '部门名称' },
          sort: { type: 'int' as const, description: '排序' },
          leaderUserId: { type: 'string' as const, description: '负责人用户 ID' },
          leaderName: { type: 'string' as const, description: '负责人名称' },
          status: { type: 'int' as const, description: '状态' },
        },
        createBody: {
          parentId: { type: 'uuid' as const, description: '父部门 ID' },
          name: { type: 'string' as const, required: true, description: '部门名称' },
          sort: { type: 'int' as const, min: 0, max: 9999, default: 0, description: '排序' },
          leaderUserId: { type: 'string' as const, description: '负责人用户 ID' },
          status: { type: 'int' as const, enum: [0, 1], default: 1, description: '状态' },
        },
        updateBody: {
          parentId: { type: 'uuid' as const, description: '父部门 ID' },
          name: { type: 'string' as const, description: '部门名称' },
          sort: { type: 'int' as const, min: 0, max: 9999, description: '排序' },
          leaderUserId: { type: 'string' as const, description: '负责人用户 ID' },
          status: { type: 'int' as const, enum: [0, 1], description: '状态' },
        },
      },
      extraRoutes: (r) => {
        r.get(
          '/api/system/depts/tree',
          {
            responses: { 200: { type: 'array' as const, description: '部门树' } },
            openapi: { summary: '获取部门树', tags: ['dept'], operationId: 'getDeptTree' },
          },
          async () => {
            const tree = await deptService.getTree();
            return success(tree);
          },
          perm('system:dept', 'list'),
        );
        // Batch delete depts
        r.post(
          '/api/system/depts/batch-delete',
          {
            body: {
              ids: {
                type: 'array' as const,
                items: { type: 'uuid' as const },
                min: 1,
                max: 100,
                required: true,
                description: '部门 ID 列表',
              },
            },
            openapi: { summary: '批量删除部门', tags: ['dept'] },
          },
          async (ctx) => {
            const body = await parseBody(ctx.request);
            const ids = (body.ids as string[]) ?? [];
            if (ids.length > 100) return fail('批量操作数量不能超过 100', 400);
            // 单次租户作用域预取仍有子部门的父部门，替代逐条 N+1 计数查询
            const parentRows = (await db.raw(
              'SELECT parent_id FROM sys_dept WHERE tenant_id = $1 AND parent_id = ANY($2) AND deleted_at IS NULL',
              [tenantId, ids],
            )) as Array<{ parent_id: string }>;
            const hasChildrenIds = new Set(parentRows.map((row) => row.parent_id));
            let successCount = 0;
            let skipped = 0;
            for (const id of ids) {
              if (hasChildrenIds.has(id)) {
                skipped++;
                continue;
              }
              try {
                await deptService.delete(id);
                successCount++;
              } catch {
                skipped++;
              }
            }
            return success({ success: successCount, skipped });
          },
          governance.adminOnlyMiddleware,
          perm('system:dept', 'delete'),
        );
      },
    }),
  );

  router.merge(
    createCrudRoutes({
      basePath: '/api/system/posts',
      resource: 'system:post',
      service: {
        ...postService,
        create: (body) => postService.create(body as CreatePostParams),
        update: (id, body) => postService.update(id, body as UpdatePostParams),
      },
      authMiddleware,
      perm,
      operationLogMiddleware: opLogMiddleware,
      schemas: {
        listQuery: {
          name: { type: 'string' as const, max: 64, description: '岗位名称' },
          code: { type: 'string' as const, max: 64, description: '岗位编码' },
          status: { type: 'int' as const, enum: [0, 1], description: '状态' },
        },
        item: {
          id: { type: 'uuid' as const, description: '岗位 ID' },
          name: { type: 'string' as const, description: '岗位名称' },
          code: { type: 'string' as const, description: '岗位编码' },
          sort: { type: 'int' as const, description: '排序' },
          status: { type: 'int' as const, description: '状态' },
          remark: { type: 'string' as const, description: '备注' },
        },
        createBody: {
          name: { type: 'string' as const, required: true, max: 64, description: '岗位名称' },
          code: { type: 'string' as const, required: true, max: 64, description: '岗位编码' },
          sort: { type: 'int' as const, min: 0, max: 9999, default: 0, description: '排序' },
          status: { type: 'int' as const, enum: [0, 1], default: 1, description: '状态' },
          remark: { type: 'string' as const, max: 512, description: '备注' },
        },
        updateBody: {
          name: { type: 'string' as const, max: 64, description: '岗位名称' },
          code: { type: 'string' as const, max: 64, description: '岗位编码' },
          sort: { type: 'int' as const, min: 0, max: 9999, description: '排序' },
          status: { type: 'int' as const, enum: [0, 1], description: '状态' },
          remark: { type: 'string' as const, max: 512, description: '备注' },
        },
      },
      extraRoutes: (r) => {
        // Batch delete posts
        r.post(
          '/api/system/posts/batch-delete',
          {
            body: {
              ids: {
                type: 'array' as const,
                items: { type: 'uuid' as const },
                min: 1,
                max: 100,
                required: true,
                description: '岗位 ID 列表',
              },
            },
            openapi: { summary: '批量删除岗位', tags: ['post'] },
          },
          async (ctx) => {
            const body = await parseBody(ctx.request);
            const ids = (body.ids as string[]) ?? [];
            if (ids.length > 100) return fail('批量操作数量不能超过 100', 400);
            let successCount = 0;
            let skipped = 0;
            for (const id of ids) {
              try {
                await postService.delete(id);
                successCount++;
              } catch {
                skipped++;
              }
            }
            return success({ success: successCount, skipped });
          },
          perm('system:post', 'delete'),
        );
      },
    }),
  );

  router.merge(
    createCrudRoutes({
      basePath: '/api/system/dict/types',
      resource: 'system:dict',
      service: {
        ...dictService,
        list: (params) => dictService.listTypes(params),
        create: (body) => dictService.createType(body as CreateDictTypeParams),
        update: (idOrCode, body) =>
          dictService.updateType(idOrCode, body as Record<string, unknown>),
        delete: (idOrCode) => dictService.deleteType(idOrCode),
        getById: (code) => dictService.getTypeByCode(code),
      },
      authMiddleware,
      perm,
      operationLogMiddleware: opLogMiddleware,
      schemas: {
        listQuery: {
          name: { type: 'string' as const, max: 64, description: '字典名称' },
          code: { type: 'string' as const, max: 64, description: '字典编码' },
          status: { type: 'int' as const, enum: [0, 1], description: '状态' },
        },
        item: {
          id: { type: 'uuid' as const, description: '字典类型 ID' },
          name: { type: 'string' as const, description: '字典名称' },
          code: { type: 'string' as const, description: '字典编码' },
          isSystem: { type: 'boolean' as const, description: '是否系统内置' },
          isPublic: { type: 'boolean' as const, description: '是否允许未登录用户访问字典数据' },
          sort: { type: 'int' as const, description: '排序' },
          status: { type: 'int' as const, description: '状态' },
          remark: { type: 'string' as const, description: '备注' },
        },
        createBody: {
          name: { type: 'string' as const, required: true, max: 64, description: '字典名称' },
          code: { type: 'string' as const, required: true, max: 64, description: '字典编码' },
          isPublic: {
            type: 'boolean' as const,
            default: false,
            description: '是否允许未登录用户访问字典数据，默认否',
          },
          sort: { type: 'int' as const, min: 0, max: 9999, default: 0, description: '排序' },
          status: { type: 'int' as const, enum: [0, 1], default: 1, description: '状态' },
          remark: { type: 'string' as const, max: 512, description: '备注' },
        },
        updateBody: {
          name: { type: 'string' as const, max: 64, description: '字典名称' },
          isPublic: {
            type: 'boolean' as const,
            description: '是否允许未登录用户访问字典数据',
          },
          sort: { type: 'int' as const, min: 0, max: 9999, description: '排序' },
          status: { type: 'int' as const, enum: [0, 1], description: '状态' },
          remark: { type: 'string' as const, max: 512, description: '备注' },
        },
      },
    }),
  );

  router.merge(
    createCrudRoutes({
      basePath: '/api/system/configs',
      resource: 'system:config',
      service: {
        ...configService,
        create: (body) => configService.create(body as CreateConfigParams),
        update: (id, body) => configService.update(id, body as Record<string, unknown>),
      },
      authMiddleware,
      perm,
      accessGuard: governance.adminOnlyMiddleware,
      operationLogMiddleware: opLogMiddleware,
      schemas: {
        listQuery: {
          name: { type: 'string' as const, max: 128, description: '配置名称' },
          key: { type: 'string' as const, max: 128, description: '配置键' },
          group: { type: 'string' as const, max: 64, description: '配置分组' },
        },
        item: {
          id: { type: 'uuid' as const, description: '配置 ID' },
          name: { type: 'string' as const, description: '配置名称' },
          key: { type: 'string' as const, description: '配置键' },
          value: { type: 'string' as const, description: '配置值（敏感配置返回掩码）' },
          type: { type: 'int' as const, description: '配置类型' },
          group: { type: 'string' as const, description: '配置分组' },
          sort: { type: 'int' as const, description: '排序' },
          remark: { type: 'string' as const, description: '备注' },
          sensitivity: {
            type: 'string' as const,
            enum: ['security', 'public', 'business'],
            description: '敏感级别：security=值已掩码；public=公开白名单；business=普通配置',
          },
          isSystem: {
            type: 'boolean' as const,
            description: '是否系统预设参数；系统预设参数不可删除',
          },
        },
        createBody: {
          name: { type: 'string' as const, required: true, max: 128, description: '配置名称' },
          key: { type: 'string' as const, required: true, max: 128, description: '配置键' },
          value: { type: 'string' as const, required: true, max: 65536, description: '配置值' },
          type: { type: 'int' as const, enum: [0, 1, 2, 3], description: '配置类型' },
          group: { type: 'string' as const, max: 64, description: '配置分组' },
          sort: { type: 'int' as const, min: 0, max: 9999, description: '排序' },
          remark: { type: 'string' as const, max: 512, description: '备注' },
        },
        updateBody: {
          name: { type: 'string' as const, max: 128, description: '配置名称' },
          value: { type: 'string' as const, max: 65536, description: '配置值' },
          type: { type: 'int' as const, enum: [0, 1, 2, 3], description: '配置类型' },
          group: { type: 'string' as const, max: 64, description: '配置分组' },
          sort: { type: 'int' as const, min: 0, max: 9999, description: '排序' },
          remark: { type: 'string' as const, max: 512, description: '备注' },
        },
      },
      extraRoutes: (r) => {
        r.get(
          '/api/system/configs/by-key/:key',
          {
            responses: {
              200: {
                key: { type: 'string' as const, description: '配置键' },
                value: { type: 'string' as const, description: '配置值' },
              },
            },
            openapi: {
              summary: '按 key 获取配置',
              tags: ['config'],
              operationId: 'getConfigByKey',
            },
          },
          async (ctx) => {
            const key = (ctx.params as Record<string, string>).key!;
            const value = await configService.getValue(key);
            if (value === null) return fail('Config not found', 404, 404);
            // 敏感配置通过 by-key 也只返回掩码，与列表行为一致；真实值仅在服务端内部使用
            return success({ key, value: isSensitiveConfigKey(key) ? MASKED_CONFIG_VALUE : value });
          },
          perm('system:config', 'query'),
        );
      },
    }),
  );

  router.merge(
    createCrudRoutes({
      basePath: '/api/system/notices',
      resource: 'system:notice',
      service: {
        ...noticeService,
        create: (body) => noticeService.create(body as CreateNoticeParams),
        update: (id, body) => noticeService.update(id, body as UpdateNoticeParams),
      },
      authMiddleware,
      perm,
      operationLogMiddleware: opLogMiddleware,
      schemas: {
        listQuery: {
          title: { type: 'string' as const, max: 200, description: '通知标题' },
          type: { type: 'int' as const, enum: [1, 2], description: '通知类型 1=通知 2=公告' },
          status: {
            type: 'int' as const,
            enum: [0, 1, 2],
            description: '状态 0=草稿 1=已发布 2=已撤回',
          },
        },
        item: {
          id: { type: 'uuid' as const, description: '通知 ID' },
          title: { type: 'string' as const, description: '通知标题' },
          content: { type: 'string' as const, description: '通知内容' },
          type: { type: 'int' as const, description: '通知类型' },
          status: { type: 'int' as const, description: '状态' },
          createdAt: { type: 'date' as const, description: '创建时间' },
        },
        createBody: {
          title: { type: 'string' as const, required: true, max: 200, description: '通知标题' },
          content: {
            type: 'string' as const,
            required: true,
            max: 100000,
            description: '通知内容',
          },
          type: {
            type: 'int' as const,
            required: true,
            enum: [1, 2],
            description: '通知类型 1=通知 2=公告',
          },
        },
        updateBody: {
          title: { type: 'string' as const, max: 200, description: '通知标题' },
          content: { type: 'string' as const, max: 100000, description: '通知内容' },
          type: { type: 'int' as const, enum: [1, 2], description: '通知类型 1=通知 2=公告' },
        },
      },
      extraRoutes: (r) => {
        r.put(
          '/api/system/notices/:id/publish',
          {
            openapi: { summary: '发布通知', tags: ['notice'], operationId: 'publishNotice' },
          },
          async (_ctx) => {
            return fail('通知必须在审批流程通过后发布', 409, 409);
          },
          perm('system:notice', 'update'),
        );
        r.put(
          '/api/system/notices/:id/read',
          {
            openapi: { summary: '标记已读', tags: ['notice'], operationId: 'markNoticeRead' },
          },
          async (ctx) => {
            const id = (ctx.params as Record<string, string>).id!;
            const user = ctx.user as { id: string };
            await noticeService.markRead(user.id, id);
            return success(null);
          },
        );
        // Batch publish
        r.post(
          '/api/system/notices/batch-publish',
          {
            body: {
              ids: {
                type: 'array' as const,
                items: { type: 'uuid' as const },
                min: 1,
                max: 100,
                required: true,
                description: '通知 ID 列表',
              },
            },
            openapi: { summary: '批量发布通知', tags: ['notice'] },
          },
          async (_ctx) => {
            return fail('批量发布不支持绕过审批，请逐条提交审批', 409, 409);
          },
          perm('system:notice', 'update'),
        );
        // Batch revoke (unpublish)
        r.post(
          '/api/system/notices/batch-revoke',
          {
            body: {
              ids: {
                type: 'array' as const,
                items: { type: 'uuid' as const },
                min: 1,
                max: 100,
                required: true,
                description: '通知 ID 列表',
              },
            },
            openapi: { summary: '批量撤回通知', tags: ['notice'] },
          },
          async (ctx) => {
            const body = await parseBody(ctx.request);
            const ids = (body.ids as string[]) ?? [];
            if (ids.length > 100) return fail('批量操作数量不能超过 100', 400);
            // 单次租户作用域预取通知状态，替代逐条 N+1 查询；重复 ID 计入 skipped
            const statusRows = (await db.raw(
              'SELECT id, status FROM sys_notice WHERE tenant_id = $1 AND id = ANY($2) AND deleted_at IS NULL',
              [tenantId, ids],
            )) as Array<{ id: string; status: number }>;
            const statusById = new Map(statusRows.map((row) => [row.id, row.status]));
            const processed = new Set<string>();
            let successCount = 0;
            let skipped = 0;
            for (const id of ids) {
              if (processed.has(id)) {
                skipped++;
                continue;
              }
              processed.add(id);
              if (statusById.get(id) !== 1) {
                skipped++;
                continue;
              }
              await noticeService.revoke(id);
              successCount++;
            }
            return success({ success: successCount, skipped });
          },
          perm('system:notice', 'update'),
        );
        // Batch delete
        r.post(
          '/api/system/notices/batch-delete',
          {
            body: {
              ids: {
                type: 'array' as const,
                items: { type: 'uuid' as const },
                min: 1,
                max: 100,
                required: true,
                description: '通知 ID 列表',
              },
            },
            openapi: { summary: '批量删除通知', tags: ['notice'] },
          },
          async (ctx) => {
            const body = await parseBody(ctx.request);
            const ids = (body.ids as string[]) ?? [];
            if (ids.length > 100) return fail('批量操作数量不能超过 100', 400);
            let successCount = 0;
            let skipped = 0;
            for (const id of ids) {
              try {
                await noticeService.delete(id);
                successCount++;
              } catch {
                skipped++;
              }
            }
            return success({ success: successCount, skipped });
          },
          perm('system:notice', 'delete'),
        );
      },
    }),
  );

  // Tag CRUD routes
  router.merge(
    createCrudRoutes({
      basePath: '/api/system/tags',
      resource: 'system:tag',
      service: {
        ...tagService,
        list: (params) =>
          tagService.list({
            page: params.page as number,
            pageSize: params.pageSize as number,
            name: params.name as string | undefined,
            status: params.status as number | undefined,
          }),
        create: (body) => tagService.create(body as CreateTagParams),
        update: (id, body) => tagService.update(id, body as UpdateTagParams),
      },
      authMiddleware,
      perm,
      operationLogMiddleware: opLogMiddleware,
      schemas: {
        listQuery: {
          name: { type: 'string' as const, max: 64, description: '标签名称' },
          status: { type: 'int' as const, enum: [0, 1], description: '状态' },
        },
        item: {
          id: { type: 'uuid' as const, description: '标签 ID' },
          name: { type: 'string' as const, description: '标签名称' },
          code: { type: 'string' as const, description: '标签标识' },
          sort: { type: 'int' as const, description: '排序' },
          status: { type: 'int' as const, description: '状态' },
          remark: { type: 'string' as const, description: '备注' },
          createdAt: { type: 'date' as const, description: '创建时间' },
        },
        createBody: {
          name: { type: 'string' as const, required: true, max: 64, description: '标签名称' },
          code: { type: 'string' as const, required: true, max: 64, description: '标签标识' },
          sort: { type: 'int' as const, min: 0, max: 9999, default: 0, description: '排序' },
          remark: { type: 'string' as const, max: 512, description: '备注' },
        },
        updateBody: {
          name: { type: 'string' as const, max: 64, description: '标签名称' },
          code: { type: 'string' as const, max: 64, description: '标签标识' },
          sort: { type: 'int' as const, min: 0, max: 9999, description: '排序' },
          status: { type: 'int' as const, enum: [0, 1], description: '状态' },
          remark: { type: 'string' as const, max: 512, description: '备注' },
        },
      },
      extraRoutes: (r) => {
        // 获取全部有效标签（供选择器用）
        r.get(
          '/api/system/tags/all',
          {
            responses: { 200: { type: 'array' as const, description: '全部有效标签' } },
            openapi: { summary: '获取全部有效标签', tags: ['tag'], operationId: 'listAllTags' },
          },
          async () => {
            const items = await tagService.listAll();
            return success(items);
          },
          perm('system:tag', 'list'),
        );
        // 获取标签下的用户 ID 列表
        r.get(
          '/api/system/tags/:id/users',
          {
            responses: { 200: { type: 'array' as const, description: '用户 ID 列表' } },
            openapi: { summary: '获取标签关联用户', tags: ['tag'], operationId: 'getTagUsers' },
          },
          async (ctx) => {
            const id = (ctx.params as Record<string, string>).id!;
            const userIds = await tagService.getUserIdsByTag(id);
            const accessible = await dataScopeResolver.filterAccessibleUserIds(
              ctx.user as AuthUser,
              userIds,
            );
            return success(userIds.filter((userId) => accessible.has(userId)));
          },
          perm('system:tag', 'query'),
        );
        // 根据标签 code 获取用户 ID 列表
        r.get(
          '/api/system/tags/by-code/:code/users',
          {
            responses: { 200: { type: 'array' as const, description: '用户 ID 列表' } },
            openapi: {
              summary: '根据标签标识获取关联用户',
              tags: ['tag'],
              operationId: 'getTagUsersByCode',
            },
          },
          async (ctx) => {
            const code = (ctx.params as Record<string, string>).code!;
            const userIds = await tagService.getUserIdsByTagCode(code);
            const accessible = await dataScopeResolver.filterAccessibleUserIds(
              ctx.user as AuthUser,
              userIds,
            );
            return success(userIds.filter((userId) => accessible.has(userId)));
          },
          perm('system:tag', 'query'),
        );
      },
    }),
  );

  // User self-service routes (use sub-router with group auth middleware)
  const userRouter = createRouter();
  userRouter.use(authMiddleware);
  userRouter.use(opLogMiddleware);

  userRouter.get(
    '/api/system/user/profile',
    {
      responses: {
        200: {
          id: { type: 'uuid' as const, description: '用户 ID' },
          username: { type: 'string' as const, description: '用户名' },
          nickname: { type: 'string' as const, description: '昵称' },
          email: { type: 'string' as const, description: '邮箱' },
          phone: { type: 'string' as const, format: 'phone', description: '手机号' },
          avatar: { type: 'string' as const, description: '头像' },
          roles: { type: 'array' as const, description: '角色编码列表' },
          permissions: { type: 'array' as const, description: '权限列表' },
        },
      },
      openapi: { summary: '获取当前用户信息', tags: ['user'], operationId: 'getUserProfile' },
    },
    async (ctx) => {
      const user = ctx.user as { id: string } | undefined;
      if (!user?.id) return fail('未登录', 401, 401);
      const detail = await userService.getById(user.id);
      if (!detail) return success(null);
      const permissions = await menuTreeBuilder.buildPermissionsForUser(user.id);
      const roles =
        ((detail as unknown as Record<string, unknown>).roles as Array<{ code: string }>) ?? [];
      return success({
        ...detail,
        roles: roles.map((r: { code: string }) => r.code),
        permissions,
      });
    },
  );

  userRouter.get(
    '/api/system/user/routes',
    {
      responses: { 200: { type: 'array' as const, description: '路由树' } },
      openapi: { summary: '获取当前用户路由', tags: ['user'], operationId: 'getUserRoutes' },
    },
    async (ctx) => {
      const user = ctx.user as { id: string } | undefined;
      if (!user?.id) return fail('未登录', 401, 401);
      const tree = await menuTreeBuilder.buildRoutesForUser(user.id);
      return success(tree);
    },
  );

  userRouter.get(
    '/api/system/user/permissions',
    {
      responses: { 200: { type: 'array' as const, description: '权限列表' } },
      openapi: { summary: '获取当前用户权限', tags: ['user'], operationId: 'getUserPermissions' },
    },
    async (ctx) => {
      const user = ctx.user as { id: string } | undefined;
      if (!user?.id) return fail('未登录', 401, 401);
      const permissions = await menuTreeBuilder.buildPermissionsForUser(user.id);
      return success(permissions);
    },
  );

  // === Personal login logs (self-service, tenant-scoped and forced to current user) ===
  userRouter.get(
    '/api/system/user/login-logs',
    {
      query: {
        page: { type: 'int' as const, min: 1, default: 1, description: '页码' },
        pageSize: { type: 'int' as const, min: 1, max: 100, default: 10, description: '每页数量' },
      },
      responses: {
        200: {
          list: {
            type: 'array' as const,
            items: {
              type: 'object' as const,
              properties: {
                id: { type: 'uuid' as const, description: '日志 ID' },
                userId: { type: 'uuid' as const, description: '用户 ID' },
                username: { type: 'string' as const, description: '用户名' },
                ip: { type: 'string' as const, description: '登录 IP' },
                location: { type: 'string' as const, description: 'IP 位置描述' },
                browser: { type: 'string' as const, description: '浏览器' },
                os: { type: 'string' as const, description: '操作系统' },
                status: { type: 'int' as const, description: '状态 0=失败 1=成功' },
                message: { type: 'string' as const, description: '登录结果信息' },
                loginMethod: { type: 'string' as const, description: '登录方式' },
                loginAt: { type: 'date' as const, description: '登录时间' },
                createdAt: { type: 'date' as const, description: '记录创建时间' },
              },
            },
            description: '当前用户登录日志列表',
          },
          total: { type: 'int' as const, description: '总数' },
          page: { type: 'int' as const, description: '当前页' },
          pageSize: { type: 'int' as const, description: '每页数量' },
          totalPages: { type: 'int' as const, description: '总页数' },
        },
      },
      openapi: {
        summary: '获取当前用户登录日志（个人视角）',
        description:
          '租户作用域由服务端根据当前部署与认证会话确定；仅返回当前认证用户自己的登录记录。',
        tags: ['user'],
        operationId: 'getMyLoginLogs',
      },
    },
    async (ctx) => {
      const user = ctx.user as { id: string } | undefined;
      if (!user?.id) return fail('未登录', 401, 401);
      const { page, pageSize } = pageOf(ctx.query as Record<string, unknown>);
      const query = db
        .query(LoginLogModel)
        .where('tenant_id', '=', tenantId)
        .where('user_id', '=', user.id);
      const offset = (page - 1) * pageSize;
      const total = await query.count();
      const rows = await query.orderBy('login_at', 'desc').limit(pageSize).offset(offset).list();
      return paginated(
        rows.map((row) => ({
          ...row,
          userId: row.user_id,
          loginMethod: row.login_method,
          loginAt: row.login_at,
          createdAt: row.created_at,
        })),
        total,
        page,
        pageSize,
      );
    },
  );

  // === User profile self-service ===
  userRouter.put(
    '/api/system/user/profile',
    {
      body: {
        nickname: { type: 'string' as const, description: '昵称' },
        email: { type: 'string' as const, format: 'email', description: '邮箱' },
        phone: { type: 'string' as const, format: 'phone', description: '手机号' },
        gender: { type: 'string' as const, description: '性别 male/female/unknown' },
      },
      openapi: { summary: '更新当前用户信息', tags: ['user'], operationId: 'updateUserProfile' },
    },
    async (ctx) => {
      const user = ctx.user as { id: string } | undefined;
      if (!user?.id) return fail('未登录', 401, 401);
      const body = await parseBody(ctx.request);
      const { nickname, email, phone, gender } = body as {
        nickname?: string;
        email?: string;
        phone?: string;
        gender?: number | string;
      };
      const updates: Record<string, unknown> = {};
      if (nickname !== undefined) updates.nickname = nickname;
      if (email !== undefined) updates.email = email;
      if (phone !== undefined) updates.phone = phone;
      if (gender !== undefined) {
        // 兼容前端字符串和数字：male/female/unknown → 1/2/0
        const genderMap: Record<string, number> = { unknown: 0, male: 1, female: 2 };
        const genderVal =
          typeof gender === 'string' ? (genderMap[gender] ?? Number(gender)) : gender;
        if (!Number.isNaN(genderVal)) updates.gender = genderVal;
      }
      await userService.update(user.id, updates as UpdateUserParams);
      return success(null);
    },
  );

  userRouter.put(
    '/api/system/user/profile/password',
    {
      body: {
        oldPassword: { type: 'string' as const, required: true, description: '旧密码' },
        newPassword: { type: 'string' as const, required: true, min: 6, description: '新密码' },
      },
      openapi: { summary: '修改密码', tags: ['user'], operationId: 'changePassword' },
    },
    async (ctx) => {
      const user = ctx.user as { id: string } | undefined;
      if (!user?.id) return fail('未登录', 401, 401);
      const body = await parseBody(ctx.request);
      const { oldPassword, newPassword } = body as { oldPassword?: string; newPassword?: string };
      if (!oldPassword || !newPassword) return fail('缺少必填参数', 400, 400);

      // 验证旧密码
      const profile = await db
        .query(UserModel)
        .where('tenant_id', '=', tenantId)
        .where('id', '=', user.id)
        .select('password_hash')
        .get();
      if (!profile) return fail('用户不存在', 404, 404);

      const matched = await deps.passwordHasher.verify(oldPassword, profile.password_hash);
      if (!matched) return fail('旧密码错误', 400, 400);

      // 密码策略校验
      const minLength = Number(await configService.getValue('sys_password_min_length')) || 6;
      const complexity =
        ((await configService.getValue('sys_password_complexity')) as 'low' | 'medium' | 'high') ||
        'low';
      const validation = validatePassword(newPassword, { minLength, complexity });
      if (!validation.valid) return fail(validation.message, 400, 400);

      const hash = await deps.passwordHasher.hash(newPassword);
      await db.query(UserModel).where('tenant_id', '=', tenantId).where('id', '=', user.id).update({
        password_hash: hash,
        password_changed_at: new Date(),
      });
      await cache.del(ns.detailKey('user', user.id));
      return success(null);
    },
  );

  userRouter.post(
    '/api/system/user/profile/avatar',
    {
      formData: {
        file: { type: 'file' as const, required: true, maxSize: 2 * 1024 * 1024, description: '头像文件' },
      },
      responses: { 200: { avatar: { type: 'string' as const, description: '头像 URL' } } },
      openapi: { summary: '上传头像', tags: ['user'], operationId: 'uploadAvatar' },
    },
    async (ctx) => {
      const user = ctx.user as { id: string } | undefined;
      if (!user?.id) return fail('未登录', 401, 401);

      const contentType = ctx.request.headers.get('content-type') ?? '';
      if (!contentType.includes('multipart/form-data')) {
        return fail('仅支持 multipart/form-data', 400, 400);
      }

      const formData = await ctx.request.formData();
      const file = formData.get('file');
      if (!file || !(file instanceof File)) {
        return fail('请上传文件', 400, 400);
      }

      // 限制文件大小 (2MB) 和类型
      if (file.size > 2 * 1024 * 1024) return fail('文件大小不能超过2MB', 400, 400);
      const allowedTypes = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
      if (!allowedTypes.includes(file.type)) return fail('仅支持 PNG/JPG/GIF/WEBP 格式', 400, 400);

      const arrayBuffer = await file.arrayBuffer();
      const data = Buffer.from(arrayBuffer);

      let avatarUrl: string;

      if (fileUploader) {
        // 使用文件存储服务（本地 / S3）
        avatarUrl = await fileUploader.upload(file.name, data, file.type, 'avatars', user.id);
      } else {
        // 兜底：base64 存入数据库（仅无任何存储适配器时启用）。
        // sys_user.avatar 是 varchar(512)，超长的直接报 400，不要等落库报错变 500。
        avatarUrl = `data:${file.type};base64,${data.toString('base64')}`;
        if (avatarUrl.length > 512) {
          return fail('头像过大：未配置文件存储时不支持该大小的图片', 400, 400);
        }
      }

      await db
        .query(UserModel)
        .where('tenant_id', '=', tenantId)
        .where('id', '=', user.id)
        .update({ avatar: avatarUrl });
      await cache.del(ns.detailKey('user', user.id));
      return success({ avatar: avatarUrl });
    },
  );

  // === MFA status ===
  userRouter.get(
    '/api/auth/mfa/status',
    {
      responses: { 200: { enabled: { type: 'boolean' as const, description: 'MFA 是否启用' } } },
      openapi: { summary: '获取 MFA 状态', tags: ['auth'], operationId: 'getMFAStatus' },
    },
    async (ctx) => {
      const user = ctx.user as { id: string } | undefined;
      if (!user?.id) return fail('未登录', 401, 401);
      const mfaUser = await db
        .query(UserModel)
        .where('tenant_id', '=', tenantId)
        .where('id', '=', user.id)
        .select('mfa_enabled')
        .get();
      if (!mfaUser) return fail('用户不存在', 404, 404);
      return success({ enabled: mfaUser.mfa_enabled });
    },
  );

  // === Dict data CRUD ===
  userRouter.post(
    '/api/system/dict/data',
    {
      body: {
        dictType: { type: 'string' as const, required: true, max: 64, description: '字典类型编码' },
        label: { type: 'string' as const, required: true, max: 128, description: '字典标签' },
        value: { type: 'string' as const, required: true, max: 128, description: '字典值' },
        sort: { type: 'int' as const, min: 0, max: 9999, default: 0, description: '排序' },
        cssClass: {
          type: 'string' as const,
          max: 64,
          description: '标签颜色，推荐使用十六进制 CSS 颜色值',
        },
        status: { type: 'int' as const, enum: [0, 1], default: 1, description: '状态' },
        remark: { type: 'string' as const, max: 512, description: '备注' },
      },
      responses: { 200: { id: { type: 'uuid' as const, description: '字典数据 ID' } } },
      openapi: { summary: '创建字典数据', tags: ['dict'], operationId: 'createDictData' },
    },
    async (ctx) => {
      const body = await parseBody(ctx.request);
      try {
        const result = await dictService.createData({
          typeCode: body.dictType as string,
          label: body.label as string,
          value: body.value as string,
          sort: body.sort as number | undefined,
          cssClass: body.cssClass as string | undefined,
          status: body.status as number | undefined,
          remark: body.remark as string | undefined,
        });
        return success(result);
      } catch (e) {
        return fail(safeErrorMessage(e, '创建失败'), 400);
      }
    },
    perm('system:dict', 'create'),
  );
  userRouter.put(
    '/api/system/dict/data/:id',
    {
      body: {
        label: { type: 'string' as const, max: 128, description: '字典标签' },
        value: { type: 'string' as const, max: 128, description: '字典值' },
        sort: { type: 'int' as const, min: 0, max: 9999, description: '排序' },
        cssClass: {
          type: 'string' as const,
          max: 64,
          description: '标签颜色，推荐使用十六进制 CSS 颜色值',
        },
        status: { type: 'int' as const, enum: [0, 1], description: '状态' },
        remark: { type: 'string' as const, max: 512, description: '备注' },
      },
      openapi: { summary: '更新字典数据', tags: ['dict'], operationId: 'updateDictData' },
    },
    async (ctx) => {
      const id = (ctx.params as Record<string, string>).id!;
      const body = await parseBody(ctx.request);
      try {
        await dictService.updateData(id, body as Record<string, unknown>);
        return success(null);
      } catch (e) {
        return fail(safeErrorMessage(e, '更新失败'), 400);
      }
    },
    perm('system:dict', 'update'),
  );
  userRouter.delete(
    '/api/system/dict/data/:id',
    {
      openapi: { summary: '删除字典数据', tags: ['dict'], operationId: 'deleteDictData' },
    },
    async (ctx) => {
      const id = (ctx.params as Record<string, string>).id!;
      try {
        await dictService.deleteData(id);
        return success(null);
      } catch (e) {
        return fail(safeErrorMessage(e, '删除失败'), 400);
      }
    },
    perm('system:dict', 'delete'),
  );
  // Batch delete dict data
  userRouter.post(
    '/api/system/dict/data/batch-delete',
    {
      body: {
        ids: {
          type: 'array' as const,
          items: { type: 'uuid' as const },
          min: 1,
          max: 100,
          required: true,
          description: '字典数据 ID 列表',
        },
      },
      openapi: { summary: '批量删除字典数据', tags: ['dict'] },
    },
    async (ctx) => {
      const body = await parseBody(ctx.request);
      const ids = [...new Set((body.ids as string[]) ?? [])];
      if (ids.length > 100) return fail('批量操作数量不能超过 100', 400);
      let successCount = 0;
      let skipped = 0;
      for (const id of ids) {
        try {
          await dictService.deleteData(id);
          successCount++;
        } catch {
          skipped++;
        }
      }
      return success({ success: successCount, skipped });
    },
    perm('system:dict', 'delete'),
  );

  // === Notice revoke ===
  userRouter.put(
    '/api/system/notices/:id/revoke',
    {
      openapi: { summary: '撤回通知', tags: ['notice'], operationId: 'revokeNotice' },
    },
    async (ctx) => {
      const id = (ctx.params as Record<string, string>).id!;
      await noticeService.revoke(id);
      return success(null);
    },
    perm('system:notice', 'update'),
  );

  // === User unlock & blacklist ===
  userRouter.put(
    '/api/system/users/:id/unlock',
    {
      openapi: { summary: '解锁用户', tags: ['user'], operationId: 'unlockUser' },
    },
    async (ctx) => {
      const id = (ctx.params as Record<string, string>).id!;
      if (!(await dataScopeResolver.canMutateUser(ctx.user as AuthUser, id))) {
        return fail('用户不存在', 404, 404);
      }
      await db
        .query(UserModel)
        .where('tenant_id', '=', tenantId)
        .where('id', '=', id)
        .update({ locked_until: null, login_attempts: 0 });
      await cache.del(ns.detailKey('user', id));
      return success(null);
    },
    perm('system:user', 'update'),
  );

  userRouter.put(
    '/api/system/users/:id/blacklist',
    {
      body: {
        blacklisted: { type: 'boolean' as const, required: true, description: '是否加入黑名单' },
      },
      openapi: { summary: '设置用户黑名单', tags: ['user'], operationId: 'setUserBlacklist' },
    },
    async (ctx) => {
      const id = (ctx.params as Record<string, string>).id!;
      if (!(await dataScopeResolver.canMutateUser(ctx.user as AuthUser, id))) {
        return fail('用户不存在', 404, 404);
      }
      const body = await parseBody(ctx.request);
      const blacklisted = body.blacklisted as boolean;
      await db
        .query(UserModel)
        .where('tenant_id', '=', tenantId)
        .where('id', '=', id)
        .update({ blacklisted });
      await cache.del(ns.detailKey('user', id));
      await authService.forceLogout(id);
      return success(null);
    },
    perm('system:user', 'update'),
  );

  // Batch delete users
  userRouter.post(
    '/api/system/users/batch-delete',
    {
      body: {
        ids: {
          type: 'array' as const,
          items: { type: 'uuid' as const },
          min: 1,
          max: 100,
          required: true,
          description: '用户 ID 列表',
        },
      },
      openapi: { summary: '批量删除用户', tags: ['user'] },
    },
    async (ctx) => {
      const body = await parseBody(ctx.request);
      const ids = [...new Set((body.ids as string[]) ?? [])];
      if (ids.length > 100) return fail('批量操作数量不能超过 100', 400);
      const user = ctx.user as { id: string };
      const mutableIds = await dataScopeResolver.filterMutableUserIds(ctx.user as AuthUser, ids);
      let successCount = 0;
      let skipped = 0;
      for (const id of ids) {
        if (id === user.id) {
          skipped++;
          continue;
        }
        if (!mutableIds.has(id)) {
          skipped++;
          continue;
        }
        try {
          await userService.delete(id);
          await authService.forceLogout(id);
          successCount++;
        } catch {
          skipped++;
        }
      }
      return success({ success: successCount, skipped });
    },
    perm('system:user', 'delete'),
  );

  // Batch update user status
  userRouter.post(
    '/api/system/users/batch-status',
    {
      body: {
        ids: {
          type: 'array' as const,
          items: { type: 'uuid' as const },
          min: 1,
          max: 100,
          required: true,
          description: '用户 ID 列表',
        },
        status: {
          type: 'int' as const,
          enum: [0, 1],
          required: true,
          description: '目标状态 0=停用 1=正常',
        },
      },
      openapi: { summary: '批量修改用户状态', tags: ['user'] },
    },
    async (ctx) => {
      const body = await parseBody(ctx.request);
      const ids = [...new Set((body.ids as string[]) ?? [])];
      if (ids.length > 100) return fail('批量操作数量不能超过 100', 400);
      const targetStatus = body.status as number;
      const user = ctx.user as { id: string };
      const mutableIds = await dataScopeResolver.filterMutableUserIds(ctx.user as AuthUser, ids);
      // 单次租户作用域预取目标状态，替代逐条 N+1 查询（数据范围为空时直接跳过全部）
      const statusById = new Map<string, number>();
      if (mutableIds.size > 0) {
        const statusRows = await db
          .query(UserModel)
          .where('tenant_id', '=', tenantId)
          .where('id', 'IN', [...mutableIds])
          .select('id', 'status')
          .list();
        for (const row of statusRows) statusById.set(row.id, row.status);
      }
      let successCount = 0;
      let skipped = 0;
      for (const id of ids) {
        if (id === user.id) {
          skipped++;
          continue;
        }
        if (!mutableIds.has(id)) {
          skipped++;
          continue;
        }
        const currentStatus = statusById.get(id);
        if (currentStatus === undefined || currentStatus === targetStatus) {
          skipped++;
          continue;
        }
        await userService.updateStatus(id, targetStatus);
        await authService.forceLogout(id);
        successCount++;
      }
      return success({ success: successCount, skipped });
    },
    perm('system:user', 'update'),
  );

  // Batch reset user passwords
  userRouter.post(
    '/api/system/users/batch-reset-pwd',
    {
      body: {
        ids: {
          type: 'array' as const,
          items: { type: 'uuid' as const },
          min: 1,
          max: 100,
          required: true,
          description: '用户 ID 列表',
        },
      },
      openapi: { summary: '批量重置用户密码', tags: ['user'] },
    },
    async (ctx) => {
      const body = await parseBody(ctx.request);
      const ids = [...new Set((body.ids as string[]) ?? [])];
      if (ids.length > 100) return fail('批量操作数量不能超过 100', 400);
      const defaultPwd = (await configService.getValue('sys_user_init_password')) || '123456';
      const mutableIds = await dataScopeResolver.filterMutableUserIds(ctx.user as AuthUser, ids);
      let successCount = 0;
      let skipped = 0;
      for (const id of ids) {
        if (!mutableIds.has(id)) {
          skipped++;
          continue;
        }
        try {
          await userService.resetPassword(id, defaultPwd);
          await authService.forceLogout(id);
          successCount++;
        } catch {
          skipped++;
        }
      }
      return success({ success: successCount, skipped });
    },
    perm('system:user', 'resetPwd'),
  );

  // === User tag association ===
  userRouter.get(
    '/api/system/users/:id/tags',
    {
      responses: { 200: { type: 'array' as const, description: '用户标签列表' } },
      openapi: { summary: '获取用户标签', tags: ['user'], operationId: 'getUserTags' },
    },
    async (ctx) => {
      const id = (ctx.params as Record<string, string>).id!;
      if (!(await dataScopeResolver.canAccessUser(ctx.user as AuthUser, id))) {
        return fail('用户不存在', 404, 404);
      }
      const tags = await tagService.getUserTags(id);
      return success(tags);
    },
    perm('system:user', 'query'),
  );

  userRouter.put(
    '/api/system/users/:id/tags',
    {
      body: {
        tagIds: {
          type: 'array' as const,
          items: { type: 'uuid' as const },
          max: 100,
          required: true,
          description: '标签 ID 列表',
        },
      },
      openapi: { summary: '分配用户标签', tags: ['user'], operationId: 'assignUserTags' },
    },
    async (ctx) => {
      const id = (ctx.params as Record<string, string>).id!;
      if (!(await dataScopeResolver.canMutateUser(ctx.user as AuthUser, id))) {
        return fail('用户不存在', 404, 404);
      }
      const body = await parseBody(ctx.request);
      const tagIds = (body.tagIds as string[]) ?? [];
      await tagService.assignUserTags(id, tagIds);
      return success(null);
    },
    perm('system:user', 'update'),
  );

  // === Operation logs (read-only) ===
  const opLogPerm = perm('system:log', 'list');
  /** 清空日志需要独立的删除权限，避免仅授予查看权限即可清空日志 */
  const logDeletePerm = perm('system:log', 'delete');
  userRouter.get(
    '/api/system/operation-logs',
    {
      query: {
        page: { type: 'int' as const, min: 1, default: 1, description: '页码' },
        pageSize: { type: 'int' as const, min: 1, max: 100, default: 10, description: '每页数量' },
        username: { type: 'string' as const, max: 64, description: '用户名筛选' },
        module: { type: 'string' as const, max: 64, description: '模块筛选' },
        result: { type: 'int' as const, enum: [0, 1], description: '结果 0=失败 1=成功' },
      },
      responses: {
        200: {
          list: {
            type: 'array' as const,
            items: {
              type: 'object' as const,
              properties: {
                id: { type: 'uuid' as const, description: '日志 ID' },
                userId: { type: 'uuid' as const, description: '操作者用户 ID' },
                username: { type: 'string' as const, description: '操作者用户名' },
                module: { type: 'string' as const, description: '业务模块' },
                action: { type: 'string' as const, description: '中文操作名称' },
                method: { type: 'string' as const, description: 'HTTP 方法' },
                url: { type: 'string' as const, description: '请求路径（不含查询串）' },
                ip: { type: 'string' as const, description: '可信客户端 IP' },
                location: { type: 'string' as const, description: 'IP 位置描述' },
                params: { type: 'string' as const, description: '脱敏后的请求参数 JSON' },
                result: { type: 'int' as const, description: '结果 0=失败 1=成功' },
                errorMsg: { type: 'string' as const, description: '异常信息' },
                duration: { type: 'int' as const, description: '耗时（毫秒）' },
                createdAt: { type: 'date' as const, description: '操作时间' },
              },
            },
            description: '操作日志列表',
          },
          total: { type: 'int' as const, description: '总数' },
          page: { type: 'int' as const, description: '当前页' },
          pageSize: { type: 'int' as const, description: '每页数量' },
          totalPages: { type: 'int' as const, description: '总页数' },
        },
      },
      openapi: {
        summary: '获取操作日志',
        description: '按当前租户查询操作审计日志，包含可信客户端 IP 和位置描述。',
        tags: ['log'],
        operationId: 'listOperationLogs',
      },
    },
    async (ctx) => {
      const { page, pageSize } = pageOf(ctx.query as Record<string, unknown>);
      const q = ctx.query as unknown as Record<string, string>;
      let query = db.query(OperationLogModel).where('tenant_id', '=', tenantId);
      if (q.username) query = query.where('username', 'LIKE', `%${q.username}%`);
      if (q.module) query = query.where('module', '=', q.module);
      if (q.result !== undefined) query = query.where('result', '=', Number(q.result));
      const offset = (page - 1) * pageSize;
      const total = await query.count();
      const rows = await query.orderBy('created_at', 'desc').limit(pageSize).offset(offset).list();
      return paginated(
        rows.map((row) => ({
          ...row,
          userId: row.user_id,
          // 历史日志 action 可能是原始 "METHOD /path" 形式，读取时解析为可读描述
          action: /^[A-Z]+\s+\//.test(row.action)
            ? resolveOperationAction(row.method, row.url)
            : row.action,
          errorMsg: row.error_msg,
          createdAt: row.created_at,
        })),
        total,
        page,
        pageSize,
      );
    },
    opLogPerm,
  );

  // === Login logs (read-only) ===
  userRouter.get(
    '/api/system/login-logs',
    {
      query: {
        page: { type: 'int' as const, min: 1, default: 1, description: '页码' },
        pageSize: { type: 'int' as const, min: 1, max: 100, default: 10, description: '每页数量' },
        username: { type: 'string' as const, max: 64, description: '用户名筛选' },
        status: { type: 'int' as const, enum: [0, 1], description: '状态 0=失败 1=成功' },
      },
      responses: {
        200: {
          list: {
            type: 'array' as const,
            items: { type: 'object' as const },
            description: '登录日志列表',
          },
          total: { type: 'int' as const, description: '总数' },
          page: { type: 'int' as const, description: '当前页' },
          pageSize: { type: 'int' as const, description: '每页数量' },
          totalPages: { type: 'int' as const, description: '总页数' },
        },
      },
      openapi: {
        summary: '获取登录日志',
        description: '按当前租户查询登录日志，支持用户名和登录结果筛选。',
        tags: ['log'],
        operationId: 'listLoginLogs',
      },
    },
    async (ctx) => {
      const { page, pageSize } = pageOf(ctx.query as Record<string, unknown>);
      const q = ctx.query as unknown as Record<string, string>;
      let query = db.query(LoginLogModel).where('tenant_id', '=', tenantId);
      if (q.username) query = query.where('username', 'LIKE', `%${q.username}%`);
      if (q.status !== undefined) query = query.where('status', '=', Number(q.status));
      const offset = (page - 1) * pageSize;
      const total = await query.count();
      const rows = await query.orderBy('login_at', 'desc').limit(pageSize).offset(offset).list();
      return paginated(
        rows.map((row) => ({
          ...row,
          userId: row.user_id,
          loginMethod: row.login_method,
          loginAt: row.login_at,
          createdAt: row.created_at,
        })),
        total,
        page,
        pageSize,
      );
    },
    opLogPerm,
  );

  userRouter.delete(
    '/api/system/login-logs',
    {
      openapi: {
        summary: '清空登录日志',
        description: '仅管理员可清空当前租户的登录日志，不影响其他租户。',
        tags: ['log'],
        operationId: 'clearLoginLogs',
      },
    },
    async () => {
      await db.query(LoginLogModel).where('tenant_id', '=', tenantId).hardDelete();
      return success(null);
    },
    governance.adminOnlyMiddleware,
    logDeletePerm,
  );

  // === Dashboard stats ===
  userRouter.get(
    '/api/system/dashboard/stats',
    {
      responses: {
        200: {
          userCount: { type: 'int' as const, description: '用户总数' },
          roleCount: { type: 'int' as const, description: '角色总数' },
          todayLogs: { type: 'int' as const, description: '今日操作数' },
          unreadNotices: { type: 'int' as const, description: '未读通知数' },
        },
      },
      openapi: { summary: '获取仪表盘统计', tags: ['dashboard'], operationId: 'getDashboardStats' },
    },
    async (ctx) => {
      const user = ctx.user as { id: string } | undefined;
      const userId = user?.id ?? '';

      const [userCount, roleCount, todayLogs, unreadNotices] = await Promise.all([
        db.query(UserModel).where('tenant_id', '=', tenantId).count(),
        db.query(RoleModel).where('tenant_id', '=', tenantId).count(),
        db
          .query(OperationLogModel)
          .where('tenant_id', '=', tenantId)
          .where('created_at', '>=', new Date(new Date().setHours(0, 0, 0, 0)))
          .count(),
        noticeService.getUnreadCount(userId),
      ]);

      return success({ userCount, roleCount, todayLogs, unreadNotices });
    },
    perm('system:dashboard', 'list'),
  );

  // === Published notices for current user (with read status) ===
  userRouter.get(
    '/api/system/notices/published',
    {
      query: {
        page: { type: 'int' as const, min: 1, default: 1, description: '页码' },
        pageSize: {
          type: 'int' as const,
          min: 1,
          max: 100,
          default: 10,
          description: '每页数量',
        },
      },
      responses: {
        200: {
          items: {
            type: 'array' as const,
            items: { type: 'object' as const },
            description: '通知列表',
          },
          total: { type: 'int' as const, description: '总数' },
          page: { type: 'int' as const, description: '当前页' },
          pageSize: { type: 'int' as const, description: '每页条数' },
          totalPages: { type: 'int' as const, description: '总页数' },
        },
      },
      openapi: {
        summary: '获取已发布通知列表（含已读状态）',
        tags: ['notice'],
        operationId: 'listPublishedNotices',
      },
    },
    async (ctx) => {
      const user = ctx.user as { id: string } | undefined;
      const userId = user?.id ?? '';
      const { page, pageSize } = pageOf(ctx.query as Record<string, unknown>);
      const result = await noticeService.listPublishedForUser(userId, { page, pageSize });
      return success(result);
    },
  );

  // === Batch mark notices as read ===
  userRouter.post(
    '/api/system/notices/batch-read',
    {
      body: {
        ids: {
          type: 'array' as const,
          items: { type: 'uuid' as const },
          required: true,
          min: 1,
          max: 100,
          description: '通知 ID 列表',
        },
      },
      responses: {
        200: {
          code: { type: 'int' as const, description: '业务状态码' },
          message: { type: 'string' as const, description: '响应消息' },
        },
      },
      openapi: {
        summary: '批量标记通知已读',
        tags: ['notice'],
        operationId: 'batchMarkNoticeRead',
      },
    },
    async (ctx) => {
      const user = ctx.user as { id: string } | undefined;
      const userId = user?.id ?? '';
      const ids = ctx.body.ids;

      await noticeService.markBatchRead(userId, ids);
      return success(null);
    },
  );

  // Merge userRouter into main router
  router.merge(userRouter);

  return {
    services: {
      auth: authService,
      user: userService,
      role: roleService,
      menu: menuService,
      dept: deptService,
      post: postService,
      dict: dictService,
      config: configService,
      notice: noticeService,
      permissionLoader,
      menuTreeBuilder,
      passkey: passkeyService,
      tag: tagService,
      governance,
    },
    liveAuthMiddleware: authMiddleware,
    operationLogMiddleware: opLogMiddleware,
    router,
    async init() {
      await permissionLoader.loadAll();
    },
  };
}
