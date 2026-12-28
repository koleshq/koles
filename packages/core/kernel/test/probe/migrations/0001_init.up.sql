create table item (
  id uuid primary key,
  tenant_id uuid not null,
  title text not null,
  secret boolean not null default false,
  hits integer not null default 0
);
