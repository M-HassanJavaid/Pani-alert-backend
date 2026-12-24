import { defineConfig } from 'vitest/config';

const fake = (name) => `test-only-${name}`.padEnd(40, 'x');

export default defineConfig({
  test: {
    globalSetup: './test/globalSetup.js',
    setupFiles: './test/setup.js',
    testTimeout: 20_000,
    hookTimeout: 60_000,
    maxWorkers: 3,
    env: {
      NODE_ENV: 'test',
      // Replaced in setup.js by the in-memory server.
      MONGODB_URI: 'mongodb://127.0.0.1:1/unused',
      JWT_ACCESS_SECRET: fake('access'),
      JWT_REFRESH_SECRET: fake('refresh'),
      CODE_SECRET: fake('code'),
      APP_URL: 'http://localhost:5173',
    },
  },
});
