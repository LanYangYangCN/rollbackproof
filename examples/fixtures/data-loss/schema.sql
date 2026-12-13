CREATE TABLE users (
  id bigint NOT NULL PRIMARY KEY,
  email text NOT NULL,
  legacy_flag boolean NOT NULL DEFAULT false
);
