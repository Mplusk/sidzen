-- Run after Prisma migrations as the database owner. The ACLs are local to
-- this database, so repeat this after pg_restore --no-privileges as well.
BEGIN;
SET LOCAL lock_timeout = '5s';
DO $$
BEGIN
    IF current_user <> '3dprinta' OR
       current_database() !~ '^(3dprinta|sidzen_restore_[a-f0-9]{32})$' OR
       NOT EXISTS (SELECT FROM pg_database
                   WHERE datname = current_database() AND pg_get_userbyid(datdba) = current_user)
    THEN
        RAISE EXCEPTION 'Expected the SIDZEN database and its owner';
    END IF;
    IF NOT EXISTS (
        SELECT FROM pg_roles r
        WHERE r.rolname = 'sidzen_runtime' AND r.rolcanlogin
          AND NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
          AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member = r.oid OR roleid = r.oid)
          AND NOT EXISTS (SELECT FROM pg_class WHERE relowner = r.oid)
          AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspowner = r.oid)
    ) THEN
        RAISE EXCEPTION 'Expected a separate unprivileged SIDZEN runtime login';
    END IF;
    EXECUTE format('REVOKE CREATE, TEMPORARY ON DATABASE %I FROM PUBLIC, sidzen_runtime', current_database());
    EXECUTE format('GRANT CONNECT ON DATABASE %I TO sidzen_runtime', current_database());
END;
$$;
REVOKE CREATE ON SCHEMA public FROM PUBLIC, sidzen_runtime;
GRANT USAGE ON SCHEMA public TO sidzen_runtime;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM sidzen_runtime;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM sidzen_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO sidzen_runtime;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO sidzen_runtime;
REVOKE ALL ON TABLE public._prisma_migrations FROM PUBLIC, sidzen_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE "3dprinta" IN SCHEMA public
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO sidzen_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE "3dprinta" IN SCHEMA public
    GRANT USAGE, SELECT ON SEQUENCES TO sidzen_runtime;
COMMIT;
