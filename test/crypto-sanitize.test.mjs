import test from "node:test";
import assert from "node:assert/strict";
import { sanitizeRow } from "../lib/crypto.mjs";

test("sanitizeRow removes secret keys across casing, separators and provider prefixes", () => {
  const input = {
    model: "claude-opus",
    apiKey: "camel-secret",
    "x-api-key": "header-secret",
    accessToken: "access-secret",
    AnthropicAuthToken: "provider-secret",
    "x-usage-guard-token": "service-secret",
    metadata: {
      clientSecret: "nested-secret",
      Authorization: "Bearer nested-secret",
      safeLabel: "kept",
    },
    prompt_tokens: 120,
    completion_tokens: 40,
  };

  assert.deepEqual(sanitizeRow(input), {
    model: "claude-opus",
    metadata: { safeLabel: "kept" },
    prompt_tokens: 120,
    completion_tokens: 40,
  });
});

test("sanitizeRow keeps ordinary token accounting fields", () => {
  const input = {
    input_tokens: 10,
    output_tokens: 20,
    cache_read_tokens: 30,
    total_tokens: 60,
  };

  assert.deepEqual(sanitizeRow(input), input);
});
