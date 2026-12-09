import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { include: ["clients/**/*.test.ts", "features/**/*.test.ts", "worker/**/*.test.ts"] },
  resolve: { alias: { "@": new URL(".", import.meta.url).pathname.replace(/\/$/, "") } },
});
