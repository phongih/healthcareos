/**
 * HCOS-F22 | Lịch đồng bộ EduOS (02:00 giờ VN), route quản trị và ánh xạ lỗi. Không cần PostgreSQL.
 */
import { describe, expect, it, vi } from 'vitest';

import { vnDayHour, shouldRunNow, SchoolSyncJob, SYNC_HOUR_VN } from '../../services/api/src/school/school-sync-job';
import { StudentSyncError } from '../../services/api/src/school/student-sync.service';
import { EduosSyncError } from '../../services/api/src/integration/eduos-students';
import { buildSchoolRoutes } from '../../services/api/src/http/school-routes';
import type { RouteInput } from '../../services/api/src/http/clinical-routes';

// 02:30 giờ Việt Nam ngày 29/11/2026 = 19:30 UTC ngày 28/11/2026.
const AT_0230_VN = new Date('2026-11-28T19:30:00Z');
const AT_0159_VN = new Date('2026-11-28T18:59:00Z');

describe('lịch đồng bộ theo giờ Việt Nam', () => {
  it('vnDayHour đổi UTC sang ngày và giờ VN', () => {
    expect(vnDayHour(AT_0230_VN)).toEqual({ day: '2026-11-29', hour: 2 });
    expect(vnDayHour(AT_0159_VN)).toEqual({ day: '2026-11-29', hour: 1 });
  });

  it('chạy đúng trong giờ 02, một lần mỗi ngày', () => {
    expect(SYNC_HOUR_VN).toBe(2);
    expect(shouldRunNow(AT_0230_VN, null)).toBe(true);
    expect(shouldRunNow(AT_0230_VN, '2026-11-29')).toBe(false);
    expect(shouldRunNow(AT_0230_VN, '2026-11-28')).toBe(true);
    expect(shouldRunNow(AT_0159_VN, null)).toBe(false);
  });
});

describe('SchoolSyncJob', () => {
  it('thiếu cấu hình EduOS: bỏ lượt, không gọi đồng bộ, và thử lại ở lượt sau trong cùng giờ', async () => {
    const syncSchool = vi.fn();
    const config = vi.fn(() => {
      throw new EduosSyncError('CONFIG', 'EDUOS_API_KEY thiếu');
    });
    const pool = { connect: vi.fn() } as never;
    const job = new SchoolSyncJob({ pool, sync: { syncSchool } as never, config, clock: () => AT_0230_VN, log: () => {} });

    await job.tick();
    await job.tick();

    expect(config).toHaveBeenCalledTimes(2);
    expect(syncSchool).not.toHaveBeenCalled();
  });

  it('ngoài giờ 02: tick không đọc cấu hình và không chạy gì', async () => {
    const config = vi.fn();
    const job = new SchoolSyncJob({ pool: {} as never, sync: {} as never, config, clock: () => AT_0159_VN, log: () => {} });
    await job.tick();
    expect(config).not.toHaveBeenCalled();
  });
});

function fakeInput(ctx: { userSubject: string; tenantId: string }, body: unknown): RouteInput {
  return {
    req: {} as never,
    url: new URL('http://x/api/school/sync'),
    ctx: ctx as never,
    readBody: async () => body,
  };
}

describe('POST /api/school/sync', () => {
  const SCHOOL = '00000000-0000-4000-8000-0000000000b1';
  const ctx = { userSubject: 'u1', tenantId: '00000000-0000-4000-8000-0000000000a1' };
  const route = () => buildSchoolRoutes({ syncSchool: vi.fn() as never })[0]!;

  function handlerWith(error?: unknown) {
    const syncSchool = vi.fn(async () => {
      if (error) throw error;
      return { runId: 'r1', fetched: 3, created: 3, updated: 0, archived: 0 };
    });
    return { syncSchool, handler: buildSchoolRoutes({ syncSchool } as never)[0]!.handler };
  }

  it('200 với số liệu đồng bộ (không có dữ liệu học sinh)', async () => {
    const { handler } = handlerWith();
    const r = await handler(fakeInput(ctx, { schoolId: SCHOOL }), [] as never);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ runId: 'r1', fetched: 3, created: 3, updated: 0, archived: 0 });
  });

  it('schoolId sai định dạng: 400 trước khi gọi đồng bộ', async () => {
    const { handler, syncSchool } = handlerWith();
    await expect(handler(fakeInput(ctx, { schoolId: 'abc' }), [] as never)).rejects.toMatchObject({ status: 400 });
    expect(syncSchool).not.toHaveBeenCalled();
  });

  it('trường thiếu quyền / không phải tenant_admin: 403 NOT_TENANT_ADMIN', async () => {
    const { handler } = handlerWith(new StudentSyncError('NOT_TENANT_ADMIN', 'x'));
    const r = await handler(fakeInput(ctx, { schoolId: SCHOOL }), [] as never);
    expect(r.status).toBe(403);
    expect(r.body).toEqual({ error: 'NOT_TENANT_ADMIN' });
  });

  it('trường thực tập: 409 SCHOOL_IS_TRAINING', async () => {
    const { handler } = handlerWith(new StudentSyncError('SCHOOL_IS_TRAINING', 'x'));
    const r = await handler(fakeInput(ctx, { schoolId: SCHOOL }), [] as never);
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ error: 'SCHOOL_IS_TRAINING' });
  });

  it('lỗi phía EduOS (khoá bị từ chối) trả 502 UPSTREAM, không lộ mã nội bộ của EduOS', async () => {
    const { handler } = handlerWith(new EduosSyncError('UNAUTHORIZED', 'Khoá API bị từ chối'));
    const r = await handler(fakeInput(ctx, { schoolId: SCHOOL }), [] as never);
    expect(r.status).toBe(502);
    expect(r.body).toEqual({ error: 'UPSTREAM' });
  });

  it('lỗi không rõ nguồn gốc (không phải lỗi đồng bộ): ném tiếp để máy chủ trả 500', async () => {
    const { handler } = handlerWith(new TypeError('boom'));
    await expect(handler(fakeInput(ctx, { schoolId: SCHOOL }), [] as never)).rejects.toThrow('boom');
  });
});
