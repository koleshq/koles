-- 0028_members_audience_security down (hand-written): drop the members-marker check (its grants go with it).
drop function core.member_not_guest(uuid);
