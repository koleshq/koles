-- 0023_inbox_security (hand-written): isolation and grants for the inbox table (0022_inbox), like 0019 for discussions —
-- forced RLS on tenant_id; only the core role reads and writes it (ADR 0018 §3: a module creates items through
-- `ctx.notify`, a person acts on them through the core.inbox.* commands). The system role reads which spaces have items
-- due for the wake job (cross-tenant, like the purge of deleted messages) — the columns it needs, no titles.
alter table core.inbox_item enable row level security;
alter table core.inbox_item force row level security;
create policy tenant_isolation on core.inbox_item
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- delete: only the dev reset of a space; items are archived, never deleted, in normal operation.
grant select, insert, update, delete on core.inbox_item to koles_core;
grant select (tenant_id, state, later_until, state_at, archived_at) on core.inbox_item to koles_system;
