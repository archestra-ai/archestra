/**
 * Azure AI Foundry decisions adapter - Microsoft's decision models
 *
 * Foundry serves Microsoft's decision models (Microsoft Decision 1.1) at
 * `POST /providers/microsoft/v1/systemone` on the resource itself, whatever
 * deployment path the connection's base URL names. The body and the answer are
 * the System One wire format Jev uses, so the request and response adapters
 * are Jev's; only the endpoint and the Azure authentication differ.
 *
 * Authentication is the connection's, as `azure-foundry-client` describes.
 *
 * @see https://learn.microsoft.com/azure/foundry/foundry-models/how-to/use-foundry-models-microsoft-decision#call-the-decision-api
 */
import { buildAzureDecisionsUrl } from "@/clients/azure-url";
import type {
  Azure,
  CommonMessage,
  CreateClientOptions,
  Jev,
  LLMProvider,
} from "@/types";
import { ApiError } from "@/types";
import { azureAdapterFactory } from "./azure";
import {
  createAzureFoundryClient,
  postToFoundryEndpoint,
} from "./azure-foundry-client";
import { createDecisionsAdapters } from "./jev";

type DecisionsRequest = Jev.Types.DecisionsRequest;
type DecisionsResponse = Jev.Types.DecisionsResponse;

export const azureDecisionsAdapterFactory: LLMProvider<
  DecisionsRequest,
  DecisionsResponse,
  CommonMessage[],
  never,
  Azure.Types.ChatCompletionsHeaders
> = {
  provider: "azure",
  interactionType: "azure:decisions",
  spanName: "generate_content",

  ...createDecisionsAdapters("azure"),

  extractApiKey: azureAdapterFactory.extractApiKey,
  getBaseUrl: azureAdapterFactory.getBaseUrl,

  createClient(apiKey: string | undefined, options: CreateClientOptions) {
    return createAzureFoundryClient(apiKey, options, buildAzureDecisionsUrl);
  },

  async execute(client, request) {
    return postToFoundryEndpoint<DecisionsResponse>(client, request);
  },

  async executeStream(): Promise<AsyncIterable<never>> {
    throw new ApiError(400, "Decisions do not support streaming.");
  },

  extractInternalCode: azureAdapterFactory.extractInternalCode,
  extractErrorMessage: azureAdapterFactory.extractErrorMessage,
};
