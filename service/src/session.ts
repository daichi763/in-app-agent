import { DurableObject } from "cloudflare:workers";
import type { Env } from "./contract";

/** One conversation room per (app, tenant, user). Filled in by the session task. */
export class MimoSession extends DurableObject<Env> {}
