-- قاعدة بيانات دليل أرقام الموظفين
-- تنفّذ عند كل تشغيل للسيرفر، وكل الأوامر آمنة للتكرار

CREATE TABLE IF NOT EXISTS employees (
  id            SERIAL PRIMARY KEY,
  job_title     TEXT NOT NULL DEFAULT '',
  name          TEXT NOT NULL,
  internal_no   TEXT NOT NULL DEFAULT '',
  direct_no     TEXT NOT NULL DEFAULT '',
  mobile        TEXT NOT NULL DEFAULT '',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS admins (
  id            SERIAL PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
