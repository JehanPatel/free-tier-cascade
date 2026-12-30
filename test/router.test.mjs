import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  CascadeExhaustedError,
  CascadeRouter,
} from "../dist/index.js";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function jsonResponse(body, init = {}) {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: {
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
}

function completionBody(content) {
  return {
    choices: [{ message: { content } }],
  };
}

describe("CascadeRouter", () => {
  it("cascades on 429 with Retry-After and skips cooling provider on next call", async () => {
    const calledUrls = [];
    globalThis.fetch = async (url) => {
      calledUrls.push(String(url));
      if (String(url).includes("generativelanguage.googleapis.com")) {
        return new Response("rate limited", {
          status: 429,
          headers: { "Retry-After": "30" },
        });
      }
      return jsonResponse(completionBody("hello from groq"));
    };

    const router = new CascadeRouter([
      { name: "gemini", apiKey: "g-key", model: "gemini-2.0-flash" },
      { name: "groq", apiKey: "q-key", model: "llama-3.1-8b-instant" },
    ]);

    const first = await router.chat({
      messages: [{ role: "user", content: "hi" }],
    });

    assert.equal(first.content, "hello from groq");
    assert.equal(first.provider, "groq");
    assert.equal(first.model, "llama-3.1-8b-instant");
    assert.equal(first.attempts.length, 2);
    assert.equal(first.attempts[0].status, 429);
    assert.equal(first.attempts[1].status, 200);
    assert.equal(calledUrls.length, 2);

    const second = await router.chat({
      messages: [{ role: "user", content: "hi again" }],
    });

    assert.equal(second.content, "hello from groq");
    assert.equal(second.provider, "groq");
    assert.equal(second.attempts.length, 2);
    assert.equal(second.attempts[0].status, "skipped_cooldown");
    assert.equal(second.attempts[1].status, 200);
    assert.equal(calledUrls.length, 3);
  });

  it("respects local rpm cap and skips via skipped_budget", async () => {
    const calledUrls = [];
    globalThis.fetch = async (url) => {
      calledUrls.push(String(url));
      if (String(url).includes("groq.com")) {
        return jsonResponse(completionBody("from groq"));
      }
      return jsonResponse(completionBody("from cerebras"));
    };

    const router = new CascadeRouter([
      { name: "groq", apiKey: "q-key", model: "llama-3.1-8b-instant", rpm: 1 },
      { name: "cerebras", apiKey: "c-key", model: "llama3.1-8b" },
    ]);

    const first = await router.chat({
      messages: [{ role: "user", content: "one" }],
    });
    assert.equal(first.provider, "groq");
    assert.equal(first.content, "from groq");

    const second = await router.chat({
      messages: [{ role: "user", content: "two" }],
    });
    assert.equal(second.provider, "cerebras");
    assert.equal(second.content, "from cerebras");
    assert.equal(second.attempts[0].status, "skipped_budget");
    assert.equal(second.attempts[1].status, 200);
    assert.equal(calledUrls.length, 2);
  });

  it("handles 503, network errors, and timeouts and falls through", async () => {
    globalThis.fetch = async (url) => {
      const target = String(url);
      if (target.includes("groq.com")) {
        return new Response("service unavailable", { status: 503 });
      }
      if (target.includes("cerebras.ai")) {
        throw new TypeError("fetch failed");
      }
      if (target.includes("mistral.ai")) {
        throw new DOMException("The operation timed out.", "TimeoutError");
      }
      return jsonResponse(completionBody("from openrouter"));
    };

    const router = new CascadeRouter([
      { name: "groq", apiKey: "k1", model: "m1" },
      { name: "cerebras", apiKey: "k2", model: "m2" },
      { name: "mistral", apiKey: "k3", model: "m3", timeoutMs: 50 },
      { name: "openrouter", apiKey: "k4", model: "m4" },
    ]);

    const res = await router.chat({
      messages: [{ role: "user", content: "fallback test" }],
    });

    assert.equal(res.provider, "openrouter");
    assert.equal(res.content, "from openrouter");
    assert.deepEqual(
      res.attempts.map((a) => a.status),
      [503, "network_error", "timeout", 200],
    );
  });

  it("throws CascadeExhaustedError with full attempts log when all providers fail", async () => {
    globalThis.fetch = async (url) => {
      if (String(url).includes("groq.com")) {
        return new Response("bad key", { status: 401 });
      }
      return new Response("rate limited", {
        status: 429,
        headers: { "Retry-After": "10" },
      });
    };

    const router = new CascadeRouter([
      { name: "groq", apiKey: "bad", model: "m1" },
      { name: "mistral", apiKey: "also-limited", model: "m2" },
    ]);

    await assert.rejects(
      () =>
        router.chat({
          messages: [{ role: "user", content: "will fail" }],
        }),
      (err) => {
        assert.ok(err instanceof CascadeExhaustedError);
        assert.equal(err.name, "CascadeExhaustedError");
        assert.equal(err.attempts.length, 2);
        assert.equal(err.attempts[0].status, 401);
        assert.equal(err.attempts[0].reason, "bad key");
        assert.equal(err.attempts[1].status, 429);
        assert.match(err.message, /groq\/m1: 401/);
        assert.match(err.message, /mistral\/m2: 429/);
        return true;
      },
    );
  });

  it("parses HTTP-date Retry-After and supports custom baseUrl and headers", async () => {
    const captured = [];
    const retryDate = new Date(Date.now() + 15_000).toUTCString();

    globalThis.fetch = async (url, init) => {
      captured.push({ url: String(url), headers: init?.headers ?? {} });
      if (String(url).includes("custom-a.example.com")) {
        return new Response("slow down", {
          status: 429,
          headers: { "Retry-After": retryDate },
        });
      }
      return jsonResponse(completionBody("from custom b"));
    };

    const router = new CascadeRouter([
      {
        name: "custom-a",
        apiKey: "key-a",
        model: "model-a",
        baseUrl: "https://custom-a.example.com/v1///",
        headers: {
          "HTTP-Referer": "https://example.com",
          "X-Title": "Cascade Test",
        },
      },
      {
        name: "custom-b",
        apiKey: "key-b",
        model: "model-b",
        baseUrl: "https://custom-b.example.com/v1",
      },
    ]);

    const first = await router.chat({
      messages: [{ role: "user", content: "custom test" }],
    });
    assert.equal(first.content, "from custom b");
    assert.equal(captured[0].url, "https://custom-a.example.com/v1/chat/completions");
    assert.equal(captured[0].headers["HTTP-Referer"], "https://example.com");
    assert.equal(captured[0].headers["X-Title"], "Cascade Test");
    assert.equal(captured[0].headers["Authorization"], "Bearer key-a");
    assert.equal(captured[1].url, "https://custom-b.example.com/v1/chat/completions");

    const second = await router.chat({
      messages: [{ role: "user", content: "custom test 2" }],
    });
    assert.equal(second.attempts[0].status, "skipped_cooldown");
    assert.equal(second.content, "from custom b");
    assert.equal(captured.length, 3);
  });

  it("fromEnv auto-detects set keys, respects order/models/defaults, and skips blanks", async () => {
    const captured = [];
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      captured.push({ url: String(url), model: body.model, auth: init?.headers?.Authorization });
      if (String(url).includes("api.mistral.ai")) {
        return new Response("limited", { status: 429 });
      }
      return jsonResponse(completionBody("from groq env"));
    };

    const router = CascadeRouter.fromEnv({
      env: {
        GEMINI_API_KEY: "   ",
        GROQ_API_KEY: "groq-secret",
        MISTRAL_API_KEY: "mistral-secret",
      },
      order: ["mistral", "gemini", "groq"],
      models: { groq: "llama-3.3-70b-versatile" },
      defaults: { rpm: 5 },
    });

    const res = await router.chat({
      messages: [{ role: "user", content: "hello env" }],
    });

    assert.equal(res.provider, "groq");
    assert.equal(res.model, "llama-3.3-70b-versatile");
    assert.equal(res.content, "from groq env");
    assert.deepEqual(
      captured.map((c) => c.url),
      [
        "https://api.mistral.ai/v1/chat/completions",
        "https://api.groq.com/openai/v1/chat/completions",
      ],
    );
    assert.equal(captured[0].auth, "Bearer mistral-secret");
    assert.equal(captured[1].auth, "Bearer groq-secret");
  });

  it("fromEnv throws a clear error when no API keys are present", () => {
    assert.throws(
      () => CascadeRouter.fromEnv({ env: { GEMINI_API_KEY: "" } }),
      /GEMINI_API_KEY.*GROQ_API_KEY.*CEREBRAS_API_KEY.*OPENROUTER_API_KEY.*MISTRAL_API_KEY/,
    );
  });
});
