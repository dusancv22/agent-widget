import { defineConfig } from 'vitest/config';

// Tests cover the hub's logic (reducers, describers, the hook installer, file readers, server).
export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
  },
});
