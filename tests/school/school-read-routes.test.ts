/**
 * HCOS-F22 | Route đọc cấu trúc trường (GET /api/school/classes, /api/school/sync-status). Không cần PostgreSQL.
 */
import { describe, expect, it, vi } from 'vitest';

import { buildSchoolRoutes } from '../../services/api/src/http/school-routes';
import type { RouteInput } from '../../services/api/src/http/clinical-routes';
import { StudentSyncError } from '../../services/api/src/school/student-sync.service';

const ctx = { userSubject: 'admin-1', tenantId: '00000000-0000-4000-8000-0000000000a1' };
const input = (): RouteInput => ({ req: {} as never, url: new URL('http://x'), ctx: ctx as never, readBody: async () => undefined });

function routeFor(method: string, path: string, read: unknown) {
  const routes = buildSchoolRoutes(undefined, read as never);
  const r = routes.find((x) => x.method === method && x.pattern.join('/') === path);
  if (!r) throw new Error(`no route ${method} ${path}`);
  return r.handler;
}

describe('GET /api/school/classes', () => {
  it('200 và trả danh sách lớp không có họ tên học sinh', async () => {
    const rows = [{ class_id: 'c1', name: 'G1-A', school_year: '2026-2027', grade_band: 'primary', campus_id: 'p1', campus_name: 'North', active_students: 4 }];
    const read = { listClasses: vi.fn(async () => rows), listSyncStatus: vi.fn() };
    const r = await routeFor('GET', 'api/school/classes', read)(input(), undefined as never);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ data: rows });
    expect(JSON.stringify(r.body)).not.toMatch(/full_name|eduos_id|managebac_id/);
  });

  it('không phải quản trị tổ chức: 403 NOT_TENANT_ADMIN', async () => {
    const read = { listClasses: async () => { throw new StudentSyncError('NOT_TENANT_ADMIN', 'x'); }, listSyncStatus: vi.fn() };
    const r = await routeFor('GET', 'api/school/classes', read)(input(), undefined as never);
    expect(r.status).toBe(403);
    expect(r.body).toEqual({ error: 'NOT_TENANT_ADMIN' });
  });

  it('lỗi không rõ nguồn gốc: ném tiếp để máy chủ trả 500', async () => {
    const read = { listClasses: async () => { throw new TypeError('boom'); }, listSyncStatus: vi.fn() };
    await expect(routeFor('GET', 'api/school/classes', read)(input(), undefined as never)).rejects.toThrow('boom');
  });
});

describe('GET /api/school/sync-status', () => {
  it('200 với trạng thái đồng bộ gần nhất của từng trường', async () => {
    const rows = [{ school_id: 's1', name: 'Demo', is_training: true, run_status: null }];
    const read = { listClasses: vi.fn(), listSyncStatus: vi.fn(async () => rows) };
    const r = await routeFor('GET', 'api/school/sync-status', read)(input(), undefined as never);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ data: rows });
  });
});
