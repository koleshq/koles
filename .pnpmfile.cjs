/**
 * better-auth names vitest and drizzle-kit as optional peers, for its test helpers and its generator. pnpm finds both among the
 * tools of this repository and links them, and with them vite, rolldown and esbuild would go into the server's image: 165 MB that
 * is never loaded, compiled for the machine that built it.
 */
const UNUSED = ['vitest', 'drizzle-kit'];

module.exports = {
  hooks: {
    readPackage(pkg) {
      if (pkg.name === 'better-auth')
        for (const peer of UNUSED) {
          delete pkg.peerDependencies?.[peer];
          delete pkg.peerDependenciesMeta?.[peer];
        }
      return pkg;
    },
  },
};
