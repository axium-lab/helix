import { describe, it, expect, vi } from 'vitest';
import {
  parseBucketUri,
  buildGsUri,
  parseGsUri,
} from '../../../../src/transports/google/enterprise-files.js';
import { GeminiEnterpriseTransport } from '../../../../src/transports/google/enterprise.js';
import { Helix } from '../../../../src/sdk/index.js';
import { isHelixError } from '../../../../src/core/index.js';

/**
 * Files on Gemini Enterprise, which has no Files API.
 *
 * The design claim under test: Cloud Storage is hidden entirely inside the
 * transport, so the gemini dialect's file decoders read the result unchanged and
 * never learn the backend exists. Every assertion below goes through `Helix`
 * rather than calling the backend directly, because that is the only way to check
 * that claim.
 */

/** An in-memory stand-in for `@google-cloud/storage`. */
function fakeStorage() {
  const objects = new Map<string, { data: Uint8Array; contentType: string }>();

  const file = (name: string) => ({
    name,
    save: vi.fn(async (data: Uint8Array, options: { contentType?: string }) => {
      objects.set(name, {
        data,
        contentType: options.contentType ?? 'application/octet-stream',
      });
    }),
    delete: vi.fn(async () => {
      objects.delete(name);
    }),
    getMetadata: vi.fn(async () => {
      const stored = objects.get(name);
      return [
        {
          name,
          size: String(stored?.data.byteLength ?? 0),
          contentType: stored?.contentType,
          timeCreated: '2026-08-15T10:00:00.000Z',
        },
      ] as const;
    }),
  });

  return {
    objects,
    bucket: vi.fn((_name: string) => ({
      file,
      getFiles: vi.fn(async (options: { prefix?: string }) => [
        [...objects.keys()]
          .filter((key) => !options.prefix || key.startsWith(options.prefix))
          .map(file),
      ]),
    })),
  };
}

/**
 * Builds a Helix over a Gemini Enterprise transport whose Storage is the fake above.
 *
 * The module is loaded through a dynamic `import()` inside the transport, so it
 * is mocked at the module level rather than injected — the one place in this
 * suite that needs `vi.mock`.
 */
function helixWithStorage(storage: ReturnType<typeof fakeStorage>, bucketUri: string) {
  vi.doMock('@google-cloud/storage', () => ({
    Storage: class {
      bucket = storage.bucket;
    },
  }));

  return new Helix({
    transport: new GeminiEnterpriseTransport({
      projectId: 'p',
      location: 'us-central1',
      accessToken: 'ya29.test',
      bucketUri,
      fetchImpl: (async () =>
        new Response('{}', { status: 200 })) as unknown as typeof fetch,
    }),
  });
}

describe('Gemini Enterprise files — gs:// URI helpers', () => {
  it('splits a bucket URI into bucket and prefix', () => {
    expect(parseBucketUri('gs://my-bucket')).toEqual({
      bucket: 'my-bucket',
      prefix: '',
    });
    expect(parseBucketUri('gs://my-bucket/uploads')).toEqual({
      bucket: 'my-bucket',
      prefix: 'uploads',
    });
    expect(parseBucketUri('gs://my-bucket/a/b/')).toEqual({
      bucket: 'my-bucket',
      prefix: 'a/b',
    });
  });

  it('rejects a URI that is not gs://', () => {
    expect(() => parseBucketUri('https://my-bucket')).toThrow(/gs:\/\//);
  });

  it('round-trips a URI', () => {
    const uri = buildGsUri('my-bucket', 'uploads/report.pdf');
    expect(uri).toBe('gs://my-bucket/uploads/report.pdf');
    expect(parseGsUri(uri)).toEqual({
      bucket: 'my-bucket',
      object: 'uploads/report.pdf',
    });
  });

  it('keeps slashes inside the object name', () => {
    // The reason ids cannot be split on `/`: everything after the bucket is one
    // opaque object name.
    expect(parseGsUri('gs://b/a/deep/path.txt').object).toBe('a/deep/path.txt');
  });
});

describe('Gemini Enterprise files — through the gemini dialect', () => {
  it('uploads and returns a gs:// id the dialect can use as a file_id', async () => {
    const storage = fakeStorage();
    const helix = helixWithStorage(storage, 'gs://my-bucket/uploads');

    const file = await helix.files.create({
      file: new TextEncoder().encode('hello'),
      filename: 'report.pdf',
      mime_type: 'application/pdf',
    });

    expect(file.id.startsWith('gs://my-bucket/uploads/')).toBe(true);
    expect(file.id).toContain('report.pdf');
    expect(file.filename).toBe('report.pdf');
    expect(file.bytes).toBe(5);
    expect(file.mime_type).toBe('application/pdf');
    // Decoded by the unmodified gemini decoder, which is the point.
    expect(file.object).toBe('file');
    expect(file.metadata?.provider).toBe('gemini');
  });

  it('makes each upload a distinct object', async () => {
    // Cloud Storage has no id generator, unlike the Files APIs this stands in
    // for, so two uploads of the same name would otherwise overwrite silently.
    const storage = fakeStorage();
    const helix = helixWithStorage(storage, 'gs://my-bucket');

    const first = await helix.files.create({
      file: new Uint8Array([1]),
      filename: 'a.txt',
    });
    const second = await helix.files.create({
      file: new Uint8Array([2]),
      filename: 'a.txt',
    });

    expect(first.id).not.toBe(second.id);
    expect(storage.objects.size).toBe(2);
  });

  it('reads a file back by its gs:// id', async () => {
    const storage = fakeStorage();
    const helix = helixWithStorage(storage, 'gs://my-bucket/uploads');

    const created = await helix.files.create({
      file: new TextEncoder().encode('abcdef'),
      filename: 'notes.txt',
      mime_type: 'text/plain',
    });
    const fetched = await helix.files.get(created.id);

    expect(fetched.id).toBe(created.id);
    expect(fetched.bytes).toBe(6);
    expect(fetched.mime_type).toBe('text/plain');
  });

  it('lists what is under the configured prefix', async () => {
    const storage = fakeStorage();
    const helix = helixWithStorage(storage, 'gs://my-bucket/uploads');

    await helix.files.create({ file: new Uint8Array([1]), filename: 'a.txt' });
    await helix.files.create({ file: new Uint8Array([2]), filename: 'b.txt' });

    const files = await helix.files.list();
    expect(files.length).toBe(2);
    expect(files.every((f) => f.id.startsWith('gs://my-bucket/uploads/'))).toBe(
      true,
    );
  });

  it('deletes and reports the id from the request', async () => {
    // Gemini answers a delete with an empty body, so the id can only come from
    // the request. Matching that keeps the decoder unaware of the backend.
    const storage = fakeStorage();
    const helix = helixWithStorage(storage, 'gs://my-bucket');

    const created = await helix.files.create({
      file: new Uint8Array([1]),
      filename: 'gone.txt',
    });
    const deleted = await helix.files.delete(created.id);

    expect(deleted.deleted).toBe(true);
    expect(deleted.id).toBe(created.id);
    expect(storage.objects.size).toBe(0);
  });

  it('maps a Cloud Storage failure into a HelixError', async () => {
    // Storage raises its own error type, which would otherwise reach the caller
    // unmapped and break the promise that every failure is a HelixError.
    const storage = fakeStorage();
    storage.bucket = vi.fn(() => ({
      file: () => ({
        save: async () => {
          const err = new Error('No such object.') as Error & { code: number };
          err.code = 404;
          throw err;
        },
      }),
      getFiles: async () => [[]],
    })) as unknown as typeof storage.bucket;

    const helix = helixWithStorage(storage, 'gs://my-bucket');

    await expect(
      helix.files.create({ file: new Uint8Array([1]), filename: 'a.txt' }),
    ).rejects.toSatisfy((err: unknown) => {
      if (!isHelixError(err)) return false;
      expect(err.category).toBe('not_found');
      expect(err.httpStatus).toBe(404);
      return true;
    });
  });

  it('explains that an accessToken cannot authenticate Storage', async () => {
    // The trap this catches: `accessToken` authenticates Gemini Enterprise itself, but the
    // Storage client mints its own and takes a key, so it silently falls back to
    // ADC and reports a failure that names neither Helix nor the real fix.
    const storage = fakeStorage();
    storage.bucket = vi.fn(() => ({
      file: () => ({
        save: async () => {
          throw new Error(
            'Could not load the default credentials. Browse to https://…',
          );
        },
      }),
      getFiles: async () => [[]],
    })) as unknown as typeof storage.bucket;

    const helix = helixWithStorage(storage, 'gs://my-bucket');

    await expect(
      helix.files.create({ file: new Uint8Array([1]), filename: 'a.txt' }),
    ).rejects.toSatisfy((err: unknown) => {
      if (!isHelixError(err)) return false;
      expect(err.category).toBe('auth_error');
      expect(err.message).toContain('credentials');
      expect(err.message).toContain('accessToken');
      return true;
    });
  });

  it('refuses an id belonging to another bucket', async () => {
    // Following the URI would let a file id decide which bucket a delete lands
    // in, which is a different thing from reading one.
    const storage = fakeStorage();
    const helix = helixWithStorage(storage, 'gs://my-bucket');

    await expect(
      helix.files.delete('gs://someone-elses-bucket/secret.txt'),
    ).rejects.toSatisfy((err: unknown) => {
      if (!isHelixError(err)) return false;
      expect(err.category).toBe('invalid_request');
      expect(err.message).toContain('someone-elses-bucket');
      return true;
    });
  });
});
