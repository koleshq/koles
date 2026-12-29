# Koles logo

`koles-logo-light.svg` is the source: edit only this file. Every other copy of the logo in the repository is made from it:

```bash
pnpm tsx scripts/gen-icons.ts   # needs Google Chrome
```

| File | Use |
|---|---|
| `koles-logo-light.svg` | On a light background: graphite and copper, transparent, no plate |
| `koles-logo-dark.svg` | On a dark background and for icons: light mark on a graphite plate. Generated |

The script also writes the app's icons (`apps/web/public/icons/`), the site's (`site/assets/icon.svg`, `koles-logo*`) and
`deploy/dokploy/koles.svg`. It lists each file with its size.
