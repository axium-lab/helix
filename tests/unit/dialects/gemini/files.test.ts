import { describe, it, expect, vi } from 'vitest';
import { geminiDialect, openaiDialect } from '../../../../src/dialects/index.js';
import { GeminiTransport } from '../../../../src/transports/index.js';
import { expectOperation } from '../../../../src/core/index.js';
import type {
  DecodedRequest,
  MultipartBody,
} from '../../../../src/core/index.js';

/**
 * Gemini files.
 *
 * Wire shape, captured live — almost nothing lines up with OpenAI:
 *
 * ```json
 * { "name": "files/…", "displayName": "quarterly-report.pdf",
 *   "mimeType": "application/pdf", "sizeBytes": "20480",
 *   "createTime": "2023-12-15T07:15:24.000Z",
 *   "expirationTime": "2023-12-17T07:15:24.000Z" }
 * ```
 */

const FILE = {
  name: 'files/abc123',
  displayName: 'report.pdf',
  mimeType: 'application/pdf',
  sizeBytes: '20480',
  createTime: '2023-12-15T07:15:24.000Z',
  updateTime: '2023-12-15T07:15:24.000Z',
  expirationTime: '2023-12-17T07:15:24.000Z',
  sha256Hash: 'cM8ojAlobdrT3BSAZQBAK3TNkyVr8SOuq81qifW4i4s=',
  uri: 'https://generativelanguage.googleapis.com/v1beta/files/abc123',
};

const getOp = geminiDialect.decodeRequest({
  method: 'GET',
  path: '/v1beta/files/abc123',
});

type Init = { method: string; headers: Record<string, string>; body?: unknown };
type FetchArgs = [url: string, init?: Init];

describe('gemini files — the three real conversions', () => {
  const file = expectOperation(
    geminiDialect.decodeResponse({ status: 200, body: FILE }, getOp),
    'files.get',
  ).file;

  it('parses sizeBytes, which is a string on the wire', () => {
    expect(FILE.sizeBytes).toBeTypeOf('string');
    expect(file.bytes).toBe(20480);
  });

  it('converts ISO timestamps into Unix seconds', () => {
    // OpenAI sends epochs; Gemini sends ISO 8601. The IR uses epochs.
    expect(file.created_at).toBe(Math.floor(Date.parse(FILE.createTime) / 1000));
    expect(file.expires_at).toBe(
      Math.floor(Date.parse(FILE.expirationTime) / 1000),
    );
  });

  it('shows the fixed 48-hour retention', () => {
    // Not a policy we set — the API imposes it, and expires_after cannot change it.
    const hours = ((file.expires_at ?? 0) - (file.created_at ?? 0)) / 3600;
    expect(hours).toBe(48);
  });

  it('keeps the prefixed id and the mime type', () => {
    expect(file.id).toBe('files/abc123');
    expect(file.filename).toBe('report.pdf');
    // Reported here and not by OpenAI, which is why the field is optional.
    expect(file.mime_type).toBe('application/pdf');
  });

  it('keeps everything unmapped in the raw payload', () => {
    const raw = file.metadata?.raw as Record<string, unknown>;
    expect(raw.sha256Hash).toBe(FILE.sha256Hash);
    expect(raw.uri).toBeTruthy();
  });
});

describe('gemini files — state', () => {
  const statusOf = (state?: string) =>
    expectOperation(
      geminiDialect.decodeResponse(
        { status: 200, body: state === undefined ? FILE : { ...FILE, state } },
        getOp,
      ),
      'files.get',
    ).file.status;

  it('maps the asynchronous processing states', () => {
    // Meaningful here in a way it is not on OpenAI: Gemini processes uploads
    // asynchronously and a file is unusable until it settles.
    expect(statusOf('PROCESSING')).toBe('processing');
    expect(statusOf('ACTIVE')).toBe('ready');
    expect(statusOf('FAILED')).toBe('failed');
  });

  it('treats an absent state as ready', () => {
    // The field is omitted once processing has finished, and every captured
    // payload lacks it.
    expect(statusOf()).toBe('ready');
  });
});

describe('gemini files — envelopes differ per operation', () => {
  it('unwraps the upload response, which nests under `file`', () => {
    const createOp = geminiDialect.decodeRequest({
      method: 'POST',
      path: '/upload/v1beta/files',
      body: { kind: 'multipart', parts: [{ name: 'file', value: 'x', filename: 'a' }] },
    });

    const file = expectOperation(
      geminiDialect.decodeResponse({ status: 200, body: { file: FILE } }, createOp),
      'files.create',
    ).file;
    expect(file.id).toBe('files/abc123');
  });

  it('reads a listing from `files`, not `data`', () => {
    const listOp = geminiDialect.decodeRequest({
      method: 'GET',
      path: '/v1beta/files',
    });
    const files = expectOperation(
      geminiDialect.decodeResponse(
        { status: 200, body: { files: [FILE, FILE] } },
        listOp,
      ),
      'files.list',
    ).files;
    expect(files).toHaveLength(2);
  });

  it('takes the deleted id from the request, since the body is empty', () => {
    // Gemini confirms a delete with `{}` — no id, no confirmation. The request is
    // the only place the id exists.
    const deleteOp = geminiDialect.decodeRequest({
      method: 'DELETE',
      path: '/v1beta/files/abc123',
    });
    const deleted = expectOperation(
      geminiDialect.decodeResponse({ status: 200, body: {} }, deleteOp),
      'files.delete',
    ).deleted;

    expect(deleted).toEqual({ id: 'files/abc123', deleted: true });
  });
});

describe('gemini files — encoding', () => {
  it('warns about the parameters Gemini ignores', () => {
    const { warnings } = geminiDialect.encodeRequest({
      operation: 'files.create',
      file: {
        file: 'x',
        filename: 'a.txt',
        purpose: 'user_data',
        expires_after: { seconds: 3600 },
      },
      source: { dialect: 'gemini', surface: 'gemini.files' },
    } as DecodedRequest);

    expect(warnings.map((w) => w.param).sort()).toEqual([
      'expires_after',
      'purpose',
    ]);
    expect(warnings.some((w) => w.message.includes('48-hour'))).toBe(true);
  });

  it('targets the upload path outside the versioned surface', () => {
    const { wire } = geminiDialect.encodeRequest({
      operation: 'files.create',
      file: { file: 'x', filename: 'a.txt' },
      source: { dialect: 'gemini', surface: 'gemini.files' },
    } as DecodedRequest);

    expect(wire.path).toBe('/upload/v1beta/files');
    expect((wire.body as MultipartBody).parts).toHaveLength(1);
  });

  it('re-emits Gemini shapes from a file that came from OpenAI', () => {
    const fromOpenAI = expectOperation(
      openaiDialect.decodeResponse(
        {
          status: 200,
          body: {
            id: 'file-abc',
            object: 'file',
            bytes: 11,
            created_at: 1704558422,
            filename: 'note.txt',
            purpose: 'user_data',
            status: 'processed',
          },
        },
        openaiDialect.decodeRequest({ method: 'GET', path: '/v1/files/file-abc' }),
      ),
      'files.get',
    ).file;

    const body = geminiDialect.encodeResponse(
      { operation: 'files.get', file: fromOpenAI },
      getOp,
    ).body as Record<string, unknown>;

    // The prefix is added for an id that has none...
    expect(body.name).toBe('files/file-abc');
    // ...sizeBytes goes back to a string, and the timestamp back to ISO.
    expect(body.sizeBytes).toBe('11');
    expect(body.createTime).toBe('2024-01-06T16:27:02.000Z');
    // Nothing invented: OpenAI reports no mime type, so none is emitted.
    expect(body.mimeType).toBeUndefined();
  });
});

describe('gemini transport — the resumable upload', () => {
  const uploadWire = geminiDialect.encodeRequest({
    operation: 'files.create',
    file: {
      file: new TextEncoder().encode('hello world'),
      filename: 'note.txt',
      mime_type: 'text/plain',
    },
    source: { dialect: 'gemini', surface: 'gemini.files' },
  } as DecodedRequest).wire;

  const twoStepFetch = () =>
    vi.fn(async (url: string, _init?: Init) => {
      if (!url.includes('upload_id')) {
        // Step 1: start. The URL comes back in a header, not the body.
        return new Response('', {
          status: 200,
          headers: {
            'x-goog-upload-url': 'https://host/upload/v1beta/files?upload_id=xyz',
            'x-goog-upload-status': 'active',
          },
        });
      }
      // Step 2: the bytes.
      return new Response(JSON.stringify({ file: FILE }), { status: 200 });
    });

  it('performs both requests for one logical operation', async () => {
    // `encodeRequest` returns one WireRequest, so neither layer could do this
    // alone — which is why the transport owns the protocol.
    const fetchImpl = twoStepFetch();
    const res = await new GeminiTransport({
      apiKey: 'k',
      baseUrl: 'https://host',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).send(uploadWire);

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(res.status).toBe(200);

    const start = fetchImpl.mock.calls[0]?.[1];
    expect(start?.headers['x-goog-upload-command']).toBe('start');
    expect(start?.headers['x-goog-upload-header-content-length']).toBe('11');
    expect(start?.headers['x-goog-upload-header-content-type']).toBe('text/plain');

    const upload = fetchImpl.mock.calls[1]?.[1];
    expect(upload?.headers['x-goog-upload-command']).toBe('upload, finalize');
    expect(upload?.headers['x-goog-upload-offset']).toBe('0');
    expect(upload?.headers['x-goog-api-key']).toBe('k');
  });

  it('sends displayName in camelCase', () => {
    // The bug this pins: Google's own curl examples show `display_name`, the
    // endpoint accepts it without complaint, and then silently names the file
    // `upload`. Only camelCase preserves the name.
    const fetchImpl = twoStepFetch();
    return new GeminiTransport({
      apiKey: 'k',
      baseUrl: 'https://host',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
      .send(uploadWire)
      .then(() => {
        const body = JSON.parse(
          String(fetchImpl.mock.calls[0]?.[1]?.body ?? '{}'),
        ) as { file: Record<string, unknown> };
        expect(body.file.displayName).toBe('note.txt');
        expect(body.file.display_name).toBeUndefined();
      });
  });

  it('never downgrades an https endpoint to http', async () => {
    // A server behind TLS termination can report an http upload URL because it
    // does not know it is fronted — our own mock does. Following it would send the
    // file and the credentials in clear.
    const fetchImpl = vi.fn(async (url: string, _init?: Init) => {
      if (!url.includes('upload_id')) {
        return new Response('', {
          status: 200,
          headers: {
            'x-goog-upload-url': 'http://host/upload/v1beta/files?upload_id=xyz',
          },
        });
      }
      return new Response(JSON.stringify({ file: FILE }), { status: 200 });
    });

    await new GeminiTransport({
      apiKey: 'k',
      baseUrl: 'https://host',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).send(uploadWire);

    expect(fetchImpl.mock.calls[1]?.[0]).toMatch(/^https:\/\//);
  });

  it('surfaces a failed start rather than continuing', async () => {
    const fetchImpl = vi.fn(
      async (..._args: FetchArgs) =>
        new Response(JSON.stringify({ error: { message: 'nope' } }), {
          status: 400,
        }),
    );

    const res = await new GeminiTransport({
      apiKey: 'k',
      baseUrl: 'https://host',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).send(uploadWire);

    expect(res.status).toBe(400);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('throws when the start succeeds but returns no upload URL', async () => {
    const fetchImpl = vi.fn(
      async (..._args: FetchArgs) => new Response('', { status: 200 }),
    );

    await expect(
      new GeminiTransport({
        apiKey: 'k',
        baseUrl: 'https://host',
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }).send(uploadWire),
    ).rejects.toThrow(/no x-goog-upload-url/);
  });

  it('leaves non-upload requests on the single-request path', async () => {
    const fetchImpl = vi.fn(
      async (..._args: FetchArgs) =>
        new Response(JSON.stringify({ files: [] }), { status: 200 }),
    );

    await new GeminiTransport({
      apiKey: 'k',
      baseUrl: 'https://host',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).send({ method: 'GET', path: '/v1beta/files' });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
