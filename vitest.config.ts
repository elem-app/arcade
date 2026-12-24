import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globalSetup: ["./__tests__/global-setup.ts"],
    setupFiles: ["./__tests__/worker-setup.ts"],
    maxWorkers: 4,
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: ["__tests__/**/*.test.ts"],
          exclude: ["__tests__/leak/**"],
        },
      },
      {
        extends: true,
        test: {
          name: "leak",
          include: ["__tests__/leak/**/*.test.ts"],
          pool: "forks",
          execArgv: ["--expose-gc"],
        },
      },
    ],
  },
});
