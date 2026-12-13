CREATE TABLE users (
  id bigint NOT NULL PRIMARY KEY,
  email text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
