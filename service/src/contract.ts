// Shapes shared by the service, the app endpoints (/mimo/*) and the browser widget.
// Every other module takes its types from here.
import type { CreditAlert } from "./credits";
import type { ClientGuide } from "./guides";
import type { ClientWish } from "./requests";
import type { ClientPlan } from "./runs";

export type JsonSchema = Record<string, unknown>;
export type Priority = "high" | "normal" | "low";

/** Signed by the app (HS256 JWT). Identifies the user for the whole service. */
export type Passport = { app_id: string; tenant_id: string; user_id: string; name: string; role: string; exp: number };

export type Page = { id: string; name: string; description: string; path?: string };
export type ReadDef = { name: string; description: string; params: JsonSchema; max_rows: number };
export type ActionDef = { name: string; description: string; params: JsonSchema; button_label_hint?: string; confirm?: string };
export type Manifest = {
  app_id: string;
  name: string;
  version: string;
  description: string;
  pages: Page[];
  glossary: { term: string; meaning: string }[];
  reads: ReadDef[];
  actions: ActionDef[];
  /** Roles that see budget alerts and the upgrade link. */
  admin_roles: string[];
  budget_upgrade_url?: string;
  /** The app's help center, shown when Mimo cannot answer a question itself. */
  help_url?: string;
  /** App data the app never sends to Mimo (e.g. contract end dates). Mimo declines questions about them. */
  restricted_topics?: string[];
  /** The app lets Mimo operate its screens for a user who agreed, and press its buttons while learning (writes are stopped). */
  allow_run?: boolean;
};

export type SuggestedAction = { action: string; label: string; params?: Record<string, unknown> };
export type AttentionItem = {
  id: string;
  kind: string;
  priority: Priority;
  title: string;
  facts: string;
  suggested_actions: SuggestedAction[];
  page?: string;
};
export type AttentionList = { items: AttentionItem[]; total: number };
export type ReadResult = { rows: unknown[]; total: number; cursor?: string };
export type ActionResult = { ok: boolean; message: string };
export type HelpArticle = { title: string; body: string; url?: string };

/** What the widget sees of the open screen: its name (data-mimo-page or the title) and address without query strings. */
export type View = { page?: string; path?: string };

export type Trigger =
  | { kind: "login"; page: string }
  | { kind: "user_message"; text: string }
  | { kind: "action_result"; proposalTitle: string; optionLabel: string; result: string; /** false: it did not go through */ ok?: boolean }
  | { kind: "external_event"; text: string };

/** action "guide" is the service's own 「自分で操作する」: guide names the guide it starts (never sent to the widget). */
export type ProposalOption = { id: string; label: string; action: string; params?: Record<string, unknown>; page?: string; guide?: string };
export type Proposal = {
  id: string;
  title: string;
  summary: string;
  priority: Priority;
  options: ProposalOption[];
  status: "open" | "done" | "dismissed";
  createdAt: number;
  /** Attention item id this proposal came from, when known (the AI sends it as source_id). */
  kind?: string;
  /** The room's login count when the card was closed: a closed item stays away until the next login. */
  closedAtLogin?: number;
  /** 「後で」: the card stays open but is not shown until this time. */
  snoozedUntil?: number;
};
export type ClientProposal = {
  id: string;
  title: string;
  summary: string;
  priority: Priority;
  /** detail: free text the action would send (e.g. a message), shown on the card. */
  options: { id: string; label: string; action: string; page?: string; detail?: string }[];
};

export type AgentEvent =
  | { type: "mode"; mode: "live" | "rules" }
  | { type: "text"; text: string }
  | { type: "status"; text: string }
  | { type: "proposals"; proposals: ClientProposal[] }
  | { type: "notice"; text: string }
  | { type: "error"; text: string }
  | { type: "budget"; kind: CreditAlert; upgradeUrl?: string }
  | { type: "silent" }
  | { type: "guide"; guide: ClientGuide }
  | { type: "replies"; replies: string[] }
  | { type: "plan"; plan: ClientPlan }
  | { type: "wish"; wish: ClientWish }
  | { type: "done" };
export type Emit = (e: AgentEvent) => void;

export interface Env {
  DB: D1Database;
  MIMO_SESSION: DurableObjectNamespace;
  TENANT_HUB: DurableObjectNamespace;
  ASSETS: Fetcher;
  ANTHROPIC_API_KEY?: string;
  OPENAI_API_KEY?: string;
  /** How long 「後で」 hides a card, in ms (tests shorten it). Unset: 3 hours. */
  SNOOZE_MS?: string;
  /** Bearer token for the admin screen (/admin/). Unset: the admin API is off. */
  ADMIN_TOKEN?: string;
  AGENT_MODE?: "live" | "rules";
  MODEL_ROUTES: string;
  FX_JPY_PER_USD: string;
  /** Delay per character for replies without the AI (tests use 0). */
  TYPING_MS?: string;
  /** Learner Durable Objects, one per app (learning how the app is used). */
  LEARNER?: DurableObjectNamespace;
  /** Cloudflare Browser Run. */
  BROWSER?: Fetcher;
  /** Tests and e2e: the draft the AI would return, as JSON. Set: no AI is called. */
  LEARN_FAKE_DRAFT?: string;
  /** Tests and e2e, without the AI: JSON of the user's exact words -> the input of propose_run or propose_request. */
  RUN_FAKE?: string;
  [secret: `APP_SECRET_${string}`]: string | undefined;
  /** Learning account login, JSON {"id","password"}, per app. */
  [secret: `LEARN_LOGIN_${string}`]: string | undefined;
}
