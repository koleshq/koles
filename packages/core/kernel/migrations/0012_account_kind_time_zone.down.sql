-- 0012_account_kind_time_zone down (hand-written): drop the account kind (system actor, ADR 0017 §1) and time zone (§2).
alter table core.account drop constraint account_kind_check;
drop index core.account_one_system;
alter table core.account drop column time_zone;
alter table core.account drop column kind;
