export const RouteId = {
  ListAgentRuntimeTemplates: "listAgentRuntimeTemplates",
  ListBuiltInAgentRuntimeSettings: "listBuiltInAgentRuntimeSettings",
  GetAgentRuntimeTemplate: "getAgentRuntimeTemplate",
  ListAgentRuntimeAccess: "listAgentRuntimeAccess",
  ApplyAgentRuntimeToAgents: "applyAgentRuntimeToAgents",
  CountAgentsBehindRuntime: "countAgentsBehindRuntime",
  GetRuntimeTemplateSettings: "getRuntimeTemplateSettings",
  SaveRuntimeTemplateSettings: "saveRuntimeTemplateSettings",
  AzureAudioSpeechWithDefaultAgent: "azureAudioSpeechWithDefaultAgent",
  AzureAudioSpeechWithAgent: "azureAudioSpeechWithAgent",
  AzureAudioTranscriptionsWithDefaultAgent:
    "azureAudioTranscriptionsWithDefaultAgent",
  AzureAudioTranscriptionsWithAgent: "azureAudioTranscriptionsWithAgent",
  AzureAudioTranslationsWithDefaultAgent:
    "azureAudioTranslationsWithDefaultAgent",
  AzureAudioTranslationsWithAgent: "azureAudioTranslationsWithAgent",
  OpenAiAudioSpeechWithDefaultAgent: "openAiAudioSpeechWithDefaultAgent",
  OpenAiAudioSpeechWithAgent: "openAiAudioSpeechWithAgent",
  OpenAiAudioTranscriptionsWithDefaultAgent:
    "openAiAudioTranscriptionsWithDefaultAgent",
  OpenAiAudioTranscriptionsWithAgent: "openAiAudioTranscriptionsWithAgent",
  OpenAiAudioTranslationsWithDefaultAgent:
    "openAiAudioTranslationsWithDefaultAgent",
  OpenAiAudioTranslationsWithAgent: "openAiAudioTranslationsWithAgent",

  AnnotateGuardrailsTool: "annotateGuardrailsTool",
  GetOpenAppaPolicyTests: "getOpenAppaPolicyTests",
  InspectOpenAppaPolicyTests: "inspectOpenAppaPolicyTests",
  UpdateOpenAppaPolicyTests: "updateOpenAppaPolicyTests",
  RunOpenAppaPolicyTests: "runOpenAppaPolicyTests",
  PreviewOpenAppaPolicyTest: "previewOpenAppaPolicyTest",
  GetOpenAppaPolicyTestRuns: "getOpenAppaPolicyTestRuns",
  GetGuardrailsPolicy: "getGuardrailsPolicy",
  ValidateGuardrailsPolicy: "validateGuardrailsPolicy",
  UpdateGuardrailsPolicy: "updateGuardrailsPolicy",
  // Outbound A2A Agent Routes
  InspectA2aRemoteAgent: "inspectA2aRemoteAgent",
  ListA2aRemoteAgents: "listA2aRemoteAgents",
  GetA2aRemoteAgent: "getA2aRemoteAgent",
  ListA2aRemoteAgentRuns: "listA2aRemoteAgentRuns",
  CreateA2aRemoteAgent: "createA2aRemoteAgent",
  UpdateA2aRemoteAgent: "updateA2aRemoteAgent",
  DeleteA2aRemoteAgent: "deleteA2aRemoteAgent",

  // Agent Routes
  GetAgents: "getAgents",
  GetAgentCatalog: "getAgentCatalog",
  GetChatAgentRoster: "getChatAgentRoster",
  GetChatAgentRosterPage: "getChatAgentRosterPage",
  GetAgentOptions: "getAgentOptions",
  GetAgentOptionsPage: "getAgentOptionsPage",
  GetAgentOptionIds: "getAgentOptionIds",
  GetAgentCredentialReadiness: "getAgentCredentialReadiness",
  CreateAgent: "createAgent",
  CloneAgent: "cloneAgent",
  GetAgent: "getAgent",
  GetAgentDefaultSuggestedPrompts: "getAgentDefaultSuggestedPrompts",
  GetAgentIdentityBindings: "getAgentIdentityBindings",
  ReplaceAgentIdentityBindings: "replaceAgentIdentityBindings",
  PinAgent: "pinAgent",
  UnpinAgent: "unpinAgent",
  GetDefaultMcpGateway: "getDefaultMcpGateway",
  GetLlmProxy: "getLlmProxy",
  UpdateLlmProxy: "updateLlmProxy",
  GetAutoRoutingState: "getAutoRoutingState",
  UpdateAutoRoutingState: "updateAutoRoutingState",
  GetAutoRouters: "getAutoRouters",
  GetAvailableAutoRouters: "getAvailableAutoRouters",
  CreateAutoRouter: "createAutoRouter",
  GetAutoRouter: "getAutoRouter",
  UpdateAutoRouter: "updateAutoRouter",
  DeleteAutoRouter: "deleteAutoRouter",
  GetAutoRoutingPlans: "getAutoRoutingPlans",
  GetAutoRoutingUsage: "getAutoRoutingUsage",
  GetAutoRoutingPlan: "getAutoRoutingPlan",
  ReplanAutoRouting: "replanAutoRouting",
  PreviewAutoRouting: "previewAutoRouting",
  SimulateAutoRouting: "simulateAutoRouting",
  GetAutoRoutingDiagnostics: "getAutoRoutingDiagnostics",
  GetAutoRoutingBackfill: "getAutoRoutingBackfill",
  ScanAutoRoutingBackfill: "scanAutoRoutingBackfill",
  ScoreAutoRoutingBackfill: "scoreAutoRoutingBackfill",
  CancelAutoRoutingBackfill: "cancelAutoRoutingBackfill",
  TransferSkillOwnership: "transferSkillOwnership",
  TransferPluginOwnership: "transferPluginOwnership",
  TransferProjectOwnership: "transferProjectOwnership",
  TransferAppOwnership: "transferAppOwnership",
  TransferMcpCatalogOwnership: "transferMcpCatalogOwnership",
  TransferRemoteAgentOwnership: "transferRemoteAgentOwnership",
  TransferAgentOwnership: "transferAgentOwnership",
  UpdateAgent: "updateAgent",
  DeleteAgent: "deleteAgent",
  BulkDeleteAgents: "bulkDeleteAgents",
  RestoreAgent: "restoreAgent",
  PermanentlyDeleteAgent: "permanentlyDeleteAgent",
  GetAgentVersions: "getAgentVersions",
  GetAgentVersion: "getAgentVersion",
  RestoreAgentVersion: "restoreAgentVersion",
  ExportAgent: "exportAgent",
  ImportAgent: "importAgent",
  GetAgentToolExclusions: "getAgentToolExclusions",
  GetAgentMcpToolPreview: "getAgentMcpToolPreview",
  UpdateAgentToolExclusions: "updateAgentToolExclusions",
  GetAgentSubagentExclusions: "getAgentSubagentExclusions",
  UpdateAgentSubagentExclusions: "updateAgentSubagentExclusions",
  GetAgentKnowledgeSourceExclusions: "getAgentKnowledgeSourceExclusions",
  UpdateAgentKnowledgeSourceExclusions: "updateAgentKnowledgeSourceExclusions",
  GetAgentActivationSkills: "getAgentActivationSkills",
  GetAgentActivationSkillPolicy: "getAgentActivationSkillPolicy",
  PatchAgentActivationSkillPolicy: "patchAgentActivationSkillPolicy",
  GetAgentSkills: "getAgentSkills",
  UpdateAgentSkills: "updateAgentSkills",
  GetAgentSkillExclusions: "getAgentSkillExclusions",
  UpdateAgentSkillExclusions: "updateAgentSkillExclusions",
  GetLabelKeys: "getLabelKeys",
  GetLabelValues: "getLabelValues",

  // Schedule Trigger Routes
  GetScheduleTriggers: "getScheduleTriggers",
  CreateScheduleTrigger: "createScheduleTrigger",
  GetScheduleTrigger: "getScheduleTrigger",
  UpdateScheduleTrigger: "updateScheduleTrigger",
  DeleteScheduleTrigger: "deleteScheduleTrigger",
  EnableScheduleTrigger: "enableScheduleTrigger",
  DisableScheduleTrigger: "disableScheduleTrigger",
  RunScheduleTriggerNow: "runScheduleTriggerNow",
  GetScheduleTriggerRuns: "getScheduleTriggerRuns",
  GetScheduleTriggerRun: "getScheduleTriggerRun",
  CreateScheduleTriggerRunConversation: "createScheduleTriggerRunConversation",
  GetWebhookTriggers: "getWebhookTriggers",
  CreateWebhookTrigger: "createWebhookTrigger",
  GetWebhookTrigger: "getWebhookTrigger",
  UpdateWebhookTrigger: "updateWebhookTrigger",
  DeleteWebhookTrigger: "deleteWebhookTrigger",
  EnableWebhookTrigger: "enableWebhookTrigger",
  DisableWebhookTrigger: "disableWebhookTrigger",
  GetWebhookTriggerDeliveries: "getWebhookTriggerDeliveries",

  // Agent Tool Routes
  AssignToolToAgent: "assignToolToAgent",
  BulkAssignTools: "bulkAssignTools",
  BulkUpdateAgentTools: "bulkUpdateAgentTools",
  UnassignToolFromAgent: "unassignToolFromAgent",
  GetAgentTools: "getAgentTools",
  GetAllAgentTools: "getAllAgentTools",
  UpdateAgentTool: "updateAgentTool",
  GetAgentAvailableTokens: "getAgentAvailableTokens",

  // Agent Delegation Routes (internal agents only)
  GetAgentDelegations: "getAgentDelegations",
  SyncAgentDelegations: "syncAgentDelegations",
  CreateAgentDelegation: "createAgentDelegation",
  DeleteAgentDelegation: "deleteAgentDelegation",
  GetAgentA2aDelegations: "getAgentA2aDelegations",
  SyncAgentA2aDelegations: "syncAgentA2aDelegations",
  GetAllDelegationConnections: "getAllDelegationConnections",

  // Dev Feedback Routes
  GetDevFeedbackSetup: "getDevFeedbackSetup",
  ListDevFeedbackBots: "listDevFeedbackBots",
  ListDevFeedbackChannels: "listDevFeedbackChannels",
  SaveDevFeedbackSetup: "saveDevFeedbackSetup",
  GetDevFeedbackComments: "getDevFeedbackComments",
  CreateDevFeedbackComment: "createDevFeedbackComment",
  GetDevFeedbackReplies: "getDevFeedbackReplies",
  CreateDevFeedbackReply: "createDevFeedbackReply",
  ResolveDevFeedbackComment: "resolveDevFeedbackComment",

  // Room Routes
  CreateRoom: "createRoom",
  GetRooms: "getRooms",
  UpdateRoom: "updateRoom",
  DeleteRoom: "deleteRoom",
  GetRoomsWaiting: "getRoomsWaiting",
  GetAllRooms: "getAllRooms",
  PostRoomMessage: "postRoomMessage",
  GetRoomMessages: "getRoomMessages",
  GetRoomThreads: "getRoomThreads",
  CloseRoomMessageAsk: "closeRoomMessageAsk",
  UploadRoomFile: "uploadRoomFile",
  GetRoomFile: "getRoomFile",

  // Nocturne Routes
  GetNocturneRecords: "getNocturneRecords",
  GetNocturneRecord: "getNocturneRecord",
  StartNocturneRun: "startNocturneRun",
  StopNocturneRun: "stopNocturneRun",
  GetNocturneRuns: "getNocturneRuns",
  GetNocturneRun: "getNocturneRun",
  GetNocturneRunTrajectories: "getNocturneRunTrajectories",
  GetNocturneTrajectory: "getNocturneTrajectory",
  GetNocturneInsights: "getNocturneInsights",
  GetNocturneInsight: "getNocturneInsight",
  GetNocturneProposals: "getNocturneProposals",
  GetNocturneProposal: "getNocturneProposal",
  ApplyNocturneProposal: "applyNocturneProposal",
  UndoNocturneProposal: "undoNocturneProposal",
  PutNocturneLabel: "putNocturneLabel",
  DeleteNocturneLabel: "deleteNocturneLabel",
  DeleteNocturneRecord: "deleteNocturneRecord",
  CleanNocturneData: "cleanNocturneData",
  GetNocturneSettings: "getNocturneSettings",
  GetNocturnePeople: "getNocturnePeople",
  PutNocturneSettings: "putNocturneSettings",
  GetNocturneRepoAccess: "getNocturneRepoAccess",
  PutNocturneRepoAccess: "putNocturneRepoAccess",
  PutNocturneAdminSettings: "putNocturneAdminSettings",
  GetNocturneUserSettings: "getNocturneUserSettings",
  PutNocturneUserSettings: "putNocturneUserSettings",

  // Config Routes
  GetConfig: "getConfig",
  GetBootstrap: "getBootstrap",
  GetNewChatBootstrap: "getNewChatBootstrap",
  GetConversationBootstrap: "getConversationBootstrap",
  GetPublicConfig: "getPublicConfig",

  // RUM Routes
  IngestRumEvents: "ingestRumEvents",

  // Auth Routes
  GetDefaultCredentialsStatus: "getDefaultCredentialsStatus",
  GetAuthState: "getAuthState",
  BulkRevokeSessions: "bulkRevokeSessions",

  // MCP Catalog Routes
  GetInternalMcpCatalog: "getInternalMcpCatalog",
  SearchMcpRegistry: "searchMcpRegistry",
  SearchMcpRegistryIds: "searchMcpRegistryIds",
  GetMcpRegistryIssueIndex: "getMcpRegistryIssueIndex",
  GetInternalMcpCatalogIcon: "getInternalMcpCatalogIcon",
  CreateInternalMcpCatalogItem: "createInternalMcpCatalogItem",
  GetInternalMcpCatalogItem: "getInternalMcpCatalogItem",
  GetInternalMcpCatalogCredentialPreflight:
    "getInternalMcpCatalogCredentialPreflight",
  GetInternalMcpCatalogTools: "getInternalMcpCatalogTools",
  GetInternalMcpCatalogToolsBatch: "getInternalMcpCatalogToolsBatch",
  UpdateInternalMcpCatalogItem: "updateInternalMcpCatalogItem",
  ReinstallInternalMcpCatalogItem: "reinstallInternalMcpCatalogItem",
  RefreshInternalMcpCatalogImage: "refreshInternalMcpCatalogImage",
  DeleteInternalMcpCatalogItem: "deleteInternalMcpCatalogItem",
  DeleteInternalMcpCatalogItemByName: "deleteInternalMcpCatalogItemByName",
  RestoreInternalMcpCatalogItem: "restoreInternalMcpCatalogItem",
  GetInternalMcpCatalogLabelKeys: "getInternalMcpCatalogLabelKeys",
  GetInternalMcpCatalogLabelValues: "getInternalMcpCatalogLabelValues",
  ListPendingImageApprovalCatalogItems: "listPendingImageApprovalCatalogItems",
  ApproveCatalogItemImage: "approveCatalogItemImage",
  GetDeploymentYamlPreview: "getDeploymentYamlPreview",
  ValidateDeploymentYaml: "validateDeploymentYaml",
  ResetDeploymentYaml: "resetDeploymentYaml",
  GetK8sImagePullSecrets: "getK8sImagePullSecrets",

  // MCP Server Routes
  GetMcpServers: "getMcpServers",
  GetMcpServerAutoModeAgentPage: "getMcpServerAutoModeAgentPage",
  GetMcpServerAutoModeAgents: "getMcpServerAutoModeAgents",
  GetMcpServer: "getMcpServer",
  GetMcpServerTools: "getMcpServerTools",
  InspectMcpServer: "inspectMcpServer",
  InstallMcpServer: "installMcpServer",
  DeleteMcpServer: "deleteMcpServer",
  BulkDeleteMcpServers: "bulkDeleteMcpServers",
  RestoreMcpServer: "restoreMcpServer",
  UpdateMcpServerDesktopArguments: "updateMcpServerDesktopArguments",
  ReauthenticateMcpServer: "reauthenticateMcpServer",
  ReinstallMcpServer: "reinstallMcpServer",
  HardResetMcpServer: "hardResetMcpServer",
  ReloadMcpServerTools: "reloadMcpServerTools",
  GetMcpServerInstallationStatus: "getMcpServerInstallationStatus",
  MuteMcpServerAlert: "muteMcpServerAlert",
  UnmuteMcpServerAlert: "unmuteMcpServerAlert",
  MuteMcpCatalogAlert: "muteMcpCatalogAlert",
  UnmuteMcpCatalogAlert: "unmuteMcpCatalogAlert",
  // MCP Gateway Routes
  McpGatewayGet: "mcpGatewayGet",
  McpGatewayPost: "mcpGatewayPost",
  McpGatewayDelete: "mcpGatewayDelete",
  McpGatewaySseMessage: "mcpGatewaySseMessage", // Legacy HTTP+SSE message endpoint
  McpProxyPost: "mcpProxyPost", // Frontend session-based proxy to MCP Gateway
  McpServerProxyPost: "mcpServerProxyPost", // Session-based proxy to one installed server's MCP App runtime

  // OAuth Routes
  InitiateOAuth: "initiateOAuth",
  HandleOAuthCallback: "handleOAuthCallback",
  GetOAuthClientInfo: "getOAuthClientInfo",
  GetMcpOAuthClientMetadataDocument: "getMcpOAuthClientMetadataDocument",
  SubmitOAuthConsent: "submitOAuthConsent",

  // Team Routes
  GetMembers: "getMembers",
  BulkDeleteMembers: "bulkDeleteMembers",
  GetMemberOwnedResources: "getMemberOwnedResources",
  GetTeams: "getTeams",
  CreateTeam: "createTeam",
  GetTeam: "getTeam",
  UpdateTeam: "updateTeam",
  DeleteTeam: "deleteTeam",
  BulkDeleteTeams: "bulkDeleteTeams",
  GetTeamMembers: "getTeamMembers",
  GetTeamMembersPage: "getTeamMembersPage",
  AddTeamMember: "addTeamMember",
  RemoveTeamMember: "removeTeamMember",
  GetTeamLabelKeys: "getTeamLabelKeys",
  GetTeamLabelValues: "getTeamLabelValues",

  // Team External Group Routes (SSO Team Sync)
  GetTeamExternalGroups: "getTeamExternalGroups",
  AddTeamExternalGroup: "addTeamExternalGroup",
  RemoveTeamExternalGroup: "removeTeamExternalGroup",

  // Role Routes
  SearchInitialPermissionSubjects: "searchInitialPermissionSubjects",
  GetScopedCapabilities: "getScopedCapabilities",
  GetResourcePermissions: "getResourcePermissions",
  SearchResourcePermissionSubjects: "searchResourcePermissionSubjects",
  UpdateResourcePermissions: "updateResourcePermissions",
  GetRoles: "getRoles",
  CreateRole: "createRole",
  GetRole: "getRole",
  UpdateRole: "updateRole",
  DeleteRole: "deleteRole",
  BulkDeleteRoles: "bulkDeleteRoles",

  // Tool Routes
  GetTools: "getTools",
  GetToolsWithAssignments: "getToolsWithAssignments",

  // Legacy interaction route IDs remain for backwards-compatible URLs.
  GetInteractions: "getInteractions",
  GetInteractionSummaries: "getInteractionSummaries",
  GetInteraction: "getInteraction",
  GetInteractionAutoRouting: "getInteractionAutoRouting",
  GetInteractionSessions: "getInteractionSessions",
  GetInteractionSessionLineage: "getInteractionSessionLineage",
  GetUniqueExternalAgentIds: "getUniqueExternalAgentIds",
  GetUniqueUserIds: "getUniqueUserIds",

  // LLM Proxy Logs
  GetLlmProxyLogs: "getLlmProxyLogs",
  GetLlmProxyLogSummaries: "getLlmProxyLogSummaries",
  GetLlmProxyLog: "getLlmProxyLog",
  GetLlmProxyLogAutoRouting: "getLlmProxyLogAutoRouting",
  GetLlmProxyLogSessions: "getLlmProxyLogSessions",
  GetLlmProxyLogSessionLineage: "getLlmProxyLogSessionLineage",
  GetLlmProxyLogSessionMcpSkills: "getLlmProxyLogSessionMcpSkills",
  GetLlmProxyLogSessionChatErrors: "getLlmProxyLogSessionChatErrors",
  GetLlmProxyLogSessionHandoffs: "getLlmProxyLogSessionHandoffs",
  GetLlmProxyLogExternalAgentIds: "getLlmProxyLogExternalAgentIds",
  GetLlmProxyLogUserIds: "getLlmProxyLogUserIds",

  // MCP Tool Call Routes
  GetMcpToolCalls: "getMcpToolCalls",
  GetMcpToolCall: "getMcpToolCall",

  // Proxy Routes - OpenAI
  OpenAiChatCompletionsWithDefaultAgent:
    "openAiChatCompletionsWithDefaultAgent",
  OpenAiChatCompletionsWithAgent: "openAiChatCompletionsWithAgent",
  OpenAiResponsesWithDefaultAgent: "openAiResponsesWithDefaultAgent",
  OpenAiResponsesWithAgent: "openAiResponsesWithAgent",
  OpenAiResponsesCompactWithDefaultAgent:
    "openAiResponsesCompactWithDefaultAgent",
  OpenAiResponsesCompactWithAgent: "openAiResponsesCompactWithAgent",
  OpenAiEmbeddingsWithDefaultAgent: "openAiEmbeddingsWithDefaultAgent",
  OpenAiEmbeddingsWithAgent: "openAiEmbeddingsWithAgent",
  OpenAiImagesWithDefaultAgent: "openAiImagesWithDefaultAgent",
  OpenAiImagesWithAgent: "openAiImagesWithAgent",
  OpenAiImageEditsWithDefaultAgent: "openAiImageEditsWithDefaultAgent",
  OpenAiImageEditsWithAgent: "openAiImageEditsWithAgent",
  OpenAiListModelsWithDefaultAgent: "openAiListModelsWithDefaultAgent",
  OpenAiListModelsWithAgent: "openAiListModelsWithAgent",

  // Proxy Routes - OpenAI-compatible model router
  ModelRouterChatCompletionsWithDefaultAgent:
    "modelRouterChatCompletionsWithDefaultAgent",
  ModelRouterChatCompletionsWithAgent: "modelRouterChatCompletionsWithAgent",
  ModelRouterListModelsWithDefaultAgent:
    "modelRouterListModelsWithDefaultAgent",
  ModelRouterListModelsWithAgent: "modelRouterListModelsWithAgent",
  ModelRouterResponsesWithDefaultAgent: "modelRouterResponsesWithDefaultAgent",
  ModelRouterResponsesWithAgent: "modelRouterResponsesWithAgent",
  ModelRouterEmbeddingsWithDefaultAgent:
    "modelRouterEmbeddingsWithDefaultAgent",
  ModelRouterEmbeddingsWithAgent: "modelRouterEmbeddingsWithAgent",
  ModelRouterImagesWithDefaultAgent: "modelRouterImagesWithDefaultAgent",
  ModelRouterImagesWithAgent: "modelRouterImagesWithAgent",
  ModelRouterImageEditsWithDefaultAgent:
    "modelRouterImageEditsWithDefaultAgent",
  ModelRouterImageEditsWithAgent: "modelRouterImageEditsWithAgent",
  ModelRouterAudioSpeechWithDefaultAgent:
    "modelRouterAudioSpeechWithDefaultAgent",
  ModelRouterAudioSpeechWithAgent: "modelRouterAudioSpeechWithAgent",
  ModelRouterAudioTranscriptionsWithDefaultAgent:
    "modelRouterAudioTranscriptionsWithDefaultAgent",
  ModelRouterAudioTranscriptionsWithAgent:
    "modelRouterAudioTranscriptionsWithAgent",
  ModelRouterAudioTranslationsWithDefaultAgent:
    "modelRouterAudioTranslationsWithDefaultAgent",
  ModelRouterAudioTranslationsWithAgent:
    "modelRouterAudioTranslationsWithAgent",

  // Proxy Routes - Gemini
  GeminiEmbeddingsWithDefaultAgent: "geminiEmbeddingsWithDefaultAgent",
  GeminiEmbeddingsWithAgent: "geminiEmbeddingsWithAgent",

  // Proxy Routes - Anthropic
  AnthropicMessagesWithDefaultAgent: "anthropicMessagesWithDefaultAgent",
  AnthropicMessagesWithAgent: "anthropicMessagesWithAgent",
  AnthropicListModelsWithDefaultAgent: "anthropicListModelsWithDefaultAgent",
  AnthropicListModelsWithAgent: "anthropicListModelsWithAgent",
  AnthropicCreateMessageBatch: "anthropicCreateMessageBatch",
  AnthropicCreateMessageBatchWithAgent: "anthropicCreateMessageBatchWithAgent",
  AnthropicListMessageBatches: "anthropicListMessageBatches",
  AnthropicListMessageBatchesWithAgent: "anthropicListMessageBatchesWithAgent",
  AnthropicRetrieveMessageBatch: "anthropicRetrieveMessageBatch",
  AnthropicRetrieveMessageBatchWithAgent:
    "anthropicRetrieveMessageBatchWithAgent",
  AnthropicMessageBatchResults: "anthropicMessageBatchResults",
  AnthropicMessageBatchResultsWithAgent:
    "anthropicMessageBatchResultsWithAgent",
  AnthropicCancelMessageBatch: "anthropicCancelMessageBatch",
  AnthropicCancelMessageBatchWithAgent: "anthropicCancelMessageBatchWithAgent",
  AnthropicDeleteMessageBatch: "anthropicDeleteMessageBatch",
  AnthropicDeleteMessageBatchWithAgent: "anthropicDeleteMessageBatchWithAgent",
  OpenAiCreateBatch: "openAiCreateBatch",
  OpenAiCreateBatchWithAgent: "openAiCreateBatchWithAgent",
  OpenAiListBatches: "openAiListBatches",
  OpenAiListBatchesWithAgent: "openAiListBatchesWithAgent",
  OpenAiRetrieveBatch: "openAiRetrieveBatch",
  OpenAiRetrieveBatchWithAgent: "openAiRetrieveBatchWithAgent",
  OpenAiCancelBatch: "openAiCancelBatch",
  OpenAiCancelBatchWithAgent: "openAiCancelBatchWithAgent",
  AzureCreateBatch: "azureCreateBatch",
  AzureCreateBatchWithAgent: "azureCreateBatchWithAgent",
  AzureListBatches: "azureListBatches",
  AzureListBatchesWithAgent: "azureListBatchesWithAgent",
  AzureRetrieveBatch: "azureRetrieveBatch",
  AzureRetrieveBatchWithAgent: "azureRetrieveBatchWithAgent",
  AzureCancelBatch: "azureCancelBatch",
  AzureCancelBatchWithAgent: "azureCancelBatchWithAgent",
  GeminiCreateBatch: "geminiCreateBatch",
  GeminiCreateBatchWithAgent: "geminiCreateBatchWithAgent",
  GeminiListBatches: "geminiListBatches",
  GeminiListBatchesWithAgent: "geminiListBatchesWithAgent",
  GeminiRetrieveBatch: "geminiRetrieveBatch",
  GeminiRetrieveBatchWithAgent: "geminiRetrieveBatchWithAgent",
  GeminiCancelBatch: "geminiCancelBatch",
  GeminiCancelBatchWithAgent: "geminiCancelBatchWithAgent",
  GeminiDeleteBatch: "geminiDeleteBatch",
  GeminiDeleteBatchWithAgent: "geminiDeleteBatchWithAgent",
  BedrockCreateBatchJob: "bedrockCreateBatchJob",
  BedrockCreateBatchJobWithAgent: "bedrockCreateBatchJobWithAgent",
  BedrockListBatchJobs: "bedrockListBatchJobs",
  BedrockListBatchJobsWithAgent: "bedrockListBatchJobsWithAgent",
  BedrockRetrieveBatchJob: "bedrockRetrieveBatchJob",
  BedrockRetrieveBatchJobWithAgent: "bedrockRetrieveBatchJobWithAgent",
  BedrockStopBatchJob: "bedrockStopBatchJob",
  BedrockStopBatchJobWithAgent: "bedrockStopBatchJobWithAgent",
  VertexCreateBatchJob: "vertexCreateBatchJob",
  VertexCreateBatchJobWithAgent: "vertexCreateBatchJobWithAgent",
  VertexListBatchJobs: "vertexListBatchJobs",
  VertexListBatchJobsWithAgent: "vertexListBatchJobsWithAgent",
  VertexRetrieveBatchJob: "vertexRetrieveBatchJob",
  VertexRetrieveBatchJobWithAgent: "vertexRetrieveBatchJobWithAgent",
  VertexCancelBatchJob: "vertexCancelBatchJob",
  VertexCancelBatchJobWithAgent: "vertexCancelBatchJobWithAgent",
  VertexDeleteBatchJob: "vertexDeleteBatchJob",
  VertexDeleteBatchJobWithAgent: "vertexDeleteBatchJobWithAgent",

  // Proxy Routes - Cohere
  CohereChatWithDefaultAgent: "cohereChatWithDefaultAgent",
  CohereChatWithAgent: "cohereChatWithAgent",
  // Proxy Routes - Cerebras
  CerebrasChatCompletionsWithDefaultAgent:
    "cerebrasChatCompletionsWithDefaultAgent",
  CerebrasChatCompletionsWithAgent: "cerebrasChatCompletionsWithAgent",

  // Proxy Routes - Mistral
  MistralChatCompletionsWithDefaultAgent:
    "mistralChatCompletionsWithDefaultAgent",
  MistralChatCompletionsWithAgent: "mistralChatCompletionsWithAgent",
  MistralEmbeddingsWithDefaultAgent: "mistralEmbeddingsWithDefaultAgent",
  MistralEmbeddingsWithAgent: "mistralEmbeddingsWithAgent",

  // Proxy Routes - Perplexity
  PerplexityChatCompletionsWithDefaultAgent:
    "perplexityChatCompletionsWithDefaultAgent",
  PerplexityChatCompletionsWithAgent: "perplexityChatCompletionsWithAgent",

  // Proxy Routes - Perplexity Agent API (the provider's Responses-shaped surface)
  PerplexityResponsesWithDefaultAgent: "perplexityResponsesWithDefaultAgent",
  PerplexityResponsesWithAgent: "perplexityResponsesWithAgent",

  // Proxy Routes - Groq
  GroqChatCompletionsWithDefaultAgent: "groqChatCompletionsWithDefaultAgent",
  GroqChatCompletionsWithAgent: "groqChatCompletionsWithAgent",

  // Proxy Routes - xAI
  XaiChatCompletionsWithDefaultAgent: "xaiChatCompletionsWithDefaultAgent",
  XaiChatCompletionsWithAgent: "xaiChatCompletionsWithAgent",
  XaiListModelsWithDefaultAgent: "xaiListModelsWithDefaultAgent",
  XaiListModelsWithAgent: "xaiListModelsWithAgent",
  XaiNativeMetadataWithDefaultAgent: "xaiNativeMetadataWithDefaultAgent",
  XaiNativeMetadataWithAgent: "xaiNativeMetadataWithAgent",
  XaiNativePrivacyWithDefaultAgent: "xaiNativePrivacyWithDefaultAgent",
  XaiNativePrivacyWithAgent: "xaiNativePrivacyWithAgent",
  // Proxy Routes - xAI Responses (served over xAI's chat completions)
  XaiResponsesWithDefaultAgent: "xaiResponsesWithDefaultAgent",
  XaiResponsesWithAgent: "xaiResponsesWithAgent",

  // Proxy Routes - OpenRouter
  OpenrouterChatCompletionsWithDefaultAgent:
    "openrouterChatCompletionsWithDefaultAgent",
  OpenrouterChatCompletionsWithAgent: "openrouterChatCompletionsWithAgent",

  // Proxy Routes - Jev
  JevDecisionsWithDefaultAgent: "jevDecisionsWithDefaultAgent",
  JevDecisionsWithAgent: "jevDecisionsWithAgent",

  // Proxy Routes - vLLM
  VllmChatCompletionsWithDefaultAgent: "vllmChatCompletionsWithDefaultAgent",
  VllmChatCompletionsWithAgent: "vllmChatCompletionsWithAgent",
  VllmEmbeddingsWithDefaultAgent: "vllmEmbeddingsWithDefaultAgent",
  VllmEmbeddingsWithAgent: "vllmEmbeddingsWithAgent",

  // Proxy Routes - Ollama
  OllamaChatCompletionsWithDefaultAgent:
    "ollamaChatCompletionsWithDefaultAgent",
  OllamaChatCompletionsWithAgent: "ollamaChatCompletionsWithAgent",
  OllamaEmbeddingsWithDefaultAgent: "ollamaEmbeddingsWithDefaultAgent",
  OllamaEmbeddingsWithAgent: "ollamaEmbeddingsWithAgent",
  // Proxy Routes - Ollama Native (/api/chat)
  OllamaNativeChatWithDefaultAgent: "ollamaNativeChatWithDefaultAgent",
  OllamaNativeChatWithAgent: "ollamaNativeChatWithAgent",
  // Proxy Routes - Zhipu AI
  ZhipuaiChatCompletionsWithDefaultAgent:
    "zhipuaiChatCompletionsWithDefaultAgent",
  ZhipuaiChatCompletionsWithAgent: "zhipuaiChatCompletionsWithAgent",
  ZhipuaiEmbeddingsWithDefaultAgent: "zhipuaiEmbeddingsWithDefaultAgent",
  ZhipuaiEmbeddingsWithAgent: "zhipuaiEmbeddingsWithAgent",

  // Proxy Routes - DeepSeek
  DeepSeekChatCompletionsWithDefaultAgent:
    "deepseekChatCompletionsWithDefaultAgent",
  DeepSeekChatCompletionsWithAgent: "deepseekChatCompletionsWithAgent",

  // Proxy Routes - Archestra
  ArchestraChatCompletionsWithDefaultAgent:
    "archestraChatCompletionsWithDefaultAgent",
  ArchestraChatCompletionsWithAgent: "archestraChatCompletionsWithAgent",

  // Proxy Routes - Kimi (Moonshot AI)
  KimiChatCompletionsWithDefaultAgent: "kimiChatCompletionsWithDefaultAgent",
  KimiChatCompletionsWithAgent: "kimiChatCompletionsWithAgent",

  // Proxy Routes - Kimi Code (membership plans)
  KimiCodeChatCompletionsWithDefaultAgent:
    "kimiCodeChatCompletionsWithDefaultAgent",
  KimiCodeChatCompletionsWithAgent: "kimiCodeChatCompletionsWithAgent",

  // Proxy Routes - AWS Bedrock
  BedrockConverseWithDefaultAgent: "bedrockConverseWithDefaultAgent",
  BedrockConverseWithAgent: "bedrockConverseWithAgent",
  BedrockConverseStreamWithDefaultAgent:
    "bedrockConverseStreamWithDefaultAgent",
  BedrockConverseStreamWithAgent: "bedrockConverseStreamWithAgent",
  // AI SDK compatible routes (model ID in URL)
  BedrockConverseWithDefaultAgentAndModel:
    "bedrockConverseWithDefaultAgentAndModel",
  BedrockConverseStreamWithDefaultAgentAndModel:
    "bedrockConverseStreamWithDefaultAgentAndModel",
  BedrockConverseWithAgentAndModel: "bedrockConverseWithAgentAndModel",
  BedrockConverseStreamWithAgentAndModel:
    "bedrockConverseStreamWithAgentAndModel",
  // Native InvokeModel routes (Anthropic Messages wire format, model ID in URL)
  BedrockInvokeWithDefaultAgentAndModel:
    "bedrockInvokeWithDefaultAgentAndModel",
  BedrockInvokeWithAgentAndModel: "bedrockInvokeWithAgentAndModel",
  BedrockEmbeddingsWithDefaultAgent: "bedrockEmbeddingsWithDefaultAgent",
  BedrockEmbeddingsWithAgent: "bedrockEmbeddingsWithAgent",
  BedrockCountTokensWithDefaultAgentAndModel:
    "bedrockCountTokensWithDefaultAgentAndModel",
  BedrockCountTokensWithAgentAndModel: "bedrockCountTokensWithAgentAndModel",
  BedrockInvokeStreamWithDefaultAgentAndModel:
    "bedrockInvokeStreamWithDefaultAgentAndModel",
  BedrockInvokeStreamWithAgentAndModel: "bedrockInvokeStreamWithAgentAndModel",
  // OpenAI-compatible routes (translate OpenAI chat/completions ↔ Converse)
  BedrockOpenaiChatCompletionsWithDefaultAgent:
    "bedrockOpenaiChatCompletionsWithDefaultAgent",
  BedrockOpenaiChatCompletionsWithAgent:
    "bedrockOpenaiChatCompletionsWithAgent",
  BedrockOpenaiListModelsWithDefaultAgent:
    "bedrockOpenaiListModelsWithDefaultAgent",
  BedrockOpenaiListModelsWithAgent: "bedrockOpenaiListModelsWithAgent",

  // Proxy Routes - MiniMax
  MinimaxChatCompletionsWithDefaultAgent:
    "minimaxChatCompletionsWithDefaultAgent",
  MinimaxChatCompletionsWithAgent: "minimaxChatCompletionsWithAgent",

  // Proxy Routes - GitHub Copilot
  GithubCopilotChatCompletionsWithDefaultAgent:
    "githubCopilotChatCompletionsWithDefaultAgent",
  GithubCopilotChatCompletionsWithAgent:
    "githubCopilotChatCompletionsWithAgent",
  GithubCopilotListModelsWithDefaultAgent:
    "githubCopilotListModelsWithDefaultAgent",
  GithubCopilotListModelsWithAgent: "githubCopilotListModelsWithAgent",

  // Proxy Routes - GitHub Copilot Responses API (the surface Copilot's
  // Codex/GPT-5.x models are served on; they reject /chat/completions)
  GithubCopilotMessagesWithDefaultAgent:
    "githubCopilotMessagesWithDefaultAgent",
  GithubCopilotMessagesWithAgent: "githubCopilotMessagesWithAgent",
  GithubCopilotCountTokensWithDefaultAgent:
    "githubCopilotCountTokensWithDefaultAgent",
  GithubCopilotCountTokensWithAgent: "githubCopilotCountTokensWithAgent",
  GithubCopilotResponsesWithDefaultAgent:
    "githubCopilotResponsesWithDefaultAgent",
  GithubCopilotResponsesWithAgent: "githubCopilotResponsesWithAgent",

  // GitHub Copilot device-flow sign-in (creates personal provider keys)
  GithubCopilotDeviceAuthStart: "githubCopilotDeviceAuthStart",
  GithubCopilotDeviceAuthPoll: "githubCopilotDeviceAuthPoll",

  // Proxy Routes - Microsoft 365 Copilot
  Microsoft365CopilotChatCompletionsWithDefaultAgent:
    "microsoft365CopilotChatCompletionsWithDefaultAgent",
  Microsoft365CopilotChatCompletionsWithAgent:
    "microsoft365CopilotChatCompletionsWithAgent",
  Microsoft365CopilotListModelsWithDefaultAgent:
    "microsoft365CopilotListModelsWithDefaultAgent",
  Microsoft365CopilotListModelsWithAgent:
    "microsoft365CopilotListModelsWithAgent",

  // Microsoft 365 Copilot device-flow sign-in (creates personal provider keys)
  Microsoft365CopilotDeviceAuthStart: "microsoft365CopilotDeviceAuthStart",
  Microsoft365CopilotDeviceAuthPoll: "microsoft365CopilotDeviceAuthPoll",

  // OpenAI "ChatGPT subscription" (Codex) device-flow sign-in — connects a
  // ChatGPT/Codex subscription as an OpenAI provider credential
  OpenaiCodexDeviceAuthStart: "openaiCodexDeviceAuthStart",
  OpenaiCodexDeviceAuthPoll: "openaiCodexDeviceAuthPoll",

  // xAI "SuperGrok" device-flow sign-in — connects a SuperGrok
  // subscription as an xAI provider credential
  XaiSubscriptionDeviceAuthStart: "xaiSubscriptionDeviceAuthStart",
  XaiSubscriptionDeviceAuthPoll: "xaiSubscriptionDeviceAuthPoll",

  // Proxy Routes - Azure AI Foundry
  AzureChatCompletionsWithDefaultAgent: "azureChatCompletionsWithDefaultAgent",
  AzureChatCompletionsWithAgent: "azureChatCompletionsWithAgent",
  AzureResponsesWithDefaultAgent: "azureResponsesWithDefaultAgent",
  AzureResponsesWithAgent: "azureResponsesWithAgent",
  AzureRealtimeTurnWithDefaultAgent: "azureRealtimeTurnWithDefaultAgent",
  AzureRealtimeTurnWithAgent: "azureRealtimeTurnWithAgent",
  AzureImagesWithDefaultAgent: "azureImagesWithDefaultAgent",
  AzureImagesWithAgent: "azureImagesWithAgent",
  AzureDecisionsWithDefaultAgent: "azureDecisionsWithDefaultAgent",
  AzureDecisionsWithAgent: "azureDecisionsWithAgent",
  AzureRerankWithDefaultAgent: "azureRerankWithDefaultAgent",
  AzureRerankWithAgent: "azureRerankWithAgent",
  AzureParseWithDefaultAgent: "azureParseWithDefaultAgent",
  AzureParseWithAgent: "azureParseWithAgent",
  AzureImageEditsWithDefaultAgent: "azureImageEditsWithDefaultAgent",
  AzureImageEditsWithAgent: "azureImageEditsWithAgent",
  AzureCreateFile: "azureCreateFile",
  AzureCreateFileWithAgent: "azureCreateFileWithAgent",
  AzureListFiles: "azureListFiles",
  AzureListFilesWithAgent: "azureListFilesWithAgent",
  AzureRetrieveFile: "azureRetrieveFile",
  AzureRetrieveFileWithAgent: "azureRetrieveFileWithAgent",
  AzureFileContent: "azureFileContent",
  AzureFileContentWithAgent: "azureFileContentWithAgent",
  AzureDeleteFile: "azureDeleteFile",
  AzureDeleteFileWithAgent: "azureDeleteFileWithAgent",
  AzureEmbeddingsWithDefaultAgent: "azureEmbeddingsWithDefaultAgent",
  AzureEmbeddingsWithAgent: "azureEmbeddingsWithAgent",

  // Chat Routes
  StreamChat: "streamChat",
  ResolveChatMcpElicitation: "resolveChatMcpElicitation",
  StopChatStream: "stopChatStream",
  CancelChatMcpTask: "cancelChatMcpTask",
  GetActiveChatRun: "getActiveChatRun",
  GetChatConversations: "getChatConversations",
  GetDeletedChatConversations: "getDeletedChatConversations",
  GetChatConversation: "getChatConversation",
  GetChatOpenappaStatus: "getChatOpenappaStatus",
  GetChatConversationFiles: "getChatConversationFiles",
  GetChatAgentMcpTools: "getChatAgentMcpTools",
  CreateChatConversation: "createChatConversation",
  ForkChatConversation: "forkChatConversation",
  UpdateChatConversation: "updateChatConversation",
  SetConversationHooksDebug: "setConversationHooksDebug",
  MarkChatConversationRead: "markChatConversationRead",
  DeleteChatConversation: "deleteChatConversation",
  RestoreChatConversation: "restoreChatConversation",
  ClearChatConversationErrors: "clearChatConversationErrors",
  CompactChatConversation: "compactChatConversation",
  GenerateChatConversationTitle: "generateChatConversationTitle",
  GetChatMcpTools: "getChatMcpTools",
  UpdateChatMessage: "updateChatMessage",
  SetChatMessageFeedback: "setChatMessageFeedback",
  GetConversationEnabledTools: "getConversationEnabledTools",
  UpdateConversationEnabledTools: "updateConversationEnabledTools",
  DeleteConversationEnabledTools: "deleteConversationEnabledTools",
  GetChatAttachmentContent: "getChatAttachmentContent",
  DeleteChatAttachment: "deleteChatAttachment",
  GetLlmModels: "getLlmModels",
  GetModelPools: "getModelPools",
  GetAvailableModelPools: "getAvailableModelPools",
  CreateModelPool: "createModelPool",
  UpdateModelPool: "updateModelPool",
  DeleteModelPool: "deleteModelPool",
  GetLlmProviderModelLabelValues: "llmProviderModelLabelValues",
  GetLlmProviderModelLabelKeys: "llmProviderModelLabelKeys",
  SyncLlmModels: "syncLlmModels",

  // LLM Provider API Key Routes
  GetLlmProviderApiKeys: "getLlmProviderApiKeys",
  GetLlmProviderApiKeyLabelValues: "llmProviderApiKeyLabelValues",
  GetLlmProviderApiKeyLabelKeys: "llmProviderApiKeyLabelKeys",
  GetAvailableLlmProviderApiKeys: "getAvailableLlmProviderApiKeys",
  CreateLlmProviderApiKey: "createLlmProviderApiKey",
  GetLlmProviderApiKey: "getLlmProviderApiKey",
  UpdateLlmProviderApiKey: "updateLlmProviderApiKey",
  ReconnectLlmProviderApiKey: "reconnectLlmProviderApiKey",
  DeleteLlmProviderApiKey: "deleteLlmProviderApiKey",
  BulkDeleteLlmProviderApiKeys: "bulkDeleteLlmProviderApiKeys",

  // User API Key Routes
  GetApiKeys: "getApiKeys",
  GetApiKey: "getApiKey",
  CreateApiKey: "createApiKey",
  DeleteApiKey: "deleteApiKey",
  BulkDeleteApiKeys: "bulkDeleteApiKeys",

  // Service Account Routes
  GetServiceAccounts: "getServiceAccounts",
  GetServiceAccountLabelValues: "serviceAccountLabelValues",
  GetServiceAccountLabelKeys: "serviceAccountLabelKeys",
  GetServiceAccount: "getServiceAccount",
  GetServiceAccountOwnedResources: "getServiceAccountOwnedResources",
  CreateServiceAccount: "createServiceAccount",
  UpdateServiceAccount: "updateServiceAccount",
  DeleteServiceAccount: "deleteServiceAccount",
  BulkDeleteServiceAccounts: "bulkDeleteServiceAccounts",
  BulkSetServiceAccountsDisabled: "bulkSetServiceAccountsDisabled",
  CreateServiceAccountToken: "createServiceAccountToken",
  UpdateServiceAccountToken: "updateServiceAccountToken",
  DeleteServiceAccountToken: "deleteServiceAccountToken",
  GetServiceAccountFederatedCredentials:
    "getServiceAccountFederatedCredentials",
  CreateServiceAccountFederatedCredential:
    "createServiceAccountFederatedCredential",
  UpdateServiceAccountFederatedCredential:
    "updateServiceAccountFederatedCredential",
  DeleteServiceAccountFederatedCredential:
    "deleteServiceAccountFederatedCredential",
  GetMyServiceAccountDelegations: "getMyServiceAccountDelegations",
  ApproveServiceAccountDelegation: "approveServiceAccountDelegation",
  RevokeServiceAccountDelegation: "revokeServiceAccountDelegation",
  ExchangeWorkloadIdentityToken: "exchangeWorkloadIdentityToken",
  GetSpiffeDiscoveryDocument: "getSpiffeDiscoveryDocument",
  GetSpiffeJwks: "getSpiffeJwks",
  GetSpiffeTrustBundle: "getSpiffeTrustBundle",
  GetWorkloadGrantIssuerDiscoveryDocument:
    "getWorkloadGrantIssuerDiscoveryDocument",
  GetWorkloadGrantIssuerMetadata: "getWorkloadGrantIssuerMetadata",
  GetWorkloadGrantIssuerJwks: "getWorkloadGrantIssuerJwks",

  // Agent Runtime
  GetAgentRuntimePreflight: "getAgentRuntimePreflight",
  GetAgentRuntimeAccount: "getAgentRuntimeAccount",
  UpdateAgentRuntimeAccount: "updateAgentRuntimeAccount",
  ClearAgentRuntimeAccount: "clearAgentRuntimeAccount",
  GetClaudeCodeAccount: "getClaudeCodeAccount",
  StartClaudeCodeSignIn: "startClaudeCodeSignIn",
  CompleteClaudeCodeSignIn: "completeClaudeCodeSignIn",
  DisconnectClaudeCodeAccount: "disconnectClaudeCodeAccount",
  GetMyClaudeCodeAccount: "getMyClaudeCodeAccount",
  StartMyClaudeCodeSignIn: "startMyClaudeCodeSignIn",
  CompleteMyClaudeCodeSignIn: "completeMyClaudeCodeSignIn",
  DisconnectMyClaudeCodeAccount: "disconnectMyClaudeCodeAccount",
  GetClaudeCodeModels: "getClaudeCodeModels",
  SetAgentRuntimeCredential: "setAgentRuntimeCredential",
  DeleteAgentRuntimeCredential: "deleteAgentRuntimeCredential",
  ListRuntimeCredentials: "listRuntimeCredentials",
  StartGitHubUserConnection: "startGitHubUserConnection",
  CompleteGitHubUserConnection: "completeGitHubUserConnection",
  ExchangeGitHubActionsToken: "exchangeGitHubActionsToken",
  CreateRuntimeCredential: "createRuntimeCredential",
  GetRuntimeCredentialUsage: "getRuntimeCredentialUsage",
  UpdateRuntimeCredential: "updateRuntimeCredential",
  DeleteRuntimeCredential: "deleteRuntimeCredential",
  SetPersonalRuntimeCredentialConnection:
    "setPersonalRuntimeCredentialConnection",
  DeletePersonalRuntimeCredentialConnection:
    "deletePersonalRuntimeCredentialConnection",
  SetOrganizationRuntimeCredentialConnection:
    "setOrganizationRuntimeCredentialConnection",
  DeleteOrganizationRuntimeCredentialConnection:
    "deleteOrganizationRuntimeCredentialConnection",
  GetAgentRuns: "getAgentRuns",
  StartAgentRun: "startAgentRun",
  GetMyAgentRuns: "getMyAgentRuns",
  GetMyAgentRun: "getMyAgentRun",
  GetAgentRunOpenappaReview: "getAgentRunOpenappaReview",
  DecideAgentRunOpenappaReview: "decideAgentRunOpenappaReview",
  UpdateAgentRun: "updateAgentRun",
  CancelAgentRun: "cancelAgentRun",
  ContinueAgentRun: "continueAgentRun",
  DeleteAgentWorkspace: "deleteAgentWorkspace",
  ReadAgentWorkspaceFile: "readAgentWorkspaceFile",
  WriteAgentWorkspaceFile: "writeAgentWorkspaceFile",
  StartAgentWorkspaceTransfer: "startAgentWorkspaceTransfer",
  DownloadAgentWorkspaceTransfer: "downloadAgentWorkspaceTransfer",
  UploadAgentWorkspaceTransfer: "uploadAgentWorkspaceTransfer",
  DeleteAgentRun: "deleteAgentRun",
  BulkDeleteAgentRuns: "bulkDeleteAgentRuns",
  BulkCancelAgentRuns: "bulkCancelAgentRuns",
  BulkDeleteAgentWorkspaces: "bulkDeleteAgentWorkspaces",

  // Saved browser login routes (Playwright)
  GetBrowserStorageStates: "getBrowserStorageStates",
  DeleteBrowserStorageState: "deleteBrowserStorageState",

  // Virtual API Key Routes
  GetAllVirtualApiKeys: "getAllVirtualApiKeys",
  GetVirtualApiKeyLabelValues: "virtualApiKeyLabelValues",
  GetVirtualApiKeyLabelKeys: "virtualApiKeyLabelKeys",
  GetVirtualApiKey: "getVirtualApiKey",
  GetVirtualApiKeyValue: "getVirtualApiKeyValue",
  CreateVirtualApiKey: "createVirtualApiKey",
  UpdateVirtualApiKey: "updateVirtualApiKey",
  DeleteVirtualApiKey: "deleteVirtualApiKey",
  BulkDeleteVirtualApiKeys: "bulkDeleteVirtualApiKeys",

  // Unified OAuth Client Routes
  GetOauthClients: "getOauthClients",
  GetOauthClient: "getOauthClient",
  GetOauthClientFederatedCredentials: "getOauthClientFederatedCredentials",
  CreateOauthClientFederatedCredential: "createOauthClientFederatedCredential",
  UpdateOauthClientFederatedCredential: "updateOauthClientFederatedCredential",
  DeleteOauthClientFederatedCredential: "deleteOauthClientFederatedCredential",
  GetWorkloadIdentityProviders: "getWorkloadIdentityProviders",
  GetWorkloadIdentityProvider: "getWorkloadIdentityProvider",
  CreateWorkloadIdentityProvider: "createWorkloadIdentityProvider",
  UpdateWorkloadIdentityProvider: "updateWorkloadIdentityProvider",
  DeleteWorkloadIdentityProvider: "deleteWorkloadIdentityProvider",
  GetOauthClientWorkloadAgents: "getOauthClientWorkloadAgents",
  DeleteOauthClientWorkloadAgent: "deleteOauthClientWorkloadAgent",
  GetOauthClientLabelKeys: "oauthClientLabelKeys",
  GetOauthClientLabelValues: "oauthClientLabelValues",
  CreateOauthClient: "createOauthClient",
  UpdateOauthClient: "updateOauthClient",
  RotateOauthClientSecret: "rotateOauthClientSecret",
  DeleteOauthClient: "deleteOauthClient",
  BulkDeleteOauthClients: "bulkDeleteOauthClients",

  // Models with API Keys Routes
  GetModelsWithApiKeys: "getModelsWithApiKeys",
  GetLlmModelIdsByKey: "getLlmModelIdsByKey",
  GetLlmModelOptions: "getLlmModelOptions",
  UpdateModel: "updateModel",
  DeleteModel: "deleteModel",
  PreviewModelCostBackfill: "previewModelCostBackfill",
  StartModelCostBackfill: "startModelCostBackfill",
  GetModelCostBackfill: "getModelCostBackfill",
  BulkUpdateModels: "bulkUpdateModels",

  // Limits Routes
  GetLimits: "getLimits",
  GetLimitLabelValues: "limitLabelValues",
  GetLimitLabelKeys: "limitLabelKeys",
  CreateLimit: "createLimit",
  GetLimit: "getLimit",
  UpdateLimit: "updateLimit",
  ResetLimitUsage: "resetLimitUsage",
  DeleteLimit: "deleteLimit",
  BulkDeleteLimits: "bulkDeleteLimits",

  // Per-environment default user limits
  ListDefaultUserLimits: "listDefaultUserLimits",
  CreateDefaultUserLimit: "createDefaultUserLimit",
  UpdateDefaultUserLimit: "updateDefaultUserLimit",
  DeleteDefaultUserLimit: "deleteDefaultUserLimit",
  ListUserLimitUsage: "listUserLimitUsage",
  ResetUserLimitUsage: "resetUserLimitUsage",

  // Onboarding Routes
  GetOnboardingSeenNavItems: "getOnboardingSeenNavItems",
  MarkOnboardingNavItemsSeen: "markOnboardingNavItemsSeen",
  GetFirstRunSetup: "getFirstRunSetup",
  CompleteFirstRunSetup: "completeFirstRunSetup",

  // Organization Routes
  GetOrganization: "getOrganization",
  GetOrganizationDefaultModel: "getOrganizationDefaultModel",
  GetOnboardingStatus: "getOnboardingStatus",
  GetMemberSignupStatus: "getMemberSignupStatus",
  GetOrganizationMemberOptions: "getOrganizationMemberOptions",
  GetOrganizationMember: "getOrganizationMember",
  DeletePendingSignupMember: "deletePendingSignupMember",
  ScimGetServiceProviderConfig: "scimGetServiceProviderConfig",
  ScimListSchemas: "scimListSchemas",
  ScimGetSchema: "scimGetSchema",
  ScimListResourceTypes: "scimListResourceTypes",
  ScimGetResourceType: "scimGetResourceType",
  ScimListUsers: "scimListUsers",
  ScimGetUser: "scimGetUser",
  ScimCreateUser: "scimCreateUser",
  ScimReplaceUser: "scimReplaceUser",
  ScimPatchUser: "scimPatchUser",
  ScimDeleteUser: "scimDeleteUser",
  CompleteOnboarding: "completeOnboarding",

  // Appearance Settings Routes
  GetAppearanceSettings: "getAppearanceSettings",
  UpdateAppearanceSettings: "updateAppearanceSettings",

  // Security Settings Routes
  UpdateSecuritySettings: "updateSecuritySettings",

  // MCP Settings Routes (organization-level)
  UpdateMcpSettings: "updateMcpSettings",

  // Skills Settings Routes (organization-level)
  UpdateSkillsSettings: "updateSkillsSettings",

  // Agent Settings Routes (organization-level)
  UpdateAgentSettings: "updateAgentSettings",
  GetMcpRuntimeTiers: "getMcpRuntimeTiers",
  UpdateMcpRuntimeTiers: "updateMcpRuntimeTiers",
  GetAgentRuntimeTiers: "getAgentRuntimeTiers",
  GetDefaultModelRuntimeDependents: "getDefaultModelRuntimeDependents",

  // Auth Settings Routes (organization-level)
  UpdateAuthSettings: "updateAuthSettings",

  // Connection Settings Routes (organization-level)
  UpdateConnectionSettings: "updateConnectionSettings",

  // Integration catalog customization (organization-level)
  UpdateIntegrationSettings: "updateIntegrationSettings",

  // Org-level deployment environments
  ListEnvironments: "listEnvironments",
  GetEnvironment: "getEnvironment",
  ListEnvironmentPlaywrightBrowsers: "listEnvironmentPlaywrightBrowsers",
  GetEnvironmentLabelValues: "environmentLabelValues",
  GetEnvironmentLabelKeys: "environmentLabelKeys",
  CreateEnvironment: "createEnvironment",
  UpdateEnvironment: "updateEnvironment",
  DeleteEnvironment: "deleteEnvironment",
  BulkDeleteEnvironments: "bulkDeleteEnvironments",
  UpdateDefaultEnvironment: "updateDefaultEnvironment",
  UpdateKubernetesDefaults: "updateKubernetesDefaults",
  UpdateEnvironmentResourceDefaults: "updateEnvironmentResourceDefaults",
  GetK8sCapabilities: "getK8sCapabilities",

  // GitHub App Configuration Routes
  ListGithubAppConfigs: "listGithubAppConfigs",
  CreateGithubAppConfig: "createGithubAppConfig",
  GetGithubAppConfig: "getGithubAppConfig",
  UpdateGithubAppConfig: "updateGithubAppConfig",
  DeleteGithubAppConfig: "deleteGithubAppConfig",

  // Stored GitHub personal access tokens
  ListGitCredentials: "listGitCredentials",
  CreateGitlabToken: "createGitlabToken",
  ListGitCredentialRepositories: "listGitCredentialRepositories",
  ListGitCredentialNamespaces: "listGitCredentialNamespaces",
  ListGithubPats: "listGithubPats",
  CreateGithubPat: "createGithubPat",
  UpdateGithubPat: "updateGithubPat",
  DeleteGithubPat: "deleteGithubPat",

  // Blob providers (organization object storage destinations)
  ListBlobProviders: "listBlobProviders",
  CreateBlobProvider: "createBlobProvider",
  UpdateBlobProvider: "updateBlobProvider",
  DeleteBlobProvider: "deleteBlobProvider",
  TestBlobProvider: "testBlobProvider",

  // Log archive (old LLM and MCP log content moved to a blob provider)
  GetLogArchive: "getLogArchive",
  UpdateLogArchive: "updateLogArchive",

  // Scheduled cost exports to blob providers
  ListCostExports: "listCostExports",
  CreateCostExport: "createCostExport",
  UpdateCostExport: "updateCostExport",
  DeleteCostExport: "deleteCostExport",
  RunCostExport: "runCostExport",

  // Knowledge Settings Routes (organization-level)
  UpdateKnowledgeSettings: "updateKnowledgeSettings",
  DropEmbeddingConfig: "dropEmbeddingConfig",
  TestEmbeddingConnection: "testEmbeddingConnection",
  TestRerankerConnection: "testRerankerConnection",
  TestOcrConnection: "testOcrConnection",
  GetKeywordRankingStatus: "getKeywordRankingStatus",

  // Identity Provider Routes
  GetPublicIdentityProviders: "getPublicIdentityProviders",
  GetIdentityProviders: "getIdentityProviders",
  GetIdentityProviderTeamSyncOptions: "getIdentityProviderTeamSyncOptions",
  GetIdentityProvider: "getIdentityProvider",
  GetIdentityProviderLatestIdTokenClaims:
    "getIdentityProviderLatestIdTokenClaims",
  GetIdentityProviderLinkStatus: "getIdentityProviderLinkStatus",
  CreateIdentityProvider: "createIdentityProvider",
  UpdateIdentityProvider: "updateIdentityProvider",
  DeleteIdentityProvider: "deleteIdentityProvider",
  GetIdentityProviderIdpLogoutUrl: "getIdentityProviderIdpLogoutUrl",

  // Member Routes
  GetMemberDefaultAgent: "getMemberDefaultAgent",
  UpdateMemberDefaultAgent: "updateMemberDefaultAgent",

  // User Routes
  GetUserPermissionSources: "getUserPermissionSources",
  GetUserPermissions: "getUserPermissions",
  GetImpersonableUsers: "getImpersonableUsers",

  // Team Token Routes

  // User Token Routes (Personal Tokens)
  GetUserToken: "getUserToken",
  GetUserTokenValue: "getUserTokenValue",
  RotateUserToken: "rotateUserToken",

  // Statistics Routes
  GetTeamStatistics: "getTeamStatistics",
  GetModelUsage: "getModelUsage",
  GetMyModelUsage: "getMyModelUsage",
  GetProxyCostStatistics: "getProxyCostStatistics",
  GetAgentStatistics: "getAgentStatistics",
  GetModelStatistics: "getModelStatistics",
  GetUserStatistics: "getUserStatistics",
  GetMyStatistics: "getMyStatistics",
  GetMyUsageBreakdown: "getMyUsageBreakdown",
  GetAppStatistics: "getAppStatistics",
  GetSkillStatistics: "getSkillStatistics",
  GetOverviewStatistics: "getOverviewStatistics",
  GetCostStatistics: "getCostStatistics",
  GetCostSavingsStatistics: "getCostSavingsStatistics",
  GetMcpToolCallUsage: "getMcpToolCallUsage",
  GetAppUsage: "getAppUsage",
  GetSkillUsage: "getSkillUsage",
  GetLlmUsage: "getLlmUsage",
  GetAgentUsage: "getAgentUsage",

  // Secrets Routes
  GetSecretsType: "getSecretsType",
  CheckSecretsConnectivity: "checkSecretsConnectivity",

  // Incoming Email Routes
  GetIncomingEmailStatus: "getIncomingEmailStatus",
  SetupIncomingEmailWebhook: "setupIncomingEmailWebhook",
  RenewIncomingEmailSubscription: "renewIncomingEmailSubscription",
  DeleteIncomingEmailSubscription: "deleteIncomingEmailSubscription",
  GetAgentEmailAddress: "getAgentEmailAddress",

  // ChatOps Routes
  GetJiraChatOpsConfig: "getJiraChatOpsConfig",
  UpdateJiraChatOpsConfig: "updateJiraChatOpsConfig",
  CreateJiraChatOpsBot: "createJiraChatOpsBot",
  UpdateJiraChatOpsBot: "updateJiraChatOpsBot",
  DeleteJiraChatOpsBot: "deleteJiraChatOpsBot",
  ListJiraChatOpsProjects: "listJiraChatOpsProjects",
  CreateJiraChatOpsBinding: "createJiraChatOpsBinding",
  GetChatOpsStatus: "getChatOpsStatus",
  ListChatOpsBindings: "listChatOpsBindings",
  DeleteChatOpsBinding: "deleteChatOpsBinding",
  UpdateChatOpsBinding: "updateChatOpsBinding",
  BulkUpdateChatOpsBindings: "bulkUpdateChatOpsBindings",
  ListChatOpsCommands: "listChatOpsCommands",
  CreateChatOpsCommand: "createChatOpsCommand",
  UpdateChatOpsCommand: "updateChatOpsCommand",
  DeleteChatOpsCommand: "deleteChatOpsCommand",
  ApplyChatOpsBindingPlan: "applyChatOpsBindingPlan",
  CreateChatOpsDmBinding: "createChatOpsDmBinding",
  UpdateChatOpsConfigInQuickstart: "updateChatOpsConfigInQuickstart",
  GetMsTeamsChatOpsConfig: "getMsTeamsChatOpsConfig",
  UpdateSlackChatOpsConfig: "updateSlackChatOpsConfig",
  GetSlackChatOpsConfig: "getSlackChatOpsConfig",
  ListSlackAgentBots: "listSlackAgentBots",
  UpdateSlackAgentBot: "updateSlackAgentBot",
  DeleteSlackAgentBot: "deleteSlackAgentBot",
  UpdateSlackAppConfigToken: "updateSlackAppConfigToken",
  CreateSlackAgentBotApp: "createSlackAgentBotApp",
  CreateSlackRouterBotApp: "createSlackRouterBotApp",
  MigrateSlackApps: "migrateSlackApps",
  ConvertSlackAppToAgentBot: "convertSlackAppToAgentBot",
  ListSlackAgentBotChannels: "listSlackAgentBotChannels",
  JoinSlackAgentBotChannel: "joinSlackAgentBotChannel",
  ListSlackRouterBotChannels: "listSlackRouterBotChannels",
  JoinSlackRouterBotChannel: "joinSlackRouterBotChannel",
  UpdateTelegramChatOpsConfig: "updateTelegramChatOpsConfig",
  GetTelegramChatOpsConfig: "getTelegramChatOpsConfig",
  LinkTelegramChatOpsAccount: "linkTelegramChatOpsAccount",
  UnlinkTelegramChatOpsAccount: "unlinkTelegramChatOpsAccount",
  GenerateTelegramLinkCode: "generateTelegramLinkCode",
  ConnectNgrok: "connectNgrok",
  DisconnectNgrok: "disconnectNgrok",
  GetNgrokConfig: "getNgrokConfig",
  RefreshChatOpsChannelDiscovery: "refreshChatOpsChannelDiscovery",

  // Knowledge Base Routes
  GetKnowledgeBases: "getKnowledgeBases",
  GetKnowledgeBaseLabelValues: "knowledgeBaseLabelValues",
  GetKnowledgeBaseLabelKeys: "knowledgeBaseLabelKeys",
  CreateKnowledgeBase: "createKnowledgeBase",
  GetKnowledgeBase: "getKnowledgeBase",
  UpdateKnowledgeBase: "updateKnowledgeBase",
  DeleteKnowledgeBase: "deleteKnowledgeBase",
  BulkDeleteKnowledgeBases: "bulkDeleteKnowledgeBases",
  RestoreKnowledgeBase: "restoreKnowledgeBase",
  PermanentlyDeleteKnowledgeBase: "permanentlyDeleteKnowledgeBase",
  GetKnowledgeBaseHealth: "getKnowledgeBaseHealth",

  // Knowledge Base Connector Routes
  GetConnectors: "getConnectors",
  GetConnectorLabelValues: "connectorLabelValues",
  GetConnectorLabelKeys: "connectorLabelKeys",
  CreateConnector: "createConnector",
  GetConnector: "getConnector",
  GetConnectorDocuments: "getConnectorDocuments",
  GetConnectorDocument: "getConnectorDocument",
  UpdateConnector: "updateConnector",
  DeleteConnector: "deleteConnector",
  BulkUpdateConnectors: "bulkUpdateConnectors",
  BulkDeleteConnectors: "bulkDeleteConnectors",
  RestoreConnector: "restoreConnector",
  PermanentlyDeleteConnector: "permanentlyDeleteConnector",
  DeleteConnectorDocument: "deleteConnectorDocument",
  BulkDeleteConnectorDocuments: "bulkDeleteConnectorDocuments",
  SyncConnector: "syncConnector",
  TriggerPermissionSync: "triggerPermissionSync",
  GetPermissionSyncCoverage: "getPermissionSyncCoverage",
  GetConnectorUserGroups: "getConnectorUserGroups",
  UpsertConnectorMemberOverride: "upsertConnectorMemberOverride",
  DeleteConnectorMemberOverride: "deleteConnectorMemberOverride",
  ForceResyncConnector: "forceResyncConnector",
  TestConnectorConnection: "testConnectorConnection",
  StartGoogleDriveConnectorOAuth: "startGoogleDriveConnectorOAuth",
  CompleteGoogleDriveConnectorOAuth: "completeGoogleDriveConnectorOAuth",

  // Connector Knowledge Base Assignment Routes
  AssignConnectorToKnowledgeBases: "assignConnectorToKnowledgeBases",
  UnassignConnectorFromKnowledgeBase: "unassignConnectorFromKnowledgeBase",
  GetConnectorKnowledgeBases: "getConnectorKnowledgeBases",

  // Connector Run Routes
  GetConnectorRuns: "getConnectorRuns",
  GetConnectorRun: "getConnectorRun",
  CancelConnectorRun: "cancelConnectorRun",

  // Knowledge File Routes
  GetKnowledgeFiles: "getKnowledgeFiles",
  GetKnowledgeFileLabelValues: "knowledgeFileLabelValues",
  GetKnowledgeFileLabelKeys: "knowledgeFileLabelKeys",
  UpsertKnowledgeFile: "upsertKnowledgeFile",
  UploadKnowledgeFile: "uploadKnowledgeFile",
  GetKnowledgeFileContent: "getKnowledgeFileContent",
  DeleteKnowledgeFile: "deleteKnowledgeFile",
  UpdateKnowledgeFile: "updateKnowledgeFile",
  BulkDeleteKnowledgeFiles: "bulkDeleteKnowledgeFiles",
  IndexKnowledgeFiles: "indexKnowledgeFiles",
  GetKnowledgeDirectories: "getKnowledgeDirectories",
  CreateKnowledgeDirectory: "createKnowledgeDirectory",
  UpdateKnowledgeDirectory: "updateKnowledgeDirectory",
  DeleteKnowledgeDirectory: "deleteKnowledgeDirectory",
  BulkDeleteKnowledgeDirectories: "bulkDeleteKnowledgeDirectories",
  PromoteAttachmentToKnowledgeFile: "promoteAttachmentToKnowledgeFile",

  // Invitation Routes
  CheckInvitation: "checkInvitation",

  // Site Notification Routes
  GetSiteNotification: "getSiteNotification",
  GetSiteNotificationSettings: "getSiteNotificationSettings",
  CreateSiteNotification: "createSiteNotification",
  UpdateSiteNotification: "updateSiteNotification",
  DeleteSiteNotification: "deleteSiteNotification",

  // Agent Skill Routes
  GetSkills: "getSkills",
  GetSkillLabelValues: "skillLabelValues",
  GetSkillLabelKeys: "skillLabelKeys",
  GetExternalMcpSkills: "getExternalMcpSkills",
  GetExternalMcpSkill: "getExternalMcpSkill",
  GetExternalMcpSkillUsageStatistics: "getExternalMcpSkillUsageStatistics",
  CreateSkill: "createSkill",
  GetSkill: "getSkill",
  UpdateSkill: "updateSkill",
  DeleteSkill: "deleteSkill",
  BulkDeleteSkills: "bulkDeleteSkills",
  BulkRestoreSkills: "bulkRestoreSkills",
  BulkPermanentlyDeleteSkills: "bulkPermanentlyDeleteSkills",
  RestoreSkill: "restoreSkill",
  PermanentlyDeleteSkill: "permanentlyDeleteSkill",
  ResetSkill: "resetSkill",
  GetGuardrailsDeployment: "getGuardrailsDeployment",
  UpdateGuardrailsDeployment: "updateGuardrailsDeployment",
  GetAppaGithubSync: "getAppaGithubSync",
  GetAppaRepositoryProtection: "getAppaRepositoryProtection",
  GetAppaGithubAppGrants: "getAppaGithubAppGrants",
  GetAppaGithubAppPermissions: "getAppaGithubAppPermissions",
  GetAppaSelfService: "getAppaSelfService",
  GetOpenappaServerRulesFiles: "getOpenappaServerRulesFiles",
  GetOpenappaServerRulesSource: "getOpenappaServerRulesSource",
  ConfigureAppaGithubSync: "configureAppaGithubSync",
  CreateAppaGithubRepository: "createAppaGithubRepository",
  StartAppaGithubApp: "startAppaGithubApp",
  CompleteAppaGithubApp: "completeAppaGithubApp",
  StartCopilotGithubApp: "startCopilotGithubApp",
  ConnectCopilotGithubAppCredential: "connectCopilotGithubAppCredential",
  GetPendingCopilotGithubApp: "getPendingCopilotGithubApp",
  DiscardCopilotGithubApp: "discardCopilotGithubApp",
  InstallCopilotGithubApp: "installCopilotGithubApp",
  ValidateExistingCopilotGithubApp: "validateExistingCopilotGithubApp",
  ConnectExistingCopilotGithubApp: "connectExistingCopilotGithubApp",
  GetCopilotGithubAppKeySummary: "getCopilotGithubAppKeySummary",
  CheckCopilotGithubOrganization: "checkCopilotGithubOrganization",
  CompleteCopilotGithubApp: "completeCopilotGithubApp",
  GetPendingAppaGithubApp: "getPendingAppaGithubApp",
  DiscardAppaGithubApp: "discardAppaGithubApp",
  InstallAppaGithubApp: "installAppaGithubApp",
  GetAppaGithubAppAccounts: "getAppaGithubAppAccounts",
  GetAppaGithubAppRepositories: "getAppaGithubAppRepositories",
  GetAppaGithubRepositoryStatus: "getAppaGithubRepositoryStatus",
  UpdateAppaGithubSync: "updateAppaGithubSync",
  GetOpenappaBatteries: "getOpenappaBatteries",
  GetOpenappaBatteryPolicySource: "getOpenappaBatteryPolicySource",
  GetOpenappaBatterySource: "getOpenappaBatterySource",
  GetOpenappaEffectivePolicy: "getOpenappaEffectivePolicy",
  GetOpenappaBatteryMatches: "getOpenappaBatteryMatches",
  GetOpenappaBatteryInstall: "getOpenappaBatteryInstall",
  CreateOpenappaBatteryInstall: "createOpenappaBatteryInstall",
  UpdateOpenappaBatteryInstall: "updateOpenappaBatteryInstall",
  DeleteOpenappaBatteryInstall: "deleteOpenappaBatteryInstall",
  DeleteOpenappaBatteryInclude: "deleteOpenappaBatteryInclude",
  UploadOpenappaBatteryPackage: "uploadOpenappaBatteryPackage",
  DeleteOpenappaBatteryPackage: "deleteOpenappaBatteryPackage",
  SetOpenappaCredentialBinding: "setOpenappaCredentialBinding",
  GetOpenappaCredentialBindings: "getOpenappaCredentialBindings",
  GetOpenappaCredentialBinding: "getOpenappaCredentialBinding",
  GetOpenappaPolicyDeclarations: "getOpenappaPolicyDeclarations",
  ConsultOpenappaBatteryHelper: "consultOpenappaBatteryHelper",
  // white-label-ok: operation id for the builtin = "archestra" annotator route, a wire identifier
  AnnotateOpenappaToolWithArchestra: "annotateOpenappaToolWithArchestra",
  GetOpenAppaYells: "getOpenAppaYells",
  GetOpenAppaYellsSummary: "getOpenAppaYellsSummary",
  DownloadOpenAppaYell: "downloadOpenAppaYell",
  GetOpenAppaYell: "getOpenAppaYell",
  UpdateOpenAppaYell: "updateOpenAppaYell",
  GetOpenappaExternalConsults: "getOpenappaExternalConsults",
  GetOpenappaGuardrailEvents: "getOpenappaGuardrailEvents",
  GetOpenappaExternalConsultSources: "getOpenappaExternalConsultSources",
  GetOpenappaExternalConsult: "getOpenappaExternalConsult",
  GetOpenappaLabelChanges: "getOpenappaLabelChanges",
  GetOpenappaCoverageEntities: "getOpenappaCoverageEntities",
  GetOpenappaCoverageTools: "getOpenappaCoverageTools",
  GetOpenappaCoverageSummary: "getOpenappaCoverageSummary",
  GetOpenappaTrustAudience: "getOpenappaTrustAudience",
  GetOpenappaRemedies: "getOpenappaRemedies",
  GetOpenappaRemediesActivity: "getOpenappaRemediesActivity",
  UpdateSkillGithubSync: "updateSkillGithubSync",
  DiscoverGithubSkills: "discoverGithubSkills",
  SearchSkillCatalog: "searchSkillCatalog",
  PreviewGithubSkill: "previewGithubSkill",
  ImportGithubSkills: "importGithubSkills",
  GetSkillSourceRepos: "getSkillSourceRepos",
  GetSkillNames: "getSkillNames",

  // Plugin Routes
  GetPlugins: "getPlugins",
  GetPluginLabelValues: "pluginLabelValues",
  GetPluginLabelKeys: "pluginLabelKeys",
  CreatePlugin: "createPlugin",
  GetPlugin: "getPlugin",
  UpdatePlugin: "updatePlugin",
  DeletePlugin: "deletePlugin",
  RestorePlugin: "restorePlugin",
  GetPluginVersions: "getPluginVersions",
  GetPluginVersion: "getPluginVersion",
  PermanentlyDeletePlugin: "permanentlyDeletePlugin",
  PreviewGithubPlugin: "previewGithubPlugin",
  ImportGithubPlugin: "importGithubPlugin",
  PreviewGithubPluginUpdate: "previewGithubPluginUpdate",
  ApplyGithubPluginUpdate: "applyGithubPluginUpdate",
  DiscoverGithubPluginMarketplace: "discoverGithubPluginMarketplace",
  ImportGithubPluginMarketplace: "importGithubPluginMarketplace",
  UpdatePluginGithubSync: "updatePluginGithubSync",
  TriggerPluginGithubSync: "triggerPluginGithubSync",
  // Skills projected from plugin file trees
  GetPluginSkills: "getPluginSkills",
  GetPluginSkill: "getPluginSkill",
  GetPluginSkillUsageStatistics: "getPluginSkillUsageStatistics",
  GetSkillUsageStatistics: "getSkillUsageStatistics",
  GetSkillVersions: "getSkillVersions",
  GetSkillVersion: "getSkillVersion",
  EnableSkillToolDefaults: "enableSkillToolDefaults",
  GetSkillSandboxArtifact: "getSkillSandboxArtifact",
  GetSkillSandboxConversationArtifacts: "getSkillSandboxConversationArtifacts",
  CreateProject: "createProject",
  CreateProjectFromConversation: "createProjectFromConversation",
  GetProjects: "getProjects",
  GetProjectLabelValues: "projectLabelValues",
  GetProjectLabelKeys: "projectLabelKeys",
  GetProject: "getProject",
  UpdateProject: "updateProject",
  DeleteProject: "deleteProject",
  BulkDeleteProjects: "bulkDeleteProjects",
  RestoreProject: "restoreProject",
  PermanentlyDeleteProject: "permanentlyDeleteProject",
  GetProjectConversations: "getProjectConversations",
  GetProjectRuns: "getProjectRuns",
  GetProjectFiles: "getProjectFiles",
  UploadProjectFiles: "uploadProjectFiles",
  GetProjectInstructions: "getProjectInstructions",
  SetProjectInstructions: "setProjectInstructions",
  PinProject: "pinProject",
  UnpinProject: "unpinProject",
  GetProjectApps: "getProjectApps",
  LinkProjectApp: "linkProjectApp",
  UnlinkProjectApp: "unlinkProjectApp",
  DeleteSkillSandboxArtifact: "deleteSkillSandboxArtifact",
  UpdateSkillSandboxArtifactContent: "updateSkillSandboxArtifactContent",

  // Unified Logs
  GetLogEvents: "getLogEvents",
  GetLogStats: "getLogStats",

  // Audit Log Routes
  GetAuditLogs: "getAuditLogs",
  GetAuditLog: "getAuditLog",
  GetAuditLogResources: "getAuditLogResources",

  // Hook File Routes
  GetHooks: "getHooks",
  CreateHook: "createHook",
  UpdateHook: "updateHook",
  DeleteHook: "deleteHook",

  // Skill Marketplace Routes
  GetSkillMarketplace: "getSkillMarketplace",

  // Skill Share Link Routes
  GetSkillShareLinks: "getSkillShareLinks",
  CreateSkillShareLink: "createSkillShareLink",
  RevokeSkillShareLink: "revokeSkillShareLink",
  RotateSkillShareLink: "rotateSkillShareLink",

  // Connection Setup Routes
  StartClientConnection: "startClientConnection",
  ExchangeClientConnectionCode: "exchangeClientConnectionCode",
  RetiredClientConnectionPoll: "retiredClientConnectionPoll",
  GetClientConnection: "getClientConnection",
  DecideClientConnection: "decideClientConnection",
  RedeemClientConnectionGrant: "redeemClientConnectionGrant",
  GetClientConnectionAccount: "getClientConnectionAccount",
  GetClientConnectionPlan: "getClientConnectionPlan",
  RefreshClientConnectionPlan: "refreshClientConnectionPlan",
  PrepareClientConnectionSetups: "prepareClientConnectionSetups",
  CheckClientConnectionSetups: "checkClientConnectionSetups",
  ReissueClientConnectionTicket: "reissueClientConnectionTicket",
  ReportClientConnectionResult: "reportClientConnectionResult",
  RevokeClientConnectionSetup: "revokeClientConnectionSetup",

  // Session uploads of the `archestra` program
  GetSessionUploadState: "getSessionUploadState",
  PutCodingSession: "putCodingSession",
  PutCodingSessionFile: "putCodingSessionFile",
  PutAgentSetup: "putAgentSetup",
  // My AI: the MCP servers and skills the `archestra` program finds
  PutMyAiInventory: "putMyAiInventory",
  GetMyAi: "getMyAi",
  // Nocturne proposals the `archestra` program shows and applies
  GetNocturneDeviceProposals: "getNocturneDeviceProposals",
  GetNocturneDeviceTeamProposals: "getNocturneDeviceTeamProposals",
  PutNocturneDevicePullRequest: "putNocturneDevicePullRequest",
  GetNocturneDeviceWaitingProposals: "getNocturneDeviceWaitingProposals",
  PutNocturneDeviceApply: "putNocturneDeviceApply",
  PutNocturneDeviceUndo: "putNocturneDeviceUndo",
  // Desktop devices: computers that run the tunnel client for desktop MCP servers
  GetDesktopDevices: "getDesktopDevices",
  UpdateDesktopDeviceServer: "updateDesktopDeviceServer",
  RestartDesktopDeviceServer: "restartDesktopDeviceServer",
  TestDesktopDeviceServer: "testDesktopDeviceServer",
  GetDesktopDeviceServerLog: "getDesktopDeviceServerLog",
  // Agent bridge: coding harnesses run on a person's own computer
  CreateAgentBridgeHostToken: "createAgentBridgeHostToken",
  GetAgentBridgeHosts: "getAgentBridgeHosts",
  GetAgentBridgeRuns: "getAgentBridgeRuns",
  CreateAgentBridgeRun: "createAgentBridgeRun",
  GetAgentBridgeRun: "getAgentBridgeRun",
  SendAgentBridgeRunInput: "sendAgentBridgeRunInput",
  StopAgentBridgeRun: "stopAgentBridgeRun",
  // white-label-ok: wire identifier of the `archestra` program's download, not copy
  DownloadArchestraCli: "downloadArchestraCli",
  // white-label-ok: wire identifier of the `archestra` program's macOS app download, not copy
  DownloadArchestraCliApp: "downloadArchestraCliApp",
  // white-label-ok: wire identifier of the `archestra` program's update check, not copy
  GetArchestraCliInfo: "getArchestraCliInfo",
  // white-label-ok: wire identifier of the `archestra` program's install script, not copy
  GetArchestraCliInstallScript: "getArchestraCliInstallScript",
  // white-label-ok: wire identifier of the `archestra` program's install script, not copy
  GetArchestraCliPowershellInstallScript:
    "getArchestraCliPowershellInstallScript",
  // white-label-ok: wire identifier of the `archestra` program's connect manifest, not copy
  GetArchestraCliConnectManifest: "getArchestraCliConnectManifest",
  // white-label-ok: wire identifier of the `archestra` program's origin check, not copy
  CheckArchestraCliKnownOrigins: "checkArchestraCliKnownOrigins",
  // white-label-ok: wire identifier of the `archestra` program's context file, not copy
  GetArchestraCliContext: "getArchestraCliContext",
  // white-label-ok: wire identifier of the `archestra` program's brand icon, not copy
  RegisterDesktopDeviceWithGrant: "registerDesktopDeviceWithGrant",
  CreateDesktopDeviceSetupCode: "createDesktopDeviceSetupCode",
  RetiredDesktopDeviceSignIn: "retiredDesktopDeviceSignIn",
  RetiredDesktopDeviceSignInPoll: "retiredDesktopDeviceSignInPoll",
  // Tunnel endpoints the tunnel client calls (OpenAI tunnel-client wire protocol)
  GetDesktopTunnel: "getDesktopTunnel",
  PollDesktopTunnel: "pollDesktopTunnel",
  RespondDesktopTunnel: "respondDesktopTunnel",
  DeleteDesktopTunnel: "deleteDesktopTunnel",
  CreateConnectionSetup: "createConnectionSetup",
  GetMfilesVafAddOnScript: "getMfilesVafAddOnScript",
  GetMfilesVafAddOnPackage: "getMfilesVafAddOnPackage",
  GetMfilesVafAddOnDistribution: "getMfilesVafAddOnDistribution",
  GetConnectionSetupScript: "getConnectionSetupScript",
  GetConnectionInstructions: "getConnectionInstructions",
  ReportCursorHookEvent: "reportCursorHookEvent",
  GetConnectionRuntime: "getConnectionRuntime",
  GetConnectionHealth: "getConnectionHealth",
  RenderStartupGuard: "renderStartupGuard",
  GetConnectedClients: "getConnectedClients",
  GetConnectedDevices: "getConnectedDevices",
  RevokeConnectedDevice: "revokeConnectedDevice",

  // MCP App Routes
  GetApps: "getApps",
  GetExternalApp: "getExternalApp",
  GetExternalAppIcon: "getExternalAppIcon",
  GetAppIcon: "getAppIcon",
  CreateApp: "createApp",
  GetApp: "getApp",
  UpdateApp: "updateApp",
  EnableApp: "enableApp",
  DisableApp: "disableApp",
  LockApp: "lockApp",
  UnlockApp: "unlockApp",
  DeleteApp: "deleteApp",
  BulkDeleteApps: "bulkDeleteApps",
  GetAppVersions: "getAppVersions",
  GetAppVersionSummaries: "getAppVersionSummaries",
  GetAppVersion: "getAppVersion",
  RestoreAppVersion: "restoreAppVersion",
  GetAppTools: "getAppTools",
  AssignToolToApp: "assignToolToApp",
  UnassignToolFromApp: "unassignToolFromApp",
  GetAppTemplates: "getAppTemplates",
  GetAppLabelKeys: "getAppLabelKeys",
  GetAppLabelValues: "getAppLabelValues",
  OpenAppInChat: "openAppInChat",
  OpenExternalAppInChat: "openExternalAppInChat",
  PinApp: "pinApp",
  UnpinApp: "unpinApp",
  PinExternalApp: "pinExternalApp",
  UnpinExternalApp: "unpinExternalApp",
  PostAppRenderDiagnostics: "postAppRenderDiagnostics",
  PostAppRenderScreenshot: "postAppRenderScreenshot",
  // Frontend session-based proxy to the app-bound MCP server (chat + standalone)
  McpAppProxyPost: "mcpAppProxyPost",
} as const;

export type RouteId = (typeof RouteId)[keyof typeof RouteId];
