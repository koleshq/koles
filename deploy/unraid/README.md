# Koles on Unraid

Two templates, because an Unraid template starts one container and Koles needs a Postgres 17 of its own.

1. In the Unraid terminal make a network for the two containers: `docker network create koles`. In **Settings → Docker** (advanced view) set
   **Preserve user defined networks** to **Yes**, or Unraid removes it when Docker restarts.
2. There too make two secrets: `openssl rand -hex 24` for the database, `openssl rand -hex 32` for the sessions.
3. Install **koles-postgres** with the first one. Its **Network Type** has to be the custom network `koles`.
4. Install **koles**, on the same network. `KOLES_PUBLIC_URL` is the address you will open, such as `http://192.168.1.20:8247`. The database host
   `koles-postgres` and the port `5432` are filled in: containers on a custom network find each other by name.
5. Open the log of `koles` and follow the setup link within an hour.

The database has no port on your network: its login is a superuser of Postgres, which can run programs inside the container.

Without a custom network: set **Network Type** of both to **Bridge**, add to `koles-postgres` a port with the container port `5432` and the host
port `5447`, and give `koles` the IP address of the server as the database host and `5447` as the port. Then your whole network can reach the
database, and only its password protects it.

## Publishing

Community Applications reads a public repository of ours: `ca_profile.xml` in the root, the two templates (in `templates/`, say) and an OSI license.
Then **Validate**, **Scan** and submit at <https://ca.unraid.net/submit/new>. The icon has to stay on GitHub: other hosts are blocked.
Unraid 8 can also list Compose apps; that format is not used here.
