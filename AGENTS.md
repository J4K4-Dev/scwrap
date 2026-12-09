# Repository instructions

- Ask before changing dependencies, weakening checks, adding packages or vendors, pushing, publishing, or changing a live instance. A push to main deploys production.
- Production also holds Releases from other repositories; never remove those to reconcile this repository's catalog.
- Run `pnpm verify` before delivery. The scripts serialize work in an orb.
- To try an older published CLI, such as `@scwrap/deploy@0.15.0`, install it outside the repository (for example under `/tmp`): the root `devEngines` pnpm pin makes `npm` refuse to run inside it.
