/**
 * The ergonomic layer.
 *
 * The other half of the tension the IR creates: `HelixRequest` is a superset of
 * every provider's wire format and therefore verbose, so something has to be
 * pleasant to hold. That is this.
 */

export { Helix } from './helix.js';
export type { HelixConfig } from './helix.js';

export { Responses } from './resources/responses.js';
export { Files } from './resources/files.js';
export { Models } from './resources/models.js';
export { Test } from './resources/test.js';

export type { ResourceContext } from './context.js';
