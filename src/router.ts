import {
  DEFAULT_PRESET_MODELS,
  DEFAULT_PRESET_ORDER,
  LOCAL_PRESETS,
  PRESET_BASE_URLS,
  PRESET_ENV_VARS,
} from "./providers.js";
import {
  CascadeExhaustedError,
  type AttemptLog,
  type CascadeRouterOptions,
  type ChatRequest,
  type ChatResponse,
  type FromEnvOptions,
  type LoadBalanceStrategy,
  type ProviderConfig,
  type ProviderPreset,
  type ProviderStateSnapshot,
  type ProviderStatus,
  type RouterStateStorage,
  type StreamChunk,
  type TokenUsage,
} from "./types.js";

interface OpenAIChatCompletion {
  choices?: Array<{
    message?: {
      content?: string | null;
      tool_calls?: unknown[];
    };
    delta?: {
      content?: string | null;
    };
  }>;
  usage?: {
    prompt_tokens?: unknown;
    completion_tokens?: unknown;
    total_tokens?: unknown;
  };
}

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_COOLDOWN_MS = 60_000;
const DEFAULT_AUTH_COOLDOWN_MS = 600_000;
const MAX_ERROR_REASON_LENGTH = 200;
const FAILOVER_STATUSES = new Set<number>([429, 500, 502, 503, 504]);
const CONFIG_ERROR_STATUSES = new Set<number>([401, 403, 404]);

function isPresetProvider(name: string): name is ProviderPreset {
  return Object.prototype.hasOwnProperty.call(PRESET_BASE_URLS, name);
}

function stateKey(provider: ProviderConfig): string {
  return `${provider.name}:${provider.model}`;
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

function combineSignals(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number | undefined,
): AbortSignal | undefined {
  const signals: AbortSignal[] = [];
  if (callerSignal) {
    signals.push(callerSignal);
  }
  if (timeoutMs !== undefined) {
    signals.push(AbortSignal.timeout(timeoutMs));
  }
  if (signals.length === 0) {
    return undefined;
  }
  if (signals.length === 1) {
    return signals[0];
  }
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any(signals);
  }
  return signals[0];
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

function buildRequestBody(
  provider: ProviderConfig,
  request: ChatRequest,
  stream: boolean,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: provider.model,
    messages: request.messages,
  };
  if (stream) {
    body.stream = true;
  }
  if (request.temperature !== undefined) {
    body.temperature = request.temperature;
  }
  if (request.max_tokens !== undefined) {
    body.max_tokens = request.max_tokens;
  }
  if (request.top_p !== undefined) {
    body.top_p = request.top_p;
  }
  if (request.stop !== undefined) {
    body.stop = request.stop;
  }
  if (request.response_format !== undefined) {
    body.response_format = request.response_format;
  }
  if (request.tools !== undefined) {
    body.tools = request.tools;
  }
  if (request.tool_choice !== undefined) {
    body.tool_choice = request.tool_choice;
  }
  return body;
}

function extractUsage(raw: unknown): TokenUsage | undefined {
  if (typeof raw !== "object" || raw === null) {
    return undefined;
  }
  const usage = (raw as OpenAIChatCompletion).usage;
  if (!usage) {
    return undefined;
  }
  if (
    typeof usage.prompt_tokens === "number" &&
    typeof usage.completion_tokens === "number" &&
    typeof usage.total_tokens === "number"
  ) {
    return {
      prompt_tokens: usage.prompt_tokens,
      completion_tokens: usage.completion_tokens,
      total_tokens: usage.total_tokens,
    };
  }
  return undefined;
}

function parseCompletionPayload(
  raw: unknown,
  failOnEmptyContent: boolean,
): { ok: true; content: string; usage?: TokenUsage } | { ok: false; reason: string } {
  if (typeof raw !== "object" || raw === null) {
    return { ok: false, reason: "Response body is not a JSON object" };
  }
  const completion = raw as OpenAIChatCompletion;
  if (!Array.isArray(completion.choices) || completion.choices.length === 0) {
    return { ok: false, reason: "Response contained no choices" };
  }
  const message = completion.choices[0]?.message;
  const content = typeof message?.content === "string" ? message.content : "";
  const hasToolCalls = Array.isArray(message?.tool_calls) && message.tool_calls.length > 0;

  if (failOnEmptyContent && content.length === 0 && !hasToolCalls) {
    return { ok: false, reason: "Response contained empty content" };
  }

  const usage = extractUsage(raw);
  return { ok: true, content, ...(usage ? { usage } : {}) };
}

function pruneState(state: ProviderStateSnapshot, now: number): ProviderStateSnapshot {
  const minuteCutoff = now - MINUTE_MS;
  const dayCutoff = now - DAY_MS;

  return {
    minuteTimestamps: state.minuteTimestamps.filter((ts: number): boolean => ts > minuteCutoff),
    dayTimestamps: state.dayTimestamps.filter((ts: number): boolean => ts > dayCutoff),
    cooldownUntil: state.cooldownUntil,
  };
}

function emptyState(): ProviderStateSnapshot {
  return {
    minuteTimestamps: [],
    dayTimestamps: [],
    cooldownUntil: 0,
  };
}

export class CascadeRouter {
  private readonly providers: readonly ProviderConfig[];
  private readonly stateByKey: Map<string, ProviderStateSnapshot>;
  private readonly loadBalance: LoadBalanceStrategy;
  private readonly onAttempt: ((attempt: AttemptLog) => void) | undefined;
  private readonly storage: RouterStateStorage | undefined;
  private readonly authCooldownMs: number;
  private readonly failOnEmptyContent: boolean;
  private roundRobinIndex: number;

  public constructor(
    providers: readonly ProviderConfig[],
    options: CascadeRouterOptions = {},
  ) {
    if (providers.length === 0) {
      throw new Error("CascadeRouter requires at least one provider.");
    }
    this.providers = [...providers];
    this.stateByKey = new Map<string, ProviderStateSnapshot>();
    this.loadBalance = options.loadBalance ?? "priority";
    this.onAttempt = options.onAttempt;
    this.storage = options.storage;
    this.authCooldownMs = options.authCooldownMs ?? DEFAULT_AUTH_COOLDOWN_MS;
    this.failOnEmptyContent = options.failOnEmptyContent ?? false;
    this.roundRobinIndex = 0;
  }

  public static fromEnv(options: FromEnvOptions = {}): CascadeRouter {
    const nodeProcess = (
      globalThis as { process?: { env?: Record<string, string | undefined> } }
    ).process;
    const env: Record<string, string | undefined> = options.env ?? nodeProcess?.env ?? {};
    const baseOrder: readonly ProviderPreset[] = options.order ?? DEFAULT_PRESET_ORDER;
    const order: ProviderPreset[] = [...baseOrder];

    if (options.includeLocal) {
      for (const localPreset of LOCAL_PRESETS) {
        if (!order.includes(localPreset)) {
          order.push(localPreset);
        }
      }
    } else if (!options.order) {
      for (const localPreset of LOCAL_PRESETS) {
        const localUrl = env[PRESET_ENV_VARS[localPreset]]?.trim();
        if (localUrl && !order.includes(localPreset)) {
          order.push(localPreset);
        }
      }
    }

    const providers: ProviderConfig[] = [];

    for (const preset of order) {
      const envVar: string = PRESET_ENV_VARS[preset];
      const isLocal: boolean = preset === "ollama" || preset === "lmstudio";

      if (isLocal) {
        const envBaseUrl: string | undefined = env[envVar]?.trim();
        const explicitOrder: boolean = options.order?.includes(preset) ?? false;
        if (!envBaseUrl && !options.includeLocal && !explicitOrder) {
          continue;
        }
        providers.push({
          ...options.defaults,
          name: preset,
          model: options.models?.[preset] ?? DEFAULT_PRESET_MODELS[preset],
          ...(envBaseUrl ? { baseUrl: envBaseUrl } : {}),
        });
        continue;
      }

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
        `CascadeRouter.fromEnv() found no API keys or local URLs. Set at least one of: ${expected} (or pass includeLocal: true)`,
      );
    }

    return new CascadeRouter(providers, options.routerOptions);
  }

  public async chat(request: ChatRequest): Promise<ChatResponse> {
    const attempts: AttemptLog[] = [];
    const orderedProviders = this.getOrderedProviders();

    for (const provider of orderedProviders) {
      if (request.signal?.aborted) {
        this.recordAttempt(attempts, {
          provider: provider.name,
          model: provider.model,
          status: "aborted",
          reason: "Request aborted by caller",
        });
        break;
      }

      const key = stateKey(provider);
      const now = Date.now();
      const state = pruneState(await this.loadState(key), now);
      this.stateByKey.set(key, state);

      const skipReason = this.checkSkipReason(provider, state, now);
      if (skipReason) {
        this.recordAttempt(attempts, skipReason);
        continue;
      }

      const url = resolveEndpointUrl(provider);
      const timeoutMs = request.timeoutMs ?? provider.timeoutMs;
      const signal = combineSignals(request.signal, timeoutMs);
      const init: RequestInit = {
        method: "POST",
        headers: this.buildHeaders(provider),
        body: JSON.stringify(buildRequestBody(provider, request, false)),
        ...(signal ? { signal } : {}),
      };

      const startedAt = Date.now();
      let response: Response;
      try {
        response = await fetch(url, init);
      } catch (error: unknown) {
        const latencyMs = Date.now() - startedAt;
        if (request.signal?.aborted) {
          this.recordAttempt(attempts, {
            provider: provider.name,
            model: provider.model,
            status: "aborted",
            latencyMs,
            reason: "Request aborted by caller",
          });
          break;
        }
        this.recordAttempt(attempts, this.classifyThrownError(provider, error, timeoutMs, latencyMs));
        continue;
      }

      if (response.ok) {
        let raw: unknown;
        try {
          raw = await response.json();
        } catch (error: unknown) {
          const latencyMs = Date.now() - startedAt;
          this.recordAttempt(attempts, {
            provider: provider.name,
            model: provider.model,
            status: "invalid_response",
            latencyMs,
            reason:
              error instanceof Error
                ? truncate(`Invalid JSON: ${error.message}`, MAX_ERROR_REASON_LENGTH)
                : "Invalid JSON response",
          });
          continue;
        }

        const parsed = parseCompletionPayload(raw, this.failOnEmptyContent);
        const latencyMs = Date.now() - startedAt;
        if (!parsed.ok) {
          this.recordAttempt(attempts, {
            provider: provider.name,
            model: provider.model,
            status: "invalid_response",
            latencyMs,
            reason: parsed.reason,
          });
          continue;
        }

        const completedAt = Date.now();
        const updatedState: ProviderStateSnapshot = {
          minuteTimestamps: [...state.minuteTimestamps, completedAt],
          dayTimestamps: [...state.dayTimestamps, completedAt],
          cooldownUntil: state.cooldownUntil,
        };
        await this.saveState(key, updatedState);

        this.recordAttempt(attempts, {
          provider: provider.name,
          model: provider.model,
          status: response.status,
          latencyMs,
        });

        return {
          content: parsed.content,
          provider: provider.name,
          model: provider.model,
          attempts,
          ...(parsed.usage ? { usage: parsed.usage } : {}),
          raw,
        };
      }

      const latencyMs = Date.now() - startedAt;
      await this.handleHttpFailure(provider, key, state, response, attempts, latencyMs);
    }

    throw new CascadeExhaustedError(attempts);
  }

  public async *streamChat(request: ChatRequest): AsyncGenerator<StreamChunk, void, undefined> {
    const attempts: AttemptLog[] = [];
    const orderedProviders = this.getOrderedProviders();

    for (const provider of orderedProviders) {
      if (request.signal?.aborted) {
        this.recordAttempt(attempts, {
          provider: provider.name,
          model: provider.model,
          status: "aborted",
          reason: "Request aborted by caller",
        });
        break;
      }

      const key = stateKey(provider);
      const now = Date.now();
      const state = pruneState(await this.loadState(key), now);
      this.stateByKey.set(key, state);

      const skipReason = this.checkSkipReason(provider, state, now);
      if (skipReason) {
        this.recordAttempt(attempts, skipReason);
        continue;
      }

      const url = resolveEndpointUrl(provider);
      const timeoutMs = request.timeoutMs ?? provider.timeoutMs;
      const signal = combineSignals(request.signal, timeoutMs);
      const init: RequestInit = {
        method: "POST",
        headers: this.buildHeaders(provider),
        body: JSON.stringify(buildRequestBody(provider, request, true)),
        ...(signal ? { signal } : {}),
      };

      const startedAt = Date.now();
      let response: Response;
      try {
        response = await fetch(url, init);
      } catch (error: unknown) {
        const latencyMs = Date.now() - startedAt;
        if (request.signal?.aborted) {
          this.recordAttempt(attempts, {
            provider: provider.name,
            model: provider.model,
            status: "aborted",
            latencyMs,
            reason: "Request aborted by caller",
          });
          break;
        }
        this.recordAttempt(attempts, this.classifyThrownError(provider, error, timeoutMs, latencyMs));
        continue;
      }

      if (!response.ok) {
        const latencyMs = Date.now() - startedAt;
        await this.handleHttpFailure(provider, key, state, response, attempts, latencyMs);
        continue;
      }

      if (!response.body) {
        this.recordAttempt(attempts, {
          provider: provider.name,
          model: provider.model,
          status: "invalid_response",
          latencyMs: Date.now() - startedAt,
          reason: "Response body is empty",
        });
        continue;
      }

      const completedAt = Date.now();
      await this.saveState(key, {
        minuteTimestamps: [...state.minuteTimestamps, completedAt],
        dayTimestamps: [...state.dayTimestamps, completedAt],
        cooldownUntil: state.cooldownUntil,
      });
      this.recordAttempt(attempts, {
        provider: provider.name,
        model: provider.model,
        status: response.status,
        latencyMs: completedAt - startedAt,
      });

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? "";

          for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line.startsWith("data:")) {
              continue;
            }
            const data = line.slice(5).trim();
            if (!data) {
              continue;
            }
            if (data === "[DONE]") {
              yield {
                content: "",
                provider: provider.name,
                model: provider.model,
                done: true,
                raw: "[DONE]",
              };
              return;
            }

            let parsed: unknown;
            try {
              parsed = JSON.parse(data);
            } catch {
              continue;
            }
            const completion = parsed as OpenAIChatCompletion;
            const content =
              typeof completion.choices?.[0]?.delta?.content === "string"
                ? completion.choices[0].delta.content
                : "";
            const usage = extractUsage(parsed);
            yield {
              content,
              provider: provider.name,
              model: provider.model,
              done: false,
              ...(usage ? { usage } : {}),
              raw: parsed,
            };
          }
        }
      } finally {
        reader.releaseLock();
      }

      return;
    }

    throw new CascadeExhaustedError(attempts);
  }

  public getStatus(): ProviderStatus[] {
    const now = Date.now();
    return this.providers.map((provider: ProviderConfig): ProviderStatus => {
      const key = stateKey(provider);
      const rawState = this.stateByKey.get(key) ?? emptyState();
      const state = pruneState(rawState, now);
      this.stateByKey.set(key, state);

      const cooldownRemainingMs = Math.max(0, state.cooldownUntil - now);
      const requestsLastMinute = state.minuteTimestamps.length;
      const requestsLastDay = state.dayTimestamps.length;

      return {
        provider: provider.name,
        model: provider.model,
        coolingDown: cooldownRemainingMs > 0,
        cooldownRemainingMs,
        requestsLastMinute,
        requestsLastDay,
        ...(provider.rpm !== undefined
          ? {
              rpmLimit: provider.rpm,
              rpmRemaining: Math.max(0, provider.rpm - requestsLastMinute),
            }
          : {}),
        ...(provider.rpd !== undefined
          ? {
              rpdLimit: provider.rpd,
              rpdRemaining: Math.max(0, provider.rpd - requestsLastDay),
            }
          : {}),
      };
    });
  }

  public async reset(providerName?: string, model?: string): Promise<void> {
    if (!providerName) {
      for (const provider of this.providers) {
        const key = stateKey(provider);
        this.stateByKey.delete(key);
        if (this.storage?.delete) {
          await this.storage.delete(key);
        }
      }
      this.roundRobinIndex = 0;
      return;
    }

    for (const provider of this.providers) {
      if (provider.name !== providerName) {
        continue;
      }
      if (model !== undefined && provider.model !== model) {
        continue;
      }
      const key = stateKey(provider);
      this.stateByKey.delete(key);
      if (this.storage?.delete) {
        await this.storage.delete(key);
      }
    }
  }

  private buildHeaders(provider: ProviderConfig): Record<string, string> {
    const apiKey = provider.apiKey?.trim();
    return {
      "Content-Type": "application/json",
      ...provider.headers,
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    };
  }

  private getOrderedProviders(): readonly ProviderConfig[] {
    if (this.loadBalance !== "round-robin" || this.providers.length <= 1) {
      return this.providers;
    }
    const start = this.roundRobinIndex % this.providers.length;
    this.roundRobinIndex = (this.roundRobinIndex + 1) % this.providers.length;
    return [...this.providers.slice(start), ...this.providers.slice(0, start)];
  }

  private checkSkipReason(
    provider: ProviderConfig,
    state: ProviderStateSnapshot,
    now: number,
  ): AttemptLog | undefined {
    if (state.cooldownUntil > now) {
      const remainingMs = state.cooldownUntil - now;
      return {
        provider: provider.name,
        model: provider.model,
        status: "skipped_cooldown",
        reason: `Cooling down for ${Math.ceil(remainingMs)}ms`,
      };
    }

    if (provider.rpm !== undefined && state.minuteTimestamps.length >= provider.rpm) {
      return {
        provider: provider.name,
        model: provider.model,
        status: "skipped_budget",
        reason: `RPM limit (${provider.rpm}) reached`,
      };
    }

    if (provider.rpd !== undefined && state.dayTimestamps.length >= provider.rpd) {
      return {
        provider: provider.name,
        model: provider.model,
        status: "skipped_budget",
        reason: `RPD limit (${provider.rpd}) reached`,
      };
    }

    return undefined;
  }

  private classifyThrownError(
    provider: ProviderConfig,
    error: unknown,
    timeoutMs: number | undefined,
    latencyMs: number,
  ): AttemptLog {
    if (isTimeoutError(error)) {
      return {
        provider: provider.name,
        model: provider.model,
        status: "timeout",
        latencyMs,
        reason:
          timeoutMs !== undefined
            ? `Request timed out after ${timeoutMs}ms`
            : "Request timed out",
      };
    }
    return {
      provider: provider.name,
      model: provider.model,
      status: "network_error",
      latencyMs,
      reason:
        error instanceof Error
          ? truncate(error.message, MAX_ERROR_REASON_LENGTH)
          : String(error),
    };
  }

  private async handleHttpFailure(
    provider: ProviderConfig,
    key: string,
    state: ProviderStateSnapshot,
    response: Response,
    attempts: AttemptLog[],
    latencyMs: number,
  ): Promise<void> {
    const errorText = await response.text().catch((): string => "");
    const reason = errorText
      ? truncate(errorText, MAX_ERROR_REASON_LENGTH)
      : response.statusText || undefined;

    if (FAILOVER_STATUSES.has(response.status)) {
      const cooldownMs = parseRetryAfterMs(
        response.headers.get("retry-after"),
        provider.cooldownMs ?? DEFAULT_COOLDOWN_MS,
      );
      await this.saveState(key, {
        ...state,
        cooldownUntil: Date.now() + cooldownMs,
      });
    } else if (CONFIG_ERROR_STATUSES.has(response.status)) {
      const cooldownMs = provider.authCooldownMs ?? this.authCooldownMs;
      await this.saveState(key, {
        ...state,
        cooldownUntil: Date.now() + cooldownMs,
      });
    }

    this.recordAttempt(attempts, {
      provider: provider.name,
      model: provider.model,
      status: response.status,
      latencyMs,
      ...(reason ? { reason } : {}),
    });
  }

  private recordAttempt(attempts: AttemptLog[], attempt: AttemptLog): void {
    attempts.push(attempt);
    this.onAttempt?.(attempt);
  }

  private async loadState(key: string): Promise<ProviderStateSnapshot> {
    if (this.storage) {
      const loaded = await this.storage.get(key);
      if (loaded) {
        return loaded;
      }
    }
    return this.stateByKey.get(key) ?? emptyState();
  }

  private async saveState(key: string, state: ProviderStateSnapshot): Promise<void> {
    this.stateByKey.set(key, state);
    if (this.storage) {
      await this.storage.set(key, state);
    }
  }
}
