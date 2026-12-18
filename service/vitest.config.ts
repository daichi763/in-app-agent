import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: { bindings: { TEST_MIGRATIONS: migrations, APP_SECRET_SHIFTNOTE: "test-shiftnote-secret", APP_SECRET_OTHER: "test-other-secret", TYPING_MS: "0", ADMIN_TOKEN: "test-admin-token",
            // Tests never use real AI keys or the dev learning login, whatever .dev.vars holds on this machine.
            ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "", LEARN_LOGIN_SHIFTNOTE: "" } },
      }),
    ],
    test: { setupFiles: ["./test/apply-migrations.ts"] },
  };
});
