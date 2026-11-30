/**
 * HCOS-F22 | Đọc cấu trúc trường cho quản trị tổ chức (bước 1: không có tên học sinh).
 *  - Quyền kiểm trong DB (iam.is_tenant_admin); dữ liệu giới hạn bởi RLS của tenant.
 *  - Không trả họ tên, eduos_id, managebac_id: tên học sinh cần cơ chế ghi nhật ký truy cập trước.
 */
import { withTenantTransaction, type PgPoolLike } from '../../../../packages/security/src/tenant-context';
import type { TenantContext } from '../../../../packages/domain/src/s0-contracts';
import { StudentSyncError } from './student-sync.service';

export interface ClassRow {
  readonly class_id: string;
  readonly name: string;
  readonly school_year: string;
  readonly grade_band: string;
  readonly campus_id: string;
  readonly campus_name: string;
  readonly active_students: number;
}

export interface SyncStatusRow {
  readonly school_id: string;
  readonly name: string;
  readonly is_training: boolean;
  readonly run_status: string | null;
  readonly started_at: string | null;
  readonly finished_at: string | null;
  readonly fetched_count: number | null;
  readonly created_count: number | null;
  readonly updated_count: number | null;
  readonly archived_count: number | null;
  readonly error_code: string | null;
}

export class SchoolReadApi {
  constructor(private readonly deps: { readonly pool: PgPoolLike }) {}

  private async assertTenantAdmin(ctx: TenantContext): Promise<void> {
    const client = await this.deps.pool.connect();
    let ok = false;
    try {
      const r = await client.query('SELECT iam.is_tenant_admin($1, $2) AS ok', [ctx.userSubject, String(ctx.tenantId)]);
      const v = (r.rows[0] as { ok?: unknown } | undefined)?.ok;
      ok = v === true || v === 't';
    } finally {
      client.release();
    }
    if (!ok) throw new StudentSyncError('NOT_TENANT_ADMIN', 'Chỉ quản trị tổ chức được xem');
  }

  async listClasses(ctx: TenantContext): Promise<ClassRow[]> {
    await this.assertTenantAdmin(ctx);
    return withTenantTransaction(
      this.deps.pool,
      async (db) =>
        (
          await db.query<ClassRow>(
            `SELECT c.class_id, c.name, c.school_year, c.grade_band, c.campus_id, cp.name AS campus_name,
                    (SELECT count(*)::int FROM school.students s
                      WHERE s.class_id = c.class_id AND s.status = 'active') AS active_students
               FROM school.classes c
               JOIN school.campuses cp ON cp.tenant_id = c.tenant_id AND cp.campus_id = c.campus_id
              ORDER BY cp.name, c.name`,
          )
        ).rows,
      ctx,
    );
  }

  async listSyncStatus(ctx: TenantContext): Promise<SyncStatusRow[]> {
    await this.assertTenantAdmin(ctx);
    return withTenantTransaction(
      this.deps.pool,
      async (db) =>
        (
          await db.query<SyncStatusRow>(
            `SELECT s.school_id, s.name, s.is_training,
                    r.status AS run_status, r.started_at, r.finished_at,
                    r.fetched_count, r.created_count, r.updated_count, r.archived_count, r.error_code
               FROM school.schools s
               LEFT JOIN LATERAL (
                 SELECT status, started_at, finished_at, fetched_count, created_count, updated_count, archived_count, error_code
                   FROM school.sync_runs x
                  WHERE x.school_id = s.school_id
                  ORDER BY x.started_at DESC
                  LIMIT 1
               ) r ON true
              ORDER BY s.name`,
          )
        ).rows,
      ctx,
    );
  }
}
