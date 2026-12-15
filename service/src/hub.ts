import { DurableObject } from "cloudflare:workers";
import type { Env } from "./contract";

/** One event hub per (app, tenant). Filled in by the hub task. */
export class TenantHub extends DurableObject<Env> {}
