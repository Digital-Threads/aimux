import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      '**/.claude/**',
      // End-to-end suites start the whole CLI and take most of a minute: npm run test:e2e.
      '**/*.e2e.test.ts',
    ],
  },
});
