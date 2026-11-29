-- HCOS-F22 — Cờ trường thực tập (training) để nạp dữ liệu mẫu trên staging mà không lẫn với trường thật.
--
--  * school.schools.is_training = true: trường dùng để thực tập / demo, dữ liệu là dữ liệu giả.
--  * Cờ chỉ do ops đặt (script nạp, DBA). Ứng dụng (hcos_app) KHÔNG được ghi cờ này khi INSERT hay UPDATE.
--  * StudentSyncService từ chối đồng bộ EduOS vào trường có is_training = true (mã SCHOOL_IS_TRAINING).
BEGIN;

ALTER TABLE school.schools
  ADD COLUMN is_training boolean NOT NULL DEFAULT false;

-- Thu hẹp quyền INSERT của hcos_app: bỏ quyền bảng, chỉ cấp các cột ứng dụng được phép điền.
REVOKE INSERT ON school.schools FROM hcos_app;
GRANT INSERT (tenant_id, school_id, code, name, created_at) ON school.schools TO hcos_app;

COMMIT;
