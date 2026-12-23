# Changelog

## [0.3.0](https://github.com/corgeeks/msnow-skills/compare/factory-v0.2.0...factory-v0.3.0) (2026-12-23)


### ⚠ BREAKING CHANGES

* **factory:** `factory init` no longer takes --check, --test-cmd, --architecture-doc, --no-architecture-doc, --base-branch, --dry-run or --force; use `factory repo add` and its flags. `factory repo add` needs a running daemon.

### Features

* **factory:** [#199](https://github.com/corgeeks/msnow-skills/issues/199) health reports each repository's settings, and an event when one goes down or recovers ([#169](https://github.com/corgeeks/msnow-skills/issues/169)) ([6b7dde3](https://github.com/corgeeks/msnow-skills/commit/6b7dde34610ce5235b38fa5635da41f861991fb3))
* **factory:** [#200](https://github.com/corgeeks/msnow-skills/issues/200) Repositories page, and one header line instead of a pill per repository ([#171](https://github.com/corgeeks/msnow-skills/issues/171)) ([e227efe](https://github.com/corgeeks/msnow-skills/commit/e227efe6ed228cc6c49163ec96e55435c299cf96))
* **factory:** add files at a human gate, copy prompts, and test a red main only when a change waits ([#157](https://github.com/corgeeks/msnow-skills/issues/157)) ([5a754c6](https://github.com/corgeeks/msnow-skills/commit/5a754c6e9db15d5b46a89ddc7995ef31f31efa9b))
* **factory:** factory init checks the machine, repo add sets up many repositories ([#154](https://github.com/corgeeks/msnow-skills/issues/154)) ([bdd823c](https://github.com/corgeeks/msnow-skills/commit/bdd823ce0d046d0f882737fdb4f5deba8d32f6e8))

## [0.2.0](https://github.com/corgeeks/msnow-skills/compare/factory-v0.1.0...factory-v0.2.0) (2026-12-22)


### ⚠ BREAKING CHANGES

* **factory:** #187 factory init registers the repository; one-daemon setup, cut-over and architecture docs ([#152](https://github.com/corgeeks/msnow-skills/issues/152))
* **factory:** #185 one daemon serves every registered repository from the state directory ([#150](https://github.com/corgeeks/msnow-skills/issues/150))
* **factory:** #182 user config and state directory; repository configs keep only repository keys ([#146](https://github.com/corgeeks/msnow-skills/issues/146))
* **factory:** #181 remove shared mode (git.commitState and the state committer) ([#144](https://github.com/corgeeks/msnow-skills/issues/144))

### Features

* **factory:** [#179](https://github.com/corgeeks/msnow-skills/issues/179) a research item ends at a research gate that shows its document, and Accept commits it without a PR ([#134](https://github.com/corgeeks/msnow-skills/issues/134)) ([bc4116d](https://github.com/corgeeks/msnow-skills/commit/bc4116d86a3241f93e7639308bae75df15f34497))
* **factory:** [#180](https://github.com/corgeeks/msnow-skills/issues/180) edit an item's body in a Markdown editor instead of a textarea ([#139](https://github.com/corgeeks/msnow-skills/issues/139)) ([eed3721](https://github.com/corgeeks/msnow-skills/commit/eed37214dc8079d7ab408668cd9acc1f702557ff))
* **factory:** [#181](https://github.com/corgeeks/msnow-skills/issues/181) remove shared mode (git.commitState and the state committer) ([#144](https://github.com/corgeeks/msnow-skills/issues/144)) ([1fc76de](https://github.com/corgeeks/msnow-skills/commit/1fc76de6824b492634d0a0de06606d191f873940))
* **factory:** [#182](https://github.com/corgeeks/msnow-skills/issues/182) user config and state directory; repository configs keep only repository keys ([#146](https://github.com/corgeeks/msnow-skills/issues/146)) ([4601de3](https://github.com/corgeeks/msnow-skills/commit/4601de3a7abd434ac1cbc1830b2f8e931345a945))
* **factory:** [#183](https://github.com/corgeeks/msnow-skills/issues/183) repository registry and factory repo add|list|remove ([#147](https://github.com/corgeeks/msnow-skills/issues/147)) ([ab9b6c4](https://github.com/corgeeks/msnow-skills/commit/ab9b6c4fb663a3749a2dd6658518bf6189e3fe3f))
* **factory:** [#184](https://github.com/corgeeks/msnow-skills/issues/184) work items name the repository they land in ([#148](https://github.com/corgeeks/msnow-skills/issues/148)) ([eddca01](https://github.com/corgeeks/msnow-skills/commit/eddca01cddd4b825410ae5fa8296b50291047772))
* **factory:** [#185](https://github.com/corgeeks/msnow-skills/issues/185) one daemon serves every registered repository from the state directory ([#150](https://github.com/corgeeks/msnow-skills/issues/150)) ([054f36c](https://github.com/corgeeks/msnow-skills/commit/054f36c4a2cad0bf66c427fe66fffdff25c5f951))
* **factory:** [#186](https://github.com/corgeeks/msnow-skills/issues/186) repositories in health, factory status/watch --repo and the UI ([#151](https://github.com/corgeeks/msnow-skills/issues/151)) ([26df82c](https://github.com/corgeeks/msnow-skills/commit/26df82c527c03d2f3be15531d898f00207ff7a01))
* **factory:** [#187](https://github.com/corgeeks/msnow-skills/issues/187) factory init registers the repository; one-daemon setup, cut-over and architecture docs ([#152](https://github.com/corgeeks/msnow-skills/issues/152)) ([e0d49fd](https://github.com/corgeeks/msnow-skills/commit/e0d49fd2a1b1a152f0c2c7f3c23efeb061f37b4e))
* **factory:** edit a draft or ready item's title and body, in the UI and the CLI ([#128](https://github.com/corgeeks/msnow-skills/issues/128)) ([acc6ba4](https://github.com/corgeeks/msnow-skills/commit/acc6ba49dcef1f3a355d369928cedb3e657135e7))
* **factory:** factory link runs the factory on PATH from a checkout ([#129](https://github.com/corgeeks/msnow-skills/issues/129)) ([4d52d2c](https://github.com/corgeeks/msnow-skills/commit/4d52d2c24e2bc9b6d4537dbf3a622245bea8b0b0))


### Bug Fixes

* **factory:** [#178](https://github.com/corgeeks/msnow-skills/issues/178) a research run's nodes read research, document and review, not build and test ([#133](https://github.com/corgeeks/msnow-skills/issues/133)) ([918c937](https://github.com/corgeeks/msnow-skills/commit/918c937a220df46cfc7d07019c42e1b1fd2835b8))


### Miscellaneous Chores

* release 0.2.0 ([ff6c925](https://github.com/corgeeks/msnow-skills/commit/ff6c925b20d0f4658663637094d16e5a47998c2b))
* release 0.2.0 ([6a40262](https://github.com/corgeeks/msnow-skills/commit/6a402629e5bd53dfcd1bc3c7f8c505a8b67baf3f))

## [0.1.0](https://github.com/corgeeks/msnow-skills/compare/factory-v0.0.1...factory-v0.1.0) (2026-12-13)


### Features

* **factory:** base branch per item or repository, and personal setup that commits nothing ([#126](https://github.com/corgeeks/msnow-skills/issues/126)) ([691bfee](https://github.com/corgeeks/msnow-skills/commit/691bfeece2e94852c937f1347cae9cd65802cb78))

## 0.0.1 (2026-12-12)


### Features

* **factory:** conventional commit subjects for factory merges, enfor… ([#124](https://github.com/corgeeks/msnow-skills/issues/124)) ([088d698](https://github.com/corgeeks/msnow-skills/commit/088d6987159235ab27a8a42f7b51c6a21e3e3399))
* **factory:** conventional commit subjects for factory merges, enforced by prek and CI ([088d698](https://github.com/corgeeks/msnow-skills/commit/088d6987159235ab27a8a42f7b51c6a21e3e3399))
