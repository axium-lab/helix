import { describe, it, expect } from 'vitest';
import { Helix } from '../../src/sdk/index.js';
import {
  OpenAICompatibleTransport,
  GeminiTransport,
  AnthropicTransport,
} from '../../src/transports/index.js';
import { openaiDialect, geminiDialect } from '../../src/dialects/index.js';
import { expectOperation } from '../../src/core/index.js';
import { MOCK, SKIP_MOCK, NETWORK_TIMEOUT_MS } from '../helpers/mock-server.js';

/**
 * Files against a live server.
 *
 * The tier that matters most for this resource, because the two providers take
 * genuinely different protocols: OpenAI accepts one multipart request, Gemini
 * requires a two-step resumable exchange it performs inside the transport. A unit
 * test against fixtures cannot tell whether either is actually accepted.
 *
 * It is also what caught the `displayName` casing bug: the endpoint accepts
 * `display_name` without complaint and then silently names the file `upload`.
 */

const CONTENT = new TextEncoder().encode('hello from helix');

describe.skipIf(SKIP_MOCK)('files against llm-mock', () => {
  const openaiHelix = () =>
    new Helix({
      transport: new OpenAICompatibleTransport({
        baseUrl: MOCK.openaiBaseUrl,
        apiKey: MOCK.apiKey,
      }),
    });

  const geminiHelix = () =>
    new Helix({
      transport: new GeminiTransport({
        apiKey: MOCK.apiKey,
        baseUrl: MOCK.geminiBaseUrl,
      }),
    });

  /**
   * llm-mock still gates Files behind the legacy beta header (the real API no
   * longer needs it), which is exactly what `betas` on the transport is for.
   */
  const anthropicHelix = () =>
    new Helix({
      transport: new AnthropicTransport({
        apiKey: MOCK.apiKey,
        baseUrl: MOCK.anthropicBaseUrl,
        betas: ['files-api-2025-04-14'],
      }),
    });

  describe('anthropic', () => {
    it(
      'uploads with a single multipart request',
      async () => {
        const file = await anthropicHelix().files.create({
          file: CONTENT,
          filename: 'note.txt',
          mime_type: 'text/plain',
        });

        expect(file.object).toBe('file');
        expect(file.id).toMatch(/^file_/);
        expect(file.filename).toBe('note.txt');
        expect(file.bytes).toBe(CONTENT.byteLength);
        expect(file.mime_type).toBe('text/plain');
        expect(file.status).toBe('ready');
        // No purpose on this wire.
        expect(file.purpose).toBeUndefined();
      },
      NETWORK_TIMEOUT_MS,
    );

    it(
      'lists, gets and deletes',
      async () => {
        const helix = anthropicHelix();
        const files = await helix.files.list();
        expect(files.length).toBeGreaterThan(0);
        expect(files.every((f) => f.object === 'file')).toBe(true);

        const first = files[0];
        if (!first) throw new Error('no files');
        const got = await helix.files.get(first.id);
        expect(got.id).toBe(first.id);

        await expect(helix.files.delete(first.id)).resolves.toEqual({
          id: first.id,
          deleted: true,
        });
      },
      NETWORK_TIMEOUT_MS,
    );
  });

  describe('openai', () => {
    it(
      'uploads with a single multipart request',
      async () => {
        const file = await openaiHelix().files.create({
          file: CONTENT,
          filename: 'note.txt',
          mime_type: 'text/plain',
        });

        expect(file.object).toBe('file');
        expect(file.id).toMatch(/^file-/);
        expect(file.filename).toBe('note.txt');
        expect(file.bytes).toBe(CONTENT.byteLength);
        expect(file.status).toBe('ready');
        expect(file.purpose).toBe('user_data');
      },
      NETWORK_TIMEOUT_MS,
    );

    it(
      'lists files',
      async () => {
        const files = await openaiHelix().files.list();
        expect(Array.isArray(files)).toBe(true);
        expect(files.every((f) => f.object === 'file')).toBe(true);
      },
      NETWORK_TIMEOUT_MS,
    );
  });

  describe('gemini', () => {
    it(
      'uploads through the two-step resumable exchange',
      async () => {
        // One logical operation, two HTTP requests — performed by the transport,
        // invisible from here.
        const file = await geminiHelix().files.create({
          file: CONTENT,
          filename: 'note.txt',
          mime_type: 'text/plain',
        });

        expect(file.object).toBe('file');
        expect(file.id).toMatch(/^files\//);
        expect(file.bytes).toBe(CONTENT.byteLength);
        expect(file.mime_type).toBe('text/plain');
        expect(file.status).toBe('ready');
      },
      NETWORK_TIMEOUT_MS,
    );

    it(
      'preserves the filename, which needs displayName in camelCase',
      async () => {
        // The bug this pins down: `display_name` is accepted without complaint and
        // the file comes back named `upload`. Only a live server reveals it.
        const file = await geminiHelix().files.create({
          file: CONTENT,
          filename: 'quarterly-report.pdf',
          mime_type: 'application/pdf',
        });
        expect(file.filename).toBe('quarterly-report.pdf');
      },
      NETWORK_TIMEOUT_MS,
    );

    it(
      'reports the fixed 48-hour retention',
      async () => {
        // Not our policy — the API imposes it, which is why expires_after warns.
        const file = await geminiHelix().files.create({
          file: CONTENT,
          filename: 'note.txt',
        });

        expect(file.created_at).toBeTypeOf('number');
        expect(file.expires_at).toBeTypeOf('number');
        const hours = ((file.expires_at ?? 0) - (file.created_at ?? 0)) / 3600;
        expect(hours).toBe(48);
      },
      NETWORK_TIMEOUT_MS,
    );

    it(
      'lists files with sizes parsed from strings',
      async () => {
        const files = await geminiHelix().files.list();
        expect(files.length).toBeGreaterThan(0);
        // `sizeBytes` is a string on the wire; the IR holds a number.
        expect(files[0]?.bytes).toBeTypeOf('number');
        expect(files[0]?.bytes).toBeGreaterThan(0);
        expect(files[0]?.id.startsWith('files/')).toBe(true);
      },
      NETWORK_TIMEOUT_MS,
    );

    it(
      'warns about parameters it silently ignores',
      async () => {
        const seen: string[] = [];
        const helix = new Helix({
          transport: new GeminiTransport({
            apiKey: MOCK.apiKey,
            baseUrl: MOCK.geminiBaseUrl,
          }),
          onWarning: (warnings) => seen.push(...warnings.map((w) => w.param ?? '')),
        });

        await helix.files.create({
          file: CONTENT,
          filename: 'note.txt',
          purpose: 'assistants',
          expires_after: { seconds: 3600 },
        });

        expect(seen.sort()).toEqual(['expires_after', 'purpose']);
      },
      NETWORK_TIMEOUT_MS,
    );
  });

  describe('one IR, two protocols', () => {
    it(
      'produces the same normalised record from both providers',
      async () => {
        const [fromOpenAI, fromGemini] = await Promise.all([
          openaiHelix().files.create({ file: CONTENT, filename: 'note.txt' }),
          geminiHelix().files.create({ file: CONTENT, filename: 'note.txt' }),
        ]);

        for (const file of [fromOpenAI, fromGemini]) {
          expect(file.object).toBe('file');
          expect(file.filename).toBe('note.txt');
          expect(file.bytes).toBe(CONTENT.byteLength);
          expect(file.status).toBe('ready');
          expect(file.created_at).toBeTypeOf('number');
        }

        // The ids stay opaque and differently shaped, which is the point.
        expect(fromOpenAI.id.startsWith('file-')).toBe(true);
        expect(fromGemini.id.startsWith('files/')).toBe(true);
      },
      NETWORK_TIMEOUT_MS,
    );
  });

  describe('proxying files', () => {
    it(
      'serves a Gemini catalogue to an OpenAI client',
      async () => {
        // What Axium does: a client asks in OpenAI's format, the files live on
        // Gemini, and the answer comes back shaped for the client.
        const inbound = { method: 'GET' as const, path: '/v1/files' };

        const decoded = openaiDialect.decodeRequest(inbound);
        const { wire } = geminiDialect.encodeRequest(decoded);

        const upstream = await new GeminiTransport({
          apiKey: MOCK.apiKey,
          baseUrl: MOCK.geminiBaseUrl,
        }).send(wire);

        const ir = geminiDialect.decodeResponse(upstream, decoded);
        const outbound = openaiDialect.encodeResponse(ir, decoded);

        const body = outbound.body as Record<string, any>;
        expect(body.object).toBe('list');
        expect(body.data.length).toBeGreaterThan(0);
        // OpenAI's shape, from Gemini's data: epoch instead of ISO, number instead
        // of string, and a purpose Gemini never reported.
        expect(body.data[0].created_at).toBeTypeOf('number');
        expect(body.data[0].bytes).toBeTypeOf('number');
        expect(body.data[0].purpose).toBe('user_data');
      },
      NETWORK_TIMEOUT_MS,
    );

    it(
      'uploads through one dialect and reports it through the other',
      async () => {
        const uploaded = await geminiHelix().files.create({
          file: CONTENT,
          filename: 'note.txt',
          mime_type: 'text/plain',
        });

        const asOpenAI = openaiDialect.encodeResponse(
          { operation: 'files.get', file: uploaded },
          openaiDialect.decodeRequest({
            method: 'GET',
            path: '/v1/files/x',
          }),
        ).body as Record<string, any>;

        expect(asOpenAI.object).toBe('file');
        expect(asOpenAI.filename).toBe('note.txt');
        // The Gemini id passes through untouched: opaque, never reshaped.
        expect(asOpenAI.id).toBe(uploaded.id);
        expect(asOpenAI.id.startsWith('files/')).toBe(true);
      },
      NETWORK_TIMEOUT_MS,
    );
  });

  describe('the uploaded file is usable', () => {
    it(
      'can be referenced by id in a generation request',
      async () => {
        // The loop that makes the resource worth having: upload, then point a model
        // at it. The mock echoes rather than reading the file, so this proves the
        // request is accepted and well-formed, not that the model read it.
        const helix = openaiHelix();
        const file = await helix.files.create({
          file: CONTENT,
          filename: 'note.txt',
          mime_type: 'text/plain',
        });

        const res = await helix.responses.create({
          model: 'gpt-4o-mini',
          input: [
            {
              role: 'user',
              content: [
                { type: 'input_text', text: 'Summarise this file.' },
                { type: 'input_file', file_id: file.id },
              ],
            },
          ],
        });

        expect(res.status).toBe('completed');
        expect(res.output_text.length).toBeGreaterThan(0);
      },
      NETWORK_TIMEOUT_MS,
    );
  });
});
