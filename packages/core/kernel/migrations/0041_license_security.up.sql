-- 0041_license_security (hand-written): the license key of 0040_license (ADR 0025) belongs to the installation, not to a
-- space, so there is no tenant to isolate by. The core role alone reads and writes it: no module, and not the system role.
grant select, insert, update, delete on core.license to koles_core;
