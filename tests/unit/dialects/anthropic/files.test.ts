import { describe, it, expect } from 'vitest';
import { anthropicDialect } from '../../../../src/dialects/index.js';
import { expectOperation, isHelixError } from '../../../../src/core/index.js';
import type { DecodedRequest, MultipartBody } from '../../../../src/core/index.js';

/**
 * Anthropic files.
 *
 * The wire shape was captured from llm-mock (with the `files-api-2025-04-14`
 * header, which the mock still requires) and matches the documented one.
 */

const FILE = {
  id: 'file_011CNha8iCJcU1wXNR6q4V8w',
  type: 'file',
  filename: 'document.pdf',
  mime_type: 'application/pdf',
  size_bytes: 1024000,
  created_at: '2025-01-01T00:00:00Z',
  downloadable: false,
  expires_at: null,
};

const uploadOp = (params: {
  file: Uint8Array | string;
  filename: string;
  mime_type?: string;
  purpose?: 'user_data';
  expires_after?: { seconds: number };
}): DecodedRequest => ({
  operation: 'files.create',
  file: params,
  source: { dialect: 'anthropic', surface: 'anthropic.files' },
});

const listOp: DecodedRequest = anthropicDialect.decodeRequest({ method: 'GET', path: '/v1/files' });

describe('anthropic files — upload', () => {
  it('builds a multipart body with only the file part', () => {
    const { wire, warnings } = anthropicDialect.encodeRequest(
      uploadOp({ file: new TextEncoder().encode('hello'), filename: 'h.txt', mime_type: 'text/plain' }),
    );

    expect(wire.method).toBe('POST');
    expect(wire.path).toBe('/v1/files');
    // The version travels; the content type does not — the transport sets it
    // with the boundary.
    expect(wire.headers).toEqual({ 'anthropic-version': '2023-06-01' });
    expect(warnings).toEqual([]);
    expect(wire.body).toEqual({
      kind: 'multipart',
      parts: [
        { name: 'file', value: new TextEncoder().encode('hello'), filename: 'h.txt', contentType: 'text/plain' },
      ],
    } satisfies MultipartBody);
  });

  it('writes expires_after as expires_in_seconds and drops purpose with a warning', () => {
    const { wire, warnings } = anthropicDialect.encodeRequest(
      uploadOp({ file: 'x', filename: 'x.txt', purpose: 'user_data', expires_after: { seconds: 3600 } }),
    );
    const parts = (wire.body as MultipartBody).parts;

    expect(parts.find((p) => p.name === 'expires_in_seconds')?.value).toBe('3600');
    expect(parts.find((p) => p.name === 'purpose')).toBeUndefined();
    expect(warnings).toEqual([expect.objectContaining({ code: 'unsupported_param', param: 'purpose' })]);
  });

  it('decodes an inbound multipart upload', () => {
    const decoded = anthropicDialect.decodeRequest({
      method: 'POST',
      path: '/v1/files',
      body: {
        kind: 'multipart',
        parts: [
          { name: 'file', value: 'bytes', filename: 'a.txt', contentType: 'text/plain' },
          { name: 'expires_in_seconds', value: '7200' },
        ],
      } satisfies MultipartBody,
    });
    expect(decoded).toMatchObject({
      operation: 'files.create',
      file: { file: 'bytes', filename: 'a.txt', mime_type: 'text/plain', expires_after: { seconds: 7200 } },
    });
  });

  it('rejects an upload without a file part', () => {
    try {
      anthropicDialect.decodeRequest({
        method: 'POST',
        path: '/v1/files',
        body: { kind: 'multipart', parts: [] },
      });
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(isHelixError(err) && err.category).toBe('invalid_request');
    }
  });
});

describe('anthropic files — responses', () => {
  it('decodes a file object, always ready, with its MIME type', () => {
    const file = expectOperation(
      anthropicDialect.decodeResponse({ status: 200, body: FILE }, listOp && {
        operation: 'files.get',
        fileId: FILE.id,
        source: { dialect: 'anthropic', surface: 'anthropic.files' },
      }),
      'files.get',
    ).file;

    expect(file).toMatchObject({
      id: FILE.id,
      object: 'file',
      bytes: 1024000,
      filename: 'document.pdf',
      created_at: Date.parse(FILE.created_at) / 1000,
      status: 'ready',
      mime_type: 'application/pdf',
    });
    expect(file.expires_at).toBeUndefined();
    expect(file.purpose).toBeUndefined();
  });

  it('reads both list envelopes, beta and current', () => {
    for (const body of [
      { data: [FILE], next_page: null },
      { data: [FILE], has_more: false, first_id: FILE.id, last_id: FILE.id },
    ]) {
      const files = expectOperation(
        anthropicDialect.decodeResponse({ status: 200, body }, listOp),
        'files.list',
      ).files;
      expect(files.map((f) => f.id)).toEqual([FILE.id]);
    }
  });

  it('decodes a delete acknowledgement', () => {
    const deleted = expectOperation(
      anthropicDialect.decodeResponse(
        { status: 200, body: { id: FILE.id, type: 'file_deleted' } },
        { operation: 'files.delete', fileId: FILE.id, source: { dialect: 'anthropic', surface: 'anthropic.files' } },
      ),
      'files.delete',
    ).deleted;
    expect(deleted).toEqual({ id: FILE.id, deleted: true });
  });

  it('round-trips a file object through the IR', () => {
    const withExpiry = { ...FILE, expires_at: '2025-02-01T00:00:00Z' };
    const getOp: DecodedRequest = {
      operation: 'files.get',
      fileId: FILE.id,
      source: { dialect: 'anthropic', surface: 'anthropic.files' },
    };
    const ir = anthropicDialect.decodeResponse({ status: 200, body: withExpiry }, getOp);
    expect(anthropicDialect.encodeResponse(ir, getOp).body).toEqual({
      ...withExpiry,
      created_at: '2025-01-01T00:00:00.000Z',
      expires_at: '2025-02-01T00:00:00.000Z',
    });
  });

  it('writes an unknown MIME type as octet-stream rather than guessing', () => {
    // A file that came from OpenAI, which reports no MIME type at all.
    const body = anthropicDialect.encodeResponse(
      {
        operation: 'files.list',
        files: [
          { id: 'file-1', object: 'file', bytes: 3, filename: 'a.bin', created_at: null, status: 'ready' },
        ],
      },
      listOp,
    ).body as Record<string, any>;

    expect(body.next_page).toBeNull();
    expect(body.data[0]).toEqual({
      id: 'file-1',
      type: 'file',
      filename: 'a.bin',
      mime_type: 'application/octet-stream',
      size_bytes: 3,
      created_at: '1970-01-01T00:00:00.000Z',
      downloadable: false,
      expires_at: null,
    });
  });
});
