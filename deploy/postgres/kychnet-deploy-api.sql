\set ON_ERROR_STOP on
\if :{?deploy_api_password}
\else
  \echo '请用 psql -v deploy_api_password=... 连接业务数据库后执行'
  \quit 1
\endif

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kych_deploy_api') THEN
    CREATE ROLE kych_deploy_api LOGIN;
  END IF;
END
$$;

ALTER ROLE kych_deploy_api
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
  PASSWORD :'deploy_api_password';

REVOKE ALL ON SCHEMA public FROM kych_deploy_api;
GRANT USAGE ON SCHEMA public TO kych_deploy_api;
REVOKE ALL ON TABLE public.users FROM kych_deploy_api;
GRANT SELECT (id, username, is_admin, disabled) ON public.users TO kych_deploy_api;

REVOKE ALL ON SCHEMA tower_sessions FROM kych_deploy_api;
GRANT USAGE ON SCHEMA tower_sessions TO kych_deploy_api;
REVOKE ALL ON TABLE tower_sessions.session FROM kych_deploy_api;
GRANT SELECT (id, data, expiry_date) ON tower_sessions.session TO kych_deploy_api;
