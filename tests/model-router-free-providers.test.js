"use strict";

/**
 * Local checks for free-provider routing. Fetch is stubbed; no live API calls.
 * Run: node --test tests/model-router-free-providers.test.js
 */

process.env.POSTGRES_HOST = process.env.POSTGRES_HOST || "127.0.0.1";
process.env.POSTGRES_PASSWORD = process.env.POSTGRES_PASSWORD || "test";
process.env.POSTGRES_USER = process.env.POSTGRES_USER || "claw";
process.env.POSTGRES_DB = process.env.POSTGRES_DB || "claw_architect";
process.env.ROUTER_POLICY_ENFORCE = "true";
process.env.ROUTER_BUDGET_HARD_BLOCK = "true";
process.env.ROUTER_CONFIDENCE_ENFORCE = "false";
process.env.MODEL_CACHE_TTL_SEC = "0";
process.env.OLLAMA_HOST = "http://ollama.test:11434";
process.env.CLOUDFLARE_ACCOUNT_ID = "acct-test";
process.env.CLOUDFLARE_API_TOKEN = "cf-token-secret-value";
process.env.OPENROUTER_API_KEY = "or-key-secret-value";
process.env.OPENAI_API_KEY = "openai-test-key";
process.env.MODEL_ROUTING_EXTRA_PROVIDERS = "";
process.env.MODEL_ROUTER_COUNTER_PATH = require("path").join(
  require("os").tmpdir(),
  `model-router-counters-${process.pid}.json`
);

const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const Module = require("module");

const origLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === "./postgres" || request.endsWith("/infra/postgres") || request.endsWith("/postgres")) {
    return {
      query: async () => ({
        rows: [{ total: 0, openai: 0, deepseek: 0, gemini: 0, codex: 0, anthropic: 0 }],
      }),
    };
  }
  if (request === "./redis" || request.endsWith("/infra/redis") || request.endsWith("/redis")) {
    throw new Error("redis disabled in tests");
  }
  return origLoad(request, parent, isMain);
};

const router = require("../infra/model-router");

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

function workersAiOk(text, usage) {
  return jsonResponse(200, {
    success: true,
    result: { response: text, usage: usage || { prompt_tokens: 10, completion_tokens: 8 } },
  });
}

function openRouterOk(text, model) {
  return jsonResponse(200, {
    model: model || "particle-ai/particle-1:free",
    choices: [{ message: { content: text } }],
    usage: { prompt_tokens: 11, completion_tokens: 9 },
  });
}

function classifyJson() {
  return JSON.stringify({ tags: ["ops"], summary: "ok", language: "english", confidence: 0.9 });
}

describe("model-router free providers", () => {
  let calls;
  let originalFetch;
  let originalError;
  let logged;

  beforeEach(() => {
    calls = [];
    logged = [];
    originalFetch = global.fetch;
    originalError = console.error;
    console.error = (...args) => {
      logged.push(args.map(String).join(" "));
    };
    router.resetDailyCounters();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    console.error = originalError;
  });

  it("failovers from workers_ai to openrouter_free when Workers AI returns 404", async () => {
    global.fetch = async (url) => {
      calls.push(String(url));
      if (String(url).includes("/api/chat")) {
        return jsonResponse(503, { error: "ollama down" });
      }
      if (String(url).includes("/ai/run/")) {
        return jsonResponse(404, { success: false, errors: [{ message: "model missing" }] });
      }
      if (String(url).includes("openrouter.ai")) {
        return openRouterOk(classifyJson());
      }
      throw new Error(`unexpected url ${url}`);
    };

    const result = await router.chatJson("classify", "Classify this public note.", "Quarterly product launch plan.");
    assert.equal(result.provider, "openrouter_free");
    assert.deepEqual(result.json.tags, ["ops"]);
    assert.ok(calls.some((u) => u.includes("/ai/run/@cf/openai/gpt-oss-20b")));
    assert.ok(calls.some((u) => u.includes("openrouter.ai")));
  });

  it("failovers OpenRouter free models on 404, 429, and invalid JSON", async () => {
    let openRouterHits = 0;
    global.fetch = async (url, init) => {
      calls.push(String(url));
      if (String(url).includes("/api/chat")) return jsonResponse(503, { error: "ollama down" });
      if (String(url).includes("/ai/run/")) {
        return jsonResponse(500, { success: false, errors: [{ message: "workers down" }] });
      }
      if (String(url).includes("openrouter.ai")) {
        openRouterHits += 1;
        const body = JSON.parse(init.body);
        if (body.model === "particle-ai/particle-1:free") {
          return jsonResponse(404, { error: { message: "missing" } });
        }
        if (openRouterHits === 2) {
          return jsonResponse(429, { error: { message: "rate" } });
        }
        if (openRouterHits === 3) {
          return {
            ok: true,
            status: 200,
            json: async () => {
              throw new Error("invalid json");
            },
          };
        }
        return openRouterOk(classifyJson(), body.model);
      }
      throw new Error(`unexpected url ${url}`);
    };

    process.env.OPENROUTER_FREE_MODELS = "particle-ai/particle-1:free,nvidia/nemotron-3-ultra-550b-a55b:free";
    const result = await router.chatJson("classify", "Classify this public note.", "Public launch notes only.");
    assert.equal(result.provider, "openrouter_free");
    assert.ok(openRouterHits >= 2);
    const counters = router.getDailyCounters();
    assert.ok(counters.openrouter_requests >= 2, "failures count toward the daily OpenRouter cap");
  });

  it("blocks OpenRouter after 900 daily requests including failures", async () => {
    router.setDailyCounters({ openrouter_requests: 900, workers_ai_neurons: 0 });
    global.fetch = async (url) => {
      calls.push(String(url));
      if (String(url).includes("/api/chat")) return jsonResponse(503, { error: "ollama down" });
      if (String(url).includes("/ai/run/")) {
        return jsonResponse(500, { success: false, errors: [{ message: "workers down" }] });
      }
      if (String(url).includes("openrouter.ai")) {
        throw new Error("openrouter should be skipped at the daily cap");
      }
      if (String(url).includes("openai.com") || String(url).includes("/chat/completions")) {
        return jsonResponse(200, {
          choices: [{ message: { content: classifyJson() } }],
          usage: { prompt_tokens: 4, completion_tokens: 4 },
        });
      }
      return jsonResponse(503, { error: "down" });
    };

    const result = await router.chatJson("classify", "Classify this public note.", "Public launch notes only.");
    assert.notEqual(result.provider, "openrouter_free");
    assert.equal(calls.some((u) => u.includes("openrouter.ai")), false);
  });

  it("blocks Workers AI after 10,000 Neurons using response usage", async () => {
    router.setDailyCounters({ openrouter_requests: 0, workers_ai_neurons: 10000 });
    global.fetch = async (url) => {
      calls.push(String(url));
      if (String(url).includes("/api/chat")) return jsonResponse(503, { error: "ollama down" });
      if (String(url).includes("/ai/run/")) {
        throw new Error("workers_ai should be skipped at the neuron cap");
      }
      if (String(url).includes("openrouter.ai")) {
        return openRouterOk(classifyJson());
      }
      return jsonResponse(503, { error: "down" });
    };

    const result = await router.chatJson("classify", "Classify this public note.", "Public launch notes only.");
    assert.equal(result.provider, "openrouter_free");
    assert.equal(calls.some((u) => u.includes("/ai/run/")), false);
  });

  it("counts Workers AI neurons from response usage when present", async () => {
    global.fetch = async (url) => {
      calls.push(String(url));
      if (String(url).includes("/api/chat")) return jsonResponse(503, { error: "ollama down" });
      if (String(url).includes("/ai/run/@cf/openai/gpt-oss-20b")) {
        return workersAiOk(classifyJson(), { neurons: 42, prompt_tokens: 10, completion_tokens: 8 });
      }
      throw new Error(`unexpected url ${url}`);
    };

    const result = await router.chatJson("classify", "Classify this public note.", "Public launch notes only.");
    assert.equal(result.provider, "workers_ai");
    assert.equal(router.getDailyCounters().workers_ai_neurons, 42);
  });

  it("rejects JSON that fails the task schema, retries once, then moves to the next provider", async () => {
    let workersHits = 0;
    global.fetch = async (url) => {
      calls.push(String(url));
      if (String(url).includes("/api/chat")) return jsonResponse(503, { error: "ollama down" });
      if (String(url).includes("/ai/run/")) {
        workersHits += 1;
        return workersAiOk("```json\n{\"summary\":\"missing tags\"}\n```");
      }
      if (String(url).includes("openrouter.ai")) {
        return openRouterOk(classifyJson());
      }
      throw new Error(`unexpected url ${url}`);
    };

    const result = await router.chatJson("classify", "Classify this public note.", "Public launch notes only.");
    assert.equal(result.provider, "openrouter_free");
    assert.ok(workersHits >= 2, "schema failure gets one repair retry on the same provider");
    assert.deepEqual(result.json.tags, ["ops"]);
  });

  it("routes private email/lead/call/client-doc tasks to workers_ai and never openrouter_free", async () => {
    global.fetch = async (url) => {
      calls.push(String(url));
      if (String(url).includes("/api/chat")) return jsonResponse(503, { error: "ollama down" });
      if (String(url).includes("/ai/run/")) {
        return workersAiOk(classifyJson());
      }
      if (String(url).includes("openrouter.ai")) {
        throw new Error("openrouter_free must not receive private data");
      }
      throw new Error(`paid provider must not receive private data: ${url}`);
    };

    const result = await router.chatJson(
      "classify",
      "Classify this client document.",
      "Lead email jane.doe@examplecorp.com asked about pricing on the last call transcript."
    );
    assert.equal(result.provider, "workers_ai");
    assert.equal(calls.some((u) => u.includes("openrouter.ai")), false);
    assert.equal(
      router.carriesPrivateData("classify", "", "email leads@brand.test about client docs", {}, {}),
      true
    );
  });

  it("never logs Cloudflare or OpenRouter secrets", async () => {
    global.fetch = async (url) => {
      calls.push(String(url));
      if (String(url).includes("/api/chat")) return jsonResponse(503, { error: "ollama down" });
      if (String(url).includes("/ai/run/")) {
        return jsonResponse(401, { success: false, errors: [{ message: "bad token cf-token-secret-value" }] });
      }
      if (String(url).includes("openrouter.ai")) {
        return openRouterOk(classifyJson());
      }
      throw new Error(`unexpected url ${url}`);
    };

    await router.chatJson("classify", "Classify this public note.", "Public launch notes only.");
    const blob = logged.join("\n");
    assert.equal(blob.includes("cf-token-secret-value"), false);
    assert.equal(blob.includes("or-key-secret-value"), false);
  });
});
