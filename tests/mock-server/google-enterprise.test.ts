import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { createServer, type Server } from "node:http";
import { generateKeyPairSync } from "node:crypto";
import { createHelix, isHelixError, HelixObject } from "../../src/index.js";
import type { Helix } from "../../src/index.js";

/**
 * Integration suite against llm-mock's Gemini Enterprise surface
 * (https://github.com/axium-lab/llm-mock) — the platform formerly called
 * Vertex AI. Credential-free like its siblings, but it needs more scaffolding
 * than any of them, so read this before touching it.
 *
 * TWO OBSTACLES, TWO WORKAROUNDS.
 *
 * 1. Where the requests go. HelixConfig has no baseUrl for this provider, so
 *    the SDK would always address {location}-aiplatform.googleapis.com. We
 *    redirect it with GOOGLE_VERTEX_BASE_URL, which @google/genai reads on
 *    construction — no production code changes, and nothing to keep in sync.
 *
 * 2. How they authenticate. The adapter hands the SDK a Service Account, and
 *    google-auth-library would normally sign a JWT and exchange it at
 *    oauth2.googleapis.com — a real host that rejects a synthetic account.
 *    Declaring a non-Google `universe_domain` switches it to self-signed JWTs,
 *    which never leave the process. The mock will not accept one of those, so
 *    a local proxy swaps the Authorization header for a mock key and forwards
 *    upstream.
 *
 * WHAT THAT MEANS FOR COVERAGE. Everything between the adapter and the wire is
 * real: regional path construction, request body, response parsing, error
 * mapping. The credential itself is not — the proxy rewrites it, so these
 * tests cannot vouch for how the Service Account is turned into a header.
 * That part needs a real GCP project; see tests/integration.
 *
 * files.* is absent on purpose. This provider stores files in GCS through
 * @google-cloud/storage, not in the platform — the API has no Files endpoint
 * at all, and @google/genai rejects uploads client-side. Covering it would
 * need a GCS emulator. Only the missing-bucket guard is tested here.
 */

const MOCK_ROOT = process.env.HELIX_MOCK_BASE_URL?.replace(/\/$/, "");
const API_KEY = process.env.HELIX_MOCK_API_KEY;
const INVALID_KEY = process.env.HELIX_MOCK_INVALID_API_KEY;
const SKIP = process.env.HELIX_MOCK_SKIP === "1";

const MODEL = "gemini-3.6-flash";
const PROJECT = "mock-project";
const LOCATION = "europe-west1";

interface Proxy {
  server: Server;
  url: string;
  seen: string[];
}

// Forwards to the mock's /gemini-enterprise prefix under a fixed key. Two of
// these stand in for "valid credential" and "rejected credential", since the
// SDK reads its endpoint once, at construction.
async function startProxy(forwardKey: string | undefined): Promise<Proxy> {
  const seen: string[] = [];
  const server = createServer(async (req, res) => {
    seen.push(`${req.method} ${req.url}`);

    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);

    let upstream: Response;
    try {
      upstream = await fetch(`${MOCK_ROOT}/gemini-enterprise${req.url}`, {
        method: req.method,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${forwardKey}`,
        },
        body: chunks.length ? Buffer.concat(chunks) : undefined,
      });
    } catch (err) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: String(err) } }));
      return;
    }

    res.writeHead(upstream.status, { "content-type": "application/json" });
    res.end(Buffer.from(await upstream.arrayBuffer()));
  });

  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const { port } = server.address() as { port: number };
  return { server, url: `http://127.0.0.1:${port}`, seen };
}

describe.skipIf(SKIP)("mock-server: google-enterprise", () => {
  let valid: Proxy;
  let rejected: Proxy;
  let privateKey: string;
  // Normally unset — nothing in the repo defines it; the tests below are what
  // put it in the environment. Captured anyway so a value coming from the
  // shell or .env.test.local survives the run.
  const previousBaseUrl = process.env.GOOGLE_VERTEX_BASE_URL;

  // The SDK resolves GOOGLE_VERTEX_BASE_URL when the client is built, so the
  // variable has to point at the right proxy before createHelix runs.
  function helix(proxy: Proxy = valid): Helix {
    process.env.GOOGLE_VERTEX_BASE_URL = proxy.url;
    return createHelix({
      provider: "google-enterprise",
      projectId: PROJECT,
      location: LOCATION,
      credentials: {
        type: "service_account",
        project_id: PROJECT,
        client_email: `mock@${PROJECT}.iam.gserviceaccount.com`,
        private_key: privateKey,
        // Anything but googleapis.com: this is what keeps google-auth-library
        // from calling out to Google's token endpoint.
        universe_domain: "mock.internal",
      },
    });
  }

  function userText(text: string) {
    return [
      {
        role: "user" as const,
        content: [{ type: "input_text" as const, text }],
      },
    ];
  }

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

    // One key for the whole file: generating RSA pairs is the slowest thing
    // here by an order of magnitude.
    privateKey = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    }).privateKey;

    valid = await startProxy(API_KEY);
    rejected = await startProxy(INVALID_KEY);
  }, 20_000);

  afterAll(async () => {
    // Assigning undefined would store the string "undefined" and poison any
    // later client built in this worker, so an absent value has to be deleted.
    if (previousBaseUrl === undefined) {
      delete process.env.GOOGLE_VERTEX_BASE_URL;
    } else {
      process.env.GOOGLE_VERTEX_BASE_URL = previousBaseUrl;
    }
    await Promise.all(
      [valid, rejected].map(
        (p) => p && new Promise((resolve) => p.server.close(resolve)),
      ),
    );
  });

  beforeEach(() => {
    valid.seen.length = 0;
    rejected.seen.length = 0;
  });

  // -------------------------------------------------------------------------
  // responses.create
  // -------------------------------------------------------------------------

  describe("responses.create", () => {
    it("returns a HelixResponse shaped like the other providers'", async () => {
      const res = await helix().responses.create({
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

    // What actually separates this provider from AI Studio: project and
    // location go in the path, and getting that wrong is the classic Vertex
    // misconfiguration. Asserting on the URL the proxy saw is the only way to
    // pin it — the response body looks identical either way.
    it("addresses the model through the regional path", async () => {
      await helix().responses.create({ model: MODEL, input: userText("ping") });

      expect(valid.seen).toEqual([
        `POST /v1beta1/projects/${PROJECT}/locations/${LOCATION}` +
          `/publishers/google/models/${MODEL}:generateContent`,
      ]);
    });

    it("echoes the prompt back, proving the request serialized correctly", async () => {
      const res = await helix().responses.create({
        model: MODEL,
        input: userText("helix round-trip"),
      });

      expect(res.output_text).toBe("Echo: helix round-trip");
    });

    it("maps candidates into Helix message items", async () => {
      const res = await helix().responses.create({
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
      const res = await helix().responses.create({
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
      const res = await helix().responses.create({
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
    // provider key, so callers never have to drop down to the SDK.
    it("exposes the raw provider payload under metadata['google-enterprise']", async () => {
      const res = await helix().responses.create({
        model: MODEL,
        input: userText("raw"),
      });

      const raw = res.metadata["google-enterprise"] as Record<string, unknown>;
      expect(raw).toBeDefined();
      expect(raw.candidates).toBeDefined();
    });
  });

  // -------------------------------------------------------------------------
  // models.list
  // -------------------------------------------------------------------------

  describe("models.list", () => {
    it("returns ModelInfo[]", async () => {
      const models = await helix().models.list();

      expect(models.length).toBeGreaterThan(0);
      for (const model of models) {
        expect(model.object).toBe(HelixObject.Model);
        expect(typeof model.id).toBe("string");
        expect(model.owned_by).toBe("google-enterprise");
        expect(model.created).toBe(0);
      }
      expect(models.map((m) => m.id)).toContain(MODEL);
    });

    // Models are published rather than owned, so unlike generateContent the
    // listing is not scoped to a project.
    it("lists the publisher catalog outside the regional path", async () => {
      await helix().models.list();

      expect(valid.seen).toEqual(["GET /v1beta1/publishers/google/models"]);
    });

    it("strips the publisher prefix from the id", async () => {
      const models = await helix().models.list();

      for (const model of models) {
        expect(model.id.startsWith("publishers/")).toBe(false);
      }
    });
  });

  // -------------------------------------------------------------------------
  // test.connection
  // -------------------------------------------------------------------------

  describe("test.connection", () => {
    it("resolves true with a valid credential", async () => {
      await expect(helix().test.connection()).resolves.toBe(true);
    });

    it("resolves false with a rejected credential, never rejecting", async () => {
      await expect(helix(rejected).test.connection()).resolves.toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // files
  // -------------------------------------------------------------------------

  describe("files", () => {
    // The platform has no Files API: files live in a GCS bucket the caller
    // owns. Without bucketUri there is nowhere to put them, and the adapter
    // has to say so before any request goes out.
    it("refuses to operate without a bucketUri", async () => {
      try {
        await helix().files.list();
        expect.fail("should have thrown");
      } catch (err) {
        expect(isHelixError(err)).toBe(true);
        if (!isHelixError(err)) return;
        expect(err.category).toBe("invalid_request");
        expect(err.provider).toBe("google-enterprise");
        expect(err.message).toMatch(/bucketUri/);
      }

      // Nothing was attempted over the wire.
      expect(valid.seen).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------
  // error mapping
  // -------------------------------------------------------------------------

  describe("error mapping", () => {
    // Unlike AI Studio, which reports a bad key as 400 INVALID_ARGUMENT, the
    // OAuth transport answers 401 UNAUTHENTICATED.
    it.each([
      ["models.list", (h: Helix) => h.models.list()],
      [
        "responses.create",
        (h: Helix) =>
          h.responses.create({ model: MODEL, input: userText("x") }),
      ],
    ])("%s maps a rejected credential to auth_error", async (_name, call) => {
      try {
        await call(helix(rejected));
        expect.fail("should have thrown");
      } catch (err) {
        expect(isHelixError(err)).toBe(true);
        if (!isHelixError(err)) return;
        expect(err.category).toBe("auth_error");
        expect(err.httpStatus).toBe(401);
        expect(err.provider).toBe("google-enterprise");
        expect(err.meta).toMatchObject({ status: "UNAUTHENTICATED" });
      }
    });

    // No 4xx-from-the-server test here. The mock only rejects a request whose
    // `contents` are missing, and @google/genai refuses that one client-side
    // ("contents are required") before it reaches the wire — so there is no
    // way to make the server answer 400 through the public Helix API. Worth
    // knowing: that client-side rejection currently surfaces as
    // connection_error / 502, because mapGoogleEnterpriseError treats every
    // non-ApiError as a network failure (google-enterprise.errors.ts:41-50).

    it("maps an unreachable host to connection_error", async () => {
      process.env.GOOGLE_VERTEX_BASE_URL = "http://127.0.0.1:1";
      const unreachable = createHelix({
        provider: "google-enterprise",
        projectId: PROJECT,
        location: LOCATION,
        credentials: {
          type: "service_account",
          project_id: PROJECT,
          client_email: `mock@${PROJECT}.iam.gserviceaccount.com`,
          private_key: privateKey,
          universe_domain: "mock.internal",
        },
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
