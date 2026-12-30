import {
  DEFAULT_PRESET_MODELS,
  DEFAULT_PRESET_ORDER,
  PRESET_BASE_URLS,
  PRESET_ENV_VARS,
} from "./providers.js";
import {
  CascadeExhaustedError,
  type AttemptLog,
  type ChatRequest,
  type ChatResponse,
  type FromEnvOptions,
  type ProviderConfig,
  type ProviderPreset,
} from "./types.js";

interface ProviderState {
  minuteTimestamps: number[];
  dayTimestamps: number[];
  cooldownUntil: number;
}

interface OpenAIChatCompletion {
  choices?: Array<{
    message?: {
      content?: string | null;
    };
  }>;
}

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_COOLDOWN_MS = 60_000;
const MAX_ERROR_REASON_LENGTH = 200;
const FAILOVER_STATUSES = new Set<number>([429, 500, 502, 503, 504]);

function isPresetProvider(name: string): name is ProviderPreset {
  return Object.prototype.hasOwnProperty.call(PRESET_BASE_URLS, name);
}

function truncate(value: string, maxLength: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxLength) {
    return trimmed;
  }
  return `${trimmed.slice(0, maxLength)}...`;
}

function parseRetryAfterMs(headerValue: string | null, fallbackMs: number): number {
  if (!headerValue) {
    return fallbackMs;
  }

  const trimmed = headerValue.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.ceil(seconds * 1000);
    }
  }

  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    return Math.max(0, parsedDate - Date.now());
  }

  return fallbackMs;
}

function isTimeoutError(error: unknown): boolean {
  if (error instanceof Error) {
    return error.name === "TimeoutError" || error.name === "AbortError";
  }
  if (typeof error === "object" && error !== null && "name" in error) {
    const name = (error as { name?: unknown }).name;
    return name === "TimeoutError" || name === "AbortError";
  }
  return false;
}

function resolveEndpointUrl(provider: ProviderConfig): string {
  const base: string | undefined =
    provider.baseUrl ??
    (isPresetProvider(provider.name) ? PRESET_BASE_URLS[provider.name] : undefined);

  if (!base) {
    throw new Error(
      `Provider "${provider.name}" requires a baseUrl because it is not a built-in preset.`,
    );
  }

  return `${base.replace(/\/+$/, "")}/chat/completions`;
}

function extractContent(raw: unknown): string {
  if (typeof raw !== "object" || raw === null) {
    return "";
  }
  const completion = raw as OpenAIChatCompletion;
  const content = completion.choices?.[0]?.message?.content;
  return typeof content === "string" ? content : "";
}

export class CascadeRouter {
  private readonly providers: readonly ProviderConfig[];
  private readonly stateByKey: Map<string, ProviderState>;

  public constructor(providers: readonly ProviderConfig[]) {
    if (providers.length === 0) {
      throw new Error("CascadeRouter requires at least one provider.");
    }
    this.providers = [...providers];
    this.stateByKey = new Map<string, ProviderState>();
  }

  public static fromEnv(options: FromEnvOptions = {}): CascadeRouter {
    const nodeProcess = (
      globalThis as { process?: { env?: Record<string, string | undefined> } }
    ).process;
    const env: Record<string, string | undefined> = options.env ?? nodeProcess?.env ?? {};
    const order: readonly ProviderPreset[] = options.order ?? DEFAULT_PRESET_ORDER;
    const providers: ProviderConfig[] = [];

    for (const preset of order) {
      const envVar: string = PRESET_ENV_VARS[preset];
      const rawKey: string | undefined = env[envVar];
      const apiKey: string | undefined = rawKey?.trim();
      if (!apiKey) {
        continue;
      }

      providers.push({
        ...options.defaults,
        name: preset,
        apiKey,
        model: options.models?.[preset] ?? DEFAULT_PRESET_MODELS[preset],
      });
    }

    if (providers.length === 0) {
      const expected: string = order
        .map((preset: ProviderPreset): string => PRESET_ENV_VARS[preset])
        .join(", ");
      throw new Error(
        `CascadeRouter.fromEnv() found no API keys. Set at least one of: ${expected}`,
      );
    }

    return new CascadeRouter(providers);
  }

  public async chat(request: ChatRequest): Promise<ChatResponse> {
    const attempts: AttemptLog[] = [];

    for (const provider of this.providers) {
      const state = this.getState(provider);
      const now = Date.now();
      this.pruneTimestamps(state, now);

      if (state.cooldownUntil > now) {
        const remainingMs = state.cooldownUntil - now;
        attempts.push({
          provider: provider.name,
          model: provider.model,
          status: "skipped_cooldown",
          reason: `Cooling down for ${Math.ceil(remainingMs)}ms`,
        });
        continue;
      }

      if (provider.rpm !== undefined && state.minuteTimestamps.length >= provider.rpm) {
        attempts.push({
          provider: provider.name,
          model: provider.model,
          status: "skipped_budget",
          reason: `RPM limit (${provider.rpm}) reached`,
        });
        continue;
      }

      if (provider.rpd !== undefined && state.dayTimestamps.length >= provider.rpd) {
        attempts.push({
          provider: provider.name,
          model: provider.model,
          status: "skipped_budget",
          reason: `RPD limit (${provider.rpd}) reached`,
        });
        continue;
      }

      const url = resolveEndpointUrl(provider);
      const timeoutMs = request.timeoutMs ?? provider.timeoutMs;
      const body: Record<string, unknown> = {
        model: provider.model,
        messages: request.messages,
      };
      if (request.temperature !== undefined) {
        body.temperature = request.temperature;
      }
      if (request.max_tokens !== undefined) {
        body.max_tokens = request.max_tokens;
      }

      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        ...provider.headers,
        Authorization: `Bearer ${provider.apiKey}`,
      };

      const init: RequestInit = {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      };
      if (timeoutMs !== undefined) {
        init.signal = AbortSignal.timeout(timeoutMs);
      }

      let response: Response;
      try {
        response = await fetch(url, init);
      } catch (error: unknown) {
        if (isTimeoutError(error)) {
          attempts.push({
            provider: provider.name,
            model: provider.model,
            status: "timeout",
            reason:
              timeoutMs !== undefined
                ? `Request timed out after ${timeoutMs}ms`
                : "Request timed out",
          });
        } else {
          attempts.push({
            provider: provider.name,
            model: provider.model,
            status: "network_error",
            reason: error instanceof Error ? truncate(error.message, MAX_ERROR_REASON_LENGTH) : String(error),
          });
        }
        continue;
      }

      if (response.ok) {
        const completedAt = Date.now();
        state.minuteTimestamps.push(completedAt);
        state.dayTimestamps.push(completedAt);

        const raw: unknown = await response.json();
        const content = extractContent(raw);
        attempts.push({
          provider: provider.name,
          model: provider.model,
          status: response.status,
        });

        return {
          content,
          provider: provider.name,
          model: provider.model,
          attempts,
          raw,
        };
      }

      const errorText = await response.text().catch((): string => "");
      const reason = errorText
        ? truncate(errorText, MAX_ERROR_REASON_LENGTH)
        : response.statusText || undefined;

      if (FAILOVER_STATUSES.has(response.status)) {
        const cooldownMs = parseRetryAfterMs(
          response.headers.get("retry-after"),
          provider.cooldownMs ?? DEFAULT_COOLDOWN_MS,
        );
        state.cooldownUntil = Date.now() + cooldownMs;
      }

      attempts.push({
        provider: provider.name,
        model: provider.model,
        status: response.status,
        ...(reason ? { reason } : {}),
      });
    }

    throw new CascadeExhaustedError(attempts);
  }

  private getState(provider: ProviderConfig): ProviderState {
    const key = `${provider.name}:${provider.model}`;
    let state = this.stateByKey.get(key);
    if (!state) {
      state = {
        minuteTimestamps: [],
        dayTimestamps: [],
        cooldownUntil: 0,
      };
      this.stateByKey.set(key, state);
    }
    return state;
  }

  private pruneTimestamps(state: ProviderState, now: number): void {
    const minuteCutoff = now - MINUTE_MS;
    const dayCutoff = now - DAY_MS;

    state.minuteTimestamps = state.minuteTimestamps.filter((ts: number): boolean => ts > minuteCutoff);
    state.dayTimestamps = state.dayTimestamps.filter((ts: number): boolean => ts > dayCutoff);
  }
}
