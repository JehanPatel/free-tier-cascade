# `@jehanpatel/free-tier-cascade` (`v0.2.0`)

A zero-runtime-dependency TypeScript SDK that automatically cascades OpenAI-compatible chat completion requests across **free-tier cloud LLM providers** (`gemini`, `groq`, `cerebras`, `openrouter`, `mistral`) and **local zero-key LLM servers** (`ollama`, `lmstudio`).

- **Zero runtime dependencies** — uses only native `fetch`, `AbortSignal.timeout`, `AbortSignal.any`, `ReadableStream`, and standard Web/Node built-ins.
- **Dual ESM & CommonJS build** — ships `.js`/`.d.ts` and `.cjs`/`.d.cts` with sourcemaps targeting **Node 20+**.
- **Built for production** — cooldowns with `Retry-After`, permanent/auth error cooldown (`401`/`403`/`404`), local RPM/RPD caps, caller `AbortSignal`, SSE streaming with pre-first-token failover, latency & attempt hooks, normalized token usage, round-robin load balancing, and optional external state storage.

---

## 1. Installation

### Recommended: npmjs.org (no token or `.npmrc` needed)

```bash
npm install @jehanpatel/free-tier-cascade
```

### Alternative: GitHub Packages

Run this one-time setup (PowerShell) with a classic GitHub PAT that has the `read:packages` scope:

```powershell
Set-Content .npmrc "@jehanpatel:registry=https://npm.pkg.github.com`n//npm.pkg.github.com/:_authToken=`${NPM_TOKEN}"
$env:NPM_TOKEN = "<your-read-packages-pat>"
npm install @jehanpatel/free-tier-cascade
```

---

## 2. Setting Up Your Providers

You can use **any combination** of cloud API keys and local zero-key models.

### Option A — Free Cloud API Keys (Recommended)

Set whichever keys you want to use in your environment — missing ones are skipped automatically:

| Provider | Env Var | Default Model | Where to get a free key |
| --- | --- | --- | --- |
| `gemini` | `GEMINI_API_KEY` | `gemini-2.0-flash` | Google AI Studio |
| `groq` | `GROQ_API_KEY` | `llama-3.1-8b-instant` | GroqCloud Console |
| `cerebras` | `CEREBRAS_API_KEY` | `llama3.1-8b` | Cerebras Inference Cloud |
| `openrouter` | `OPENROUTER_API_KEY` | `meta-llama/llama-3.1-8b-instruct:free` | OpenRouter Keys |
| `mistral` | `MISTRAL_API_KEY` | `mistral-small-latest` | Mistral La Plateforme |

**Windows (set once globally so every project picks them up automatically):**

```powershell
[Environment]::SetEnvironmentVariable("GEMINI_API_KEY", "your-key-here", "User")
[Environment]::SetEnvironmentVariable("GROQ_API_KEY", "your-key-here", "User")
```

Restart your terminal/editor after running this.

**Or use a `.env` file with zero dependencies (Node 20.6+ / 22+ / 24+):**

```powershell
node --env-file=.env app.js
```

### Option B — Zero-Key Local LLMs (Ollama / LM Studio)

No API keys or accounts required!

#### Ollama
1. Install Ollama from [ollama.com](https://ollama.com).
2. Pull a model (e.g. `llama3.2`):
   ```bash
   ollama pull llama3.2
   ```
3. Ollama serves an OpenAI-compatible endpoint automatically at `http://localhost:11434/v1`.
4. *(Optional)* Override the URL with `OLLAMA_BASE_URL` if running on another host/port.

#### LM Studio
1. Install LM Studio from [lmstudio.ai](https://lmstudio.ai).
2. Download any chat model inside LM Studio.
3. Open the **Local Server** tab and click **Start Server** (default: `http://localhost:1234/v1`).
4. *(Optional)* Override the URL with `LMSTUDIO_BASE_URL` if running on another host/port.

---

## 3. Quick Start

### Auto-detect keys from your environment (`fromEnv`)

```ts
import { CascadeRouter } from "@jehanpatel/free-tier-cascade";

const router = CascadeRouter.fromEnv();

const res = await router.chat({
  messages: [{ role: "user", content: "Explain rate limiting in one sentence." }],
});

console.log(`[${res.provider}/${res.model}] ${res.content}`);
console.log(res.usage); // { prompt_tokens, completion_tokens, total_tokens } (when returned)
```

### Cloud keys + zero-key local fallback (`ollama` & `lmstudio`)

```ts
import { CascadeRouter } from "@jehanpatel/free-tier-cascade";

// Tries any set cloud API keys first, then falls back to local Ollama / LM Studio
const router = CascadeRouter.fromEnv({
  includeLocal: true,
  models: {
    ollama: "llama3.2",
    lmstudio: "local-model",
  },
});

const res = await router.chat({
  messages: [{ role: "user", content: "Hello!" }],
});
```

### 100% local, zero API keys at all

```ts
import { CascadeRouter } from "@jehanpatel/free-tier-cascade";

const router = new CascadeRouter([
  { name: "ollama", model: "llama3.2" },
  { name: "lmstudio", model: "local-model" },
]);

const res = await router.chat({
  messages: [{ role: "user", content: "Hi from localhost!" }],
});
```

---

## 4. Streaming (`streamChat`)

`streamChat` returns an `AsyncGenerator<StreamChunk>` and automatically cascades to the next provider if a failure happens **before** the stream opens:

```ts
import { CascadeRouter } from "@jehanpatel/free-tier-cascade";

const router = CascadeRouter.fromEnv({ includeLocal: true });

for await (const chunk of router.streamChat({
  messages: [{ role: "user", content: "Write a haiku about failover." }],
})) {
  if (!chunk.done) {
    process.stdout.write(chunk.content);
  }
}
```

---

## 5. Production Configuration & Observability

```ts
import { CascadeExhaustedError, CascadeRouter } from "@jehanpatel/free-tier-cascade";

const router = new CascadeRouter(
  [
    {
      name: "gemini",
      apiKey: process.env.GEMINI_API_KEY,
      model: "gemini-2.0-flash",
      rpm: 15,
      rpd: 1500,
      timeoutMs: 15_000,
    },
    {
      name: "groq",
      apiKey: process.env.GROQ_API_KEY,
      model: "llama-3.1-8b-instant",
      cooldownMs: 60_000,      // fallback cooldown for 429/5xx when Retry-After is absent
      authCooldownMs: 600_000, // cooldown for 401/403/404 (default: 10 minutes)
    },
    {
      name: "openrouter",
      apiKey: process.env.OPENROUTER_API_KEY,
      model: "meta-llama/llama-3.1-8b-instruct:free",
      headers: {
        "HTTP-Referer": "https://example.com",
        "X-Title": "My App",
      },
    },
    {
      name: "custom-server",
      baseUrl: "https://my-openai-compatible-host.example.com/v1",
      apiKey: process.env.CUSTOM_API_KEY,
      model: "my-model",
    },
    { name: "ollama", model: "llama3.2" },
    { name: "lmstudio", model: "local-model" },
  ],
  {
    loadBalance: "round-robin", // or "priority" (default)
    failOnEmptyContent: true,   // cascade if a 200 OK returns empty content (and no tool_calls)
    onAttempt: (attempt) => {
      console.log(`${attempt.provider}/${attempt.model} -> ${attempt.status} (${attempt.latencyMs ?? 0}ms)`);
    },
    // Optional persistence adapter (e.g., Redis/KV) for serverless cold starts:
    // storage: {
    //   get: (key) => myStore.get(key),
    //   set: (key, state) => myStore.set(key, state),
    //   delete: (key) => myStore.delete(key),
    // },
  },
);

const controller = new AbortController();

try {
  const res = await router.chat({
    messages: [{ role: "user", content: 'Return JSON: { "ok": true }' }],
    temperature: 0.2,
    max_tokens: 128,
    top_p: 0.9,
    response_format: { type: "json_object" },
    signal: controller.signal, // combined with timeoutMs via AbortSignal.any()
  });

  console.log(res.content);
  console.log(router.getStatus()); // cooldown & remaining RPM/RPD per provider
} catch (err) {
  if (err instanceof CascadeExhaustedError) {
    console.error(err.message);
    console.error(err.attempts);
  }
  throw err;
}
```

### Helper Methods on `CascadeRouter`
- `router.getStatus()` — returns per-provider cooldown state, remaining cooldown ms, recent request counts, and remaining RPM/RPD.
- `await router.reset()` — clears cooldowns and counters for all providers (also deletes from `storage` if configured).
- `await router.reset("groq")` or `await router.reset("groq", "llama-3.1-8b-instant")` — resets a specific provider/model.

---

## 6. Built-in Presets Reference

| Preset | Env Var | Default Model | Default Base URL | Key Required? |
| --- | --- | --- | --- | --- |
| `gemini` | `GEMINI_API_KEY` | `gemini-2.0-flash` | `https://generativelanguage.googleapis.com/v1beta/openai` | Yes |
| `groq` | `GROQ_API_KEY` | `llama-3.1-8b-instant` | `https://api.groq.com/openai/v1` | Yes |
| `cerebras` | `CEREBRAS_API_KEY` | `llama3.1-8b` | `https://api.cerebras.ai/v1` | Yes |
| `openrouter` | `OPENROUTER_API_KEY` | `meta-llama/llama-3.1-8b-instruct:free` | `https://openrouter.ai/api/v1` | Yes |
| `mistral` | `MISTRAL_API_KEY` | `mistral-small-latest` | `https://api.mistral.ai/v1` | Yes |
| `ollama` | `OLLAMA_BASE_URL` | `llama3.2` | `http://localhost:11434/v1` | No |
| `lmstudio` | `LMSTUDIO_BASE_URL` | `local-model` | `http://localhost:1234/v1` | No |

---

## 7. Local Development

Building requires Node `^22.18.0 || ^24.11.0 || >=26.0.0` (due to `tsdown`). The published library runs on **Node 20+**.

```bash
npm install
npm run typecheck
npm run build
npm test
```

## 8. CI & Publishing

- [.github/workflows/ci.yml](.github/workflows/ci.yml) runs `typecheck`, `build`, and `test` on pushes and PRs to `main` across Node `22` and `24`.
- [.github/workflows/publish.yml](.github/workflows/publish.yml) publishes automatically to **both** public **npmjs.org** (via Trusted Publishing / OIDC) and **GitHub Packages** (via `GITHUB_TOKEN`) when a GitHub Release is published.

## License

[MIT](LICENSE)
