export type ProviderPreset =
  | "gemini"
  | "groq"
  | "cerebras"
  | "openrouter"
  | "mistral"
  | "ollama"
  | "lmstudio";

export interface ProviderConfig {
  name: ProviderPreset | (string & {});
  /** Required for cloud providers; optional for local zero-key servers (ollama, lmstudio). */
  apiKey?: string;
  model: string;
  /** Required only for custom providers not included in PRESET_BASE_URLS. */
  baseUrl?: string;
  /** Optional extra headers (e.g., HTTP-Referer / X-Title for OpenRouter). */
  headers?: Record<string, string>;
  /** Optional local in-memory requests-per-minute cap. */
  rpm?: number;
  /** Optional local in-memory requests-per-day cap. */
  rpd?: number;
  /** Fallback cooldown (ms) after a transient failover HTTP status when Retry-After is absent. Default: 60_000. */
  cooldownMs?: number;
  /** Cooldown (ms) after permanent/config errors (401, 403, 404). Default: 600_000 (10 minutes). */
  authCooldownMs?: number;
  /** Optional per-attempt timeout (ms) using AbortSignal.timeout(). */
  timeoutMs?: number;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool" | (string & {});
  content: string | null;
  name?: string;
  tool_call_id?: string;
  tool_calls?: unknown[];
}

export interface ChatRequest {
  messages: ChatMessage[];
  temperature?: number;
  max_tokens?: number;
  top_p?: number;
  stop?: string | string[];
  response_format?: Record<string, unknown>;
  tools?: Record<string, unknown>[];
  tool_choice?: string | Record<string, unknown>;
  timeoutMs?: number;
  /** Optional caller AbortSignal, combined with timeoutMs via AbortSignal.any(). */
  signal?: AbortSignal;
}

export type AttemptStatus =
  | number
  | "skipped_budget"
  | "skipped_cooldown"
  | "network_error"
  | "timeout"
  | "aborted"
  | "invalid_response";

export interface AttemptLog {
  provider: string;
  model: string;
  status: AttemptStatus;
  latencyMs?: number;
  reason?: string;
}

export interface TokenUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export interface ChatResponse {
  content: string;
  provider: string;
  model: string;
  attempts: AttemptLog[];
  usage?: TokenUsage;
  raw: unknown;
}

export interface StreamChunk {
  content: string;
  provider: string;
  model: string;
  done: boolean;
  usage?: TokenUsage;
  raw: unknown;
}

export interface ProviderStateSnapshot {
  minuteTimestamps: number[];
  dayTimestamps: number[];
  cooldownUntil: number;
}

export interface RouterStateStorage {
  get(key: string): ProviderStateSnapshot | undefined | Promise<ProviderStateSnapshot | undefined>;
  set(key: string, state: ProviderStateSnapshot): void | Promise<void>;
  delete?(key: string): void | Promise<void>;
}

export interface ProviderStatus {
  provider: string;
  model: string;
  coolingDown: boolean;
  cooldownRemainingMs: number;
  requestsLastMinute: number;
  requestsLastDay: number;
  rpmLimit?: number;
  rpdLimit?: number;
  rpmRemaining?: number;
  rpdRemaining?: number;
}

export type LoadBalanceStrategy = "priority" | "round-robin";

export interface CascadeRouterOptions {
  /** Strategy for choosing the starting provider per request. Default: "priority". */
  loadBalance?: LoadBalanceStrategy;
  /** Optional callback fired after each provider attempt (including skips). */
  onAttempt?: (attempt: AttemptLog) => void;
  /** Optional persistence adapter for cooldowns and RPM/RPD counters. */
  storage?: RouterStateStorage;
  /** Default cooldown (ms) for permanent/config errors (401, 403, 404). Default: 600_000. */
  authCooldownMs?: number;
  /** If true, cascade when a 200 OK response has no content and no tool_calls. Default: false. */
  failOnEmptyContent?: boolean;
}

export interface FromEnvOptions {
  /** Custom env record; defaults to `globalThis.process?.env`. */
  env?: Record<string, string | undefined>;
  /** Override the cascade order of built-in presets. */
  order?: readonly ProviderPreset[];
  /** Override the default model for specific presets. */
  models?: Partial<Record<ProviderPreset, string>>;
  /** Optional defaults applied to every auto-detected provider. */
  defaults?: Partial<Pick<ProviderConfig, "rpm" | "rpd" | "cooldownMs" | "authCooldownMs" | "timeoutMs">>;
  /** If true, appends local zero-key fallbacks (`ollama`, `lmstudio`). Default: false. */
  includeLocal?: boolean;
  /** Optional CascadeRouter behavior options. */
  routerOptions?: CascadeRouterOptions;
}

export class CascadeExhaustedError extends Error {
  public readonly attempts: AttemptLog[];

  public constructor(attempts: AttemptLog[]) {
    const details: string =
      attempts.length === 0
        ? "No providers were attempted."
        : attempts
            .map((attempt: AttemptLog): string => {
              const latency: string =
                attempt.latencyMs !== undefined ? ` [${attempt.latencyMs}ms]` : "";
              const reason: string = attempt.reason ? ` (${attempt.reason})` : "";
              return `- ${attempt.provider}/${attempt.model}: ${String(attempt.status)}${latency}${reason}`;
            })
            .join("\n");

    super(`All providers in cascade failed or were skipped:\n${details}`);
    this.name = "CascadeExhaustedError";
    this.attempts = attempts;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}
