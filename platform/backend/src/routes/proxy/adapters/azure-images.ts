import type OpenAI from "openai";
import type { z } from "zod";
import type { LLMProvider, OpenAi } from "@/types";
import { ApiError, Azure } from "@/types";
import { mediaProviderError } from "../utils/media-provider-error";
import {
  azureAdapterFactory,
  getAzureBackingModel,
  getAzureClientForRequest,
  getAzureResourceRouteClient,
} from "./azure";
import { createImageGenerationAdapters } from "./image-generation";

type ImageRequest = z.infer<typeof Azure.API.ImageGenerationRequestSchema>;
type ImageResponse = z.infer<typeof Azure.API.ImageGenerationResponseSchema>;
type Messages = OpenAi.Types.ChatCompletionsRequest["messages"];

/** Image generation goes through the normal proxy auth, limits and audit path. */
export const azureImagesAdapterFactory: LLMProvider<
  ImageRequest,
  ImageResponse,
  Messages,
  never,
  Azure.Types.ChatCompletionsHeaders
> = {
  provider: "azure",
  interactionType: "azure:images",
  spanName: "generate_content",
  unavailableUsageAccounting: true,
  recordRequestDurationInHandler: true,
  getBaseUrl: azureAdapterFactory.getBaseUrl,
  extractApiKey: azureAdapterFactory.extractApiKey,
  createClient: (apiKey, options) =>
    azureAdapterFactory.createClient(apiKey, { ...options, agent: undefined }),
  extractErrorMessage: azureAdapterFactory.extractErrorMessage,
  extractInternalCode: azureAdapterFactory.extractInternalCode,
  ...createImageGenerationAdapters("azure"),
  async execute(client, request) {
    try {
      const response = await imagesClient(
        client,
        request.model,
      ).images.generate({
        ...request,
        stream: false,
      } as OpenAI.Images.ImageGenerateParamsNonStreaming);
      return Azure.API.ImageGenerationResponseSchema.parse({
        ...response,
        usage: openAiImageUsage(response.usage),
        model: request.model,
      });
    } catch (error) {
      throw mediaProviderError(error, "image generation", "Azure");
    }
  },
  async executeStream() {
    throw new ApiError(
      400,
      "Image generation returns a complete image; use stream: false.",
    );
  },
};

/**
 * Microsoft's MAI image models answer at `/mai/v1/images/generations` on the
 * resource, with the OpenAI images wire format, and not on the OpenAI routes.
 */
function imagesClient(client: unknown, deployment: string) {
  return /^mai-image/i.test(getAzureBackingModel(client) ?? "")
    ? getAzureResourceRouteClient(client, "/mai/v1")
    : getAzureClientForRequest(client, deployment);
}

/**
 * MAI image models count usage as `num_input_text_tokens`,
 * `num_input_image_tokens` and `num_output_tokens`. Give them the OpenAI
 * fields too, so their usage is recorded like any other image model's.
 */
function openAiImageUsage(usage: unknown) {
  if (!usage || typeof usage !== "object") return usage;
  const u = usage as Record<string, unknown>;
  if (
    typeof u.input_tokens === "number" ||
    typeof u.num_output_tokens !== "number"
  )
    return usage;
  const count = (key: string) => (typeof u[key] === "number" ? u[key] : 0);
  const input =
    count("num_input_text_tokens") + count("num_input_image_tokens");
  const output = count("num_output_tokens");
  return {
    ...u,
    input_tokens: input,
    output_tokens: output,
    total_tokens: input + output,
  };
}
