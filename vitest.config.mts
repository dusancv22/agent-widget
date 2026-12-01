import { defineConfig } from 'vitest/config';

// Tests cover the hub's logic (reducers, describers, the hook installer, file readers, server),
// the UI's pure functions, and what the UI draws for an agent's messages.
export default defineConfig({
  // The same JSX as the UI build (tsconfig.ui.json), so components can be drawn in tests.
  oxc: { jsx: { runtime: 'automatic' } },
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
  },
});
