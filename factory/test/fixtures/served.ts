import type { Repositories, ServedRepository } from '../../src/daemon/http.ts';
import type { Store } from '../../src/daemon/store.ts';

/** A daemon's repositories without an engine: every item and run is served from `r`, and adding or removing a repository only writes its row. */
export const oneRepository = (store: Store, r: ServedRepository): Repositories => ({
  repository: () => r,
  repositories: () => store.listRepositories().map(({ name, path }) => ({ name, path, main: null, branches: [] })),
  addRepository: async (x) => store.createRepository(x),
  removeRepository: () => {},
});
