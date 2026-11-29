-- HCOS-F22 — Kiểm tra quyền quản trị tổ chức trong DB, dùng cho route đồng bộ EduOS (school/sync).
--  * Trả true khi người dùng (external_subject) là tenant_admin đang hoạt động của tenant.
--  * SECURITY DEFINER để không phụ thuộc RLS của iam.memberships; chỉ đọc, không ghi.
--  * Không tin claim trong token: quyền luôn xác định từ membership trong DB.
BEGIN;

CREATE FUNCTION iam.is_tenant_admin(p_subject text, p_tenant_id uuid)
  RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $$
  SELECT EXISTS (
    SELECT 1 FROM iam.memberships m
      JOIN iam.users u ON u.user_id = m.user_id AND u.tenant_id = m.tenant_id
     WHERE m.tenant_id = p_tenant_id AND u.external_subject = p_subject
       AND u.status = 'active' AND m.role = 'tenant_admin' AND m.status = 'active'
  )
$$;

REVOKE ALL ON FUNCTION iam.is_tenant_admin(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION iam.is_tenant_admin(text, uuid) TO hcos_app;

COMMIT;
