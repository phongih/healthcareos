/**
 * HCOS-F22 (School Health) | Đồng bộ học sinh từ EduOS vào school.students (migration 032).
 *
 *  - Lấy danh sách từ EduOS NGOÀI transaction (gọi mạng), rồi ghi trong MỘT transaction có RLS của tenant.
 *  - Upsert theo (school_id, eduos_id). Bản ghi không đổi thì không tăng version, không ghi lại.
 *  - Học sinh có trong CSDL nhưng không còn trong nguồn => status 'archived', lý do 'removed_from_source'. KHÔNG xoá.
 *  - Học sinh xuất hiện lại trong nguồn => đưa về 'active', xoá thời điểm / lý do lưu trữ.
 *  - Chặn an toàn: nguồn rỗng, hoặc số học sinh giảm quá nửa so với đang hoạt động => dừng, không ghi gì
 *    (lỗi nguồn hoặc đổi khoá có thể làm hàng loạt học sinh bị lưu trữ nhầm).
 *  - Mỗi lần chạy có một dòng school.sync_runs; lỗi cũng được ghi lại (mã lỗi, không có dữ liệu học sinh).
 */
import { randomUUID } from 'node:crypto';

import type { CorrelationId, TenantContext, TenantId, TenantScopedDb } from '../../../../packages/domain/src/s0-contracts';
import { withTenantTransaction, type PgPoolLike } from '../../../../packages/security/src/tenant-context';
import { fetchAllStudents, type EduosConfig, type EduosStudent, type FetchAllOptions } from '../integration/eduos-students';

export type SyncErrorCode =
  | 'EMPTY_SOURCE'
  | 'SUSPICIOUS_DROP'
  | 'SCHOOL_NOT_FOUND'
  | 'SCHOOL_IS_TRAINING'
  | 'NOT_TENANT_ADMIN'
  | 'CONFIG' | 'UNAUTHORIZED' | 'FORBIDDEN' | 'RATE_LIMITED' | 'UPSTREAM' | 'TIMEOUT' | 'BAD_RESPONSE' | 'TOO_MANY_PAGES';

export class StudentSyncError extends Error {
  constructor(readonly code: SyncErrorCode, message: string) {
    super(message);
    this.name = 'StudentSyncError';
  }
}

export interface SyncCounts {
  readonly runId: string;
  readonly fetched: number;
  readonly created: number;
  readonly updated: number;
  readonly archived: number;
}

export interface StudentSyncDeps {
  readonly pool: PgPoolLike;
  readonly now?: () => Date;
  readonly fetchOptions?: FetchAllOptions;
}

/** Ngưỡng: số học sinh trong nguồn ít hơn tỷ lệ này so với đang hoạt động thì dừng để người quản trị kiểm tra. */
export const MIN_SOURCE_RATIO = 0.5;

const SYSTEM_SUBJECT = 'system:school-student-sync';

/** Ngữ cảnh tenant cho job hệ thống: chỉ mang tenant, không có quyền người dùng. */
export function systemContext(tenantId: string): TenantContext {
  return {
    tenantId: tenantId as TenantId,
    userSubject: SYSTEM_SUBJECT,
    userId: null,
    personId: null,
    activeOrganizationId: null,
    allowedOrganizationIds: [],
    roles: [],
    tokenId: null,
    correlationId: randomUUID() as CorrelationId,
  };
}

export class StudentSyncService {
  constructor(private readonly deps: StudentSyncDeps) {}

  /** Đồng bộ một trường. `cfg` là khoá và địa chỉ EduOS đã đọc từ môi trường. */
  async syncSchool(ctx: TenantContext, schoolId: string, cfg: EduosConfig): Promise<SyncCounts> {
    const runId = randomUUID();
    const now = this.deps.now ?? (() => new Date());
    const tenantId = ctx.tenantId as string;

    // Tx 1: ghi nhận lần chạy (giữ lại dù lần chạy sau đó lỗi).
    await withTenantTransaction(this.deps.pool, async (db) => {
      await requireSchool(db, schoolId);
      await db.query(
        `INSERT INTO school.sync_runs (tenant_id, run_id, school_id, source, status)
         VALUES ($1, $2, $3, 'eduos_students', 'running')`,
        [tenantId, runId, schoolId],
      );
    }, ctx);

    let students: EduosStudent[];
    try {
      students = await fetchAllStudents(cfg, this.deps.fetchOptions);
    } catch (e) {
      const code = (e as { code?: string })?.code ?? 'UPSTREAM';
      await finishRun(this.deps.pool, ctx, runId, 'failed', { errorCode: code }, now);
      throw new StudentSyncError(code as SyncErrorCode, `Đồng bộ thất bại: ${code}`);
    }

    try {
      const counts = await withTenantTransaction(this.deps.pool, async (db) => {
        const active = await countActive(db, schoolId);
        if (students.length === 0 && active > 0) {
          throw new StudentSyncError('EMPTY_SOURCE', 'Nguồn trả về 0 học sinh trong khi trường đang có học sinh hoạt động');
        }
        if (active > 0 && students.length < active * MIN_SOURCE_RATIO) {
          throw new StudentSyncError(
            'SUSPICIOUS_DROP',
            `Nguồn có ${students.length} học sinh, ít hơn ${Math.round(MIN_SOURCE_RATIO * 100)}% số đang hoạt động (${active})`,
          );
        }

        let created = 0;
        let updated = 0;
        for (const s of students) {
          const r = await db.query<{ kind: string }>(
            `INSERT INTO school.students
               (tenant_id, student_id, school_id, eduos_id, full_name, programme, year_group, managebac_id, status, last_synced_at)
             VALUES ($1, gen_random_uuid(), $2, $3, $4, $5, $6, $7, 'active', $8)
             ON CONFLICT (tenant_id, school_id, eduos_id) DO UPDATE SET
               full_name      = EXCLUDED.full_name,
               programme      = EXCLUDED.programme,
               year_group     = EXCLUDED.year_group,
               managebac_id   = EXCLUDED.managebac_id,
               status         = 'active',
               archived_at    = NULL,
               archived_reason = NULL,
               last_synced_at = EXCLUDED.last_synced_at,
               version        = school.students.version + 1
             WHERE school.students.full_name IS DISTINCT FROM EXCLUDED.full_name
                OR school.students.programme IS DISTINCT FROM EXCLUDED.programme
                OR school.students.year_group IS DISTINCT FROM EXCLUDED.year_group
                OR school.students.managebac_id IS DISTINCT FROM EXCLUDED.managebac_id
                OR school.students.status <> 'active'
             RETURNING (CASE WHEN xmax = 0 THEN 'created' ELSE 'updated' END) AS kind`,
            [tenantId, schoolId, s.eduosId, s.fullName, s.programme, s.yearGroup, s.managebacId, now().toISOString()],
          );
          if (r.rows.length === 1) {
            if (r.rows[0]!.kind === 'created') created++;
            else updated++;
          }
        }

        const archived = await db.query(
          `UPDATE school.students SET
             status = 'archived', archived_at = $3, archived_reason = 'removed_from_source',
             last_synced_at = $3, version = version + 1
           WHERE school_id = $1 AND status = 'active'
             AND eduos_id NOT IN (SELECT jsonb_array_elements_text($2::jsonb))
           RETURNING student_id`,
          [schoolId, JSON.stringify(students.map((s) => s.eduosId)), now().toISOString()],
        );

        await db.query(
          `UPDATE school.sync_runs SET status = 'completed', finished_at = $3,
             fetched_count = $4, created_count = $5, updated_count = $6, archived_count = $7
           WHERE tenant_id = $1 AND run_id = $2`,
          [tenantId, runId, now().toISOString(), students.length, created, updated, archived.rows.length],
        );
        return { created, updated, archived: archived.rows.length };
      }, ctx);

      return { runId, fetched: students.length, ...counts };
    } catch (e) {
      const code = e instanceof StudentSyncError ? e.code : 'UPSTREAM';
      await finishRun(this.deps.pool, ctx, runId, 'failed', { errorCode: code }, now);
      throw e instanceof StudentSyncError ? e : new StudentSyncError('UPSTREAM', 'Ghi dữ liệu đồng bộ thất bại');
    }
  }
}

async function requireSchool(db: TenantScopedDb, schoolId: string): Promise<void> {
  // Ép sang số nguyên (1/0) để không phụ thuộc driver: psql trả boolean dạng chuỗi 't'/'f'.
  const r = await db.query<{ training: number | string }>(
    `SELECT (is_training)::int AS training FROM school.schools WHERE tenant_id = $1 AND school_id = $2`,
    [db.tenantId, schoolId],
  );
  if (r.rowCount !== 1) throw new StudentSyncError('SCHOOL_NOT_FOUND', 'Không tìm thấy trường trong tenant này');
  // Trường thực tập dùng dữ liệu giả: không bao giờ nhận học sinh thật từ EduOS.
  if (Number(r.rows[0]!.training) === 1) throw new StudentSyncError('SCHOOL_IS_TRAINING', 'Trường thực tập không nhận đồng bộ từ EduOS');
}

async function countActive(db: TenantScopedDb, schoolId: string): Promise<number> {
  const r = await db.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM school.students WHERE school_id = $1 AND status = 'active'`,
    [schoolId],
  );
  return Number(r.rows[0]?.n ?? 0);
}

async function finishRun(
  pool: PgPoolLike,
  ctx: TenantContext,
  runId: string,
  status: 'failed',
  extra: { errorCode: string },
  now: () => Date,
): Promise<void> {
  await withTenantTransaction(pool, async (db) => {
    await db.query(
      `UPDATE school.sync_runs SET status = $3, finished_at = $4, error_code = $5 WHERE tenant_id = $1 AND run_id = $2`,
      [db.tenantId, runId, status, now().toISOString(), extra.errorCode],
    );
  }, ctx);
}
