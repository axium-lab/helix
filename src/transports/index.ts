/**
 * The couriers.
 *
 * One per endpoint, not one per provider — the distinction that dissolves v0.1's
 * combinatorial explosion. Azure and Vertex are transports over existing
 * dialects, not dialects of their own.
 */

export type { Transport } from './transport.js';
