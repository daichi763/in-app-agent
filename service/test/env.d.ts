import type { Env as MimoEnv } from "../src/contract";

declare global {
  namespace Cloudflare {
    interface Env extends MimoEnv {
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}
