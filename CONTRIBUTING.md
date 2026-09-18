# Contributing

Thanks for helping! Bug reports, printer quirks, new commands, rendering fixes and translations are all
welcome. (Contribuições em português também são bem-vindas.)

## Getting started

Requirements: Node.js 24+ (and Docker, if you want to build the image).

```sh
npm install        # TypeScript and @types/node, used only for type checking
npm run dev        # runs src/main.ts and restarts on changes; web UI on http://localhost:8080
npm run check      # typecheck + all tests
```

There is no build step: Node runs the `.ts` files directly (type stripping). That means the code must use
only *erasable* TypeScript syntax: no `enum`, no `namespace`, no constructor parameter properties, and
relative imports end in `.ts`. `npm run typecheck` enforces this (`erasableSyntaxOnly`).

## Reporting a decoding problem

The most useful bug report includes the raw bytes. Every job has a **Download .bin** button (or
`GET /api/jobs/{id}/raw`). Attach the file (remove anything private first), say which printer model and
software produced it, and describe what a real printer prints.

## Adding or fixing an ESC/POS command

1. Decoder: `src/escpos/decoder.ts`. Each command returns the number of bytes it consumed, or
   `NEED_MORE` when its parameters haven't arrived yet (data comes in over the network in arbitrary
   chunks). Never throw: log unknown or invalid input with `this.unsupported(...)` and carry on.
2. If it prints something new, extend the render model in `src/escpos/model.ts`, the plain-text rendition
   in `src/escpos/text.ts` and the canvas renderer in `web/app.js`.
3. Add a unit test with the exact bytes in `test/decoder.test.ts`. If it changes the status bytes, add a
   test in `test/status.test.ts` and in `test/integration/tcp-api.test.ts`.
4. Update the command table in both `README.md` and `README.pt-BR.md`.

## Code style

- Small, dependency-free modules. Please discuss before adding a runtime dependency; the project has none
  on purpose.
- Strict TypeScript. Keep the web UI plain JavaScript with no build step.
- Commit messages: short imperative subject, optionally with a conventional prefix (`feat:`, `fix:`,
  `docs:`, `test:`...).

## Pull requests

- `npm run check` must pass. CI also builds the Docker image, which runs the tests again.
- For UI changes, include a screenshot.
- By contributing you agree that your contribution is licensed under the MIT License.
