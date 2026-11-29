#!/usr/bin/env python3
"""
STAGING / THỰC TẬP: nạp 4 bảng lớp nền School Health (school.schools, campuses, classes, students)
từ file mock .xlsx vào tenant `school_clinic`, trường được đánh dấu is_training = true.

Script chỉ IN ra SQL (stdout). Việc ghi vào DB do psql làm, trong MỘT transaction:

  python3 scripts/school/load-training-core.py <mock.xlsx> \
    | sudo -u postgres psql -X -v ON_ERROR_STOP=1 -d hcos

Chạy lại an toàn (idempotent): mọi id được suy ra từ mã MOCK- bằng UUID v5 cố định,
nên lần chạy sau cập nhật đúng dòng cũ thay vì nhân đôi.

Quy ước ánh xạ (xem thêm ghi chú trong PR):
  - Tenant:        code 'school_clinic'; tenant_id = uuid5(NS, 'tenant:school_clinic').
  - Trường:        MOCK-SCH-001 -> code 'mock-sch-001', is_training = true.
  - Điểm trường:   CampusID giữ nguyên, is_active = (Status == ACTIVE).
  - Lớp:           GradeLevel -> chương trình IB và grade_band: G1–G5 = PYP (primary),
                   G6 = MYP (middle); school_year = AcademicYear.
  - Học sinh:      eduos_id = StudentID mock (chỉ là khoá giả, KHÔNG phải mã EduOS thật);
                   year_group = số khối (G3 -> 3); programme = PYP/MYP theo khối; lấy từ lớp;
                   EnrollmentStatus ACTIVE -> status 'active'.
                   Bỏ qua DateOfBirth, PrimaryGuardianID và mọi dữ liệu phụ huynh/sức khoẻ.

Script dừng (exit 1) nếu số dòng trong file không khớp kỳ vọng hoặc khoá ngoại không liên kết.
"""
import sys
import uuid

try:
    import openpyxl
except ImportError:  # pragma: no cover
    sys.exit("Cần openpyxl: pip install openpyxl")

NS = uuid.UUID("6f1c2a52-8d3e-4b7a-9c10-5e2d7a9b4c11")  # namespace cố định cho dữ liệu mock school_clinic
TENANT_CODE = "school_clinic"
TENANT_NAME = "School Clinic (thực tập)"
EXPECTED = {"schools": 1, "campuses": 2, "classes": 6, "students": 20}
GRADE_MAP = {f"G{i}": i for i in range(1, 7)}  # G1..G6 -> year_group 1..6
# Chương trình IB theo khối: G1–G5 PYP (tiểu học), G6 MYP (trung học cơ sở). DP (G11–G12) chưa có trong mock.
PROGRAMME_BY_GRADE = {"G1": "PYP", "G2": "PYP", "G3": "PYP", "G4": "PYP", "G5": "PYP", "G6": "MYP"}
GRADE_BAND_BY_PROGRAMME = {"PYP": "primary", "MYP": "middle", "DP": "high"}
ACTIVE_STATUS = {"ACTIVE": "active"}


def uid(kind: str, key: str) -> str:
    return str(uuid.uuid5(NS, f"{kind}:{key}"))


def lit(value) -> str:
    """Literal SQL an toàn; chuỗi được bọc nháy đơn và escape nháy đơn."""
    if value is None:
        return "NULL"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return str(value)
    return "'" + str(value).replace("'", "''") + "'"


def read_sheet(wb, name: str):
    rows = list(wb[name].iter_rows(values_only=True))
    if not rows:
        sys.exit(f"Sheet {name} trống")
    header = [str(h).strip() if h is not None else "" for h in rows[0]]
    out = []
    for r in rows[1:]:
        if all(c is None or str(c).strip() == "" for c in r):
            continue
        out.append({h: (str(v).strip() if isinstance(v, str) else v) for h, v in zip(header, r)})
    return out


def main(path: str) -> None:
    wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
    schools = read_sheet(wb, "Schools")
    campuses = read_sheet(wb, "Campuses")
    classes = read_sheet(wb, "Classes")
    students = read_sheet(wb, "Students")

    counts = {"schools": len(schools), "campuses": len(campuses), "classes": len(classes), "students": len(students)}
    if counts != EXPECTED:
        sys.exit(f"Số dòng không khớp kỳ vọng: nhận {counts}, cần {EXPECTED}")

    school = schools[0]
    school_key = school["SchoolID"]
    school_uuid = uid("school", school_key)
    campus_ids = {c["CampusID"] for c in campuses}
    class_by_id = {c["ClassID"]: c for c in classes}

    for c in campuses:
        if c["SchoolID"] != school_key:
            sys.exit(f"Điểm trường {c['CampusID']} không thuộc trường {school_key}")
    for c in classes:
        if c["SchoolID"] != school_key or c["CampusID"] not in campus_ids:
            sys.exit(f"Lớp {c['ClassID']} có khoá ngoại không liên kết")
        if c["GradeLevel"] not in PROGRAMME_BY_GRADE:
            sys.exit(f"Lớp {c['ClassID']} có GradeLevel không hỗ trợ: {c['GradeLevel']}")
    for s in students:
        if s["SchoolID"] != school_key or s["CampusID"] not in campus_ids:
            sys.exit(f"Học sinh {s['StudentID']} có khoá ngoại không liên kết")
        if s["ClassID"] not in class_by_id:
            sys.exit(f"Học sinh {s['StudentID']} trỏ tới lớp không tồn tại: {s['ClassID']}")
        if s["EnrollmentStatus"] not in ACTIVE_STATUS:
            sys.exit(f"Trạng thái học sinh chưa hỗ trợ: {s['EnrollmentStatus']} ({s['StudentID']})")

    tenant_uuid = uid("tenant", TENANT_CODE)
    school_status_ok = school["Status"] == "ACTIVE"
    out = []
    w = out.append

    w("-- Sinh bởi scripts/school/load-training-core.py — chỉ dùng cho staging / thực tập")
    w("BEGIN;")

    w(
        "INSERT INTO iam.tenants (tenant_id, code, name, status, region) VALUES "
        f"({lit(tenant_uuid)}, {lit(TENANT_CODE)}, {lit(TENANT_NAME)}, 'active', 'vn') "
        "ON CONFLICT (tenant_id) DO UPDATE SET name = EXCLUDED.name, updated_at = now();"
    )

    w(
        "INSERT INTO school.schools (tenant_id, school_id, code, name, is_training) VALUES "
        f"({lit(tenant_uuid)}, {lit(school_uuid)}, {lit('mock-sch-001')}, {lit(school['SchoolName'])}, true) "
        "ON CONFLICT (tenant_id, school_id) DO UPDATE SET name = EXCLUDED.name, is_training = true;"
    )
    if not school_status_ok:
        print(f"-- Cảnh báo: trường nguồn có Status={school['Status']}", file=sys.stderr)

    for c in campuses:
        w(
            "INSERT INTO school.campuses (tenant_id, campus_id, school_id, name, is_active) VALUES "
            f"({lit(tenant_uuid)}, {lit(uid('campus', c['CampusID']))}, {lit(school_uuid)}, "
            f"{lit(c['CampusName'])}, {lit(c['Status'] == 'ACTIVE')}) "
            "ON CONFLICT (tenant_id, campus_id) DO UPDATE SET name = EXCLUDED.name, is_active = EXCLUDED.is_active;"
        )

    for c in classes:
        w(
            "INSERT INTO school.classes (tenant_id, class_id, school_id, campus_id, school_year, name, grade_band) VALUES "
            f"({lit(tenant_uuid)}, {lit(uid('class', c['ClassID']))}, {lit(school_uuid)}, "
            f"{lit(uid('campus', c['CampusID']))}, {lit(c['AcademicYear'])}, {lit(c['ClassName'])}, {lit(GRADE_BAND_BY_PROGRAMME[PROGRAMME_BY_GRADE[c['GradeLevel']]])}) "
            "ON CONFLICT (tenant_id, class_id) DO UPDATE SET school_year = EXCLUDED.school_year, "
            "name = EXCLUDED.name, grade_band = EXCLUDED.grade_band;"
        )

    for s in students:
        grade = class_by_id[s["ClassID"]]["GradeLevel"]
        w(
            "INSERT INTO school.students (tenant_id, student_id, school_id, eduos_id, full_name, programme, year_group, class_id, status) VALUES "
            f"({lit(tenant_uuid)}, {lit(uid('student', s['StudentID']))}, {lit(school_uuid)}, "
            f"{lit(s['StudentID'])}, {lit(s['DisplayName'])}, {lit(PROGRAMME_BY_GRADE[grade])}, {GRADE_MAP[grade]}, "
            f"{lit(uid('class', s['ClassID']))}, {lit(ACTIVE_STATUS[s['EnrollmentStatus']])}) "
            "ON CONFLICT (tenant_id, student_id) DO UPDATE SET full_name = EXCLUDED.full_name, "
            "programme = EXCLUDED.programme, year_group = EXCLUDED.year_group, class_id = EXCLUDED.class_id, status = EXCLUDED.status, "
            "archived_at = NULL, archived_reason = NULL, last_synced_at = now(), "
            "version = school.students.version + 1 "
            "WHERE (school.students.full_name, school.students.programme, school.students.year_group, school.students.class_id, school.students.status) "
            "IS DISTINCT FROM (EXCLUDED.full_name, EXCLUDED.programme, EXCLUDED.year_group, EXCLUDED.class_id, EXCLUDED.status);"
        )

    # Kiểm tra sau nạp: nếu sai số lượng thì RAISE, transaction rollback.
    w(
        "DO $$ DECLARE t bigint; BEGIN "
        f"SELECT count(*) INTO t FROM school.schools WHERE tenant_id = {lit(tenant_uuid)} AND is_training; "
        f"IF t <> {EXPECTED['schools']} THEN RAISE EXCEPTION 'schools=%', t; END IF; "
        f"SELECT count(*) INTO t FROM school.campuses WHERE tenant_id = {lit(tenant_uuid)}; "
        f"IF t <> {EXPECTED['campuses']} THEN RAISE EXCEPTION 'campuses=%', t; END IF; "
        f"SELECT count(*) INTO t FROM school.classes WHERE tenant_id = {lit(tenant_uuid)}; "
        f"IF t <> {EXPECTED['classes']} THEN RAISE EXCEPTION 'classes=%', t; END IF; "
        f"SELECT count(*) INTO t FROM school.students WHERE tenant_id = {lit(tenant_uuid)} AND status = 'active'; "
        f"IF t <> {EXPECTED['students']} THEN RAISE EXCEPTION 'students=%', t; END IF; "
        "END $$;"
    )
    w("COMMIT;")
    sys.stdout.write("\n".join(out) + "\n")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(f"Dùng: {sys.argv[0]} <mock.xlsx>")
    main(sys.argv[1])
