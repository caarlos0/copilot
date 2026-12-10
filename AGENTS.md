# AGENTS.md

Copilot plugins under `plugins/`.

- Typecheck/build plugins with `package.json` (`factory`): `bun run --cwd plugins/<p> typecheck && bun run --cwd plugins/<p> build`. Never edit generated `.mjs` bundles.
- Test: `node --test 'plugins/**/*.test.ts' 'scripts/**/*.test.ts'` (enforces repo invariants in `scripts/repo-invariants.test.ts`).
- Release: `task release:<plugin>` from clean `main`. Conventional Commits with `-s`. Merge upstream, never rebase.
