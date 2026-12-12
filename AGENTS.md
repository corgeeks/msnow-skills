# Working in this repository

## Commit subjects and pull request titles

Every commit subject and every pull request title is a [Conventional Commit](https://www.conventionalcommits.org) header:

```
type(scope): description
```

- **Types:** `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert`.
- **Scope:** `factory` for anything under `factory/`. Other scopes are free (`skills`, `prd`, `readme`), and the scope may be left out.
- **Breaking change:** `!` before the colon, as in `feat(factory)!: drop the old config key`.

Why: release-please reads the subjects on `main` to cut factory releases. `fix(factory)` is a patch release, `feat(factory)` a minor one, and a subject it cannot parse is ignored, so the change is never released. Choose the type by what a user of the factory gets: `feat` for a new ability, `fix` for a corrected fault, another type for anything a user would not notice.

The same holds for factory work items: title an item as a Conventional Commit header (`feat(factory): move an item to another project`). Its pull request and its commit on `main` take that title.

A commit-msg hook checks this (`prek.toml`; once per clone, `prek install --allow-missing-config`), and so does the `Commit subject` workflow on every pull request. README.md, "Release management", has the release steps.
