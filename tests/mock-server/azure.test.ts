import { describe, it, expect, beforeAll } from "vitest";
import { createHelix, isHelixError, HelixObject } from "../../src/index.js";
import type { Helix } from "../../src/index.js";

/**
 * Integration suite against llm-mock's Azure surface
 * (https://github.com/axium-lab/llm-mock), credential-free like its OpenAI
 * sibling — see tests/mock-server/openai.test.ts for the rationale.
 *
 * COVERAGE IS PARTIAL, and deliberately so. llm-mock implements Azure's
 * chat-completions surface plus the deployments listing; our adapter speaks the
 * Responses API. Only the routes below overlap:
 *
 *   GET  /azure/openai/deployments   → models.list, test.connection   ✅ covered
 *   POST /azure/openai/responses     → responses.create               ❌ 404
 *   *    /azure/openai/files{,/id}   → files.*                        ❌ 404
 *
 * The 401 tests still reach all three, because the mock authenticates before
 * it routes — a rejected key answers 401 even on a path it does not serve.
 * That is what makes them stable: when the missing routes land, those requests
 * keep failing on the key, exactly as they do now.
 */

// The server root; the dialect prefix belongs to the suite. Note it stops at
// /azure: AzureOpenAI appends /openai itself, and so does azure.models.ts.
const MOCK_ROOT = process.env.HELIX_MOCK_BASE_URL?.replace(/\/$/, "");
const BASE_URL = MOCK_ROOT ? `${MOCK_ROOT}/azure` : undefined;
const API_KEY = process.env.HELIX_MOCK_API_KEY;
const INVALID_KEY = process.env.HELIX_MOCK_INVALID_API_KEY;
const SKIP = process.env.HELIX_MOCK_SKIP === "1";

// Inference api-version. models.list ignores it: the deployments listing only
// answers on an older preview version, pinned inside azure.models.ts.
const API_VERSION = "2024-10-21";

function client(apiKey: string | undefined = API_KEY): Helix {
  return createHelix({
    provider: "azure",
    apiKey: apiKey!,
    baseUrl: BASE_URL!,
    apiVersion: API_VERSION,
  });
}

describe.skipIf(SKIP)("mock-server: azure", () => {
  beforeAll(async () => {
    for (const name of [
      "HELIX_MOCK_BASE_URL",
      "HELIX_MOCK_API_KEY",
      "HELIX_MOCK_INVALID_API_KEY",
    ]) {
      if (!process.env[name]) {
        throw new Error(
          `${name} is not set. It ships in .env.test — make sure the file exists, ` +
            `or override it in .env.test.local.`,
        );
      }
    }

    const health = `${MOCK_ROOT}/health`;
    let res: Response;
    try {
      res = await fetch(health, { signal: AbortSignal.timeout(10_000) });
    } catch (err) {
      throw new Error(
        `llm-mock unreachable at ${health}. Start it with ` +
          `\`docker run --rm -p 3000:3000 ghcr.io/axium-lab/llm-mock\` and set ` +
          `HELIX_MOCK_BASE_URL, or set HELIX_MOCK_SKIP=1 to skip. Cause: ${String(err)}`,
      );
    }
    if (!res.ok) throw new Error(`llm-mock health check returned ${res.status}`);
  }, 15_000);

  // -------------------------------------------------------------------------
  // models.list
  //
  // The one Helix surface llm-mock serves today, and the only one that never
  // touches the openai SDK: azure.models.ts fetches the data plane by hand.
  // These tests cover that hand-rolled path over real HTTP.
  // -------------------------------------------------------------------------

  describe("models.list", () => {
    it("maps deployments into ModelInfo[]", async () => {
      const models = await client().models.list();

      expect(models.length).toBeGreaterThan(0);
      for (const model of models) {
        expect(model.object).toBe(HelixObject.Model);
        expect(typeof model.id).toBe("string");
        // Azure's listing carries created_at, but the adapter drops it: a
        // deployment's creation date is not the model's.
        expect(model.created).toBe(0);
        expect(model.owned_by).toBe("azure");
        expect(model.tools).toEqual([]);
        expect(model.type).toBeUndefined();
      }
    });

    // ADR-0004: Azure returns deployments in account-creation order, which is
    // not stable across resources, so helix sorts by id instead of the backend.
    it("returns them sorted by id", async () => {
      const ids = (await client().models.list()).map((m) => m.id);

      expect(ids).toEqual([...ids].sort((a, b) => a.localeCompare(b)));
    });

    // Proves the request reached the deployments listing and not the model
    // catalog next door: llm-mock names its deployments after the models.
    it("reaches the deployment catalog", async () => {
      const ids = (await client().models.list()).map((m) => m.id);

      expect(ids).toContain("gpt-4o-mini");
    });
  });

  // -------------------------------------------------------------------------
  // test.connection
  // -------------------------------------------------------------------------

  describe("test.connection", () => {
    it("resolves true with a valid key", async () => {
      await expect(client().test.connection()).resolves.toBe(true);
    });

    it("resolves false with a rejected key, never rejecting", async () => {
      await expect(client(INVALID_KEY).test.connection()).resolves.toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // error mapping
  //
  // Azure takes its key in an `api-key` header rather than a bearer token, so
  // a 401 here also proves the header went out under the right name — the
  // single most common way an OpenAI-shaped client fails against Azure.
  // -------------------------------------------------------------------------

  describe("error mapping", () => {
    it.each([
      ["models.list", (h: Helix) => h.models.list()],
      ["files.list", (h: Helix) => h.files.list()],
      [
        "responses.create",
        (h: Helix) =>
          h.responses.create({
            model: "gpt-4o-mini",
            input: [
              { role: "user", content: [{ type: "input_text", text: "x" }] },
            ],
          }),
      ],
    ])("%s maps a rejected key to auth_error", async (_name, call) => {
      const helix = client(INVALID_KEY);

      try {
        await call(helix);
        expect.fail("should have thrown");
      } catch (err) {
        expect(isHelixError(err)).toBe(true);
        if (!isHelixError(err)) return;
        expect(err.category).toBe("auth_error");
        expect(err.httpStatus).toBe(401);
        expect(err.provider).toBe("azure");
      }
    });

    // The SDK path keeps the upstream request id; the hand-rolled fetch in
    // models.list only looks for Azure's own x-ms-request-id / apim-request-id
    // headers, which llm-mock does not emit, so it has none to propagate.
    it("propagates the request id on the SDK path", async () => {
      try {
        await client(INVALID_KEY).files.list();
        expect.fail("should have thrown");
      } catch (err) {
        expect(isHelixError(err)).toBe(true);
        if (!isHelixError(err)) return;
        expect(err.requestId).toBeTruthy();
      }
    });

    it("maps an unreachable host to connection_error", async () => {
      const unreachable = createHelix({
        provider: "azure",
        apiKey: API_KEY!,
        baseUrl: "http://127.0.0.1:1",
        apiVersion: API_VERSION,
      });

      try {
        await unreachable.models.list();
        expect.fail("should have thrown");
      } catch (err) {
        expect(isHelixError(err)).toBe(true);
        if (!isHelixError(err)) return;
        expect(err.category).toBe("connection_error");
        // No HTTP response existed, so HelixError derives the status.
        expect(err.httpStatus).toBe(502);
        expect(err.meta).toMatchObject({ operation: "models.list" });
      }
    }, 20_000);
  });
});
