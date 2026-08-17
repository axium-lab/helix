/**
 * Shared plumbing for HTTP transports.
 *
 * Every transport does the same three things — resolve the URL, apply auth, send —
 * and differs only in the second. So the sending lives here and each subclass
 * writes just `prepare`, which keeps the interesting part of a transport (how it
 * authenticates, where it lives) visible instead of buried in boilerplate.
 *
 * A class, not a closure, because a transport holds configuration and credentials.
 */

import type {
  Capabilities,
  DialectName,
  WireRequest,
  WireResponse,
} from '../core/index.js';
import {
  DEFAULT_TIMEOUT_MS,
  performRequest,
  performStreamRequest,
  resolveUrl,
} from './http.js';
import type { Transport } from './transport.js';

export interface HttpTransportConfig {
  /**
   * Endpoint origin. May or may not include the API version — `resolveUrl`
   * deduplicates a version segment, so both conventions work.
   */
  baseUrl?: string;
  /** Bounds time to first response, not stream duration. */
  timeoutMs?: number;
  /** Injected in tests. */
  fetchImpl?: typeof fetch;
}

export abstract class HttpTransport implements Transport {
  abstract readonly dialect: DialectName;
  abstract readonly capabilities: Capabilities;

  /** Used in any `HelixError` this transport raises. */
  protected abstract readonly provider: string;
  protected abstract readonly baseUrl: string;

  protected readonly timeoutMs: number;
  protected readonly fetchImpl?: typeof fetch;

  constructor(config: HttpTransportConfig) {
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (config.fetchImpl !== undefined) this.fetchImpl = config.fetchImpl;
  }

  /**
   * Adds whatever this endpoint needs to accept the request: auth, and any
   * mandatory query parameter or header.
   *
   * Async because some endpoints mint credentials — Gemini Enterprise exchanges
   * a service account for an OAuth token, and that is a network round trip of
   * its own.
   */
  abstract prepare(req: WireRequest): Promise<WireRequest>;

  async send(req: WireRequest): Promise<WireResponse> {
    const prepared = await this.prepare(req);
    return performRequest(this.urlFor(prepared), prepared, this.performOptions());
  }

  async *sendStream(req: WireRequest): AsyncIterable<Uint8Array> {
    const prepared = await this.prepare(req);
    // `accept` belongs to the transport, not the dialect: asking for an event
    // stream is an HTTP-level negotiation. The dialect has already said
    // `stream: true` in whatever way its wire format expresses that.
    const withAccept: WireRequest = {
      ...prepared,
      headers: { ...prepared.headers, accept: 'text/event-stream' },
    };
    yield* performStreamRequest(
      this.urlFor(withAccept),
      withAccept,
      this.performOptions(),
    );
  }

  protected urlFor(req: WireRequest): string {
    return resolveUrl(this.baseUrl, req.path, req.query);
  }

  protected performOptions() {
    return {
      provider: this.provider,
      timeoutMs: this.timeoutMs,
      ...(this.fetchImpl !== undefined && { fetchImpl: this.fetchImpl }),
    };
  }

  /**
   * Merges headers onto a request, lowercasing as it goes.
   *
   * Lowercase is the `WireRequest` contract: HTTP treats header names
   * case-insensitively, so a plain object can otherwise hold both `Content-Type`
   * and `content-type` and a lookup misses one of them.
   */
  protected withHeaders(
    req: WireRequest,
    extra: Record<string, string>,
  ): WireRequest {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers ?? {})) {
      headers[name.toLowerCase()] = value;
    }
    for (const [name, value] of Object.entries(extra)) {
      headers[name.toLowerCase()] = value;
    }
    return { ...req, headers };
  }
}
