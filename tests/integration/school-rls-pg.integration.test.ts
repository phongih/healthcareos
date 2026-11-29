/**
 * HCOS-F22 | Cô lập tenant cho schema school (migration 032–033) trên PostgreSQL thật, qua role hcos_app.
 *  - tenant A chỉ thấy dữ liệu của A ở cả 5 bảng; tenant B không lộ;
 *  - không có tenant context => 0 dòng (fail-closed);
 *  - không INSERT / UPDATE chéo tenant (RLS WITH CHECK / USING);
 *  - không DELETE / TRUNCATE (trigger + quyền).
 */
import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ENABLED = process.env['HCOS_IT'] === '1';
const run = ENABLED ? describe : (describe as unknown as { skip: typeof describe }).skip;
const DB = `hcos_it_school_rls_${process.pid}`;
const MIG = fileURLToPath(new URL('../../infrastructure/database/migrations', import.meta.url));

const TA = '00000000-0000-4000-8000-0000000000a1';
const TB = '00000000-0000-4000-8000-0000000000a2';
const SA = '00000000-0000-4000-8000-0000000000b1';
const SB = '00000000-0000-4000-8000-0000000000b2';
const CA = '00000000-0000-4000-8000-0000000000c1';
const CB = '00000000-0000-4000-8000-0000000000c2';
const STA = '00000000-0000-4000-8000-0000000000d1';
const STB = '00000000-0000-4000-8000-0000000000d2';

/** Chạy SQL với quyền superuser (seed) — không đi qua RLS. */
const su = (sql: string) =>
  execFileSync('psql', ['-X', '-q', '-tA', '-F', '|', '-v', 'ON_ERROR_STOP=1', '-d', DB, '-c', sql], { encoding: 'utf8' }).trim();

/**
 * Chạy SQL dưới hcos_app với tenant context `tenant` (hoặc không có context nếu null).
 * Mọi câu lệnh trong cùng một phiên psql nên set_config vẫn hiệu lực.
 */
const asApp = (tenant: string | null, sql: string) => {
  // DO không in kết quả, nên đầu ra chỉ còn của câu lệnh chính.
  const ctx = tenant === null ? '' : `DO $$ BEGIN PERFORM set_config('app.tenant_id', '${tenant}', false); END $$;`;
  return execFileSync(
    'psql',
    ['-X', '-q', '-tA', '-F', '|', '-v', 'ON_ERROR_STOP=1', '-d', DB, '-c', `SET ROLE hcos_app; ${ctx} ${sql}`],
    { encoding: 'utf8' },
  ).trim();
};

run('Cô lập tenant schema school / PostgreSQL (migration 032–033)', () => {
  beforeAll(() => {
    execFileSync('psql', ['-X', '-q', '-d', 'postgres', '-c', `DROP DATABASE IF EXISTS ${DB}`, '-c', `CREATE DATABASE ${DB}`], { stdio: 'ignore' });
    for (const f of readdirSync(MIG).filter((f) => /^\d+_.+\.sql$/.test(f)).sort()) {
      execFileSync('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-d', DB, '-f', `${MIG}/${f}`], { stdio: 'ignore' });
    }
    su(`INSERT INTO iam.tenants(tenant_id, code, name, status) VALUES ('${TA}', 'sna', 'SNA', 'active'), ('${TB}', 'other', 'Other', 'active')`);
    su(`INSERT INTO school.schools(tenant_id, school_id, code, name) VALUES ('${TA}', '${SA}', 'sna', 'Trường A'), ('${TB}', '${SB}', 'other', 'Trường B')`);
    su(`INSERT INTO school.campuses(tenant_id, campus_id, school_id, name) VALUES ('${TA}', '${CA}', '${SA}', 'Cơ sở A'), ('${TB}', '${CB}', '${SB}', 'Cơ sở B')`);
    su(`INSERT INTO school.students(tenant_id, student_id, school_id, eduos_id, full_name) VALUES
        ('${TA}', '${STA}', '${SA}', 'eduos-a-1', 'Học sinh A'), ('${TB}', '${STB}', '${SB}', 'eduos-b-1', 'Học sinh B')`);
  });

  afterAll(() => {
    execFileSync('psql', ['-X', '-q', '-d', 'postgres', '-c', `DROP DATABASE IF EXISTS ${DB}`], { stdio: 'ignore' });
  });

  it('tenant A chỉ thấy dữ liệu của A ở cả 5 bảng', () => {
    expect(asApp(TA, `SELECT count(*) FROM school.schools`)).toBe('1');
    expect(asApp(TA, `SELECT count(*) FROM school.campuses`)).toBe('1');
    expect(asApp(TA, `SELECT count(*) FROM school.students`)).toBe('1');
    expect(asApp(TA, `SELECT name FROM school.schools`)).toBe('Trường A');
    expect(asApp(TA, `SELECT count(*) FROM school.classes`)).toBe('0');
    expect(asApp(TA, `SELECT count(*) FROM school.sync_runs`)).toBe('0');
  });

  it('tenant B không lộ dữ liệu của A và ngược lại', () => {
    expect(asApp(TB, `SELECT count(*) FROM school.students WHERE student_id = '${STA}'`)).toBe('0');
    expect(asApp(TB, `SELECT name FROM school.schools`)).toBe('Trường B');
  });

  it('không có tenant context: 0 dòng ở mọi bảng (fail-closed)', () => {
    for (const t of ['schools', 'campuses', 'classes', 'students', 'sync_runs']) {
      expect(asApp(null, `SELECT count(*) FROM school.${t}`)).toBe('0');
    }
  });

  it('tenant A không thể INSERT học sinh gắn với tenant B (WITH CHECK)', () => {
    expect(() =>
      asApp(TA, `INSERT INTO school.students(tenant_id, student_id, school_id, eduos_id, full_name)
                 VALUES ('${TB}', '00000000-0000-4000-8000-0000000000e1', '${SB}', 'x-1', 'Xâm nhập')`),
    ).toThrow(/row-level security/);
    expect(su(`SELECT count(*) FROM school.students WHERE full_name = 'Xâm nhập'`)).toBe('0');
  });

  it('tenant A không thể INSERT học sinh vào trường của B dù tenant_id là của A (FK tổ hợp)', () => {
    expect(() =>
      asApp(TA, `INSERT INTO school.students(tenant_id, student_id, school_id, eduos_id, full_name)
                 VALUES ('${TA}', '00000000-0000-4000-8000-0000000000e2', '${SB}', 'x-2', 'Lạc trường')`),
    ).toThrow();
    expect(su(`SELECT count(*) FROM school.students WHERE full_name = 'Lạc trường'`)).toBe('0');
  });

  it('tenant A không thể UPDATE dữ liệu của B: không dòng nào đổi', () => {
    asApp(TA, `UPDATE school.schools SET name = 'Bị sửa' WHERE school_id = '${SB}'`);
    expect(su(`SELECT name FROM school.schools WHERE school_id = '${SB}'`)).toBe('Trường B');
  });

  it('không DELETE được dòng (quyền bảng đã REVOKE và trigger chặn)', () => {
    expect(() => asApp(TA, `DELETE FROM school.students WHERE student_id = '${STA}'`)).toThrow(/permission denied|forbid|không được xoá/i);
    expect(su(`SELECT count(*) FROM school.students WHERE student_id = '${STA}'`)).toBe('1');
  });
});
