# Contributing to `free-tier-cascade`

Thanks for considering contributing! Please follow the guidelines below to keep the SDK fast, minimal, and easy to maintain.

## Guiding Principles

- **Zero runtime dependencies** — use only native `fetch`, `AbortSignal`, `ReadableStream`, and standard Web/Node built-ins. Do not add packages to `dependencies`.
- **Node 20+ runtime compatibility** — build tooling (`tsdown`) requires Node `^22.18.0 || ^24.11.0 || >=26.0.0`, while the published library must target ES2022 / Node 20+.
- **Strict TypeScript** — `strict: true` and `isolatedDeclarations: true` are enabled; all public exports must have explicit type annotations.
- **No secrets** — never commit API keys, tokens, or `.env` files.

## Local Setup

```bash
git clone https://github.com/JehanPatel/free-tier-cascade.git
cd free-tier-cascade
npm install
```

## Verification Checklist

Run these before opening a pull request:

```bash
npm run typecheck
npm run build
npm test
```

If you change public behavior or exports, update `README.md` and add or update tests in `test/router.test.mjs`.

## Pull Request Process

1. Fork the repository and create a branch from `main`.
2. Make your changes and verify `typecheck`, `build`, and `test` all pass.
3. Open a pull request describing *what* changed and *why*.

## Code of Conduct

By participating in this project, you agree to abide by the [Code of Conduct](CODE_OF_CONDUCT.md).
