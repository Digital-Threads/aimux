import { defineConfig } from 'vitest/config';

// The suites that start the whole CLI against a throwaway home: slow, so apart from the
// quick unit run, and run again before every publish.
export default defineConfig({
  test: {
    include: ['src/**/*.e2e.test.ts'],
  },
});
