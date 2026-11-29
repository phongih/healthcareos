/**
 * HCOS-F22 | Đồng bộ thủ công một trường (route POST /api/school/sync). Chỉ tenant_admin của tenant.
 * Quyền được kiểm trong DB (iam.is_tenant_admin, migration 034), không tin claim trong token.
 */
import type { PgPoolLike } from '../../../../packages/security/src/tenant-context';
import type { TenantContext } from '../../../../packages/domain/src/s0-contracts';
import type { EduosConfig } from '../integration/eduos-students';
import { StudentSyncError, StudentSyncService, type SyncCounts } from './student-sync.service';

export interface SchoolSyncAdminDeps {
  readonly pool: PgPoolLike;
  readonly sync: StudentSyncService;
  readonly config: () => EduosConfig;
}

export class SchoolSyncAdmin {
  constructor(private readonly deps: SchoolSyncAdminDeps) {}

  async syncSchool(ctx: TenantContext, schoolId: string): Promise<SyncCounts> {
    const client = await this.deps.pool.connect();
    let admin = false;
    try {
      const r = await client.query('SELECT iam.is_tenant_admin($1, $2) AS ok', [ctx.userSubject, String(ctx.tenantId)]);
      const ok = (r.rows[0] as { ok?: unknown } | undefined)?.ok;
      admin = ok === true || ok === 't';
    } finally {
      client.release();
    }
    if (!admin) throw new StudentSyncError('NOT_TENANT_ADMIN', 'Chỉ quản trị tổ chức được đồng bộ');
    let cfg: EduosConfig;
    try {
      cfg = this.deps.config();
    } catch {
      throw new StudentSyncError('CONFIG', 'Cấu hình EduOS chưa đúng');
    }
    return this.deps.sync.syncSchool(ctx, schoolId, cfg);
  }
}
