# `@jehanpatel/free-tier-cascade`

Zero-runtime-dependency TypeScript SDK that cascades chat completion requests across OpenAI-compatible free-tier LLM providers with per-provider cooldowns, `Retry-After` handling, and local RPM/RPD caps.

- Uses only native `fetch`, `AbortSignal.timeout`, and standard Web/Node built-ins.
- Dual ESM (`.js` + `.d.ts`) and CommonJS (`.cjs` + `.d.cts`) build targeting Node 20+.

## Installation

### Option 1: npmjs.org (recommended — no token or `.npmrc` needed)

```bash
npm install @jehanpatel/free-tier-cascade
```

### Option 2: GitHub Packages

Run this one-time command (PowerShell) with a classic GitHub PAT that has `read:packages`:

```powershell
Set-Content .npmrc "@jehanpatel:registry=https://npm.pkg.github.com`n//npm.pkg.github.com/:_authToken=`${NPM_TOKEN}"
$env:NPM_TOKEN = "<your-read-packages-pat>"
npm install @jehanpatel/free-tier-cascade
```

## Quick Start (`fromEnv`)

Set whichever API keys you have in your environment (`GEMINI_API_KEY`, `GROQ_API_KEY`, `CEREBRAS_API_KEY`, `OPENROUTER_API_KEY`, `MISTRAL_API_KEY`) — any missing ones are skipped automatically:

```ts
import { CascadeRouter } from "@jehanpatel/free-tier-cascade";

const router = CascadeRouter.fromEnv();
const res = await router.chat({
  messages: [{ role: "user", content: "Summarize rate limiting in one sentence." }],
});

console.log(`[${res.provider}/${res.model}] ${res.content}`);
```

You can also customize order, models, or shared defaults:

```ts
const router = CascadeRouter.fromEnv({
  order: ["groq", "gemini", "openrouter"],
  models: { groq: "llama-3.3-70b-versatile" },
  defaults: { timeoutMs: 15_000, cooldownMs: 60_000 },
});
```

## Explicit Configuration

```ts
import { CascadeExhaustedError, CascadeRouter } from "@jehanpatel/free-tier-cascade";

const router = new CascadeRouter([
  {
    name: "gemini",
    apiKey: process.env.GEMINI_API_KEY!,
    model: "gemini-2.0-flash",
    rpm: 15,
    rpd: 1500,
    timeoutMs: 15_000,
  },
  {
    name: "groq",
    apiKey: process.env.GROQ_API_KEY!,
    model: "llama-3.1-8b-instant",
    cooldownMs: 60_000,
  },
  {
    name: "openrouter",
    apiKey: process.env.OPENROUTER_API_KEY!,
    model: "meta-llama/llama-3.1-8b-instruct:free",
    headers: {
      "HTTP-Referer": "https://example.com",
      "X-Title": "My App",
    },
  },
]);

try {
  const res = await router.chat({
    messages: [{ role: "user", content: "Summarize rate limiting in one sentence." }],
    temperature: 0.2,
    max_tokens: 128,
  });

  console.log(`[${res.provider}/${res.model}] ${res.content}`);
} catch (err) {
  if (err instanceof CascadeExhaustedError) {
    console.error(err.message);
  }
  throw err;
}
```

## Built-in Presets

| Preset | Env Var | Default Model | Base URL |
| --- | --- | --- | --- |
| `gemini` | `GEMINI_API_KEY` | `gemini-2.0-flash` | `https://generativelanguage.googleapis.com/v1beta/openai` |
| `groq` | `GROQ_API_KEY` | `llama-3.1-8b-instant` | `https://api.groq.com/openai/v1` |
| `cerebras` | `CEREBRAS_API_KEY` | `llama3.1-8b` | `https://api.cerebras.ai/v1` |
| `openrouter` | `OPENROUTER_API_KEY` | `meta-llama/llama-3.1-8b-instruct:free` | `https://openrouter.ai/api/v1` |
| `mistral` | `MISTRAL_API_KEY` | `mistral-small-latest` | `https://api.mistral.ai/v1` |

Custom OpenAI-compatible providers are also supported by setting `baseUrl` (and optional `headers`).

## Local Development

Building requires Node `^22.18.0 || ^24.11.0 || >=26.0.0` (due to `tsdown`). The published library runs on Node 20+.

```bash
npm install
npm run typecheck
npm run build
npm test
```

## Publishing a Release

The workflow in [.github/workflows/publish.yml](.github/workflows/publish.yml) publishes automatically to **both** public npmjs.org and GitHub Packages when a GitHub Release is published.

- **GitHub Packages** works out of the box using `GITHUB_TOKEN`.
- **npmjs.org** requires a one-time setup: create a free npm account with username `jehanpatel`, then either enable **Trusted Publishing** for `JehanPatel/free-tier-cascade` (`publish.yml`) on npmjs.com, **or** add an `NPM_TOKEN` (granular access token with publish permission) to your GitHub repo secrets.

To release:

1. Bump `version` in `package.json` and commit (e.g., `npm version patch`).
2. Push the tag: `git push --follow-tags`.
3. Create and publish a GitHub Release for that tag — Actions publishes to both registries.
