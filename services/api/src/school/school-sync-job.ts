/**
 * HCOS-F22 | Đồng bộ học sinh EduOS theo lịch: mỗi ngày một lần lúc 02:00 giờ Việt Nam.
 *  - Duyệt mọi tenant đang hoạt động (governance.active_tenants), mỗi tenant duyệt các trường KHÔNG phải training.
 *  - Lỗi của một trường không chặn trường khác; nhật ký chỉ ghi mã lỗi, không ghi dữ liệu học sinh hay mã tenant.
 *  - Thiếu cấu hình EduOS (EDUOS_API_KEY) => bỏ lượt này và thử lại trong cùng giờ đồng bộ.
 *  - Không lưu trạng thái ra đĩa: nếu tiến trình khởi động lại trong đúng giờ 02:xx, có thể chạy thêm một lần trong ngày.
 */
import { withTenantTransaction, type PgPoolLike } from '../../../../packages/security/src/tenant-context';
import type { EduosConfig } from '../integration/eduos-students';
import { StudentSyncError, StudentSyncService, systemContext } from './student-sync.service';

export const SYNC_HOUR_VN = 2;
const DEFAULT_TICK_MS = 5 * 60_000;

type Log = (entry: Record<string, unknown>) => void;

/** Ngày (YYYY-MM-DD) và giờ (0–23) theo giờ Việt Nam. */
export function vnDayHour(d: Date): { day: string; hour: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hour12: false,
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return { day: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')) % 24 };
}

/** Đúng khi đang trong giờ đồng bộ và hôm nay (theo giờ VN) chưa chạy. */
export function shouldRunNow(now: Date, lastRunDay: string | null): boolean {
  const { day, hour } = vnDayHour(now);
  return hour === SYNC_HOUR_VN && day !== lastRunDay;
}

export interface SchoolSyncJobDeps {
  readonly pool: PgPoolLike;
  readonly sync: StudentSyncService;
  /** Đọc cấu hình EduOS mỗi lượt (ném lỗi nếu thiếu). */
  readonly config: () => EduosConfig;
  readonly tickMs?: number;
  readonly clock?: () => Date;
  readonly log?: Log;
}

export class SchoolSyncJob {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private lastRunDay: string | null = null;

  constructor(private readonly deps: SchoolSyncJobDeps) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.deps.tickMs ?? DEFAULT_TICK_MS);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.running;
  }

  /** Một lượt kiểm tra lịch; chỉ chạy đồng bộ khi đến giờ và hôm nay chưa chạy. */
  tick(): Promise<void> {
    if (this.running) return this.running;
    const now = (this.deps.clock ?? (() => new Date()))();
    if (!shouldRunNow(now, this.lastRunDay)) return Promise.resolve();
    this.running = (async () => {
      try {
        const done = await this.runAll();
        if (done) this.lastRunDay = vnDayHour(now).day;
      } catch {
        this.deps.log?.({ level: 'warn', msg: 'school sync tick failed' });
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  /** Trả false nếu không thể bắt đầu (thiếu cấu hình), để lượt sau thử lại. */
  async runAll(): Promise<boolean> {
    let cfg: EduosConfig;
    try {
      cfg = this.deps.config();
    } catch {
      this.deps.log?.({ level: 'warn', msg: 'school sync skipped: EduOS config invalid' });
      return false;
    }
    const client = await this.deps.pool.connect();
    let tenants: string[];
    try {
      tenants = ((await client.query('SELECT governance.active_tenants() AS t')).rows as Array<{ t: string }>).map((x) => x.t);
    } finally {
      client.release();
    }
    let ok = 0;
    let failed = 0;
    for (const tenantId of tenants) {
      const ctx = systemContext(tenantId);
      let schoolIds: string[];
      try {
        schoolIds = await withTenantTransaction(
          this.deps.pool,
          async (db) => (await db.query<{ school_id: string }>('SELECT school_id FROM school.schools WHERE is_training = false')).rows.map((r) => r.school_id),
          ctx,
        );
      } catch {
        this.deps.log?.({ level: 'warn', msg: 'school sync: list schools failed' });
        continue;
      }
      for (const schoolId of schoolIds) {
        try {
          await this.deps.sync.syncSchool(ctx, schoolId, cfg);
          ok++;
        } catch (e) {
          failed++;
          this.deps.log?.({ level: 'warn', msg: 'school sync failed', code: e instanceof StudentSyncError ? e.code : 'UNKNOWN' });
        }
      }
    }
    this.deps.log?.({ level: 'info', msg: 'school sync finished', ok, failed });
    return true;
  }
}
