import type {
  ModelInputModality,
  ReasoningEffortLevel,
  SupportedProvider,
} from "@archestra/shared";
import type {
  ConnectionSetupClientId,
  ConnectionSetupPlatform,
  ConnectionSetupProxyAuth,
} from "@/types";

/**
 * Exit status of a setup script that stopped before changing anything and has
 * already printed the cause and the next step. The installer adds nothing more.
 * Bash setup scripts stop with the status of any failing command, so the value
 * is above curl's codes and the Rust panic status (101), below the shell's 126.
 */
export const SETUP_STOPPED_EXIT_CODE = 112;

export interface SetupScriptMcpSection {
  /** Logical server name registered in the client (slug). */
  serverName: string;
  /** Prefix advertised by this deployment's built-in MCP tools. */
  toolPrefix: string;
  /**
   * Names an earlier connect run registered this same gateway under. A re-run
   * moves such an entry onto `serverName`, so one gateway never shows up twice
   * in the client's server list. Empty when nothing needs migrating.
   */
  legacyServerNames?: string[];
  /** Gateway URL, e.g. https://host/v1/mcp/<gateway-slug>. */
  url: string;
  oauthIssuer?: string;
}

export interface SetupScriptProxySection {
  /** Resolved, authorized catalog for OpenCode's virtual-key setup (all primary or one provider). */
  primaryProviders?: Array<{
    provider: SupportedProvider;
    name: string;
    models: Array<{
      id: string;
      name: string;
      context: number | null;
      output: number | null;
      /**
       * What the model reads, from the synced model row; null when unknown.
       * The client drops attachments a model does not read, so a missing
       * value turns every image into an error.
       */
      inputModalities?: ModelInputModality[] | null;
      /**
       * The reasoning levels the model accepts through the Unified Model API,
       * as its `/models` entry lists them; null or empty when it takes none or
       * they are unknown. The client offers one variant per level.
       */
      reasoningEfforts?: ReasoningEffortLevel[] | null;
    }>;
  }>;
  /**
   * "provider-key" (passthrough): only the base URL is rewired and the user
   * keeps their own provider credentials — virtualKey/virtualKeyName are
   * null. "virtual-key" and "primary-providers": the auto-provisioned key is injected.
   */
  /**
   * Cursor only: the chat models GET /models lists for the setup's virtual
   * key, which replace Cursor's built-in models in its picker. `defaultId` is
   * the organization's default model when the key can route it.
   */
  cursorModels?: { ids: string[]; defaultId: string | null };
  /**
   * OpenCode family, primary-providers mode: the native providers the user may
   * sign in to from the client itself (a ChatGPT or Claude subscription, their
   * own key). Each is routed through the proxy with the user's own credential,
   * next to the Archestra providers. Admin-hidden providers are left out.
   */
  passthroughProviders?: SupportedProvider[];
  authMode: ConnectionSetupProxyAuth;
  provider: SupportedProvider;
  providerLabel: string;
  /** Browser-facing LLM proxy root before the provider path. */
  baseUrl: string;
  /**
   * Printed at the end of setup when `baseUrl` carries the setup context. The
   * proxy exempts only the conversation that holds it: the one whose agent
   * ran the installer.
   */
  setupReference?: string;
  /**
   * LLM proxy selected at installation. Runtime catalogs address this agent
   * directly so a later refresh cannot fall through to the deployment default.
   */
  routingAgentId?: string;
  /** Proxy URL, e.g. https://host/v1/anthropic/<profile-id>. */
  url: string;
  /** Slug of the LLM proxy name — provider id in client configs. */
  proxyName: string;
  /** Raw virtual key value injected at render time (virtual-key and primary-providers modes). */
  virtualKey: string | null;
  /** Display name of the virtual key, for revocation guidance. */
  virtualKeyName: string | null;
  /**
   * Raw passthrough virtual key value injected at render time, sent as the
   * X-Archestra-Virtual-Key header so the proxy attributes the request to the
   * user. Set only in passthrough (provider-key) mode for the Anthropic
   * provider (Claude Code subscription passthrough); null otherwise. Orthogonal
   * to `virtualKey` — it carries no provider credential.
   */
  passthroughVirtualKey: string | null;
  /**
   * Model the wizard's review step selected for clients that require or persist
   * one. Null leaves model selection to the client/provider.
   */
  model: string | null;
  /**
   * GitHub OAuth endpoints for the in-script device flow. Required when
   * provider is "github-copilot" in passthrough mode: Copilot has no static
   * API keys, so the script obtains the user's GitHub OAuth token locally
   * (reusing the Copilot CLI's stored token when one works, otherwise running
   * the device flow) and the token never leaves the machine.
   */
  githubCopilot?: {
    /** Exchange endpoint used to verify a token has an active Copilot seat. */
    tokenExchangeUrl: string;
    /** Host serving /login/device/code and /login/oauth/access_token. */
    deviceAuthBaseUrl: string;
    /** GitHub App client id for the device flow. */
    clientId: string;
  } | null;
}

export interface SetupScriptSkillsSection {
  cloneUrl: string;
  organizationId?: string;
  marketplaceName: string;
  /** Existing skills plugin is present. Defaults true for older callers/tests. */
  hasSkills?: boolean;
  /** The marketplace carries the complete ChatGPT connection plugin. */
  connectionPlugin?: boolean;
  /** Plugin entries installed and tracked for refresh and disconnect. */
  pluginNames?: string[];
}

export interface SetupScriptContext {
  clientId: ConnectionSetupClientId;
  /** Target OS: "macos"/"linux" render bash, "windows" renders PowerShell. */
  platform: ConnectionSetupPlatform;
  /** White-label product name for user-facing messaging. */
  appName: string;
  /**
   * Trusted built-in tool prefix from deployment branding. Independent of
   * `mcp.serverName`; the canonical prefix is omitted from printed options.
   */
  toolPrefix?: string;
  mcp: SetupScriptMcpSection | null;
  proxy: SetupScriptProxySection | null;
  skills: SetupScriptSkillsSection | null;
  /** Initial local copy; wrappers refresh it before launching an agent. */
  runtimeHandoffInstructions?: string | null;
  managedInstructionsSource?: { url: string; token: string } | null;
  /**
   * The deployment's own address, whatever the setup includes. Cursor's
   * setup tells by it whether a model setting in Cursor points here.
   */
  deploymentOrigin?: string;
  /**
   * Cursor only: where Cursor's hooks report each chat step to Guardrails, and
   * the installation's hook credential. Hooks reach chats on Cursor's own
   * models, which never pass through the LLM proxy.
   */
  cursorGuardrailsHook?: {
    url: string;
    token: string;
    /**
     * Ends setup by installing and signing in Cursor's command-line agent,
     * which the web tools run through. Only the script a person runs asks for
     * it: the step downloads an installer and opens a browser page.
     */
    finishWebSetup?: boolean;
  } | null;
  /** Explicit executable-update capability, distinct from data-only instructions. */
  managedRuntimeSource?: {
    url: string;
    token: string;
    installation: string;
  } | null;
}

/** One script language's renderer for an agent. */
export interface AgentScriptRenderer {
  /** Setup steps, in order, between the shared header and footer. */
  sections(ctx: SetupScriptContext): string[];
}

/**
 * What an agent adds to the shared ending (steps/ending.ts). The ending says
 * what was set up, then what is left for the person running setup.
 */
export interface AgentEnding {
  /** Replaces the shared "LLM proxy" line when the agent says it better. */
  proxyDetail?: string;
  /** Replaces the shared skills line, for an agent that installed nothing from the marketplace. */
  skillsDetail?: string;
  /** Extra "what was set up" lines, e.g. the launch check. */
  parts?: SetupEndingPart[];
  /**
   * The gateway sign-in. `command` is offered to run when the agent has one;
   * `howTo` is printed otherwise, or when the command fails.
   */
  signIn?: { command: string[] | null; howTo: string } | null;
  /** A provider login separate from gateway OAuth, offered before launch. */
  providerSignIn?: {
    label: string;
    command: string[];
    howTo: string;
  };
  /** Starts the agent with a first prompt. Null when it has no CLI to start. */
  launch?: string[] | null;
  /** Anything else the person still has to do or should know. */
  notes?: string[];
  /** Read-only Node script that prints local optional settings before next steps. */
  optionalInstructions?: string;
}

export interface SetupEndingPart {
  name: string;
  detail: string;
}

/**
 * The end-of-setup summary. The Node installer prints it and offers to run the
 * sign-in and the launch command; a script run on its own prints it as text.
 */
export interface SetupEnding {
  label: string;
  appName: string;
  parts: SetupEndingPart[];
  /**
   * `text` is what the person types (the quoted command) or, when `command`
   * is null, how to sign in by hand. `howTo` is the fallback when the command
   * fails.
   */
  signIn: {
    command: string[] | null;
    text: string;
    howTo: string;
    /** The gateway as the client lists it, e.g. in Claude Code's /mcp. */
    gatewayName: string;
  } | null;
  providerSignIn?: {
    label: string;
    command: string[];
    text: string;
    howTo: string;
  };
  /** `text` is `command` quoted for the person's shell. */
  launch: { command: string[]; text: string } | null;
  notes: string[];
  /** Read-only Node script; credentials are read locally, never embedded here. */
  optionalInstructions?: string;
}

/**
 * An agent whose setup is a rendered shell script: bash for macOS/Linux and
 * PowerShell for Windows.
 */
export interface ShellAgentSetup {
  /** Client name shown in the script header and banner. */
  label: string;
  /** CLI the script requires on PATH before it changes anything. */
  binary?: string;
  bash: AgentScriptRenderer;
  powerShell: AgentScriptRenderer;
  ending(ctx: SetupScriptContext): AgentEnding;
}
