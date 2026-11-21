import { expect, test } from 'bun:test';
// Imported so Bazel's checkout of this test holds the package it resolves.
import 'solid-js';

// The web app's tests run on Solid's client build with its development
// diagnostics (`bun run test:web`; Bazel passes the same conditions). Under
// Bun's own conditions `solid-js` is the server build, where a write is read
// back at once and an owned scope accepts it, so a test there passes code the
// browser runs differently.
test('runs on the client build of Solid, with its development diagnostics', () => {
  expect(Bun.resolveSync('solid-js', import.meta.dir)).toEndWith('/solid-js/dist/solid.dev.js');
});
