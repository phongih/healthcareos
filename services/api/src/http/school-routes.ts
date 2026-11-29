/**
 * HCOS-F22 | HTTP đồng bộ học sinh EduOS (JWT; quyền kiểm tra trong DB).
 *   POST /api/school/sync  { schoolId }  => 200 { runId, fetched, created, updated, archived }   (tenant_admin)
 * Lỗi: 403 NOT_TENANT_ADMIN, 404 SCHOOL_NOT_FOUND, 409 SCHOOL_IS_TRAINING | EMPTY_SOURCE | SUSPICIOUS_DROP,
 *      503 CONFIG, 502 các lỗi EduOS khác. Không trả dữ liệu học sinh, khoá API hay thông báo nội bộ.
 */
import { EduosSyncError } from '../integration/eduos-students';
import { StudentSyncError } from '../school/student-sync.service';
import type { SchoolSyncAdmin } from '../school/school-sync-admin';
import { requireBody, type Route, type RouteInput, type RouteResult } from './clinical-routes';
import { HttpError, PLAIN_JSON } from './http-kernel';

const json = (status: number, body: unknown): RouteResult => ({ status, body, contentType: PLAIN_JSON, headers: { 'cache-control': 'no-store' } });
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const STATUS: Readonly<Record<string, number>> = {
  NOT_TENANT_ADMIN: 403,
  SCHOOL_NOT_FOUND: 404,
  SCHOOL_IS_TRAINING: 409,
  EMPTY_SOURCE: 409,
  SUSPICIOUS_DROP: 409,
  CONFIG: 503,
};
const DEFAULT_UPSTREAM = 502;

export function buildSchoolRoutes(api: Pick<SchoolSyncAdmin, 'syncSchool'> | undefined): readonly Route[] {
  if (!api) return [];
  return [
    {
      method: 'POST', pattern: ['api', 'school', 'sync'],
      handler: async (input: RouteInput) => {
        const b = await requireBody(input);
        if (!b || typeof b !== 'object' || Array.isArray(b)) throw new HttpError(400, 'invalid', 'Body must be a JSON object');
        const o = b as Record<string, unknown>;
        for (const k of Object.keys(o)) if (k !== 'schoolId') throw new HttpError(400, 'invalid', `Unknown field ${k}`);
        const schoolId = typeof o['schoolId'] === 'string' ? o['schoolId'] : '';
        if (!UUID_RE.test(schoolId)) throw new HttpError(400, 'invalid', 'schoolId không hợp lệ');
        try {
          const r = await api.syncSchool(input.ctx, schoolId);
          return json(200, { runId: r.runId, fetched: r.fetched, created: r.created, updated: r.updated, archived: r.archived });
        } catch (e) {
          if (e instanceof StudentSyncError || e instanceof EduosSyncError) {
            const code = e.code;
            return json(STATUS[code] ?? DEFAULT_UPSTREAM, { error: STATUS[code] !== undefined ? code : 'UPSTREAM' });
          }
          throw e;
        }
      },
    },
  ];
}
