create table note (id uuid primary key, tenant_id uuid not null, title text not null, hits integer not null default 0);
