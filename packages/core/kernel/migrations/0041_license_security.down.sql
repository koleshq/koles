-- 0041_license_security down (hand-written): revoke the grants.
revoke select, insert, update, delete on core.license from koles_core;
