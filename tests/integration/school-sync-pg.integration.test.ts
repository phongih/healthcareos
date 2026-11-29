/**
 * HCOS-F22 | Đồng bộ học sinh EduOS -> school.students trên PostgreSQL thật (migration 032).
 *  - tạo / không đổi / đổi tên (version tăng) / rời trường (archived, không xoá) / quay lại (active);
 *  - nguồn rỗng hoặc giảm quá nửa => dừng, không ghi gì, nhật ký ghi lỗi;
 *  - lỗi xác thực EduOS => nhật ký failed với mã lỗi, không có dữ liệu học sinh;
 *  - kết nối qua hcos_app (RLS có hiệu lực).
 */
import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { psqlPool } from './psql-pool';
import { StudentSyncError, StudentSyncService, systemContext } from '../../services/api/src/school/student-sync.service';
import type { EduosConfig } from '../../services/api/src/integration/eduos-students';

const ENABLED = process.env['HCOS_IT'] === '1';
const run = ENABLED ? describe : (describe as unknown as { skip: typeof describe }).skip;
const DB = `hcos_it_school_${process.pid}`;
const MIG = fileURLToPath(new URL('../../infrastructure/database/migrations', import.meta.url));
const TENANT = '00000000-0000-4000-8000-0000000000a1';
const SCHOOL = '00000000-0000-4000-8000-0000000000b1';
const CFG: EduosConfig = { baseUrl: 'https://eduos.test', apiKey: 'edu_live_it_0123456789' };
const noSleep = async () => {};

const su = (sql: string, db = DB) =>
  execFileSync('psql', ['-X', '-q', '-tA', '-F', '|', '-v', 'ON_ERROR_STOP=1', '-d', db, '-c', sql], { encoding: 'utf8' }).trim();

const rec = (id: string, name = `Học sinh ${id}`) => ({
  id,
  full_name: name,
  programme: 'PYP',
  year_group: 3,
  status: 'active',
  managebac_id: `mb-${id}`,
});

/** Nguồn EduOS giả: trả đúng danh sách được gán cho lần gọi hiện tại. */
let source: unknown[] = [];
let forcedStatus: number | null = null;
const fakeFetch = (async () => {
  if (forcedStatus !== null) return new Response('{"error":{"code":"INVALID_TOKEN"}}', { status: forcedStatus });
  const data = source;
  return new Response(JSON.stringify({ data, total: data.length, limit: 100, offset: 0 }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}) as unknown as typeof fetch;

run('Đồng bộ học sinh EduOS / PostgreSQL (migration 032)', () => {
  let svc: StudentSyncService;
  const ctx = systemContext(TENANT);
  const sync = (cfg: EduosConfig = CFG) => svc.syncSchool(ctx, SCHOOL, cfg);
  const fetchOptions = () => ({ fetchFn: fakeFetch, sleep: noSleep });

  beforeAll(() => {
    execFileSync('psql', ['-X', '-q', '-d', 'postgres', '-c', `DROP DATABASE IF EXISTS ${DB}`, '-c', `CREATE DATABASE ${DB}`], { stdio: 'ignore' });
    for (const f of readdirSync(MIG).filter((f) => /^\d+_.+\.sql$/.test(f)).sort()) {
      execFileSync('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-d', DB, '-f', `${MIG}/${f}`], { stdio: 'ignore' });
    }
    su(`INSERT INTO iam.tenants(tenant_id, code, name, status) VALUES ('${TENANT}', 'sna', 'SNA', 'active')`, DB);
    su(`INSERT INTO school.schools(tenant_id, school_id, code, name) VALUES ('${TENANT}', '${SCHOOL}', 'sna', 'SNA')`, DB);
    svc = new StudentSyncService({ pool: psqlPool({ database: DB }), fetchOptions: fetchOptions() as never });
  });

  afterAll(() => {
    execFileSync('psql', ['-X', '-q', '-d', 'postgres', '-c', `DROP DATABASE IF EXISTS ${DB}`], { stdio: 'ignore' });
  });

  const counts = () =>
    su(`SELECT count(*) FILTER (WHERE status='active'), count(*) FILTER (WHERE status='archived'), count(*) FROM school.students WHERE school_id='${SCHOOL}'`);

  it('lần đầu: tạo mới toàn bộ, nhật ký completed với số liệu đúng', async () => {
    source = [rec('1'), rec('2'), rec('3')];
    const r = await sync();
    expect(r).toMatchObject({ fetched: 3, created: 3, updated: 0, archived: 0 });
    expect(counts()).toBe('3|0|3');
    expect(su(`SELECT status, fetched_count, created_count FROM school.sync_runs WHERE run_id='${r.runId}'`)).toBe('completed|3|3');
  });

  it('chạy lại với dữ liệu không đổi: không tạo, không cập nhật, version không tăng', async () => {
    const r = await sync();
    expect(r).toMatchObject({ created: 0, updated: 0, archived: 0 });
    expect(su(`SELECT DISTINCT version FROM school.students WHERE school_id='${SCHOOL}'`)).toBe('1');
  });

  it('đổi tên: cập nhật đúng một học sinh, version của học sinh đó tăng', async () => {
    source = [rec('1', 'Tên mới'), rec('2'), rec('3')];
    const r = await sync();
    expect(r).toMatchObject({ created: 0, updated: 1, archived: 0 });
    expect(su(`SELECT version FROM school.students WHERE school_id='${SCHOOL}' AND eduos_id='1'`)).toBe('2');
    expect(su(`SELECT full_name FROM school.students WHERE school_id='${SCHOOL}' AND eduos_id='1'`)).toBe('Tên mới');
  });

  it('học sinh rời nguồn: chuyển archived với lý do, KHÔNG xoá dòng', async () => {
    source = [rec('1', 'Tên mới'), rec('2')];
    const r = await sync();
    expect(r).toMatchObject({ archived: 1 });
    expect(su(`SELECT status, archived_reason, archived_at IS NOT NULL FROM school.students WHERE school_id='${SCHOOL}' AND eduos_id='3'`))
      .toBe('archived|removed_from_source|t');
    expect(counts()).toBe('2|1|3');
  });

  it('học sinh quay lại nguồn: đưa về active, xoá thời điểm và lý do lưu trữ', async () => {
    source = [rec('1', 'Tên mới'), rec('2'), rec('3')];
    const r = await sync();
    expect(r).toMatchObject({ updated: 1, archived: 0 });
    expect(su(`SELECT status, archived_reason IS NULL, archived_at IS NULL FROM school.students WHERE school_id='${SCHOOL}' AND eduos_id='3'`))
      .toBe('active|t|t');
  });

  it('nguồn rỗng khi trường đang có học sinh: dừng, không đổi gì, nhật ký failed EMPTY_SOURCE', async () => {
    const before = counts();
    source = [];
    await expect(sync()).rejects.toMatchObject({ code: 'EMPTY_SOURCE' });
    expect(counts()).toBe(before);
    expect(su(`SELECT status, error_code FROM school.sync_runs WHERE school_id='${SCHOOL}' ORDER BY started_at DESC LIMIT 1`)).toBe('failed|EMPTY_SOURCE');
  });

  it('nguồn giảm quá nửa: dừng (SUSPICIOUS_DROP), không lưu trữ hàng loạt', async () => {
    const before = counts();
    source = [rec('1', 'Tên mới')];
    const err = await sync().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StudentSyncError);
    expect((err as StudentSyncError).code).toBe('SUSPICIOUS_DROP');
    expect(counts()).toBe(before);
  });

  it('EduOS từ chối khoá (401): nhật ký failed với mã lỗi, không có dữ liệu học sinh trong thông báo', async () => {
    forcedStatus = 401;
    const err = await sync().catch((e: unknown) => e);
    forcedStatus = null;
    expect((err as StudentSyncError).code).toBe('UNAUTHORIZED');
    expect(String((err as Error).message)).not.toContain('Tên');
    expect(su(`SELECT status, error_code FROM school.sync_runs WHERE school_id='${SCHOOL}' ORDER BY started_at DESC LIMIT 1`)).toBe('failed|UNAUTHORIZED');
  });

  it('trường không tồn tại trong tenant: SCHOOL_NOT_FOUND, không tạo nhật ký', async () => {
    const before = su(`SELECT count(*) FROM school.sync_runs`);
    const err = await svc.syncSchool(ctx, '00000000-0000-4000-8000-0000000000ff', CFG).catch((e: unknown) => e);
    expect((err as StudentSyncError).code).toBe('SCHOOL_NOT_FOUND');
    expect(su(`SELECT count(*) FROM school.sync_runs`)).toBe(before);
  });

  it('trường thực tập (is_training = true): SCHOOL_IS_TRAINING, không gọi EduOS, không tạo nhật ký, không đổi học sinh', async () => {
    su(`UPDATE school.schools SET is_training = true WHERE school_id = '${SCHOOL}'`);
    try {
      const runsBefore = su(`SELECT count(*) FROM school.sync_runs`);
      const studentsBefore = counts();
      source = [rec('x1'), rec('x2')];
      const err = await sync().catch((e: unknown) => e);
      expect((err as StudentSyncError).code).toBe('SCHOOL_IS_TRAINING');
      expect(su(`SELECT count(*) FROM school.sync_runs`)).toBe(runsBefore);
      expect(counts()).toBe(studentsBefore);
    } finally {
      su(`UPDATE school.schools SET is_training = false WHERE school_id = '${SCHOOL}'`);
    }
  });

  it('hcos_app không được tự đặt is_training (quyền cột): bị từ chối khi INSERT hoặc UPDATE', () => {
    expect(() =>
      su(`SET ROLE hcos_app; UPDATE school.schools SET is_training = true WHERE school_id = '${SCHOOL}'`),
    ).toThrow(/permission denied/);
    expect(() =>
      su(`SET ROLE hcos_app; INSERT INTO school.schools(tenant_id, school_id, code, name, is_training)
          VALUES ('${TENANT}', '00000000-0000-4000-8000-0000000000c1', 'sna-x', 'X', true)`),
    ).toThrow(/permission denied/);
  });
});
