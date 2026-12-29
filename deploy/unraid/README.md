# Koles on Unraid

Two templates, because an Unraid template starts one container and Koles needs a Postgres 17 of its own.

1. In the Unraid terminal make two secrets: `openssl rand -hex 24` for the database, `openssl rand -hex 32` for the sessions.
2. Install **koles-postgres** with the first one.
3. Install **koles**. `KOLES_PUBLIC_URL` is the address you will open, such as `http://192.168.1.20:8247`; the database host is the IP address
   of the server, because containers on Unraid's default network do not find each other by name.
4. Open the log of `koles` and follow the setup link within an hour.

The port of the database is open to your network. To close it, put both containers on a custom Docker network, set the database host to
`koles-postgres`, the port to `5432`, and delete the port of `koles-postgres`.

## Publishing

Community Applications reads a public repository of ours: `ca_profile.xml` in the root, the two templates (in `templates/`, say) and an OSI license.
Then **Validate**, **Scan** and submit at <https://ca.unraid.net/submit/new>. The icon has to stay on GitHub: other hosts are blocked.
Unraid 8 can also list Compose apps; that format is not used here.
