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
      const fluxPath = azureFluxPath(getAzureBackingModel(client));
      const response = fluxPath
        ? await generateWithFlux(client, fluxPath, request)
        : await imagesClient(client, request.model).images.generate({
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
 * Black Forest Labs' FLUX models answer at
 * `/providers/blackforestlabs/v1/<model>?api-version=preview` on the resource,
 * with the OpenAI images body and answer; the deployment is the body's
 * `model`. The path names the model family, not the deployment, and the 1.x
 * names do not follow the catalog's: these were each confirmed live.
 *
 * @see https://learn.microsoft.com/azure/foundry/foundry-models/how-to/use-foundry-models-flux
 */
const FLUX_PATHS: Readonly<Record<string, string>> = {
  "flux-1.1-pro": "flux-pro-1.1",
  "flux.1-kontext-pro": "flux-kontext-pro",
};

export function azureFluxPath(backingModel: string | undefined): string | null {
  const name = backingModel?.toLowerCase();
  if (!name?.startsWith("flux")) return null;
  // FLUX.2-pro -> flux-2-pro, FLUX.2-flex -> flux-2-flex.
  const slug = FLUX_PATHS[name] ?? name.replaceAll(".", "-");
  return `/providers/blackforestlabs/v1/${slug}`;
}

async function generateWithFlux(
  client: unknown,
  path: string,
  request: ImageRequest,
): Promise<OpenAI.Images.ImagesResponse> {
  const sdk = getAzureResourceRouteClient(client, path);
  return sdk.post<OpenAI.Images.ImagesResponse>(sdk.baseURL, {
    body: { ...request, stream: undefined },
    query: { "api-version": "preview" },
  });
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
