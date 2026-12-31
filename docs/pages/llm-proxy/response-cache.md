---
title: Response Cache
description: Answer an exact repeat of an LLM request from Archestra's cache instead of calling the provider again
order: 9
---

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->
<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

A lot of LLM traffic is the same request sent again. An evaluation suite runs the same prompts on every commit. A nightly job classifies documents that have not changed. A retry after a client timeout repeats a call the provider already answered. Each of these is paid for again, and waited for again, even though the answer is already known.

You can cache in the application, but then every team builds it, and the proxy still sees a bill it cannot explain. Provider prompt caching helps with long shared prefixes, but the model still runs and the output is still charged.

The response cache keeps the provider's answer in Archestra. When a caller sends exactly the same request again, Archestra returns the stored answer and does not call the provider. The repeat costs nothing and comes back in milliseconds.

The response cache is off by default. Set `ARCHESTRA_LLM_PROXY_RESPONSE_CACHE_ENABLED=true` on the platform to turn it on. Even then a request uses the cache only when it asks to.

## Asking for a Cached Answer

Add the `X-Archestra-Cache-Ttl` header to a request, with the number of seconds the answer may be reused:

```bash
curl https://archestra.example.com/v1/openai/chat/completions \
  -H "Authorization: Bearer $ARCHESTRA_VIRTUAL_KEY" \
  -H "X-Archestra-Cache-Ttl: 3600" \
  -H "Content-Type: application/json" \
  -d '{"model": "gpt-4.1-mini", "messages": [{"role": "user", "content": "Classify this ticket: ..."}]}'
```

The response carries `X-Archestra-Cache: miss` the first time and `X-Archestra-Cache: hit` when it came from the cache. With an SDK, set the header as a default header on the client, or per call for the requests you want cached.

The time-to-live is a whole number of seconds from 1 to 604800 (seven days). It is also the oldest answer you will accept: a request that asks for 60 seconds does not get an answer another caller stored an hour ago. A request without the header is never answered from the cache and never stored in it.

## What Counts as the Same Request

A repeat must match exactly: the provider and endpoint, the model, every message, every parameter, and whether the response is streamed. Changing one character of the prompt, or the temperature, is a different request.

Answers are shared by the callers of one provider connection. Two virtual keys that map to the same provider key get each other's cached answers for identical requests. Callers on different provider keys never do. A connection without a key, such as Vertex AI with the platform's own Google identity, is one connection for everyone who uses it. Editing a connection, or upgrading Archestra, starts it with an empty cache.

Streamed responses are stored and replayed as the same stream. A streamed request and the same request without streaming are cached separately.

## What a Cached Answer Costs

- **Spend and tokens:** nothing. The log row for a cached answer shows zero tokens and zero cost, and it does not count toward token or spend limits. The answer itself is the provider's original, so the usage numbers inside it are the ones from the first call.
- **Requests:** it still counts as one request against request limits.
- **Checks:** authentication, model access, limits, and guardrails run on every request before the cache is read, and tool-call policies run on the stored answer. A caller who may not use a model does not get its cached answers.

## What Is Not Cached

- Responses that failed, and streams that ended before the model finished.
- Responses larger than 1 MB.
- Requests to a [model pool](/docs/llm-proxy/model-pools) or through [auto-routing](/docs/llm-proxy/auto-routing).
- Chats whose content Archestra is set not to store.
- Image, audio, and realtime endpoints. Chat, messages, responses, and embeddings endpoints are covered.

Cached answers are held in Archestra's database until they expire. There is no call to clear an entry early: use a short time-to-live for answers that go stale quickly.

## When Not to Use It

An exact repeat gets an identical answer, which is the point for evaluations, classification, and retries. It is the wrong tool where you want variety, such as asking a model for several different drafts of the same prompt, and for requests whose answer depends on the time or on data the prompt does not contain.
