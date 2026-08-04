import { describe, it, expect, beforeAll } from "vitest";
import { createHelix, isHelixError, HelixObject } from "../../src/index.js";
import type { Helix } from "../../src/index.js";

/**
 * Integration suite against llm-mock (https://github.com/axium-lab/llm-mock).
 *
 * Unlike tests/integration/*, this one needs no credentials and no money: it
 * drives the real `openai` SDK over real HTTP against a mock server that speaks
 * the OpenAI wire format. That covers what vi.mock cannot — request
 * serialization, multipart uploads, SDK response parsing — while staying
 * deterministic enough to run on every PR.
 *
 * Endpoint and keys come from .env.test (committed, no secrets), which
 * vitest.config.ts loads via vite's loadEnv. Override any of them in
 * .env.test.local — e.g. to point at a local container instead:
 *   docker run --rm -p 3000:3000 ghcr.io/axium-lab/llm-mock
 */

// HELIX_MOCK_BASE_URL is the server root. llm-mock serves one wire format per
// prefix (/openai/v1, /azure, /anthropic, …), so the dialect belongs to the
// suite that exercises it, not to the shared environment variable.
const MOCK_ROOT = process.env.HELIX_MOCK_BASE_URL?.replace(/\/$/, "");
const BASE_URL = MOCK_ROOT ? `${MOCK_ROOT}/openai/v1` : undefined;
const API_KEY = process.env.HELIX_MOCK_API_KEY;
const INVALID_KEY = process.env.HELIX_MOCK_INVALID_API_KEY;
// Escape hatch for working offline. CI must NOT set it: a missing mock server
// should fail the build, not silently skip the whole suite.
const SKIP = process.env.HELIX_MOCK_SKIP === "1";

const MODEL = "gpt-4o-mini";

function client(apiKey: string | undefined = API_KEY): Helix {
  return createHelix({ provider: "openai", apiKey, baseUrl: BASE_URL });
}

function userText(text: string) {
  return [
    { role: "user" as const, content: [{ type: "input_text" as const, text }] },
  ];
}

describe.skipIf(SKIP)("mock-server: openai", () => {
  beforeAll(async () => {
    // Fail on the config before failing on the network: an empty variable
    // would otherwise surface as an opaque fetch error.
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
  // responses.create
  // -------------------------------------------------------------------------

  describe("responses.create", () => {
    it("returns a fully-shaped HelixResponse", async () => {
      const res = await client().responses.create({
        model: MODEL,
        input: userText("ping"),
      });

      expect(res.id).toMatch(/^resp_/);
      expect(res.object).toBe(HelixObject.Response);
      expect(res.status).toBe("completed");
      expect(res.finish_reason).toBe("end_turn");
      expect(res.error).toBeNull();
      expect(res.model).toBe(MODEL);
      expect(typeof res.created_at).toBe("number");
      expect(typeof res.output_text).toBe("string");
      expect(res.usage.total_tokens).toBeGreaterThan(0);
      expect(res.usage.input_tokens + res.usage.output_tokens).toBe(
        res.usage.total_tokens,
      );
    });

    // llm-mock echoes the last user message back verbatim. That turns the
    // response into an assertion on the *request*: proof that the prompt
    // survived toOpenAIParams() and reached the server unmangled.
    it("echoes the prompt back, proving the request serialized correctly", async () => {
      const res = await client().responses.create({
        model: MODEL,
        input: userText("helix round-trip"),
      });

      expect(res.output_text).toBe("Echo: helix round-trip");
    });

    it("maps the output array into Helix message items", async () => {
      const res = await client().responses.create({
        model: MODEL,
        input: userText("structure"),
      });

      expect(res.output).toHaveLength(1);
      const [message] = res.output;
      expect(message.type).toBe("message");
      expect(message.role).toBe("assistant");
      expect(message.status).toBe("completed");
      expect(message.content).toEqual([
        { type: "output_text", text: "Echo: structure" },
      ]);
    });

    it("echoes the last user turn in a multi-turn conversation", async () => {
      const res = await client().responses.create({
        model: MODEL,
        input: [
          { role: "user", content: [{ type: "input_text", text: "first" }] },
          {
            role: "assistant",
            content: [{ type: "input_text", text: "answer" }],
          },
          { role: "user", content: [{ type: "input_text", text: "second" }] },
        ],
      });

      expect(res.output_text).toBe("Echo: second");
    });

    it("forwards instructions, temperature and max_output_tokens", async () => {
      const res = await client().responses.create({
        model: MODEL,
        input: userText("tuned"),
        instructions: "Be terse.",
        temperature: 0.2,
        max_output_tokens: 64,
      });

      expect(res.status).toBe("completed");
      expect(res.output_text).toBe("Echo: tuned");
    });

    it("accepts text.format json_object", async () => {
      const res = await client().responses.create({
        model: MODEL,
        input: userText("as json"),
        text: { format: { type: "json_object" } },
      });

      expect(res.status).toBe("completed");
    });

    // Guards the json_schema branch of toOpenAIParams, which reshapes the
    // format object rather than passing it through.
    it("accepts text.format json_schema", async () => {
      const res = await client().responses.create({
        model: MODEL,
        input: userText("as schema"),
        text: {
          format: {
            type: "json_schema",
            name: "answer",
            schema: {
              type: "object",
              properties: { value: { type: "string" } },
              required: ["value"],
            },
            strict: true,
          },
        },
      });

      expect(res.status).toBe("completed");
    });

    it("accepts an uploaded file as input_file", async () => {
      const helix = client();
      const uploaded = await helix.files.create({
        file: new File(["referenced by input_file\n"], "referenced.txt", {
          type: "text/plain",
        }),
        purpose: "user_data",
      });

      try {
        const res = await helix.responses.create({
          model: MODEL,
          input: [
            {
              role: "user",
              content: [
                { type: "input_file", file_id: uploaded.id },
                { type: "input_text", text: "summarize" },
              ],
            },
          ],
        });

        expect(res.status).toBe("completed");
        expect(res.output_text).toBe("Echo: summarize");
      } finally {
        await helix.files.delete(uploaded.id);
      }
    });

    // ADR-0007: the untouched provider payload stays reachable under its
    // provider key, so callers never have to drop down to the SDK.
    it("exposes the raw provider payload under metadata.openai", async () => {
      const res = await client().responses.create({
        model: MODEL,
        input: userText("raw"),
      });

      const raw = res.metadata.openai as Record<string, unknown>;
      expect(raw).toBeDefined();
      expect(raw.object).toBe("response");
      expect(raw.id).toBe(res.id);
    });
  });

  // -------------------------------------------------------------------------
  // files
  // -------------------------------------------------------------------------

  describe("files", () => {
    it("round-trips create → get → delete", async () => {
      const helix = client();
      const content = "helix file lifecycle\n";

      const created = await helix.files.create({
        file: new File([content], "lifecycle.txt", { type: "text/plain" }),
        purpose: "user_data",
      });

      expect(created.object).toBe(HelixObject.File);
      expect(created.filename).toBe("lifecycle.txt");
      expect(created.bytes).toBe(new TextEncoder().encode(content).length);
      expect(created.purpose).toBe("user_data");

      const fetched = await helix.files.get(created.id);
      expect(fetched).toEqual(created);

      const deleted = await helix.files.delete(created.id);
      expect(deleted).toEqual({ id: created.id, deleted: true });
    });

    // toHelixFileObject translates OpenAI's 'uploaded'/'processed' into the
    // Helix vocabulary; 'processed' must never leak through.
    it("normalizes upstream status to the Helix vocabulary", async () => {
      const created = await client().files.create({
        file: new File(["status\n"], "status.txt", { type: "text/plain" }),
        purpose: "user_data",
      });

      expect(created.status).toBe("ready");
    });

    it("wraps a bare Blob using the filename param", async () => {
      const helix = client();
      const created = await helix.files.create({
        file: new Blob(["from a blob\n"], { type: "text/plain" }),
        filename: "from-blob.txt",
        purpose: "user_data",
      });

      try {
        expect(created.filename).toBe("from-blob.txt");
        expect(created.bytes).toBeGreaterThan(0);
      } finally {
        await helix.files.delete(created.id);
      }
    });

    // toOpenAIFilesCreateBody defaults the purpose rather than letting the
    // request go out without one.
    it("defaults purpose to user_data when omitted", async () => {
      const helix = client();
      const created = await helix.files.create({
        file: new File(["no purpose\n"], "default-purpose.txt", {
          type: "text/plain",
        }),
      });

      try {
        expect(created.purpose).toBe("user_data");
      } finally {
        await helix.files.delete(created.id);
      }
    });

    it("accepts expires_after", async () => {
      const helix = client();
      const created = await helix.files.create({
        file: new File(["expiring\n"], "expiring.txt", { type: "text/plain" }),
        purpose: "user_data",
        expires_after: { seconds: 3600 },
      });

      try {
        expect(created.object).toBe(HelixObject.File);
      } finally {
        await helix.files.delete(created.id);
      }
    });

    // llm-mock keeps no store, so list() returns its simulated catalog and
    // never the file we just uploaded. Asserting an upload shows up in list()
    // only makes sense against a real provider — see tests/integration.
    it("lists FileObjects from the catalog", async () => {
      const list = await client().files.list();

      expect(Array.isArray(list)).toBe(true);
      expect(list.length).toBeGreaterThan(0);
      for (const file of list) {
        expect(file.object).toBe(HelixObject.File);
        expect(typeof file.id).toBe("string");
        expect(typeof file.bytes).toBe("number");
        expect(["ready", "processing", "failed"]).toContain(file.status);
      }
    });

    it("delete is idempotent", async () => {
      const helix = client();
      const created = await helix.files.create({
        file: new File(["twice\n"], "twice.txt", { type: "text/plain" }),
        purpose: "user_data",
      });

      expect(await helix.files.delete(created.id)).toEqual({
        id: created.id,
        deleted: true,
      });
      expect(await helix.files.delete(created.id)).toEqual({
        id: created.id,
        deleted: true,
      });
    });
  });

  // -------------------------------------------------------------------------
  // models
  // -------------------------------------------------------------------------

  describe("models.list", () => {
    it("returns ModelInfo[]", async () => {
      const models = await client().models.list();

      expect(models.length).toBeGreaterThan(0);
      for (const model of models) {
        expect(model.object).toBe(HelixObject.Model);
        expect(typeof model.id).toBe("string");
        expect(typeof model.created).toBe("number");
        expect(typeof model.owned_by).toBe("string");
        // OpenAI's models endpoint carries no tool metadata.
        expect(model.tools).toEqual([]);
      }
      expect(models.map((m) => m.id)).toContain(MODEL);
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
  // These are the tests vi.mock cannot give you: the 401 is a real HTTP
  // response, parsed by the real SDK into a real APIError, before the mapper
  // ever sees it.
  // -------------------------------------------------------------------------

  describe("error mapping", () => {
    it.each([
      ["models.list", (h: Helix) => h.models.list()],
      ["files.list", (h: Helix) => h.files.list()],
      [
        "responses.create",
        (h: Helix) =>
          h.responses.create({ model: MODEL, input: userText("x") }),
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
        expect(err.provider).toBe("openai");
        // Proves the upstream request id survives into the Helix error.
        expect(err.requestId).toBeTruthy();
      }
    });

    it("maps a rejected purpose to invalid_request", async () => {
      try {
        await client().files.create({
          file: new File(["bad purpose\n"], "bad.txt", { type: "text/plain" }),
          purpose: "not-a-purpose" as never,
        });
        expect.fail("should have thrown");
      } catch (err) {
        expect(isHelixError(err)).toBe(true);
        if (!isHelixError(err)) return;
        expect(err.category).toBe("invalid_request");
        expect(err.httpStatus).toBe(400);
        expect(err.provider).toBe("openai");
      }
    });

    it("maps an unreachable host to connection_error", async () => {
      const unreachable = createHelix({
        provider: "openai",
        apiKey: API_KEY,
        baseUrl: "http://127.0.0.1:1/v1",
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
      }
    }, 20_000);
  });
});
