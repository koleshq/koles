# Koles on a cloud server

For any provider that takes cloud-init (Hetzner Cloud, DigitalOcean and others): a new Ubuntu 24.04 server with Koles, Postgres 17 and Caddy,
which gets the HTTPS certificate. The server is paid for as long as it exists, even when it is switched off.

1. In [`cloud-init.yaml`](cloud-init.yaml) change `koles.example.com` in the last line to your name. If it is left as it is, nothing is started: run
   `sudo koles-setup <your name>` on the server.
2. Create an Ubuntu 24.04 server and paste the file into **Cloud config** (Hetzner) or **User data** (DigitalOcean). Open the ports 22, 80 and 443 in its firewall.
3. Point the name to the address of the server. Caddy asks for the certificate again until the name is there.
4. After a few minutes run `sudo koles-setup` on the server. It shows the setup link for the first administrator.

The secrets are made on the server; the file has none. Settings, with the mail server among them, are in `/opt/koles/.env`; after a change run
`sudo koles-setup` again. The mail password goes between the single quotes of `KOLES_SMTP_PASS=''`. To correct the domain, change `KOLES_DOMAIN` there. Back up the volumes of `koles` and `db`, and that file. To update, change the version in `/opt/koles/docker-compose.yml`.

`cloud-init.yaml` carries copies of [`docker-compose.yml`](docker-compose.yml) and [`koles-setup`](koles-setup). A test compares them; after a change run
`node deploy/cloud/embed.ts`.

This is our own guide. Hetzner Cloud Apps takes no new apps, so do not call it a Hetzner App.
