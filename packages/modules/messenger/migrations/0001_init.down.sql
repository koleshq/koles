-- 0001_init down (hand-written): the module's tables go, children first. The snapshots the module registered in
-- core.entity stay as the graph's history (the core owns them); the channels' discussions and messages are the core's.
drop table mod_messenger.topic_meta;
drop table mod_messenger.read_state;
drop table mod_messenger.channel_member;
drop table mod_messenger.member_status;
drop table mod_messenger.roster;
drop table mod_messenger.channel;
