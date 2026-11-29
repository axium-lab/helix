# Contributing to Helix

Thanks for your interest. This guide covers how to set up the project, run the
tests and get a change merged. For what Helix is and how it is built, read
[`README.md`](./README.md) and [`CONCEPTS.md`](./CONCEPTS.md) first; the public
surface is documented in [`API.md`](./API.md).

## Setup

Node 22 or newer.

```bash
npm install
npm run typecheck
npm test
npm run build
```

`npm test` needs no credentials: the unit tier runs offline and the mock tier
uses the public [llm-mock](https://github.com/axium-lab/llm-mock) server
configured in [`.env.test`](./.env.test).

## Tests

| Tier | Command | Needs |
|---|---|---|
| unit | `npm run test:unit` | nothing — runs offline |
| mock | `npm run test:mock` | network access to llm-mock |
| integration | `npm run test:integration` | real provider credentials; each suite self-skips without them |
| manual | `npm run test:manual` | real provider credentials; never part of `npm test` |

- **Offline work.** Run llm-mock locally with
  `docker run --rm -p 3000:3000 ghcr.io/axium-lab/llm-mock` and point
  `HELIX_MOCK_BASE_URL` at it in `.env.test.local`, or set `HELIX_MOCK_SKIP=1`
  to skip the mock tier.
- **Credentials** go in `.env.test.local`, which is git-ignored. Never put them in
  `.env.test`: that file is committed. The variables each integration suite reads
  are listed in `.env.test`.
- **Unit tests must not reach the network.** The unit tier fails any test that
  does. Wire shapes go in `tests/fixtures/<dialect>/`; see
  [`tests/fixtures/README.md`](./tests/fixtures/README.md) for how they are made.

## Making a change

1. Open an issue first for anything beyond a small fix, so the approach can be
   agreed before you write it.
2. Keep each pull request to one change. Add or update tests with it.
3. Add an entry under `## [Unreleased]` in [`CHANGELOG.md`](./CHANGELOG.md)
   for anything a user of the package would notice.
4. Before pushing, make sure `npm run typecheck`, `npm test` and `npm run build`
   pass.

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/)
(`feat:`, `fix:`, `docs:`, `chore:`…).

### Breaking changes

Helix is pre-1.0: a **minor** bump signals a breaking change and a patch bump is
always safe. Mark a breaking change with `BREAKING:` in its changelog entry. The
translation functions (`decodeRequest`, `encodeRequest`, `decodeResponse`,
`encodeResponse`) are public API even though Helix itself never mounts them.

## Releases

Releases are cut by the maintainers with `scripts/release.sh` and
`scripts/release-beta.sh`; contributors do not need to touch them.

## Code of conduct

Everyone taking part in this project is expected to follow the
[Code of Conduct](./CODE_OF_CONDUCT.md).
