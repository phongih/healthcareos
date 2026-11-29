/**
 * HCOS-F22 (School Health) | Kéo danh sách học sinh từ EduOS qua Partner API.
 *
 *  - Xác thực: header `X-API-Key`, khoá bắt đầu bằng `edu_live_` hoặc `edu_test_` (khớp middleware phía EduOS).
 *  - Phạm vi: chỉ `students.read` (họ tên, lớp / khối, trạng thái, mã ManageBac). Không yêu cầu `students.read.full`.
 *  - Phân trang `limit` / `offset`; dừng khi đã lấy đủ `total` hoặc trang rỗng; có chặn số trang tối đa.
 *  - Thử lại có giới hạn cho 429 và 5xx (tôn trọng `Retry-After`); 401 / 403 không thử lại.
 *  - Lỗi không chứa nội dung phản hồi hay khoá, vì phản hồi có thể chứa dữ liệu học sinh.
 *  - Module chỉ đọc và chuẩn hoá. Ghi vào CSDL nằm ở bước sau, khi bảng `school.*` của F22 đã được duyệt.
 */

export type EduosErrorCode =
  | 'CONFIG'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'RATE_LIMITED'
  | 'UPSTREAM'
  | 'TIMEOUT'
  | 'BAD_RESPONSE'
  | 'TOO_MANY_PAGES';

export class EduosSyncError extends Error {
  constructor(
    readonly code: EduosErrorCode,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'EduosSyncError';
  }
}

export interface EduosStudent {
  eduosId: string;
  fullName: string;
  programme: string | null;
  yearGroup: number | null;
  status: string;
  managebacId: string | null;
}

export interface EduosConfig {
  baseUrl: string;
  apiKey: string;
}

export interface FetchAllOptions {
  fetchFn?: typeof fetch;
  pageSize?: number;
  maxPages?: number;
  maxAttempts?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const KEY_PREFIXES = ['edu_live_', 'edu_test_'] as const;
const DEFAULT_BASE_URL = 'https://app.sna.edu.vn';
const PATH = '/api/v1/partner/students';

export function eduosConfigFromEnv(env: NodeJS.ProcessEnv = process.env): EduosConfig {
  const apiKey = env['EDUOS_API_KEY'] ?? '';
  const baseUrl = (env['EDUOS_BASE_URL'] ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  if (!isValidKeyFormat(apiKey)) {
    // Thông báo không kèm giá trị khoá.
    throw new EduosSyncError('CONFIG', 'EDUOS_API_KEY thiếu hoặc sai định dạng (cần tiền tố edu_live_ / edu_test_)');
  }
  if (!baseUrl.startsWith('https://')) {
    throw new EduosSyncError('CONFIG', 'EDUOS_BASE_URL phải dùng https');
  }
  return { baseUrl, apiKey };
}

export function isValidKeyFormat(key: string): boolean {
  return KEY_PREFIXES.some((p) => key.startsWith(p) && key.length > p.length && !/\s/.test(key));
}

/** Kiểm tra từng dòng theo hợp đồng API. Lỗi chỉ nêu vị trí, không nêu giá trị. */
export function parseStudentsPage(body: unknown): { items: EduosStudent[]; total: number } {
  if (!isRecord(body) || !Array.isArray(body['data']) || typeof body['total'] !== 'number') {
    throw new EduosSyncError('BAD_RESPONSE', 'Phản hồi không đúng cấu trúc (thiếu data hoặc total)');
  }
  const items = body['data'].map((raw, i) => {
    if (!isRecord(raw) || typeof raw['id'] !== 'string' || raw['id'] === '' || typeof raw['full_name'] !== 'string') {
      throw new EduosSyncError('BAD_RESPONSE', `Dòng ${i} thiếu id hoặc full_name`);
    }
    return {
      eduosId: raw['id'],
      fullName: raw['full_name'],
      programme: nullableString(raw['programme']),
      yearGroup: typeof raw['year_group'] === 'number' ? raw['year_group'] : null,
      status: typeof raw['status'] === 'string' ? raw['status'] : 'unknown',
      managebacId: nullableString(raw['managebac_id']),
    } satisfies EduosStudent;
  });
  return { items, total: body['total'] };
}

/** Lấy toàn bộ học sinh. Bản ghi trùng `eduosId` giữa các trang chỉ giữ một lần. */
export async function fetchAllStudents(cfg: EduosConfig, opts: FetchAllOptions = {}): Promise<EduosStudent[]> {
  const fetchFn = opts.fetchFn ?? fetch;
  const pageSize = opts.pageSize ?? 100;
  const maxPages = opts.maxPages ?? 500;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  const byId = new Map<string, EduosStudent>();
  let offset = 0;
  for (let page = 0; page < maxPages; page++) {
    const body = await requestPage(cfg, offset, pageSize, { ...opts, fetchFn, sleep });
    const { items, total } = parseStudentsPage(body);
    for (const s of items) byId.set(s.eduosId, s);
    offset += items.length;
    if (items.length === 0 || offset >= total) return [...byId.values()];
  }
  throw new EduosSyncError('TOO_MANY_PAGES', `Vượt quá ${maxPages} trang, dừng để tránh lặp vô hạn`);
}

async function requestPage(
  cfg: EduosConfig,
  offset: number,
  limit: number,
  opts: FetchAllOptions & { fetchFn: typeof fetch; sleep: (ms: number) => Promise<void> },
): Promise<unknown> {
  const url = `${cfg.baseUrl}${PATH}?limit=${limit}&offset=${offset}`;
  const maxAttempts = opts.maxAttempts ?? 3;
  for (let attempt = 1; ; attempt++) {
    let res: Response;
    try {
      res = await opts.fetchFn(url, {
        headers: { 'X-API-Key': cfg.apiKey, Accept: 'application/json' },
        signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
      });
    } catch (err) {
      const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      if (timedOut && attempt < maxAttempts) {
        await opts.sleep(backoffMs(attempt));
        continue;
      }
      throw new EduosSyncError(timedOut ? 'TIMEOUT' : 'UPSTREAM', timedOut ? 'EduOS không phản hồi kịp thời' : 'Không kết nối được EduOS');
    }

    if (res.status === 401) throw new EduosSyncError('UNAUTHORIZED', 'EduOS từ chối khoá API (401)', 401);
    if (res.status === 403) throw new EduosSyncError('FORBIDDEN', 'Khoá API thiếu quyền students.read hoặc bị giới hạn IP (403)', 403);

    const retryable = res.status === 429 || res.status >= 500;
    if (retryable) {
      if (attempt >= maxAttempts) {
        throw new EduosSyncError(res.status === 429 ? 'RATE_LIMITED' : 'UPSTREAM', `EduOS trả về ${res.status} sau ${attempt} lần thử`, res.status);
      }
      await opts.sleep(retryAfterMs(res) ?? backoffMs(attempt));
      continue;
    }
    if (!res.ok) throw new EduosSyncError('UPSTREAM', `EduOS trả về ${res.status}`, res.status);

    try {
      return await res.json();
    } catch {
      throw new EduosSyncError('BAD_RESPONSE', 'Phản hồi không phải JSON');
    }
  }
}

function backoffMs(attempt: number): number {
  return Math.min(30_000, 1000 * 2 ** (attempt - 1));
}

function retryAfterMs(res: Response): number | null {
  const v = res.headers.get('Retry-After');
  if (!v) return null;
  const sec = Number(v);
  return Number.isFinite(sec) && sec >= 0 ? Math.min(60_000, sec * 1000) : null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function nullableString(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null;
}
