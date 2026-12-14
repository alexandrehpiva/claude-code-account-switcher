import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    setupFiles: ["tests/setup-git-env.ts"],
    testTimeout: 15000,
    // Tests must never pop a real desktop notification; the desktop channel is driven by fakes.
    env: { CCA_NOTIFY_OS: "off" },
    maxWorkers: 4,
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      reporter: ["text-summary", "lcov"],
      // Exclusions, each with a reason:
      // - src/cli/main.ts: thin commander entry glue; its commands are covered through the command modules.
      // - src/guard/lab/**: standalone lab scripts run as child processes (real claude binary); exercised by tests/guard-lab-runner.test.ts through the compiled output.
      // - src/router/lab/**: standalone lab script run by hand against a real claude binary; the router itself is covered by tests/router-*.test.ts and `pnpm smoke`.
      exclude: ["src/cli/main.ts", "src/guard/lab/**", "src/router/lab/**", "src/**/*.d.ts"],
      // Floors about two points under the measured values (95.6 lines, 94.8 statements, 94.7 functions,
      // 87.6 branches); raise them as tests grow.
      thresholds: { lines: 93, statements: 92, functions: 92, branches: 85 },
    },
  },
});
