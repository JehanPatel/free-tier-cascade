# `@jehanpatel/free-tier-cascade`

Zero-runtime-dependency TypeScript SDK that cascades chat completion requests across OpenAI-compatible free-tier LLM providers with per-provider cooldowns, `Retry-After` handling, and local RPM/RPD caps.

- Uses only native `fetch`, `AbortSignal.timeout`, and standard Web/Node built-ins.
- Dual ESM (`.js` + `.d.ts`) and CommonJS (`.cjs` + `.d.cts`) build targeting Node 20+.

## Built-in Presets

| Preset | Base URL |
| --- | --- |
| `gemini` | `https://generativelanguage.googleapis.com/v1beta/openai` |
| `groq` | `https://api.groq.com/openai/v1` |
| `cerebras` | `https://api.cerebras.ai/v1` |
| `openrouter` | `https://openrouter.ai/api/v1` |
| `mistral` | `https://api.mistral.ai/v1` |

Custom OpenAI-compatible providers are also supported by setting `baseUrl` (and optional `headers`).

## Installation (GitHub Packages)

Create a GitHub Personal Access Token (classic) with the `read:packages` scope and set it in your environment as `NPM_TOKEN`.

Add a `.npmrc` file in the consuming project (or your home directory):

```ini
@jehanpatel:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${NPM_TOKEN}
```

Then install the package:

```bash
npm install @jehanpatel/free-tier-cascade
```

## Usage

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

## Local Development

Building requires Node `^22.18.0 || ^24.11.0 || >=26.0.0` (due to `tsdown`). The published library runs on Node 20+.

```bash
npm install
npm run typecheck
npm run build
npm test
```

## Publishing a Release

The workflow in [.github/workflows/publish.yml](.github/workflows/publish.yml) publishes automatically to GitHub Packages when a GitHub Release is published.

1. Bump `version` in `package.json` and commit/push to GitHub (e.g., `npm version patch`).
2. Push the tag: `git push --follow-tags`.
3. Create and publish a GitHub Release for that tag on GitHub — Actions will run `npm ci`, `typecheck`, `build`, `test`, and `npm publish`.
