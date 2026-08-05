import { describe, it, expect } from 'vitest';
import { openaiDialect } from '../../../../src/dialects/index.js';
import { expectOperation, isHelixError } from '../../../../src/core/index.js';
import type {
  DecodedRequest,
  MultipartBody,
} from '../../../../src/core/index.js';

/**
 * OpenAI files.
 *
 * The wire shape here was captured from a live upload:
 *
 * ```json
 * { "id": "file-…", "object": "file", "bytes": 5, "created_at": 1704558422,
 *   "filename": "h.txt", "purpose": "user_data", "status": "processed" }
 * ```
 */

const FILE = {
  id: 'file-abc123',
  object: 'file',
  bytes: 11,
  created_at: 1704558422,
  filename: 'note.txt',
  purpose: 'user_data',
  status: 'processed',
};

const uploadOp = (params: {
  file: Uint8Array | string;
  filename: string;
  mime_type?: string;
  purpose?: 'user_data' | 'assistants';
  expires_after?: { seconds: number };
}): DecodedRequest => ({
  operation: 'files.create',
  file: params,
  source: { dialect: 'openai', surface: 'openai.files' },
});

const listOp: DecodedRequest = openaiDialect.decodeRequest({
  method: 'GET',
  path: '/v1/files',
});

describe('openai files — upload', () => {
  it('builds a multipart body as plain data', () => {
    // Not a FormData: the transport makes the real one at the last moment, which
    // is what keeps this assertable.
    const { wire } = openaiDialect.encodeRequest(
      uploadOp({
        file: new TextEncoder().encode('hello world'),
        filename: 'note.txt',
        mime_type: 'text/plain',
      }),
    );

    expect(wire.method).toBe('POST');
    expect(wire.path).toBe('/v1/files');

    const body = wire.body as MultipartBody;
    expect(body.kind).toBe('multipart');
    expect(body.parts.map((p) => p.name)).toEqual(['purpose', 'file']);
    expect(body.parts[1]).toMatchObject({
      filename: 'note.txt',
      contentType: 'text/plain',
    });
  });

  it('sets no content-type, leaving the boundary to the transport', () => {
    // A multipart content type without its boundary is unusable, and `fetch`
    // generates the boundary when it sets the header itself.
    const { wire } = openaiDialect.encodeRequest(
      uploadOp({ file: 'x', filename: 'a.txt' }),
    );
    expect(wire.headers?.['content-type']).toBeUndefined();
  });

  it('defaults purpose to user_data', () => {
    // Required by OpenAI, and the value that works for file inputs to a model.
    const { wire } = openaiDialect.encodeRequest(
      uploadOp({ file: 'x', filename: 'a.txt' }),
    );
    const body = wire.body as MultipartBody;
    expect(body.parts[0]).toEqual({ name: 'purpose', value: 'user_data' });
  });

  it('expresses expires_after with bracket notation', () => {
    // How OpenAI encodes nested fields in multipart. `created_at` is the only
    // anchor it accepts, so it is not exposed on FilesCreateParams.
    const { wire } = openaiDialect.encodeRequest(
      uploadOp({
        file: 'x',
        filename: 'a.txt',
        expires_after: { seconds: 3600 },
      }),
    );
    const names = (wire.body as MultipartBody).parts.map((p) => p.name);
    expect(names).toContain('expires_after[anchor]');
    expect(names).toContain('expires_after[seconds]');
  });

  it('round-trips an upload through decode → encode', () => {
    const original = uploadOp({
      file: new TextEncoder().encode('hello world'),
      filename: 'note.txt',
      mime_type: 'text/plain',
      purpose: 'assistants',
      expires_after: { seconds: 7200 },
    });

    const { wire } = openaiDialect.encodeRequest(original);
    const decoded = openaiDialect.decodeRequest({
      method: 'POST',
      path: '/v1/files',
      body: wire.body,
    });

    expect(decoded.operation).toBe('files.create');
    if (decoded.operation !== 'files.create') return;
    expect(decoded.file.filename).toBe('note.txt');
    expect(decoded.file.mime_type).toBe('text/plain');
    expect(decoded.file.purpose).toBe('assistants');
    expect(decoded.file.expires_after).toEqual({ seconds: 7200 });
  });

  it('rejects a multipart body with no file part', () => {
    expect(() =>
      openaiDialect.decodeRequest({
        method: 'POST',
        path: '/v1/files',
        body: { kind: 'multipart', parts: [] },
      }),
    ).toThrow(/Missing required multipart field/);
  });
});

describe('openai files — responses', () => {
  const getOp = openaiDialect.decodeRequest({
    method: 'GET',
    path: '/v1/files/file-abc123',
  });

  it('normalises a file record', () => {
    const file = expectOperation(
      openaiDialect.decodeResponse({ status: 200, body: FILE }, getOp),
      'files.get',
    ).file;

    expect(file).toMatchObject({
      id: 'file-abc123',
      object: 'file',
      bytes: 11,
      filename: 'note.txt',
      created_at: 1704558422,
      purpose: 'user_data',
    });
    // `processed` and `uploaded` both mean usable.
    expect(file.status).toBe('ready');
    expect(file.metadata?.raw).toEqual(FILE);
  });

  it('maps the three status values', () => {
    const status = (raw: string) =>
      expectOperation(
        openaiDialect.decodeResponse(
          { status: 200, body: { ...FILE, status: raw } },
          getOp,
        ),
        'files.get',
      ).file.status;

    expect(status('uploaded')).toBe('ready');
    expect(status('processed')).toBe('ready');
    expect(status('error')).toBe('failed');
    // Anything unknown is treated as still settling rather than as usable.
    expect(status('something-new')).toBe('processing');
  });

  it('decodes a listing', () => {
    const files = expectOperation(
      openaiDialect.decodeResponse(
        { status: 200, body: { object: 'list', data: [FILE, FILE] } },
        listOp,
      ),
      'files.list',
    ).files;

    expect(files).toHaveLength(2);
    expect(files[0]?.id).toBe('file-abc123');
  });

  it('decodes a delete', () => {
    const deleteOp = openaiDialect.decodeRequest({
      method: 'DELETE',
      path: '/v1/files/file-abc123',
    });
    const deleted = expectOperation(
      openaiDialect.decodeResponse(
        { status: 200, body: { id: 'file-abc123', object: 'file', deleted: true } },
        deleteOp,
      ),
      'files.delete',
    ).deleted;

    expect(deleted).toEqual({ id: 'file-abc123', deleted: true });
  });

  it('throws on an error status like every other operation', () => {
    try {
      openaiDialect.decodeResponse(
        { status: 404, body: { error: { message: 'No such File object' } } },
        getOp,
      );
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(isHelixError(err)).toBe(true);
      if (isHelixError(err)) expect(err.category).toBe('not_found');
    }
  });
});

describe('openai files — encoding responses back out', () => {
  const getOp = openaiDialect.decodeRequest({
    method: 'GET',
    path: '/v1/files/file-abc123',
  });

  it('round-trips a file record', () => {
    const decoded = openaiDialect.decodeResponse({ status: 200, body: FILE }, getOp);
    const body = openaiDialect.encodeResponse(decoded, getOp).body as Record<
      string,
      unknown
    >;

    expect(body).toMatchObject(FILE);
  });

  it('supplies defaults for a file that came from another provider', () => {
    // Gemini reports no epoch timestamp and no purpose. `created_at: 0` reads as
    // 1970 — visibly wrong rather than plausibly wrong.
    const body = openaiDialect.encodeResponse(
      {
        operation: 'files.get',
        file: {
          id: 'files/xyz',
          object: 'file',
          bytes: 20480,
          filename: 'report.pdf',
          created_at: null,
          status: 'ready',
        },
      },
      getOp,
    ).body as Record<string, unknown>;

    expect(body.created_at).toBe(0);
    expect(body.purpose).toBe('user_data');
    expect(body.status).toBe('processed');
    // The id passes through untouched: it is opaque and must not be reshaped.
    expect(body.id).toBe('files/xyz');
  });
});
