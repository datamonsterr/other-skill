import { test, expect } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  loadConfig,
  writeConfig,
  TYPESAFE_SYSTEMONE_URL,
  DEFAULT_TYPESAFE_MODEL,
  DEFAULT_CLOUDFLARE_MODEL,
  type Config,
} from "../lib/otherskill/config";
import {
  readKey,
  readTypesafeKey,
  readCloudflareToken,
  readProviderCredentials,
  saveProviderKey,
  providerKeySource,
  credentialPath,
} from "../lib/otherskill/credentials";
import { createSkill, installLocal } from "../lib/otherskill/bank";
import { route, Decisions } from "../lib/otherskill/routing";

const TEST_CF_ACCOUNT = "5b6ed98917d1b4c3f687924f986195bb";

function makeFixture(
  configData: Record<string, unknown>,
  run: (ctx: { root: string; config: Config }) => Promise<void>,
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "otherskill-failover-"));
  const cfgFile = path.join(root, "otherskill.config.json");
  fs.writeFileSync(cfgFile, JSON.stringify(configData, null, 2));
  const config = loadConfig({ configPath: cfgFile, home: root, cwd: root });
  const source = createSkill(
    path.join(root, "source-mvp"),
    "mvp-techstack",
    "Select a lean TypeScript Cloudflare MVP stack and initialize a repo.",
    "BODY NEVER INJECTED",
  );
  installLocal(config, source, ["backend"]);
  return run({ root, config }).finally(() =>
    fs.rmSync(root, { recursive: true, force: true }),
  );
}

function decisionPayload(
  criteria: Record<string, string>,
  weights?: Record<string, number>,
) {
  const keys = Object.keys(criteria);
  const probabilities =
    weights ?? Object.fromEntries(keys.map((k, i) => [k, i === 0 ? 1 : 0]));
  const choice = Object.keys(probabilities).sort(
    (a, b) => (probabilities[b] ?? 0) - (probabilities[a] ?? 0),
  )[0]!;
  return {
    answers: {
      selection: {
        type: "choice" as const,
        choice,
        probabilities,
        confidence: 0.95,
      },
    },
    usage: { input_tokens: 120, output_tokens: 10 },
  };
}

test("direct TypeSafe SystemOne (Jev) primary sends to api.typesafe.ai/v1/systemone with Bearer key and selects skills", () =>
  makeFixture(
    {
      provider: "typesafe",
      model: DEFAULT_TYPESAFE_MODEL,
      categories: [
        { id: "backend", description: "Server APIs, Cloudflare, architecture" },
      ],
    },
    async ({ config }) => {
      const calls: Array<{ url: string; auth: string | null; body: any }> = [];
      const provider = new Decisions(config, {
        credentials: { typesafe: "ts-test-secret" },
        fetchFn: async (url, init) => {
          const body = JSON.parse(String(init.body));
          const headers = new Headers(init.headers);
          calls.push({
            url: String(url),
            auth: headers.get("Authorization"),
            body,
          });
          return Response.json(
            decisionPayload(body.questions.selection.criteria),
          );
        },
      });

      const result = await route(
        config,
        "Initialize a new MVP TypeScript Cloudflare mobile repo",
        provider,
      );

      expect(result.status).toBe("ok");
      expect(result.provider).toBe("typesafe");
      expect(result.model).toBe("jev-latest");
      expect(result.selected).toHaveLength(1);
      expect(result.selected[0]?.name).toBe("mvp-techstack");
      expect(result.diagnostics).toEqual([]);
      expect(calls).toHaveLength(2);
      for (const call of calls) {
        expect(call.url).toBe(TYPESAFE_SYSTEMONE_URL);
        expect(call.auth).toBe("Bearer ts-test-secret");
        expect(call.body.model).toBe("jev-latest");
      }
    },
  ));

test("direct Cloudflare Workers AI sends short model name in body, full slug in URL, and unwraps Cloudflare envelope", () =>
  makeFixture(
    {
      provider: "cloudflare",
      model: DEFAULT_CLOUDFLARE_MODEL,
      cloudflareAccountId: TEST_CF_ACCOUNT,
      categories: [
        { id: "backend", description: "Server APIs, Cloudflare, architecture" },
      ],
    },
    async ({ config }) => {
      const calls: Array<{ url: string; auth: string | null; body: any }> = [];
      const provider = new Decisions(config, {
        credentials: { cloudflare: "cf-test-secret" },
        fetchFn: async (url, init) => {
          const body = JSON.parse(String(init.body));
          const headers = new Headers(init.headers);
          calls.push({
            url: String(url),
            auth: headers.get("Authorization"),
            body,
          });
          return Response.json({
            success: true,
            errors: [],
            messages: [],
            result: {
              model: body.model,
              ...decisionPayload(body.questions.selection.criteria),
            },
          });
        },
      });

      const result = await route(
        config,
        "Initialize a new MVP TypeScript Cloudflare mobile repo",
        provider,
      );

      expect(result.status).toBe("ok");
      expect(result.provider).toBe("cloudflare");
      expect(result.model).toBe("@cf/cloudflare/clef-flash");
      expect(result.selected).toHaveLength(1);
      expect(result.selected[0]?.name).toBe("mvp-techstack");
      expect(calls).toHaveLength(2);
      for (const call of calls) {
        expect(call.url).toBe(
          `https://api.cloudflare.com/client/v4/accounts/${TEST_CF_ACCOUNT}/ai/run/@cf/cloudflare/clef-flash`,
        );
        expect(call.auth).toBe("Bearer cf-test-secret");
        expect(call.body.model).toBe("clef-flash");
      }
    },
  ));

test("automatic failover from Jev primary to Cloudflare Workers AI on HTTP 503 error", () =>
  makeFixture(
    {
      provider: "typesafe",
      model: "jev-latest",
      fallback: [
        { provider: "typesafe", model: "jev-preview" },
        {
          provider: "cloudflare",
          model: "@cf/cloudflare/clef-flash",
          accountId: TEST_CF_ACCOUNT,
        },
      ],
      limits: { retries: 0, retryDelayMs: 0 },
      categories: [
        { id: "backend", description: "Server APIs, Cloudflare, architecture" },
      ],
    },
    async ({ config }) => {
      const attempted: string[] = [];
      const provider = new Decisions(config, {
        credentials: {
          typesafe: "ts-secret-never-log",
          cloudflare: "cf-secret-never-log",
        },
        fetchFn: async (url, init) => {
          const body = JSON.parse(String(init.body));
          const u = String(url);
          attempted.push(`${u}#${body.model}`);
          if (u === TYPESAFE_SYSTEMONE_URL) {
            return new Response("upstream ts-secret-never-log down", {
              status: 503,
            });
          }
          return Response.json({
            success: true,
            errors: [],
            messages: [],
            result: {
              model: body.model,
              ...decisionPayload(body.questions.selection.criteria),
            },
          });
        },
      });

      const result = await route(
        config,
        "Initialize a new MVP TypeScript Cloudflare mobile repo",
        provider,
      );

      expect(result.status).toBe("ok");
      expect(result.provider).toBe("cloudflare");
      expect(result.model).toBe("@cf/cloudflare/clef-flash");
      expect(result.selected).toHaveLength(1);
      expect(result.selected[0]?.name).toBe("mvp-techstack");
      expect(result.diagnostics.some((d) => d.startsWith("failover:"))).toBe(
        true,
      );
      expect(JSON.stringify(result)).not.toContain("ts-secret-never-log");
      expect(JSON.stringify(result)).not.toContain("cf-secret-never-log");
      // Stage 1 tried jev-latest -> jev-preview -> clef-flash
      expect(attempted[0]).toBe(`${TYPESAFE_SYSTEMONE_URL}#jev-latest`);
      expect(attempted[1]).toBe(`${TYPESAFE_SYSTEMONE_URL}#jev-preview`);
      expect(attempted[2]).toContain(
        "/ai/run/@cf/cloudflare/clef-flash#clef-flash",
      );
    },
  ));

test("automatic failover from Jev primary to Cloudflare Workers AI on timeout", () =>
  makeFixture(
    {
      provider: "typesafe",
      model: "jev-latest",
      fallback: [
        {
          provider: "cloudflare",
          model: "@cf/cloudflare/clef-flash",
          accountId: TEST_CF_ACCOUNT,
        },
      ],
      limits: { retries: 0, retryDelayMs: 0, timeoutMs: 25 },
      categories: [
        { id: "backend", description: "Server APIs, Cloudflare, architecture" },
      ],
    },
    async ({ config }) => {
      const provider = new Decisions(config, {
        credentials: {
          typesafe: "ts-key",
          cloudflare: "cf-key",
        },
        fetchFn: async (url, init) => {
          const u = String(url);
          if (u === TYPESAFE_SYSTEMONE_URL) {
            return new Response(new ReadableStream({ start() {} }), {
              status: 200,
            });
          }
          const body = JSON.parse(String(init.body));
          return Response.json({
            success: true,
            errors: [],
            messages: [],
            result: {
              model: body.model,
              ...decisionPayload(body.questions.selection.criteria),
            },
          });
        },
      });

      const result = await route(
        config,
        "Initialize a new MVP TypeScript Cloudflare mobile repo",
        provider,
      );

      expect(result.status).toBe("ok");
      expect(result.provider).toBe("cloudflare");
      expect(result.model).toBe("@cf/cloudflare/clef-flash");
      expect(result.selected).toHaveLength(1);
    },
  ));

test("config validation accepts typesafe/cloudflare configs and rejects invalid models or account IDs", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "otherskill-cfg-prov-"));
  const file = path.join(root, "otherskill.config.json");
  try {
    // Valid TypeSafe + Cloudflare fallback
    const written = writeConfig(
      file,
      {
        provider: "typesafe",
        model: "jev-latest",
        fallback: [
          { provider: "typesafe", model: "jev-preview" },
          {
            provider: "cloudflare",
            model: "@cf/cloudflare/clef-flash",
            accountId: TEST_CF_ACCOUNT,
          },
          {
            provider: "openrouter",
            model: "inception/mercury-decide:free",
          },
        ],
        categories: [{ id: "backend", description: "Backend APIs" }],
      },
      { home: root, cwd: root },
    );
    expect(written.provider).toBe("typesafe");
    expect(written.model).toBe("jev-latest");
    expect(written.fallback).toHaveLength(3);

    // Reject invalid TypeSafe model
    fs.writeFileSync(
      file,
      JSON.stringify({
        provider: "typesafe",
        model: "gpt-4o",
        categories: [{ id: "backend", description: "Backend" }],
      }),
    );
    expect(() =>
      loadConfig({ configPath: file, home: root, cwd: root }),
    ).toThrow();

    // Reject invalid Cloudflare model
    fs.writeFileSync(
      file,
      JSON.stringify({
        provider: "cloudflare",
        model: "@cf/meta/llama-3-8b-instruct",
        cloudflareAccountId: TEST_CF_ACCOUNT,
        categories: [{ id: "backend", description: "Backend" }],
      }),
    );
    expect(() =>
      loadConfig({ configPath: file, home: root, cwd: root }),
    ).toThrow();

    // Reject paid OpenRouter model in fallback
    fs.writeFileSync(
      file,
      JSON.stringify({
        provider: "typesafe",
        model: "jev-latest",
        fallback: [{ provider: "openrouter", model: "openai/gpt-4o" }],
        categories: [{ id: "backend", description: "Backend" }],
      }),
    );
    expect(() =>
      loadConfig({ configPath: file, home: root, cwd: root }),
    ).toThrow();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("credentials parsing supports env, credentials.json (0600), typesafe.env, and wrangler OAuth fallback", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "otherskill-creds-"));
  const savedEnv = {
    OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
    TYPESAFE_API_KEY: process.env.TYPESAFE_API_KEY,
    CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN,
    CF_API_TOKEN: process.env.CF_API_TOKEN,
  };
  delete process.env.OPENROUTER_API_KEY;
  delete process.env.TYPESAFE_API_KEY;
  delete process.env.CLOUDFLARE_API_TOKEN;
  delete process.env.CF_API_TOKEN;

  try {
    // 1. typesafe.env fallback
    fs.mkdirSync(path.join(home, ".config/typesafe"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".config/typesafe/typesafe.env"),
      'TYPESAFE_API_KEY="ts-from-env-file"\n',
      { mode: 0o600 },
    );
    expect(readTypesafeKey(home)).toBe("ts-from-env-file");
    expect(providerKeySource(home, "typesafe")).toBe("typesafe_env");

    // 2. wrangler OAuth fallback (valid future expiration)
    fs.mkdirSync(path.join(home, ".config/.wrangler/config"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(home, ".config/.wrangler/config/default.toml"),
      `oauth_token = "cf-wrangler-tok"\nexpiration_time = "2099-01-01T00:00:00.000Z"\n`,
      { mode: 0o600 },
    );
    expect(readCloudflareToken(home)).toBe("cf-wrangler-tok");
    expect(providerKeySource(home, "cloudflare")).toBe("wrangler_oauth");

    // 3. Expired wrangler token is ignored
    fs.writeFileSync(
      path.join(home, ".config/.wrangler/config/default.toml"),
      `oauth_token = "cf-expired-tok"\nexpiration_time = "2020-01-01T00:00:00.000Z"\n`,
      { mode: 0o600 },
    );
    expect(readCloudflareToken(home)).toBeUndefined();

    // 4. saveProviderKey writes mode 0600 credentials.json preserving multiple providers
    saveProviderKey(home, "typesafe", "ts-from-creds");
    saveProviderKey(home, "cloudflare", "cf-from-creds");
    saveProviderKey(home, "openrouter", "or-from-creds");

    const mode = fs.statSync(credentialPath(home)).mode & 0o777;
    expect(mode).toBe(0o600);
    expect(readTypesafeKey(home)).toBe("ts-from-creds");
    expect(readCloudflareToken(home)).toBe("cf-from-creds");
    expect(readKey(home)).toBe("or-from-creds");
    expect(readProviderCredentials(home)).toEqual({
      openrouter: "or-from-creds",
      typesafe: "ts-from-creds",
      cloudflare: "cf-from-creds",
    });

    // 5. Env vars take precedence over credentials.json
    process.env.TYPESAFE_API_KEY = "ts-from-process-env";
    process.env.CLOUDFLARE_API_TOKEN = "cf-from-process-env";
    expect(readTypesafeKey(home)).toBe("ts-from-process-env");
    expect(readCloudflareToken(home)).toBe("cf-from-process-env");
    expect(providerKeySource(home, "typesafe")).toBe("env");
    expect(providerKeySource(home, "cloudflare")).toBe("env");
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
});
