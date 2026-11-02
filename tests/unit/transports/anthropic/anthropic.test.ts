import { describe, it, expect, vi } from 'vitest';
import { AnthropicTransport } from '../../../../src/transports/anthropic/anthropic.js';
import { transports } from '../../../../src/transports/index.js';
import { isHelixError } from '../../../../src/core/index.js';
import type { WireRequest } from '../../../../src/core/index.js';

type Init = { method: string; headers: Record<string, string>; body?: string };
type FetchArgs = [url: string, init?: Init];

const okFetch = () =>
  vi.fn(async (..._args: FetchArgs) => new Response('{"ok":true}', { status: 200 }));

/** What the dialect hands over: path, version header, JSON body. */
const POST: WireRequest = {
  method: 'POST',
  path: '/v1/messages',
  headers: { 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
  body: { model: 'claude-haiku-5-5', max_tokens: 1, messages: [] },
};

describe('AnthropicTransport', () => {
  it('reports the dialect it speaks, and that nothing is stored', () => {
    const transport = new AnthropicTransport({ apiKey: 'sk-ant-x' });
    expect(transport.dialect).toBe('anthropic');
    expect(transport.capabilities).toEqual({
      streaming: true,
      files: true,
      models: true,
      tools: true,
      responseState: false,
    });
    expect(transports.anthropic({ apiKey: 'k' })).toBeInstanceOf(AnthropicTransport);
  });

  it('adds bearer auth and keeps the version the dialect wrote', async () => {
    const prepared = await new AnthropicTransport({ apiKey: 'sk-ant-secret' }).prepare(POST);

    expect(prepared.headers).toEqual({
      authorization: 'Bearer sk-ant-secret',
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    });
    // A transport carries the envelope; it does not read the letter.
    expect(prepared.body).toEqual(POST.body);
    expect(prepared.path).toBe(POST.path);
  });

  it('overrides the version, and adds betas and a workspace, only when configured', async () => {
    const prepared = await new AnthropicTransport({
      apiKey: 'k',
      apiVersion: '2026-10-21',
      betas: ['files-api-2025-04-14', 'compact-2026-01-12'],
      workspaceId: 'wrkspc_1',
    }).prepare(POST);

    expect(prepared.headers?.['anthropic-version']).toBe('2026-10-21');
    expect(prepared.headers?.['anthropic-beta']).toBe('files-api-2025-04-14,compact-2026-01-12');
    expect(prepared.headers?.['anthropic-workspace-id']).toBe('wrkspc_1');

    const bare = await new AnthropicTransport({ apiKey: 'k', betas: [] }).prepare(POST);
    expect(bare.headers?.['anthropic-beta']).toBeUndefined();
    expect(bare.headers?.['anthropic-workspace-id']).toBeUndefined();
  });

  it('never forwards a credential that arrived on the envelope', async () => {
    // A proxied client may have sent its own key; the provider gets ours only.
    const prepared = await new AnthropicTransport({ apiKey: 'ours' }).prepare({
      ...POST,
      headers: { ...POST.headers, 'X-Api-Key': 'theirs', Authorization: 'Bearer theirs' },
    });
    expect(prepared.headers?.['x-api-key']).toBeUndefined();
    expect(prepared.headers?.authorization).toBe('Bearer ours');
  });

  it('defaults to the Anthropic origin and resolves the versioned path', async () => {
    const fetchImpl = okFetch();
    await new AnthropicTransport({ apiKey: 'k', fetchImpl: fetchImpl as unknown as typeof fetch }).send(POST);
    expect(fetchImpl.mock.calls[0]?.[0]).toBe('https://api.anthropic.com/v1/messages');
  });

  it('accepts a base URL that already ends in the version', async () => {
    // The form llm-mock publishes: https://api.llm-mock.dev/anthropic/v1
    const fetchImpl = okFetch();
    await new AnthropicTransport({
      apiKey: 'k',
      baseUrl: 'https://mock.example/anthropic/v1',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).send(POST);
    expect(fetchImpl.mock.calls[0]?.[0]).toBe('https://mock.example/anthropic/v1/messages');
  });

  it('returns an error status as data rather than throwing', async () => {
    const fetchImpl = vi.fn(
      async (..._args: FetchArgs) =>
        new Response('{"type":"error","error":{"type":"authentication_error","message":"bad"}}', {
          status: 401,
        }),
    );
    const res = await new AnthropicTransport({ apiKey: 'k', fetchImpl: fetchImpl as unknown as typeof fetch }).send(POST);
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ type: 'error' });
  });

  it('throws when the endpoint is unreachable', async () => {
    const fetchImpl = vi.fn(async (..._args: FetchArgs) => {
      throw new TypeError('fetch failed');
    });
    await expect(
      new AnthropicTransport({ apiKey: 'k', fetchImpl: fetchImpl as unknown as typeof fetch }).send(POST),
    ).rejects.toSatisfy((err: unknown) => isHelixError(err) && err.category === 'connection_error');
  });

  it('asks for an event stream when streaming', async () => {
    const fetchImpl = vi.fn(
      async (..._args: FetchArgs) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('event: ping\ndata: {}\n\n'));
              controller.close();
            },
          }),
          { status: 200 },
        ),
    );
    const chunks: string[] = [];
    for await (const chunk of new AnthropicTransport({
      apiKey: 'k',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).sendStream(POST)) {
      chunks.push(new TextDecoder().decode(chunk));
    }
    expect(chunks.join('')).toContain('event: ping');
    expect(fetchImpl.mock.calls[0]?.[1]?.headers.accept).toBe('text/event-stream');
  });
});
