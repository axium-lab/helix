/**
 * Discriminator for every public Helix resource.
 *
 * Helix adopts the `object` field convention from the LLM wire ecosystem to keep
 * parity with it and to allow safe runtime discrimination once a response has
 * been serialised to JSON and has lost its TypeScript types.
 *
 * Adding a new resource? Its kind goes here, never in a dialect.
 */
export const HelixObject = {
  Response: 'response',
  Model: 'model',
  File: 'file',
} as const;

export type HelixObjectKind = (typeof HelixObject)[keyof typeof HelixObject];
