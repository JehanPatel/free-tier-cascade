export type ProviderPreset =
  | "gemini"
  | "groq"
  | "cerebras"
  | "openrouter"
  | "mistral";

export interface ProviderConfig {
  name: ProviderPreset | (string & {});
  apiKey: string;
  model: string;
  /** Required only for custom providers not included in PRESET_BASE_URLS. */
  baseUrl?: string;
  /** Optional extra headers (e.g., HTTP-Referer / X-Title for OpenRouter). */
  headers?: Record<string, string>;
  /** Optional local in-memory requests-per-minute cap. */
  rpm?: number;
  /** Optional local in-memory requests-per-day cap. */
  rpd?: number;
  /** Fallback cooldown (ms) after a failover HTTP status when Retry-After is absent. Default: 60_000. */
  cooldownMs?: number;
  /** Optional per-attempt timeout (ms) using AbortSignal.timeout(). */
  timeoutMs?: number;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | (string & {});
  content: string;
}

export interface ChatRequest {
  messages: ChatMessage[];
  temperature?: number;
  max_tokens?: number;
  timeoutMs?: number;
}

export type AttemptStatus =
  | number
  | "skipped_budget"
  | "skipped_cooldown"
  | "network_error"
  | "timeout";

export interface AttemptLog {
  provider: string;
  model: string;
  status: AttemptStatus;
  reason?: string;
}

export interface ChatResponse {
  content: string;
  provider: string;
  model: string;
  attempts: AttemptLog[];
  raw: unknown;
}

export interface FromEnvOptions {
  /** Custom env record; defaults to `globalThis.process?.env`. */
  env?: Record<string, string | undefined>;
  /** Override the cascade order of built-in presets. */
  order?: readonly ProviderPreset[];
  /** Override the default model for specific presets. */
  models?: Partial<Record<ProviderPreset, string>>;
  /** Optional defaults applied to every auto-detected provider. */
  defaults?: Partial<Pick<ProviderConfig, "rpm" | "rpd" | "cooldownMs" | "timeoutMs">>;
}

export class CascadeExhaustedError extends Error {
  public readonly attempts: AttemptLog[];

  public constructor(attempts: AttemptLog[]) {
    const details: string =
      attempts.length === 0
        ? "No providers were attempted."
        : attempts
            .map((attempt: AttemptLog): string => {
              const reason: string = attempt.reason ? ` (${attempt.reason})` : "";
              return `- ${attempt.provider}/${attempt.model}: ${String(attempt.status)}${reason}`;
            })
            .join("\n");

    super(`All providers in cascade failed or were skipped:\n${details}`);
    this.name = "CascadeExhaustedError";
    this.attempts = attempts;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}
