-- HCOS-F22 — School Health, lớp nền: trường, điểm trường, lớp, học sinh (đồng bộ từ EduOS), nhật ký đồng bộ.
--
-- Phạm vi migration này (chưa gồm sức khoẻ):
--  * Mỗi tenant = một trường (tenant SNA). school.schools là một dòng cho mỗi tenant.
--  * school.students đồng bộ từ EduOS (students.read): họ tên, chương trình, khối, mã ManageBac.
--    Học sinh rời trường / tốt nghiệp => status 'archived', KHÔNG xoá (lưu trọn đời theo EduOS).
--  * school.sync_runs: nhật ký mỗi lần đồng bộ (số liệu, mã lỗi; không có dữ liệu học sinh).
--  * Chưa có: dị ứng, bệnh nền, thuốc, khám, tiêm chủng, sơ cứu, consent. Các bảng đó chờ quyết định mã hoá
--    trường nhạy cảm (F16) và nơi lưu đồng ý can thiệp.
BEGIN;

CREATE SCHEMA school;
GRANT USAGE ON SCHEMA school TO hcos_app;

-- ---------------------------------------------------------------------------
-- 1. Trường và điểm trường
-- ---------------------------------------------------------------------------
CREATE TABLE school.schools (
  tenant_id   uuid        NOT NULL REFERENCES iam.tenants (tenant_id),
  school_id   uuid        NOT NULL,
  code        text        NOT NULL CHECK (code ~ '^[a-z0-9][a-z0-9-]{1,39}$'),
  name        text        NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, school_id),
  UNIQUE (tenant_id, code)
);

CREATE TABLE school.campuses (
  tenant_id   uuid    NOT NULL,
  campus_id   uuid    NOT NULL,
  school_id   uuid    NOT NULL,
  name        text    NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  is_active   boolean NOT NULL DEFAULT true,
  PRIMARY KEY (tenant_id, campus_id),
  UNIQUE (tenant_id, school_id, name),
  CONSTRAINT campuses_school_fk FOREIGN KEY (tenant_id, school_id) REFERENCES school.schools (tenant_id, school_id)
);

-- ---------------------------------------------------------------------------
-- 2. Lớp
-- ---------------------------------------------------------------------------
CREATE TABLE school.classes (
  tenant_id    uuid     NOT NULL,
  class_id     uuid     NOT NULL,
  school_id    uuid     NOT NULL,
  campus_id    uuid     NOT NULL,
  school_year  text     NOT NULL CHECK (school_year ~ '^[0-9]{4}-[0-9]{4}$'),
  name         text     NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  grade_band   text     CHECK (grade_band IN ('early_years', 'primary', 'middle', 'high')),
  PRIMARY KEY (tenant_id, class_id),
  UNIQUE (tenant_id, school_id, school_year, name),
  CONSTRAINT classes_school_fk FOREIGN KEY (tenant_id, school_id) REFERENCES school.schools (tenant_id, school_id),
  CONSTRAINT classes_campus_fk FOREIGN KEY (tenant_id, campus_id) REFERENCES school.campuses (tenant_id, campus_id)
);

-- ---------------------------------------------------------------------------
-- 3. Học sinh (đồng bộ từ EduOS, khoá theo eduos_id)
-- ---------------------------------------------------------------------------
CREATE TABLE school.students (
  tenant_id       uuid        NOT NULL,
  student_id      uuid        NOT NULL,
  school_id       uuid        NOT NULL,
  eduos_id        text        NOT NULL CHECK (length(eduos_id) BETWEEN 1 AND 100),
  full_name       text        NOT NULL CHECK (length(full_name) BETWEEN 1 AND 200),
  programme       text,
  year_group      smallint    CHECK (year_group BETWEEN -2 AND 20),
  managebac_id    text,
  class_id        uuid,
  status          text        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  archived_at     timestamptz,
  archived_reason text        CHECK (archived_reason IN ('left', 'graduated', 'removed_from_source')),
  first_seen_at   timestamptz NOT NULL DEFAULT now(),
  last_synced_at  timestamptz NOT NULL DEFAULT now(),
  version         bigint      NOT NULL DEFAULT 1 CHECK (version >= 1),
  PRIMARY KEY (tenant_id, student_id),
  UNIQUE (tenant_id, school_id, eduos_id),
  CONSTRAINT students_school_fk FOREIGN KEY (tenant_id, school_id) REFERENCES school.schools (tenant_id, school_id),
  CONSTRAINT students_class_fk FOREIGN KEY (tenant_id, class_id) REFERENCES school.classes (tenant_id, class_id),
  -- Trạng thái lưu trữ phải nhất quán: archived <=> có thời điểm và lý do.
  CONSTRAINT students_archive_ck CHECK (
    (status = 'archived' AND archived_at IS NOT NULL AND archived_reason IS NOT NULL)
    OR (status = 'active' AND archived_at IS NULL AND archived_reason IS NULL)
  )
);

-- ---------------------------------------------------------------------------
-- 4. Nhật ký đồng bộ: thêm khi bắt đầu, cập nhật một lần khi kết thúc; không xoá
-- ---------------------------------------------------------------------------
CREATE TABLE school.sync_runs (
  tenant_id     uuid        NOT NULL,
  run_id        uuid        NOT NULL,
  school_id     uuid        NOT NULL,
  source        text        NOT NULL CHECK (source = 'eduos_students'),
  started_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz,
  status        text        NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
  fetched_count integer     CHECK (fetched_count >= 0),
  created_count integer     CHECK (created_count >= 0),
  updated_count integer     CHECK (updated_count >= 0),
  archived_count integer    CHECK (archived_count >= 0),
  error_code    text,
  PRIMARY KEY (tenant_id, run_id),
  CONSTRAINT sync_runs_school_fk FOREIGN KEY (tenant_id, school_id) REFERENCES school.schools (tenant_id, school_id),
  CONSTRAINT sync_runs_finish_ck CHECK ((status = 'running') = (finished_at IS NULL))
);

-- ---------------------------------------------------------------------------
-- 5. Không xoá / không truncate, RLS fail-closed, quyền
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['school.schools', 'school.campuses', 'school.classes', 'school.students', 'school.sync_runs']
  LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE DELETE ON %s FOR EACH ROW EXECUTE FUNCTION clinical.forbid_mutation()', replace(t, '.', '_') || '_no_delete', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE TRUNCATE ON %s FOR EACH STATEMENT EXECUTE FUNCTION clinical.forbid_mutation()', replace(t, '.', '_') || '_no_truncate', t);
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s TO hcos_app
         USING (tenant_id = platform.current_tenant_id())
         WITH CHECK (tenant_id = platform.current_tenant_id())', t);
    EXECUTE format('REVOKE ALL ON %s FROM PUBLIC', t);
  END LOOP;
END
$$;

GRANT SELECT, INSERT ON school.schools, school.campuses, school.classes, school.sync_runs TO hcos_app;
GRANT UPDATE (name) ON school.schools TO hcos_app;
GRANT UPDATE (name, is_active) ON school.campuses TO hcos_app;
GRANT UPDATE (school_year, name, grade_band) ON school.classes TO hcos_app;
GRANT UPDATE (finished_at, status, fetched_count, created_count, updated_count, archived_count, error_code) ON school.sync_runs TO hcos_app;
-- Học sinh: thêm mới và cập nhật từ đồng bộ; không có DELETE. Chuyển trạng thái lưu trữ qua cột, không xoá dòng.
GRANT SELECT, INSERT ON school.students TO hcos_app;
GRANT UPDATE (full_name, programme, year_group, managebac_id, class_id, status, archived_at, archived_reason, last_synced_at, version)
  ON school.students TO hcos_app;
REVOKE DELETE, TRUNCATE ON ALL TABLES IN SCHEMA school FROM hcos_app, hcos_provisioner;

COMMIT;
