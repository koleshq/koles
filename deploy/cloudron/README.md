# Koles on Cloudron

A community package, not an official Cloudron app. It has been built and run in Docker the way Cloudron documents it (read-only image, `/app/data`, a
persistent folder, backup and restore in containers of their own), not on a Cloudron.

- **Database.** Cloudron's Postgres addon is version 18 and its documentation promises no superuser; Koles needs a superuser of Postgres 17. So the package has
  its own, in `/var/lib/koles-db`. `backup.sh` dumps it into `/app/data` before each backup and `restore.sh` loads it. That needs Cloudron 9.1.
- **Mail** is Cloudron's: invites and sign-in codes work from the start, over its TLS port.
- **First administrator.** The setup link in the log of the app.
- **Sign-in** is Koles's own, not Cloudron's.
- **To check on a Cloudron:** the mail certificate, WebSocket through its proxy, `X-Forwarded-For`, an update, a backup and a restore.

## Building and publishing

```sh
cd deploy/cloudron
cloudron build                       # to a registry of ours, amd64
cloudron install --location koles    # a test Cloudron
cloudron versions init && cloudron versions add --last-build --state testing
```

`CloudronVersions.json` then goes to a public https address, and people add that address under **Community apps**. An entry in the official App Store is the
decision of the Cloudron team; a post in the forum's App Wishlist asks for it.
