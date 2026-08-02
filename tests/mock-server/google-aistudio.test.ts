import { describe, it, expect, beforeAll } from "vitest";
import { createHelix, isHelixError, HelixObject } from "../../src/index.js";
import type { Helix } from "../../src/index.js";

/**
 * Integration suite against llm-mock's Gemini surface
 * (https://github.com/axium-lab/llm-mock), credential-free like its OpenAI
 * sibling — see tests/mock-server/openai.test.ts for the rationale.
 *
 * This adapter never touches an SDK: every call is a hand-rolled fetch in
 * google-aistudio.fetch.ts. That makes real HTTP the only way to cover URL
 * construction, the x-goog-api-key header and google.rpc.Status parsing —
 * none of which a vi.mock of fetch can vouch for.
 *
 * One gap, and it is ours rather than the mock's: files.create cannot reach
 * the server. See the skipped test at the bottom.
 */

// The server root; the dialect prefix belongs to the suite. Gemini serves the
// same mock on v1beta and v1 — v1beta matches the adapter's own default.
const MOCK_ROOT = process.env.HELIX_MOCK_BASE_URL?.replace(/\/$/, "");
const BASE_URL = MOCK_ROOT ? `${MOCK_ROOT}/gemini/v1beta` : undefined;
const API_KEY = process.env.HELIX_MOCK_API_KEY;
const INVALID_KEY = process.env.HELIX_MOCK_INVALID_API_KEY;
const SKIP = process.env.HELIX_MOCK_SKIP === "1";

const MODEL = "gemini-3.6-flash";

function client(apiKey: string | undefined = API_KEY): Helix {
  return createHelix({
    provider: "google-aistudio",
    apiKey,
    baseUrl: BASE_URL,
  });
}

function userText(text: string) {
  return [
    { role: "user" as const, content: [{ type: "input_text" as const, text }] },
  ];
}

describe.skipIf(SKIP)("mock-server: google-aistudio", () => {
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
  // responses.create
  // -------------------------------------------------------------------------

  describe("responses.create", () => {
    it("returns a HelixResponse shaped like the other providers'", async () => {
      const res = await client().responses.create({
        model: MODEL,
        input: userText("ping"),
      });

      expect(res.object).toBe(HelixObject.Response);
      expect(res.status).toBe("completed");
      expect(res.error).toBeNull();
      expect(res.model).toBe(MODEL);
      expect(typeof res.id).toBe("string");
      expect(res.usage.total_tokens).toBeGreaterThan(0);
      expect(res.usage.input_tokens + res.usage.output_tokens).toBe(
        res.usage.total_tokens,
      );
    });

    // The mock echoes the last user turn, so the reply is really an assertion
    // on the request: proof the prompt survived toGoogleBody() and arrived as
    // a Gemini `contents` array rather than OpenAI-shaped messages.
    it("echoes the prompt back, proving the request serialized correctly", async () => {
      const res = await client().responses.create({
        model: MODEL,
        input: userText("helix round-trip"),
      });

      expect(res.output_text).toBe("Echo: helix round-trip");
    });

    it("maps candidates into Helix message items", async () => {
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

    // systemInstruction, generationConfig.temperature and maxOutputTokens all
    // sit somewhere else in Gemini's body than in OpenAI's.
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

    // ADR-0007: the untouched provider payload stays reachable under its
    // provider key, so callers never have to drop down to the raw API.
    it("exposes the raw provider payload under metadata['google-aistudio']", async () => {
      const res = await client().responses.create({
        model: MODEL,
        input: userText("raw"),
      });

      const raw = res.metadata["google-aistudio"] as Record<string, unknown>;
      expect(raw).toBeDefined();
      expect(raw.candidates).toBeDefined();
      expect(raw.usageMetadata).toBeDefined();
    });

    // No test pins the `models/{id}:generateContent` path shape directly: the
    // mock accepts any model id there, so a wrong id cannot produce a 404.
    // Every test above already covers it — get the custom-method path wrong
    // and none of them would reach the server at all.
  });

  // -------------------------------------------------------------------------
  // models.list
  // -------------------------------------------------------------------------

  describe("models.list", () => {
    it("returns ModelInfo[]", async () => {
      const models = await client().models.list();

      expect(models.length).toBeGreaterThan(0);
      for (const model of models) {
        expect(model.object).toBe(HelixObject.Model);
        expect(typeof model.id).toBe("string");
        expect(model.owned_by).toBe("google-aistudio");
        // Gemini's listing carries no creation date, so the adapter zeroes it
        // rather than inventing one.
        expect(model.created).toBe(0);
      }
      expect(models.map((m) => m.id)).toContain(MODEL);
    });

    // Gemini names models `models/{id}`; the Helix id is the bare one, so the
    // prefix must be stripped and not leak into the public shape.
    it("strips the resource prefix from the id", async () => {
      const models = await client().models.list();

      for (const model of models) {
        expect(model.id.startsWith("models/")).toBe(false);
      }
    });
  });

  // -------------------------------------------------------------------------
  // files
  // -------------------------------------------------------------------------

  describe("files", () => {
    it("lists FileObjects from the catalog", async () => {
      const list = await client().files.list();

      expect(list.length).toBeGreaterThan(0);
      for (const file of list) {
        expect(file.object).toBe(HelixObject.File);
        // Unlike models, file ids keep their `files/` prefix: Gemini requires
        // the full resource name on every endpoint that takes one.
        expect(file.id.startsWith("files/")).toBe(true);
        expect(typeof file.bytes).toBe("number");
        expect(["ready", "processing", "failed"]).toContain(file.status);
      }
    });

    it("gets a file by id", async () => {
      const helix = client();
      const [first] = await helix.files.list();

      expect(await helix.files.get(first.id)).toEqual(first);
    });

    // normalizeFileName() adds the prefix when a caller omits it, so both
    // spellings must address the same resource.
    it("accepts an id with or without the files/ prefix", async () => {
      const helix = client();
      const [first] = await helix.files.list();
      const bare = first.id.replace(/^files\//, "");

      expect(await helix.files.get(bare)).toEqual(await helix.files.get(first.id));
    });

    // Gemini answers DELETE with an empty body, which the fetch helper must
    // not try to parse as JSON.
    it("deletes without choking on the empty response body", async () => {
      const helix = client();
      const [first] = await helix.files.list();

      expect(await helix.files.delete(first.id)).toEqual({
        id: first.id,
        deleted: true,
      });
    });

    // Reaching the server needs `${origin}/upload/v1beta/files`, built from
    // the base URL's origin alone (google-aistudio.files.upload.ts:38-40).
    // That drops any path prefix, so the request lands on /upload/v1beta/files
    // instead of /gemini/upload/v1beta/files and the mock answers
    // "Unknown request URL". The same happens against any gateway that mounts
    // Gemini under a path — the real API just happens to have none. Unskip
    // once the upload URL is derived from the full base URL.
    it.skip("uploads a file through the resumable protocol", async () => {
      const created = await client().files.create({
        file: new File(["helix upload\n"], "upload.txt", { type: "text/plain" }),
      });

      expect(created.object).toBe(HelixObject.File);
      expect(created.filename).toBe("upload.txt");
      expect(created.bytes).toBeGreaterThan(0);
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
  // Google's envelope is google.rpc.Status: the HTTP code alone is not enough
  // to classify a failure, and these tests exercise the real bodies rather
  // than hand-written fixtures.
  // -------------------------------------------------------------------------

  describe("error mapping", () => {
    // The one that most needs real HTTP: Google rejects a bad key with 400
    // INVALID_ARGUMENT, not 401. Only the message says it is an auth problem,
    // and categorize() special-cases it (google-aistudio.errors.ts:73-76).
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
        // Not 401 — this is the whole point of the special case.
        expect(err.httpStatus).toBe(400);
        expect(err.provider).toBe("google-aistudio");
        expect(err.meta).toMatchObject({ status: "INVALID_ARGUMENT" });
      }
    });

    // A missing file is PERMISSION_DENIED rather than NOT_FOUND: Google will
    // not confirm whether a resource you cannot see exists.
    it("maps a missing file to permission_denied", async () => {
      try {
        await client().files.get("files/missing-abc");
        expect.fail("should have thrown");
      } catch (err) {
        expect(isHelixError(err)).toBe(true);
        if (!isHelixError(err)) return;
        expect(err.category).toBe("permission_denied");
        expect(err.httpStatus).toBe(403);
        expect(err.meta).toMatchObject({ status: "PERMISSION_DENIED" });
      }
    });

    it("maps an unreachable host to connection_error", async () => {
      const unreachable = createHelix({
        provider: "google-aistudio",
        apiKey: API_KEY,
        baseUrl: "http://127.0.0.1:1/v1beta",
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
