import type { ChatProvider } from "@archestra/shared";

/** Original upstream base URLs — shown struck through next to the proxy URL. */
export const PROVIDER_ORIGINAL_URLS: Record<ChatProvider, string> = {
  openai: "https://api.openai.com/v1/",
  anthropic: "https://api.anthropic.com/v1/",
  gemini: "https://generativelanguage.googleapis.com/",
  bedrock: "https://bedrock-runtime.<region>.amazonaws.com/",
  azure: "https://<resource>.openai.azure.com/",
  groq: "https://api.groq.com/openai/v1/",
  cerebras: "https://api.cerebras.ai/v1/",
  openrouter: "https://openrouter.ai/api/v1/",
  ollama: "http://localhost:11434/v1/",
  "ollama-native": "http://localhost:11434/",
  vllm: "http://<host>:8000/v1/",
  cohere: "https://api.cohere.com/v2/",
  mistral: "https://api.mistral.ai/v1/",
  perplexity: "https://api.perplexity.ai/",
  xai: "https://api.x.ai/v1/",
  deepseek: "https://api.deepseek.com/",
  minimax: "https://api.minimax.io/v1/",
  kimi: "https://api.moonshot.ai/v1/",
  "kimi-code": "https://api.kimi.ai/coding/v1/",
  zhipuai: "https://open.bigmodel.cn/api/",
  "github-copilot": "https://api.githubcopilot.com/",
  "microsoft-365-copilot": "https://graph.microsoft.com/beta/",
  archestra: "https://<archestra-host>/v1/unified-model/",
};
