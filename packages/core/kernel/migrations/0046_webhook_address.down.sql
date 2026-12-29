-- 0046_webhook_address down (hand-written): https alone again. A webhook to an http address of a private network goes with its
-- log: the earlier code cannot send to it.
delete from core.webhook where url not like 'https://%';
alter table core.webhook drop constraint webhook_https,
  add constraint webhook_https check (url like 'https://%' and length(url) <= 2048);
