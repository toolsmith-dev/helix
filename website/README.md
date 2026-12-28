# Helix Website

Vite + React static landing page and documentation site, deployed to GitHub Pages at
<https://toolsmith-dev.github.io/helix/> (Vite base `/helix/`).

## Commands

Run from `website/`:

```bash
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm run build   # Vite client + SSR prerender + Pagefind index + prune unused bundles
pnpm run test
pnpm run verify  # Checks built HTML, media assets, and Pagefind output
pnpm run preview # Serves the built site under /helix/ at http://localhost:4173/helix/
```

## Local development and search

`pnpm run dev` serves the UI with HMR, but **docs search requires the built site**:
Pagefind indexes the prerendered HTML in `dist/` during `pnpm run build`. In `vite dev`
the `/helix/pagefind/pagefind.js` bundle does not exist, so the search modal shows
"Search unavailable" with a dev-mode hint.

To test search locally, build and preview instead:

```bash
pnpm run build
pnpm run preview
# open http://localhost:4173/helix/docs/getting-started/
```

Search assets are generated under `dist/pagefind/` with the runtime base path `/helix/`.
`scripts/prune-pagefind.mjs` removes the unused default Pagefind UI bundles after the
build; `pnpm run verify` fails if those files reappear.
