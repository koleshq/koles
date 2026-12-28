-- 0006_forward_status down (hand-written): back to 0005 — forwards forget their originals (the forwarded messages are the
-- core's and stay, as messages with the forwarder's own line); status lines lose out of office.
drop table mod_messenger.forward;
drop index mod_messenger.member_status_until;
alter table mod_messenger.member_status drop column away;
