import { existsSync } from 'node:fs';
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
/**
 * Skill 管理服务 — 已安装 Skills 的 CRUD、启用/禁用、安装/卸载/同步
 * 数据存储在 ai_skill 表，安装时从 skillhub 下载 zip 并解压
 */
import type { Database } from '@ventostack/database';
import { type EventBus, defineEvent } from '@ventostack/events';
import { readZipEntries } from '@ventostack/file2md';
import { createSkillStoreService } from './skill-store';
import type { SkillStoreService } from './skill-store';

// ---- Types ----

export interface SkillItem {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  iconUrl: string | null;
  source: string;
  sourceUrl: string | null;
  latestVersion: string | null;
  installedVersion: string | null;
  changelog: string | null;
  fileTree: unknown;
  skillMdContent: string | null;
  readmeContent: string | null;
  evaluation: unknown;
  securityReports: unknown;
  labels: unknown;
  stats: unknown;
  owner: unknown;
  enabled: boolean;
  installedAt: string | null;
  lastSyncedAt: string | null;
  hasUpdate: boolean;
  tenantId: string;
  createdAt: string;
  updatedAt: string;
}

export interface InstallFromStoreParams {
  slug: string;
  version?: string;
  tenantId: string;
}

export interface SkillServiceDeps {
  db: Database;
  eventBus?: EventBus;
  storeService?: SkillStoreService;
  storagePath?: string;
}

export function createSkillService(deps: SkillServiceDeps) {
  const { db, eventBus } = deps;
  const store = deps.storeService ?? createSkillStoreService();
  const storagePath = deps.storagePath ?? './data/skills';

  // ---- Helpers ----

  function mapSkill(r: Record<string, unknown>): SkillItem {
    const installed = r.installed_version as string | null;
    const latest = r.latest_version as string | null;
    return {
      id: r.id as string,
      slug: r.slug as string,
      name: r.name as string,
      description: (r.description as string) ?? null,
      iconUrl: (r.icon_url as string) ?? null,
      source: r.source as string,
      sourceUrl: (r.source_url as string) ?? null,
      latestVersion: latest,
      installedVersion: installed,
      changelog: (r.changelog as string) ?? null,
      fileTree: typeof r.file_tree === 'string' ? JSON.parse(r.file_tree) : r.file_tree,
      skillMdContent: (r.skill_md_content as string) ?? null,
      readmeContent: (r.readme_content as string) ?? null,
      evaluation: r.evaluation,
      securityReports: r.security_reports,
      labels: r.labels,
      stats: r.stats,
      owner: r.owner,
      enabled: (r.enabled as boolean) ?? true,
      installedAt:
        r.installed_at instanceof Date
          ? r.installed_at.toISOString()
          : ((r.installed_at as string) ?? null),
      lastSyncedAt:
        r.last_synced_at instanceof Date
          ? r.last_synced_at.toISOString()
          : ((r.last_synced_at as string) ?? null),
      hasUpdate: !!installed && !!latest && installed !== latest,
      tenantId: r.tenant_id as string,
      createdAt:
        r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at ?? ''),
      updatedAt:
        r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at ?? ''),
    };
  }

  // ---- CRUD ----

  async function list(
    tenantId: string,
    params?: { source?: string; enabled?: boolean; page?: number; pageSize?: number },
  ): Promise<{ list: SkillItem[]; total: number }> {
    const page = params?.page ?? 1;
    const pageSize = params?.pageSize ?? 50;
    const offset = (page - 1) * pageSize;
    const conditions: string[] = ['tenant_id = $1'];
    const values: unknown[] = [tenantId];
    let idx = 2;

    if (params?.source) {
      conditions.push(`source = $${idx++}`);
      values.push(params.source);
    }
    if (params?.enabled !== undefined) {
      conditions.push(`enabled = $${idx++}`);
      values.push(params.enabled);
    }

    const where = conditions.join(' AND ');

    const countRows = (await db.raw(
      `SELECT COUNT(*) as cnt FROM ai_skill WHERE ${where}`,
      values,
    )) as Array<Record<string, unknown>>;
    const total = Number(countRows[0]?.cnt ?? 0);

    const rows = (await db.raw(
      `SELECT * FROM ai_skill WHERE ${where} ORDER BY updated_at DESC LIMIT $${idx} OFFSET $${idx + 1}`,
      [...values, pageSize, offset],
    )) as Array<Record<string, unknown>>;

    return { list: rows.map(mapSkill), total };
  }

  async function getById(id: string, tenantId: string): Promise<SkillItem | null> {
    const rows = (await db.raw('SELECT * FROM ai_skill WHERE id = $1 AND tenant_id = $2', [
      id,
      tenantId,
    ])) as Array<Record<string, unknown>>;
    return rows[0] ? mapSkill(rows[0]) : null;
  }

  async function getBySlug(slug: string, tenantId: string): Promise<SkillItem | null> {
    const rows = (await db.raw('SELECT * FROM ai_skill WHERE slug = $1 AND tenant_id = $2', [
      slug,
      tenantId,
    ])) as Array<Record<string, unknown>>;
    return rows[0] ? mapSkill(rows[0]) : null;
  }

  async function setEnabled(id: string, tenantId: string, enabled: boolean): Promise<void> {
    await db.raw(
      'UPDATE ai_skill SET enabled = $1, updated_at = NOW() WHERE id = $2 AND tenant_id = $3',
      [enabled, id, tenantId],
    );
    // 联动：禁用 skill 时，关闭关联 agent 的该 skill
    if (!enabled) {
      await db.raw(
        'UPDATE ai_agent_skill SET enabled = FALSE WHERE skill_id = $1 AND tenant_id = $2',
        [id, tenantId],
      );
    }
    await eventBus?.emit(defineEvent('ai.skill.updated'), { id, enabled, tenantId });
  }

  async function uninstall(id: string, tenantId: string): Promise<void> {
    const skill = await getById(id, tenantId);
    if (!skill) return;
    // 清理文件
    const skillDir = join(storagePath, skill.slug);
    if (existsSync(skillDir)) {
      await rm(skillDir, { recursive: true, force: true }).catch(() => {});
    }
    // 删除关联
    await db.raw('DELETE FROM ai_agent_skill WHERE skill_id = $1 AND tenant_id = $2', [
      id,
      tenantId,
    ]);
    // 清理 agent JSON 悬空引用（ai_agent.skill_ids）
    await db.raw(
      `UPDATE ai_agent
       SET skill_ids = (
         SELECT COALESCE(json_agg(elem), '[]')
         FROM jsonb_array_elements_text(skill_ids::jsonb) elem
         WHERE elem <> $1
       ), updated_at = NOW()
       WHERE tenant_id = $2 AND skill_ids IS NOT NULL`,
      [id, tenantId],
    );
    await db.raw('DELETE FROM ai_skill WHERE id = $1 AND tenant_id = $2', [id, tenantId]);
    await eventBus?.emit(defineEvent('ai.skill.uninstalled'), { id, slug: skill.slug, tenantId });
  }

  // ---- Install from Store ----

  async function installFromStore(params: InstallFromStoreParams): Promise<SkillItem> {
    const { slug, tenantId } = params;

    validateSlug(slug);

    // 检查是否已安装
    const existing = await getBySlug(slug, tenantId);
    if (existing) {
      throw new Error(`Skill "${slug}" 已安装 (v${existing.installedVersion})`);
    }

    // 获取详情
    const detail = await store.getDetail(slug);
    const version = params.version ?? detail.latestVersion.version;

    // 获取文件树
    const files = await store.getFiles(slug, version);

    // 获取 SKILL.md 内容
    let skillMdContent: string | null = null;
    try {
      skillMdContent = await store.getFileContent(slug, 'SKILL.md', version);
    } catch {
      /* optional */
    }

    // 获取 README.md 内容
    let readmeContent: string | null = null;
    try {
      readmeContent = await store.getFileContent(slug, 'README.md', version);
    } catch {
      /* optional */
    }

    // 获取评估报告
    const evaluation = await store.getEvaluation(slug);

    // 下载 zip 到本地
    const skillDir = join(storagePath, slug, version);
    await mkdir(skillDir, { recursive: true });
    try {
      const zipBuffer = await store.downloadZip(slug, version);
      await writeFile(join(skillDir, `${slug}.zip`), zipBuffer);
    } catch {
      // zip 下载失败不阻塞安装
    }

    if (skillMdContent) {
      await writeFile(join(skillDir, 'SKILL.md'), skillMdContent, 'utf-8');
    }
    if (readmeContent) {
      await writeFile(join(skillDir, 'README.md'), readmeContent, 'utf-8');
    }

    // 写入文件内容到本地
    for (const file of files) {
      if (file.path === 'SKILL.md' || file.path === 'README.md') continue; // 已获取
      try {
        const content = await store.getFileContent(slug, file.path, version);
        const filePath = join(skillDir, file.path);
        await mkdir(join(filePath, '..'), { recursive: true }).catch(() => {});
        await writeFile(filePath, content, 'utf-8');
      } catch {
        // 单文件失败不阻塞
      }
    }

    const id = crypto.randomUUID();
    await db.raw(
      `INSERT INTO ai_skill (id, slug, name, description, icon_url, source, source_url,
        latest_version, installed_version, changelog, file_tree, skill_md_content, readme_content,
        evaluation, security_reports, labels, stats, owner, enabled, installed_at, last_synced_at, tenant_id)
       VALUES ($1,$2,$3,$4,$5,'skillhub',$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,TRUE,NOW(),NOW(),$18)`,
      [
        id,
        slug,
        detail.displayName,
        detail.summary,
        detail.iconUrl,
        detail.owner.displayName ? `https://api.skillhub.cn/${detail.owner.handle}` : null,
        detail.latestVersion.version,
        version,
        detail.latestVersion.changelog,
        JSON.stringify(files),
        skillMdContent,
        readmeContent,
        evaluation ? JSON.stringify(evaluation) : null,
        JSON.stringify(detail.securityReports),
        JSON.stringify(detail.labels),
        JSON.stringify(detail.stats),
        JSON.stringify(detail.owner),
        tenantId,
      ],
    );

    await eventBus?.emit(defineEvent('ai.skill.installed'), { id, slug, version, tenantId });
    return (await getById(id, tenantId))!;
  }

  // ---- Sync / Update ----

  async function syncSkill(
    id: string,
    tenantId: string,
  ): Promise<{ updated: boolean; oldVersion: string | null; newVersion: string | null }> {
    const skill = await getById(id, tenantId);
    if (!skill) throw new Error('Skill not found');

    const detail = await store.getDetail(skill.slug);
    const latestVersion = detail.latestVersion.version;

    if (compareVersions(latestVersion, skill.installedVersion) <= 0) {
      // 已是最新（或安装版本更新）→ 仅更新元数据
      await db.raw(
        `UPDATE ai_skill SET latest_version = $1, stats = $2, evaluation = $3, security_reports = $4, last_synced_at = NOW(), updated_at = NOW()
         WHERE id = $5 AND tenant_id = $6`,
        [
          latestVersion,
          JSON.stringify(detail.stats),
          JSON.stringify(await store.getEvaluation(skill.slug)),
          JSON.stringify(detail.securityReports),
          id,
          tenantId,
        ],
      );
      return { updated: false, oldVersion: skill.installedVersion, newVersion: latestVersion };
    }

    // 有新版本 → 更新 latest_version，不自动升级
    await db.raw(
      `UPDATE ai_skill SET latest_version = $1, stats = $2, security_reports = $3, last_synced_at = NOW(), updated_at = NOW()
       WHERE id = $4 AND tenant_id = $5`,
      [latestVersion, JSON.stringify(detail.stats), JSON.stringify(detail.securityReports), id, tenantId],
    );

    return { updated: true, oldVersion: skill.installedVersion, newVersion: latestVersion };
  }

  async function upgrade(id: string, tenantId: string): Promise<SkillItem> {
    const skill = await getById(id, tenantId);
    if (!skill) throw new Error('Skill not found');
    if (!skill.latestVersion) throw new Error('No latest version available');
    if (compareVersions(skill.latestVersion, skill.installedVersion) <= 0)
      throw new Error('Already on latest version');

    const newVersion = skill.latestVersion;
    const files = await store.getFiles(skill.slug, newVersion);

    let skillMdContent: string | null = null;
    try {
      skillMdContent = await store.getFileContent(skill.slug, 'SKILL.md', newVersion);
    } catch {}

    let readmeContent: string | null = null;
    try {
      readmeContent = await store.getFileContent(skill.slug, 'README.md', newVersion);
    } catch {}

    const evaluation = await store.getEvaluation(skill.slug);
    const detail = await store.getDetail(skill.slug);

    // 下载新版本
    const skillDir = join(storagePath, skill.slug, newVersion);
    await mkdir(skillDir, { recursive: true });
    try {
      const zipBuffer = await store.downloadZip(skill.slug, newVersion);
      await writeFile(join(skillDir, `${skill.slug}.zip`), zipBuffer);
    } catch {}

    await db.raw(
      `UPDATE ai_skill SET installed_version = $1, file_tree = $2, skill_md_content = $3, readme_content = $4,
       evaluation = $5, changelog = $6, last_synced_at = NOW(), updated_at = NOW()
       WHERE id = $7 AND tenant_id = $8`,
      [
        newVersion,
        JSON.stringify(files),
        skillMdContent,
        readmeContent,
        evaluation ? JSON.stringify(evaluation) : null,
        detail.latestVersion.changelog,
        id,
        tenantId,
      ],
    );

    await eventBus?.emit(defineEvent('ai.skill.upgraded'), {
      id,
      slug: skill.slug,
      oldVersion: skill.installedVersion,
      newVersion,
      tenantId,
    });
    return (await getById(id, tenantId))!;
  }

  async function checkUpdates(
    tenantId: string,
  ): Promise<Array<{ id: string; slug: string; currentVersion: string; latestVersion: string }>> {
    const { list: skills } = await list(tenantId, { enabled: true });
    const updates: Array<{
      id: string;
      slug: string;
      currentVersion: string;
      latestVersion: string;
    }> = [];

    for (const skill of skills) {
      try {
        const detail = await store.getDetail(skill.slug);
        if (compareVersions(detail.latestVersion.version, skill.installedVersion) > 0) {
          // 更新 latest_version（带 tenant 条件）
          await db.raw(
            'UPDATE ai_skill SET latest_version = $1, last_synced_at = NOW() WHERE id = $2 AND tenant_id = $3',
            [detail.latestVersion.version, skill.id, tenantId],
          );
          updates.push({
            id: skill.id,
            slug: skill.slug,
            currentVersion: skill.installedVersion ?? '',
            latestVersion: detail.latestVersion.version,
          });
        }
      } catch {
        // 单个失败不阻塞
      }
    }

    return updates;
  }

  // ---- Upload (zip) ----

  async function installFromUpload(params: {
    slug: string;
    name: string;
    description?: string | undefined;
    version?: string | undefined;
    zipBuffer: Buffer;
    tenantId: string;
    filesOverride?: Array<{ path: string; content: Buffer }>;
    skillMdContentOverride?: string;
    readmeContentOverride?: string | null;
    fileTreeOverride?: Array<{ path: string; size: number }>;
  }): Promise<SkillItem> {
    const { slug, name, tenantId } = params;
    const version = params.version ?? '1.0.0';

    validateSlug(slug);

    const existing = await getBySlug(slug, tenantId);
    if (existing) throw new Error(`Skill "${slug}" 已安装`);

    // 解压到本地
    const skillDir = join(storagePath, slug, version);
    await mkdir(skillDir, { recursive: true });

    // 在线创建模式：直接使用 override 文件
    if (params.filesOverride) {
      const files = params.fileTreeOverride ?? [];
      const skillDirResolved = resolve(skillDir);
      for (const f of params.filesOverride) {
        // 路径防护：仅允许 skillDir 内的相对路径（resolve 后 + 分隔符边界）
        const fullPath = resolve(join(skillDirResolved, f.path));
        if (fullPath !== skillDirResolved && !fullPath.startsWith(skillDirResolved + sep)) {
          throw new Error(`非法文件路径：${f.path}，拒绝写入`);
        }
        await mkdir(dirname(fullPath), { recursive: true });
        await writeFile(fullPath, f.content);
        if (!files.find((x) => x.path === f.path)) {
          files.push({ path: f.path, size: f.content.length });
        }
      }
      const skillMdContent = params.skillMdContentOverride ?? '';
      const readmeContent = params.readmeContentOverride ?? null;

      const id = crypto.randomUUID();
      await db.raw(
        `INSERT INTO ai_skill (id, slug, name, description, source, file_tree, skill_md_content, readme_content, installed_version, enabled, installed_at, tenant_id)
         VALUES ($1,$2,$3,$4,'upload',$5,$6,$7,$8,TRUE,NOW(),$9)`,
        [
          id,
          slug,
          name,
          params.description ?? null,
          JSON.stringify(files),
          skillMdContent,
          readmeContent,
          version,
          tenantId,
        ],
      );
      await eventBus?.emit(defineEvent('ai.skill.installed'), { id, slug, source: 'upload', tenantId });
      return (await getById(id, tenantId))!;
    }

    // 使用内置 ZIP 解析器解压
    const entries = readZipEntries(params.zipBuffer);

    // 防 zip bomb：限制条目总数与单条目解压大小
    const MAX_ZIP_ENTRIES = 500;
    const MAX_ENTRY_SIZE = 20 * 1024 * 1024; // 20MB
    if (entries.length > MAX_ZIP_ENTRIES) {
      throw new Error(`ZIP 包条目过多（超过 ${MAX_ZIP_ENTRIES} 个），拒绝安装`);
    }
    for (const e of entries) {
      if (e.data.length > MAX_ENTRY_SIZE) {
        throw new Error(`ZIP 包中 ${e.name} 过大，拒绝安装`);
      }
    }

    // 预检: 检查是否包含 SKILL.md（可能在子目录中）
    const skillMdEntry = entries.find((e) => e.name === 'SKILL.md' || e.name.endsWith('/SKILL.md'));
    if (!skillMdEntry) {
      throw new Error('ZIP 包中缺少 SKILL.md 文件，无法安装');
    }

    // 检测是否有公共根目录前缀（如 my-skill/SKILL.md → "my-skill"）
    // 只有当所有条目共享同一个第一层目录时才去掉前缀
    const fileEntries = entries.filter((e) => !e.name.endsWith('/'));
    let stripPrefix = '';
    if (fileEntries.length > 0) {
      const firstSegments = new Set(
        fileEntries.map((e) => {
          const idx = e.name.indexOf('/');
          return idx > 0 ? e.name.slice(0, idx) : '';
        }),
      );
      // 所有文件共享同一个第一层目录 → 这是 ZIP 包装目录，需要去掉
      if (firstSegments.size === 1 && !firstSegments.has('')) {
        stripPrefix = firstSegments.values().next().value!;
      }
    }

    // 写入所有文件到磁盘
    const skillDirResolved = resolve(skillDir);
    const files: Array<{ path: string; size: number }> = [];
    for (const entry of fileEntries) {
      let entryPath = entry.name;
      if (stripPrefix && entryPath.startsWith(`${stripPrefix}/`)) {
        entryPath = entryPath.slice(stripPrefix.length + 1);
      }
      if (!entryPath) continue;

      // zip-slip 防护：确保解压路径仍在 skillDir 内（resolve 后 + 分隔符边界）
      const fullPath = resolve(join(skillDirResolved, entryPath));
      if (fullPath !== skillDirResolved && !fullPath.startsWith(skillDirResolved + sep)) {
        throw new Error(`ZIP 包包含非法路径：${entry.name}，拒绝安装`);
      }
      await mkdir(dirname(fullPath), { recursive: true });
      await writeFile(fullPath, entry.data);
      files.push({ path: entryPath, size: entry.data.length });
    }

    // 读取 SKILL.md
    const skillMdContent = skillMdEntry.data.toString('utf-8');

    // 读取 README.md
    const readmeEntry = entries.find(
      (e) => e.name === 'README.md' || e.name.endsWith('/README.md'),
    );
    const readmeContent = readmeEntry ? readmeEntry.data.toString('utf-8') : null;

    const id = crypto.randomUUID();
    await db.raw(
      `INSERT INTO ai_skill (id, slug, name, description, source, file_tree, skill_md_content, readme_content, installed_version, enabled, installed_at, tenant_id)
       VALUES ($1,$2,$3,$4,'upload',$5,$6,$7,$8,TRUE,NOW(),$9)`,
      [
        id,
        slug,
        name,
        params.description ?? null,
        JSON.stringify(files),
        skillMdContent,
        readmeContent,
        version,
        tenantId,
      ],
    );

    await eventBus?.emit(defineEvent('ai.skill.installed'), { id, slug, source: 'upload', tenantId });
    return (await getById(id, tenantId))!;
  }

  // ---- Rescan file tree from disk (for uploaded skills with stale data) ----

  async function rescanFileTree(
    skillId: string,
    tenantId: string,
  ): Promise<Array<{ path: string; size: number }>> {
    const skill = await getById(skillId, tenantId);
    if (!skill) return [];
    const skillDir = join(storagePath, skill.slug, skill.installedVersion ?? '1.0.0');
    if (!existsSync(skillDir)) return [];

    const files: Array<{ path: string; size: number }> = [];
    async function walk(dir: string, rel: string) {
      const items = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const item of items) {
        const itemRel = rel ? `${rel}/${item.name}` : item.name;
        if (item.isDirectory()) {
          await walk(join(dir, item.name), itemRel);
        } else {
          const s = await stat(join(dir, item.name)).catch(() => null);
          files.push({ path: itemRel, size: s?.size ?? 0 });
        }
      }
    }
    await walk(skillDir, '');

    // 更新 DB 中的 file_tree
    await db.raw('UPDATE ai_skill SET file_tree = $1 WHERE id = $2 AND tenant_id = $3', [
      JSON.stringify(files),
      skillId,
      tenantId,
    ]);
    return files;
  }

  // ---- File content access ----

  async function getFileContent(
    skillId: string,
    filePath: string,
    tenantId: string,
  ): Promise<string | null> {
    const skill = await getById(skillId, tenantId);
    if (!skill) return null;

    // 优先从 DB 读取
    if (filePath === 'SKILL.md' && skill.skillMdContent) return skill.skillMdContent;
    if (filePath === 'README.md' && skill.readmeContent) return skill.readmeContent;

    // 从本地文件系统读取（路径防护：resolve 后必须在 skill 目录内）
    const version = skill.installedVersion ?? '1.0.0';
    const skillDir = resolve(storagePath, skill.slug, version);
    const localPath = resolve(join(skillDir, filePath));
    if (localPath !== skillDir && !localPath.startsWith(skillDir + sep)) {
      return null;
    }
    if (existsSync(localPath)) {
      return Bun.file(localPath).text();
    }

    // 如果本地没有，尝试从商店获取
    if (skill.source === 'skillhub') {
      try {
        return await store.getFileContent(skill.slug, filePath, version);
      } catch {
        return null;
      }
    }

    return null;
  }

  async function writeFileContent(
    skillId: string,
    filePath: string,
    content: string,
    tenantId: string,
  ): Promise<boolean> {
    const skill = await getById(skillId, tenantId);
    if (!skill) return false;
    if (skill.source !== 'upload') throw new Error('仅上传安装的技能支持编辑文件');

    const version = skill.installedVersion ?? '1.0.0';
    const skillDir = resolve(storagePath, skill.slug, version);
    const localPath = resolve(join(skillDir, filePath));
    // 路径防护：仅允许写入 skill 目录内
    if (localPath !== skillDir && !localPath.startsWith(skillDir + sep)) {
      throw new Error(`非法文件路径：${filePath}`);
    }
    await mkdir(dirname(localPath), { recursive: true });
    await writeFile(localPath, content, 'utf-8');

    // 如果是 SKILL.md 或 README.md，同步更新 DB
    if (filePath === 'SKILL.md') {
      await db.raw('UPDATE ai_skill SET skill_md_content = $1, updated_at = NOW() WHERE id = $2', [
        content,
        skillId,
      ]);
    } else if (filePath === 'README.md') {
      await db.raw('UPDATE ai_skill SET readme_content = $1, updated_at = NOW() WHERE id = $2', [
        content,
        skillId,
      ]);
    }
    return true;
  }

  return {
    list,
    getById,
    getBySlug,
    setEnabled,
    uninstall,
    installFromStore,
    installFromUpload,
    syncSkill,
    upgrade,
    checkUpdates,
    getFileContent,
    rescanFileTree,
    writeFileContent,
  };
}

// ---- File tree scanner ----

/** slug 合法性校验：仅允许字母数字与 ._-，防止路径穿越 */
function validateSlug(slug: string): void {
  if (!slug || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(slug)) {
    throw new Error(`非法 slug：${slug}`);
  }
}

/** 版本号数值比较：1.10 > 1.9；非法分段按 0 处理 */
function compareVersions(a: string | null | undefined, b: string | null | undefined): number {
  const pa = (a ?? "").split(".").map((s) => Number.parseInt(s, 10) || 0);
  const pb = (b ?? "").split(".").map((s) => Number.parseInt(s, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

async function scanDir(
  dirPath: string,
  basePath?: string,
): Promise<Array<{ path: string; size: number }>> {
  const results: Array<{ path: string; size: number }> = [];
  const items = await readdir(dirPath, { withFileTypes: true }).catch(() => []);

  for (const item of items) {
    const fullPath = join(dirPath, item.name);
    const relativePath = basePath ? `${basePath}/${item.name}` : item.name;

    if (item.name === '.git' || item.name === 'node_modules') continue;

    if (item.isDirectory()) {
      const children = await scanDir(fullPath, relativePath);
      results.push(...children);
    } else {
      const stats = await stat(fullPath).catch(() => null);
      results.push({ path: relativePath, size: stats?.size ?? 0 });
    }
  }

  return results;
}
