/**
 * The Interactions API's wire shapes.
 *
 * Same rules as `wire.types.ts`: borrowed via `import type` so `@google/genai`
 * stays a devDependency and never reaches runtime, and **never exposed in Helix's
 * public API**, or the emitted `.d.ts` would make it a peer dependency for every
 * consumer.
 *
 * ---
 *
 * The fit is much better than `generateContent`'s. There, the SDK models a
 * client-side `{ model, contents, config }` shape that it rearranges into the
 * REST body internally, so the envelope had to be hand-declared. Here the SDK
 * ships an `Interactions` namespace whose types **are** the REST shapes, so
 * everything below is a re-export under a Helix-local name.
 *
 * The renaming is not cosmetic. `Interactions.Content` and the `Content` already
 * imported by `wire.types.ts` are different types that mean different things —
 * Google reused the name for what the older API calls a `Part`. Importing both
 * unqualified into one dialect would be a standing trap, so the Interactions ones
 * carry the prefix.
 */

import type { Interactions } from '@google/genai';

/**
 * One event in the interaction: a turn, a thought, a tool call, a tool result.
 *
 * This is the type that carries the structural difference from `generateContent`.
 * There, a turn is a `Content` with a `role` and a list of `Part`s, and a tool
 * call is a part *inside* it. Here the list is flat and a tool call is a step of
 * its own, a sibling of the turns around it.
 */
export type InteractionStep = Interactions.Step;

/** Material — text, image, audio, document. The older API calls this a `Part`. */
export type InteractionContent = Interactions.Content;

/**
 * Text with the discriminator narrowed, which is all this dialect writes.
 *
 * `InteractionContent` is a union of four; narrowing at the construction site
 * keeps the encoder honest without a cast at every literal.
 */
export type InteractionTextContent = Interactions.TextContent;

/**
 * A tool declaration.
 *
 * Flat and discriminated by `type`, unlike `generateContent`'s
 * `{ functionDeclarations: [...] }` grouping. Only the `function` arm is
 * translated; the native ones (`google_search`, `code_execution`, `url_context`,
 * `file_search`, `google_maps`, `mcp_server`) travel through `passthrough`.
 */
export type InteractionTool = Interactions.Tool;

export type InteractionUsage = Interactions.Usage;

/** `in_progress` | `requires_action` | `completed` | `failed` | `cancelled` | `incomplete`. */
export type InteractionStatus = Interactions.Interaction['status'];

/**
 * `POST /v1beta/interactions` request body.
 *
 * The SDK's name for it is `CreateModelInteractionParamsNonStreaming`, which
 * describes an SDK call rather than a wire body; the alias says what it is. Note
 * `stream` is part of it — on this surface streaming is a body flag, not a second
 * verb and not `?alt=sse`.
 */
export type InteractionBody = Interactions.CreateModelInteractionParamsNonStreaming;

/**
 * The `Interaction` resource — the response body for create, get and cancel
 * alike, since cancelling returns the resource in its `cancelled` state rather
 * than an acknowledgement.
 *
 * ⚠️ `output_text`, `output_image`, `output_audio` and `output_video` are marked
 * "added by the SDK" in the type: they are **client-side conveniences, not wire
 * fields**, and are absent from a raw REST payload. The decoder must derive text
 * from `steps`, never read `output_text`.
 */
export type InteractionResponseBody = Interactions.Interaction;

/** A frame of the SSE stream: `interaction.*`, `step.*`, or `error`. */
export type InteractionSseEvent = Interactions.InteractionSSEEvent;
