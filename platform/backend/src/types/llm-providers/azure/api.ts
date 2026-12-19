/**
 * Azure AI Foundry API schemas
 *
 * Azure AI Foundry provides an OpenAI-compatible API at your deployment endpoint.
 * Full tool calling support, streaming, and standard OpenAI message format.
 *
 * @see https://learn.microsoft.com/en-us/azure/ai-foundry/openai/api-reference
 */

import { z } from "zod";
import {
  ChatCompletionRequestSchema,
  ChatCompletionUsageSchema,
  FinishReasonSchema,
  ChatCompletionResponseSchema as OpenAIChatCompletionResponseSchema,
  ResponsesRequestSchema,
  ResponsesResponseSchema,
  ResponsesUsageSchema,
} from "../openai/api";

export {
  ChatCompletionRequestSchema,
  ChatCompletionUsageSchema,
  FinishReasonSchema,
  ResponsesRequestSchema,
  ResponsesResponseSchema,
  ResponsesUsageSchema,
};

export const ChatCompletionsHeadersSchema = z.object({
  "api-key": z
    .string()
    .optional()
    .describe("Virtual API key for native Azure SDK clients"),
  "user-agent": z.string().optional().describe("The user agent of the client"),
  authorization: z
    .string()
    .optional()
    .describe("Bearer token for Azure AI Foundry")
    .transform((authorization) =>
      authorization ? authorization.replace("Bearer ", "") : undefined,
    ),
});

export const ChatCompletionResponseSchema =
  OpenAIChatCompletionResponseSchema.passthrough();

/** Native image generation. Chat streams the completed artifact to the UI. */
export {
  ImageEditFieldsSchema,
  ImageGenerationRequestSchema,
} from "./image-parameters";

export const ImageGenerationResponseSchema = z
  .object({
    created: z.number(),
    model: z.string().optional(),
    data: z
      .array(
        z.object({
          b64_json: z.string().optional(),
          url: z.string().optional(),
          revised_prompt: z.string().optional(),
        }),
      )
      .optional(),
    usage: z
      .object({
        input_tokens: z.number(),
        output_tokens: z.number(),
        total_tokens: z.number(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

/** Finite media turns; the backend uses native Realtime WebSockets upstream. */
export const RealtimeTurnRequestSchema = ChatCompletionRequestSchema.extend({
  target_language: z
    .string()
    .regex(/^[a-z]{2,3}(?:-[A-Za-z]{2,8})?$/)
    .optional(),
}).describe(
  "A bounded realtime audio turn. Translation requires WAV input and target_language; tools are not supported.",
);

/**
 * Cohere's v2 rerank, as Azure AI Foundry serves Cohere rerank deployments at
 * `POST /providers/cohere/v2/rerank`. `model` is the deployment.
 *
 * @see https://learn.microsoft.com/azure/foundry/foundry-models/how-to/use-cohere-rerank
 */
export const RerankRequestSchema = z
  .object({
    model: z.string().describe("The rerank deployment."),
    query: z.string(),
    documents: z
      .array(z.string())
      .min(1)
      .describe("The texts to rank against the query."),
    top_n: z.number().int().positive().optional(),
    max_tokens_per_doc: z.number().int().positive().optional(),
  })
  .passthrough();

export const RerankResponseSchema = z
  .object({
    id: z.string().optional(),
    results: z.array(
      z
        .object({
          index: z.number().int(),
          relevance_score: z.number(),
        })
        .passthrough(),
    ),
    meta: z
      .object({
        billed_units: z
          .object({
            input_tokens: z.number().optional(),
            search_units: z.number().optional(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

/**
 * Cohere parse on Azure AI Foundry: `POST /providers/cohere/v2/parse` reads a
 * document page image into markdown or layout blocks. `model` is the
 * deployment. Foundry bills it per page.
 *
 * @see https://docs.cohere.com/reference/parse
 */
export const ParseRequestSchema = z
  .object({
    model: z.string().describe("The parse deployment."),
    document: z
      .object({
        type: z.string().describe('The document kind, e.g. "image_url".'),
        image_url: z
          .string()
          .optional()
          .describe("A data URI or an http(s) URL of the page image."),
      })
      .passthrough(),
    output_format: z.string().optional(),
  })
  .passthrough();

export const ParseResponseSchema = z
  .object({
    id: z.string().optional(),
    pages: z.array(
      z
        .object({
          index: z.number().int().optional(),
          type: z.string().optional(),
          markdown: z
            .object({ content: z.string().optional() })
            .passthrough()
            .optional(),
        })
        .passthrough(),
    ),
    meta: z
      .object({
        billed_units: z
          .object({ pages: z.number().optional() })
          .passthrough()
          .optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();
