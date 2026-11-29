/** HCOS-F22 | Client đồng bộ học sinh EduOS: cấu hình, phân trang, thử lại, kiểm tra phản hồi, không lộ khoá. */
import { describe, expect, it } from 'vitest';

import {
  EduosSyncError,
  eduosConfigFromEnv,
  fetchAllStudents,
  isValidKeyFormat,
  parseStudentsPage,
  type EduosConfig,
} from '../../services/api/src/integration/eduos-students';

const KEY = 'edu_live_TESTKEY0123456789abcdefghij';
const CFG: EduosConfig = { baseUrl: 'https://eduos.example.test', apiKey: KEY };
const noSleep = async () => {};

const student = (n: number) => ({
  id: `stu-${n}`,
  full_name: `Học sinh ${n}`,
  programme: 'PYP',
  year_group: 3,
  status: 'active',
  managebac_id: `mb-${n}`,
});

/** Fetch giả: trả trang theo offset, ghi lại mọi URL và header. */
function fakeFetch(students: unknown[], total = students.length) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fn = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), headers: init?.headers as Record<string, string> });
    const u = new URL(String(url));
    const limit = Number(u.searchParams.get('limit'));
    const offset = Number(u.searchParams.get('offset'));
    return new Response(JSON.stringify({ data: students.slice(offset, offset + limit), total, limit, offset }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

describe('cấu hình khoá và địa chỉ', () => {
  it('chấp nhận tiền tố edu_live_ và edu_test_, từ chối khoá thiếu tiền tố hoặc có khoảng trắng', () => {
    expect(isValidKeyFormat('edu_live_abc')).toBe(true);
    expect(isValidKeyFormat('edu_test_abc')).toBe(true);
    expect(isValidKeyFormat('abc')).toBe(false);
    expect(isValidKeyFormat('edu_live_')).toBe(false);
    expect(isValidKeyFormat('edu_live_ab cd')).toBe(false);
  });

  it('đọc cấu hình từ môi trường, mặc định base URL, từ chối http và khoá sai', () => {
    expect(eduosConfigFromEnv({ EDUOS_API_KEY: KEY })).toEqual({ baseUrl: 'https://app.sna.edu.vn', apiKey: KEY });
    expect(eduosConfigFromEnv({ EDUOS_API_KEY: KEY, EDUOS_BASE_URL: 'https://x.test/' }).baseUrl).toBe('https://x.test');
    expect(() => eduosConfigFromEnv({ EDUOS_API_KEY: KEY, EDUOS_BASE_URL: 'http://x.test' })).toThrow(EduosSyncError);
    expect(() => eduosConfigFromEnv({ EDUOS_API_KEY: 'sai' })).toThrow(/EDUOS_API_KEY/);
  });

  it('thông báo lỗi cấu hình không chứa giá trị khoá', () => {
    try {
      eduosConfigFromEnv({ EDUOS_API_KEY: 'sai_' + KEY.slice(9) });
      throw new Error('không ném lỗi');
    } catch (e) {
      expect(String((e as Error).message)).not.toContain(KEY.slice(9));
    }
  });
});

describe('parseStudentsPage', () => {
  it('chuẩn hoá snake_case sang camelCase và giữ null cho trường tuỳ chọn', () => {
    const { items, total } = parseStudentsPage({ data: [{ id: 'a', full_name: 'Nguyễn A' }], total: 1 });
    expect(total).toBe(1);
    expect(items[0]).toEqual({ eduosId: 'a', fullName: 'Nguyễn A', programme: null, yearGroup: null, status: 'unknown', managebacId: null });
  });

  it('từ chối phản hồi thiếu cấu trúc, và báo vị trí dòng lỗi mà không in giá trị', () => {
    expect(() => parseStudentsPage({ items: [] })).toThrow(EduosSyncError);
    try {
      parseStudentsPage({ data: [student(1), { id: 'x' }], total: 2 });
      throw new Error('không ném lỗi');
    } catch (e) {
      expect((e as EduosSyncError).code).toBe('BAD_RESPONSE');
      expect((e as Error).message).toContain('Dòng 1');
      expect((e as Error).message).not.toContain('x');
    }
  });
});

describe('fetchAllStudents', () => {
  it('gửi X-API-Key đúng tên header, không gửi Authorization, và phân trang đủ tổng', async () => {
    const all = [1, 2, 3, 4, 5].map(student);
    const { fn, calls } = fakeFetch(all);
    const out = await fetchAllStudents(CFG, { fetchFn: fn, pageSize: 2, sleep: noSleep });
    expect(out.map((s) => s.eduosId)).toEqual(['stu-1', 'stu-2', 'stu-3', 'stu-4', 'stu-5']);
    expect(calls.map((c) => c.url)).toEqual([
      'https://eduos.example.test/api/v1/partner/students?limit=2&offset=0',
      'https://eduos.example.test/api/v1/partner/students?limit=2&offset=2',
      'https://eduos.example.test/api/v1/partner/students?limit=2&offset=4',
    ]);
    for (const c of calls) {
      expect(c.headers['X-API-Key']).toBe(KEY);
      expect(c.headers['Authorization']).toBeUndefined();
    }
  });

  it('dừng khi trang rỗng và loại bản ghi trùng id giữa các trang', async () => {
    const dup = [student(1), student(1), student(2)];
    const { fn } = fakeFetch(dup);
    const out = await fetchAllStudents(CFG, { fetchFn: fn, pageSize: 2, sleep: noSleep });
    expect(out.map((s) => s.eduosId).sort()).toEqual(['stu-1', 'stu-2']);
  });

  it('401 báo UNAUTHORIZED ngay, không thử lại, và thông báo không chứa khoá', async () => {
    let n = 0;
    const fn = (async () => {
      n++;
      return new Response('{"error":"x"}', { status: 401 });
    }) as unknown as typeof fetch;
    await expect(fetchAllStudents(CFG, { fetchFn: fn, sleep: noSleep })).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(n).toBe(1);
    try {
      await fetchAllStudents(CFG, { fetchFn: fn, sleep: noSleep });
    } catch (e) {
      expect((e as Error).message).not.toContain(KEY);
    }
  });

  it('429 rồi 200: thử lại và tôn trọng Retry-After', async () => {
    const sleeps: number[] = [];
    let n = 0;
    const { fn: ok } = fakeFetch([student(1)]);
    const fn = (async (url: string, init?: RequestInit) => {
      n++;
      if (n === 1) return new Response('', { status: 429, headers: { 'Retry-After': '2' } });
      return ok(url, init);
    }) as unknown as typeof fetch;
    const out = await fetchAllStudents(CFG, { fetchFn: fn, sleep: async (ms) => void sleeps.push(ms) });
    expect(out).toHaveLength(1);
    expect(sleeps).toEqual([2000]);
  });

  it('5xx liên tục: dừng sau maxAttempts với UPSTREAM', async () => {
    let n = 0;
    const fn = (async () => {
      n++;
      return new Response('', { status: 503 });
    }) as unknown as typeof fetch;
    await expect(fetchAllStudents(CFG, { fetchFn: fn, sleep: noSleep, maxAttempts: 3 })).rejects.toMatchObject({ code: 'UPSTREAM', status: 503 });
    expect(n).toBe(3);
  });

  it('403 báo FORBIDDEN (thiếu scope hoặc IP không được phép)', async () => {
    const fn = (async () => new Response('', { status: 403 })) as unknown as typeof fetch;
    await expect(fetchAllStudents(CFG, { fetchFn: fn, sleep: noSleep })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('chặn số trang tối đa để tránh vòng lặp vô hạn', async () => {
    const many = Array.from({ length: 50 }, (_, i) => student(i));
    const { fn } = fakeFetch(many, 1_000_000);
    await expect(fetchAllStudents(CFG, { fetchFn: fn, pageSize: 2, maxPages: 3, sleep: noSleep })).rejects.toMatchObject({ code: 'TOO_MANY_PAGES' });
  });
});
