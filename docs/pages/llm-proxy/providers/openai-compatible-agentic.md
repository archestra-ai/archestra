<!-- TODO: agentic version of openai-compatible.md -->

## Embedding Models

A knowledge base can embed with a model served behind an OpenAI-compatible key. The model must be marked as an embedding model, with the vector size the knowledge base stores:

- Fireworks (`https://api.fireworks.ai/inference/v1`) lists which of its models embed, so those models are marked on sync. The size starts at the model's own size, or at 1024 for Qwen3 Embedding models, whose full sizes have no indexed column.
- Other servers do not say which models embed. Open the model under **LLM Providers → Models** and pick a size under **Embedding**.

Archestra asks the server for that size with the `dimensions` parameter. Servers that support it (vLLM for Matryoshka models, Fireworks for its resizable models) return vectors of that size. If the server rejects the parameter, Archestra repeats the request without it, and the model's own size must then match the size you picked. Otherwise saving the knowledge settings fails and shows the server's error.
