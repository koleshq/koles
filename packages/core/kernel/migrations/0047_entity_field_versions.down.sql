-- 0047_entity_field_versions down (hand-written): the earlier code takes the last write; versions of fields are not kept.
alter table core.entity drop column field_versions;
