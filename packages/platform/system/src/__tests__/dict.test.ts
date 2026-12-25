/**
 * @ventostack/system - DictService 测试
 */

import { describe, expect, test } from 'bun:test';
import { createDictService } from '../services/dict';
import { createMockDatabase, createMockExecutor, createTestCache } from './helpers';

function setup() {
  const mockExec = createMockExecutor();
  const { db, registerModel, calls } = createMockDatabase(mockExec);
  registerModel('sys_dict_type', 'sys_dict_type', true);
  registerModel('sys_dict_data', 'sys_dict_data', true);
  const cache = createTestCache();
  const dictService = createDictService({ db, cache, tenantId: 'default' });
  return { dictService, executor: mockExec.executor, calls, results: mockExec.results, cache };
}

describe('DictService', () => {
  test('createType inserts dict type', async () => {
    const s = setup();
    s.results.set('INSERT', [{ id: 'dt1' }]);
    const result = await s.dictService.createType({ name: '状态', code: 'status' });
    expect(result.id).toBeTruthy();
    const insert = s.calls.find((call) => call.text.includes('INSERT INTO sys_dict_type'));
    expect(insert?.params).toContain(false);
  });

  test('createType can explicitly enable public access', async () => {
    const s = setup();
    await s.dictService.createType({ name: '公开状态', code: 'public_status', isPublic: true });
    const insert = s.calls.find((call) => call.text.includes('INSERT INTO sys_dict_type'));
    expect(insert?.params).toContain(true);
  });

  test('createData inserts dict data', async () => {
    const s = setup();
    s.results.set('sys_dict_type WHERE tenant_id', [{ is_system: false }]);
    const result = await s.dictService.createData({
      typeCode: 'status',
      label: '启用',
      value: '1',
    });
    expect(result.id).toBeTruthy();
  });

  test('createData persists color style and remark', async () => {
    const s = setup();
    s.results.set('sys_dict_type WHERE tenant_id', [{ is_system: false }]);
    await s.dictService.createData({
      typeCode: 'status',
      label: '启用',
      value: '1',
      cssClass: '#52c41a',
      remark: '启用状态',
    });
    const insert = s.calls.find((call) => call.text.includes('INSERT INTO sys_dict_data'));
    expect(insert?.params).toContain('#52c41a');
    expect(insert?.params).toContain('启用状态');
  });

  test('updateData persists color style and remark', async () => {
    const s = setup();
    s.results.set('SELECT', [{ type_code: 'status', is_system: false }]);
    await s.dictService.updateData('dd1', {
      cssClass: '#1677ff',
      remark: '主色',
    });
    const update = s.calls.find((call) => call.text.includes('UPDATE sys_dict_data'));
    expect(update?.params).toContain('#1677ff');
    expect(update?.params).toContain('主色');
  });

  test('listDataByType returns cached data', async () => {
    const s = setup();
    s.results.set('SELECT', [
      { id: 'dd1', type_code: 'status', label: '启用', value: '1', sort: 0 },
    ]);
    const data = await s.dictService.listDataByType('status');
    expect(data.length).toBe(1);
    expect(data[0].label).toBe('启用');
  });

  test('listDataByType returns empty for unknown type', async () => {
    const s = setup();
    const data = await s.dictService.listDataByType('nonexistent');
    expect(data.length).toBe(0);
  });

  test('refreshCache clears cached data', async () => {
    const s = setup();
    s.results.set('SELECT', [{ id: 'dd1', type_code: 'status', label: '启用', value: '1' }]);
    // First call populates cache
    await s.dictService.listDataByType('status');
    // Refresh
    await s.dictService.refreshCache('status');
    // Second call should re-query
    await s.dictService.listDataByType('status');
  });

  test('updateType updates dict type', async () => {
    const s = setup();
    // Mock the SELECT to return non-system type
    s.results.set('SELECT', [{ is_system: false }]);
    await s.dictService.updateType('status', { name: '状态v2' });
    expect(s.calls.some((c) => c.text.includes('UPDATE'))).toBe(true);
  });

  test('updateType rejects system dict type', async () => {
    const s = setup();
    // Mock the SELECT to return system type
    s.results.set('SELECT', [{ is_system: true }]);
    await expect(s.dictService.updateType('sys_status', { name: '状态v2' })).rejects.toThrow(
      '系统内置字典类型不可修改',
    );
  });

  test('system dict type allows updating only its public access policy', async () => {
    const s = setup();
    s.results.set('SELECT', [{ is_system: true }]);
    await s.dictService.updateType('sys_status', { isPublic: true });
    const update = s.calls.find((call) => call.text.includes('UPDATE sys_dict_type'));
    expect(update?.params).toContain(true);
  });

  test('isTypePublic requires same tenant, enabled status and explicit public flag', async () => {
    const s = setup();
    s.results.set('SELECT', [{ is_public: true }]);
    expect(await s.dictService.isTypePublic('public_status')).toBe(true);
    const select = s.calls.find((call) => call.text.includes('FROM sys_dict_type'));
    expect(select?.text).toContain('tenant_id');
    expect(select?.text).toContain('status');
    expect(select?.params).toContain('default');
  });

  test('deleteType removes dict type', async () => {
    const s = setup();
    // Mock the SELECT to return non-system type
    s.results.set('SELECT', [{ is_system: false }]);
    await s.dictService.deleteType('status');
    expect(s.calls.some((c) => c.text.includes('DELETE'))).toBe(true);
  });

  test('deleteType rejects system dict type', async () => {
    const s = setup();
    // Mock the SELECT to return system type
    s.results.set('SELECT', [{ is_system: true }]);
    await expect(s.dictService.deleteType('sys_status')).rejects.toThrow('系统内置字典类型不可删除');
  });

  test('updateData rejects system dict data', async () => {
    const s = setup();
    // Mock the SELECT to return system data
    s.results.set('SELECT', [{ type_code: 'sys_status', is_system: true }]);
    await expect(s.dictService.updateData('dd1', { label: '新标签' })).rejects.toThrow(
      '系统内置字典数据不可修改',
    );
  });

  test('deleteData rejects system dict data', async () => {
    const s = setup();
    // Mock the SELECT to return system data
    s.results.set('SELECT', [{ type_code: 'sys_status', is_system: true }]);
    await expect(s.dictService.deleteData('dd1')).rejects.toThrow('系统内置字典数据不可删除');
  });

  // ===== 404 回归：不存在的资源统一返回 NotFoundError =====

  test('updateType on missing type throws 404', async () => {
    const s = setup();
    s.results.set('SELECT', []);
    await expect(s.dictService.updateType('nonexistent', { name: 'x' })).rejects.toThrow(
      '字典类型不存在',
    );
  });

  test('deleteType on missing type throws 404', async () => {
    const s = setup();
    s.results.set('SELECT', []);
    await expect(s.dictService.deleteType('nonexistent')).rejects.toThrow('字典类型不存在');
  });

  test('updateData on missing data throws 404', async () => {
    const s = setup();
    s.results.set('SELECT', []);
    await expect(s.dictService.updateData('dd404', { label: 'x' })).rejects.toThrow('字典数据不存在');
  });

  test('deleteData on missing data throws 404', async () => {
    const s = setup();
    s.results.set('SELECT', []);
    await expect(s.dictService.deleteData('dd404')).rejects.toThrow('字典数据不存在');
  });
});
