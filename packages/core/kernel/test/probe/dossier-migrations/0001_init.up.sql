create table card (
  id uuid primary key,
  tenant_id uuid not null,
  subject_id uuid not null,
  nickname text not null,
  bio text not null default '',
  phone text,
  salary integer
);
