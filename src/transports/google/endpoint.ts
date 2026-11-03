/**
 * Where Google serves its publisher models.
 *
 * Shared by the two transports that reach `aiplatform.googleapis.com` — Gemini
 * Enterprise for the `gemini` dialect and Claude on Vertex AI for the `anthropic`
 * one. They differ in every other way (what they rewrite, what they refuse), but
 * the host and the project-scoped prefix are Google's, not the dialect's, and
 * keeping them in one place means a new multi-region lands in both at once.
 *
 * Not exported from the package: this is the vendor's layout, not API.
 */

/**
 * The multi-region locations, which get a host of their own shape.
 *
 * `us` and `eu` today; Google's own SDK keeps the same closed set. They are not
 * regions and not `global` either — data stays within the continent, and the
 * endpoint says so in its name (`rep` for regional endpoint).
 */
const MULTI_REGIONS = new Set(['us', 'eu']);

/**
 * The host the location is served on — three shapes, not two variations of one.
 *
 *   global          https://aiplatform.googleapis.com
 *   us, eu          https://aiplatform.{location}.rep.googleapis.com
 *   us-central1, …  https://{location}-aiplatform.googleapis.com
 *
 * Written as three returns because they share no structure: the multi-region
 * host puts the location in a label of its own, on a different domain, and a
 * location that falls through to the last line while belonging on another builds
 * a name that `*.googleapis.com` resolves anyway — so the request reaches Google
 * and comes back as an HTML 404 rather than as a DNS failure.
 */
export function hostFor(location: string): string {
  if (location === 'global') return 'https://aiplatform.googleapis.com';

  if (MULTI_REGIONS.has(location)) {
    return `https://aiplatform.${location}.rep.googleapis.com`;
  }

  return `https://${location}-aiplatform.googleapis.com`;
}

/**
 * Where inference happens for one publisher:
 * `/{apiVersion}/projects/{project}/locations/{location}/publishers/{publisher}`
 *
 * Note that `global` and the multi-regions keep their path segment even though
 * the host is built another way. Two independent rules; collapsing them is the
 * obvious bug, so they are written apart.
 */
export function publisherPath(spec: {
  apiVersion: string;
  projectId: string;
  location: string;
  publisher: string;
}): string {
  return (
    `/${spec.apiVersion}/projects/${spec.projectId}` +
    `/locations/${spec.location}/publishers/${spec.publisher}`
  );
}
