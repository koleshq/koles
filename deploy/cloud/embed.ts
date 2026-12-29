/** Writes docker-compose.yml and koles-setup into cloud-init.yaml, which has to be one file. */
import fs from 'node:fs';
import path from 'node:path';

const here = import.meta.dirname;
const read = (f: string) => fs.readFileSync(path.join(here, f), 'utf8');
const block = (f: string) => read(f).replace(/^(?=.)/gm, '      ');

export const cloudInit = () => `#cloud-config
# Koles on a new Ubuntu 24.04 server. Change the name in the last line; see README.md beside this file. Written by embed.ts.
package_update: true
packages: [docker.io, docker-compose-v2, openssl]
write_files:
  - path: /opt/koles/docker-compose.yml
    content: |
${block('docker-compose.yml')}  - path: /usr/local/sbin/koles-setup
    permissions: "0755"
    content: |
${block('koles-setup')}runcmd:
  - [koles-setup, koles.example.com]
`;

if (import.meta.main) fs.writeFileSync(path.join(here, 'cloud-init.yaml'), cloudInit());
