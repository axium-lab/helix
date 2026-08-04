import { describe, it, expect, vi, afterEach } from "vitest";
import { createHelix } from "../../src/index.js";
import { isHelixError } from "../../src/core/errors/helix-error.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

const BASE_CONFIG = {
  provider: "azure" as const,
  apiKey: "test-api-key",
  baseUrl: "https://my.openai.azure.com",
  apiVersion: "2024-10-01-preview",
};

// El adapter lee `res.headers.get('x-ms-request-id')` para propagar el request
// id de Azure, así que todo doble de Response DEBE traer `headers`. Sin ellos
// el acceso lanza un TypeError que wrapError convierte en un HelixError de
// categoría 'unknown', enmascarando el error real que el test buscaba.
function mockResponse(init: {
  ok: boolean;
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}) {
  return Promise.resolve({
    ok: init.ok,
    status: init.status,
    headers: new Headers(init.headers),
    json: () => Promise.resolve(init.body),
  });
}

function makeOkResponse(data: unknown[], headers?: Record<string, string>) {
  return mockResponse({ ok: true, status: 200, body: { data }, headers });
}

// ---------------------------------------------------------------------------
// Happy path
// ---------------------------------------------------------------------------

describe("azure models.list — happy path", () => {
  it("returns sorted ModelInfo[] from two unordered deployments", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() =>
      makeOkResponse([
        { id: "gpt-4o", model: "gpt-4o" },
        { id: "ada-embeddings", model: "text-embedding-ada-002" },
      ])
    ));

    const helix = createHelix(BASE_CONFIG);
    const result = await helix.models.list();

    expect(Array.isArray(result)).toBe(true);
    expect(result).toHaveLength(2);

    // Should be sorted ascending by id
    expect(result[0].id).toBe("ada-embeddings");
    expect(result[1].id).toBe("gpt-4o");

    // Each item must have the required ModelInfo shape
    for (const item of result) {
      expect(typeof item.id).toBe("string");
      expect(item.object).toBe("model");
      expect(item.created).toBe(0);
      expect(item.owned_by).toBe("azure");
    }
  });

  it("returns [] for 200 with empty data array", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() => makeOkResponse([])));

    const helix = createHelix(BASE_CONFIG);
    const result = await helix.models.list();

    expect(Array.isArray(result)).toBe(true);
    expect(result).toHaveLength(0);
  });

  it("URL is correctly constructed with trailing-slash normalization", async () => {
    const capturedUrls: string[] = [];
    vi.stubGlobal("fetch", vi.fn().mockImplementation((url: string) => {
      capturedUrls.push(url);
      return makeOkResponse([]);
    }));

    // Endpoint with trailing slash — must be stripped
    const helix = createHelix({
      ...BASE_CONFIG,
      baseUrl: "https://x.azure.com/",
      apiVersion: "2024-10-01-preview",
    });
    await helix.models.list();

    expect(capturedUrls).toHaveLength(1);
    expect(capturedUrls[0]).toBe(
      "https://x.azure.com/openai/deployments?api-version=2023-03-15-preview"
    );
  });

  it("request uses api-key header and no Authorization header", async () => {
    const capturedInits: RequestInit[] = [];
    vi.stubGlobal("fetch", vi.fn().mockImplementation((_url: string, init: RequestInit) => {
      capturedInits.push(init);
      return makeOkResponse([]);
    }));

    const helix = createHelix({ ...BASE_CONFIG, apiKey: "secret-key-xyz" });
    await helix.models.list();

    expect(capturedInits).toHaveLength(1);
    const headers = capturedInits[0].headers as Record<string, string>;
    expect(headers["api-key"]).toBe("secret-key-xyz");
    expect(headers["Authorization"]).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Error branches (Phase 3)
// ---------------------------------------------------------------------------

function makeErrorResponse(status: number, headers?: Record<string, string>) {
  return mockResponse({
    ok: false,
    status,
    body: { error: { code: status } },
    headers,
  });
}

describe("azure models.list — error branches", () => {
  it("HTTP 401 → HelixError category=auth_error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() => makeErrorResponse(401)));

    const helix = createHelix(BASE_CONFIG);
    try {
      await helix.models.list();
      expect.fail("Should have thrown");
    } catch (err) {
      expect(isHelixError(err)).toBe(true);
      if (isHelixError(err)) {
        expect(err.category).toBe("auth_error");
        expect(err.httpStatus).toBe(401);
        expect(err.provider).toBe("azure");
        expect(err.meta?.operation).toBe("models.list");
        expect(err.message).toBe("helix-lib: Azure models.list — invalid api-key (HTTP 401)");
      }
    }
  });

  // El request id de Azure es lo que hace depurable un fallo en soporte, y es
  // la única razón por la que el adapter toca `res.headers`.
  it("propagates x-ms-request-id into HelixError.requestId", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() =>
      makeErrorResponse(500, { "x-ms-request-id": "ms-req-123" })
    ));

    const helix = createHelix(BASE_CONFIG);
    await expect(helix.models.list()).rejects.toMatchObject({
      requestId: "ms-req-123",
    });
  });

  it("falls back to apim-request-id when x-ms-request-id is absent", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() =>
      makeErrorResponse(500, { "apim-request-id": "apim-req-456" })
    ));

    const helix = createHelix(BASE_CONFIG);
    await expect(helix.models.list()).rejects.toMatchObject({
      requestId: "apim-req-456",
    });
  });

  it("leaves requestId undefined when neither header is present", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() => makeErrorResponse(500)));

    const helix = createHelix(BASE_CONFIG);
    try {
      await helix.models.list();
      expect.fail("Should have thrown");
    } catch (err) {
      expect(isHelixError(err)).toBe(true);
      if (isHelixError(err)) expect(err.requestId).toBeUndefined();
    }
  });

  it("HTTP 404 → HelixError category=not_found, message references the hardcoded listing apiVersion", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() => makeErrorResponse(404)));

    const helixSdk = createHelix({ ...BASE_CONFIG, apiVersion: "2024-10-01-preview" });
    try {
      await helixSdk.models.list();
      expect.fail("Should have thrown");
    } catch (err) {
      expect(isHelixError(err)).toBe(true);
      if (isHelixError(err)) {
        expect(err.category).toBe("not_found");
        expect(err.httpStatus).toBe(404);
        expect(err.meta?.operation).toBe("models.list");
        expect(err.message).toContain("2023-03-15-preview");
        expect(err.message).toContain("HTTP 404");
      }
    }
  });

  it("HTTP 500 → HelixError category=server_error with httpStatus 500", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() => makeErrorResponse(500)));

    const helix = createHelix(BASE_CONFIG);
    try {
      await helix.models.list();
      expect.fail("Should have thrown");
    } catch (err) {
      expect(isHelixError(err)).toBe(true);
      if (isHelixError(err)) {
        expect(err.category).toBe("server_error");
        expect(err.httpStatus).toBe(500);
        expect(err.message).toContain("500");
      }
    }
  });

  it("HTTP 429 → HelixError category=rate_limit with httpStatus 429", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() => makeErrorResponse(429)));

    const helix = createHelix(BASE_CONFIG);
    try {
      await helix.models.list();
      expect.fail("Should have thrown");
    } catch (err) {
      expect(isHelixError(err)).toBe(true);
      if (isHelixError(err)) {
        expect(err.category).toBe("rate_limit");
        expect(err.httpStatus).toBe(429);
        expect(err.message).toContain("429");
      }
    }
  });

  it("fetch rejection → HelixError category=connection_error with original cause", async () => {
    const originalError = new TypeError("fetch failed");
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() => Promise.reject(originalError)));

    const helix = createHelix(BASE_CONFIG);
    try {
      await helix.models.list();
      expect.fail("Should have thrown");
    } catch (err) {
      expect(isHelixError(err)).toBe(true);
      if (isHelixError(err)) {
        expect(err.category).toBe("connection_error");
        expect(err.cause).toBe(originalError);
        expect(err.message).toBe("helix-lib: Azure models.list — network error (see cause)");
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Completeness: no-filter + undefined data.data (Phase 6)
// ---------------------------------------------------------------------------

describe("azure models.list — completeness (REQ-AZ-LM-2 + REQ-AZ-LM-7)", () => {
  it("undefined data.data → resolves [] without throwing (REQ-AZ-LM-2)", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() =>
      mockResponse({ ok: true, status: 200, body: {} }) // no data property at all
    ));

    const helix = createHelix(BASE_CONFIG);
    const result = await helix.models.list();
    expect(Array.isArray(result)).toBe(true);
    expect(result).toHaveLength(0);
  });

  it("no filter applied — text-embedding-ada-002, whisper-1, gpt-4o all returned (REQ-AZ-LM-7)", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() =>
      makeOkResponse([
        { id: "text-embedding-ada-002" },
        { id: "whisper-1" },
        { id: "gpt-4o" },
      ])
    ));

    const helix = createHelix(BASE_CONFIG);
    const result = await helix.models.list();

    const ids = result.map((m) => m.id);
    expect(ids).toContain("text-embedding-ada-002");
    expect(ids).toContain("whisper-1");
    expect(ids).toContain("gpt-4o");
    expect(result).toHaveLength(3);
  });
});
