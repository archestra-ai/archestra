---
title: Batches
description: Run provider batch jobs through the LLM Proxy with the same model access, limits, and cost tracking as live requests
order: 8
---

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->
<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

Some work does not need an answer right now: scoring ten thousand support tickets overnight, re-tagging a document archive, running an evaluation set. Providers sell this as a batch API. You hand over all the requests at once, wait up to a day, and pay about half the live price.

The trouble is that a batch is one HTTP call that starts thousands of model calls later. A proxy that only looks at the call in front of it sees a small upload and nothing else. The model is never checked, the budget is never charged, and the tokens show up on the provider bill with nobody's name on them. Teams usually end up either blocking batch APIs or handing out raw provider keys for them, which gives up the controls the proxy was there for.

With batch endpoints turned on, Archestra serves each provider's batch API itself. Your code keeps using the provider's SDK and points it at Archestra with a [virtual key](/docs/llm-proxy/authentication). Archestra checks the batch before the provider sees it, and reads the results when it ends to record what each request used.

Batch endpoints are off by default. Set `ARCHESTRA_LLM_PROXY_BATCH_ENABLED=true` on the platform to turn them on. Once on, Archestra stops forwarding batch calls it does not serve, so a batch cannot slip past unchecked.

## What Archestra Does With a Batch

- **Checks every model before the batch starts.** A hidden model, or one the caller has no access to, refuses the whole batch.
- **Applies limits to the whole batch.** A batch of 5,000 requests counts as 5,000 requests against hourly, daily, weekly, and monthly request limits, charged when the batch is created. A batch that would go over is refused with `429`. A spent hard budget refuses it with `402`.
- **Records what it used.** After the batch ends, each processed request becomes one row under **Logs → LLM Proxy**, with its tokens and its cost at half the model's price. Those tokens and that cost count toward token limits and spend like any other request. The rows hold no prompt or response text.
- **Keeps batches private.** A caller sees and cancels only the batches it created. Another caller's batch looks like one that does not exist.

A few things work differently from live requests:

- **Per-minute limits do not apply.** A batch runs on the provider's schedule, not yours.
- **Token and spend limits are charged after the fact.** Nobody knows what a batch will use until it ends, so a batch is refused only when the limit is already spent. One large batch can take a limit past its value.
- **Cancelling does not refund requests.** The provider may already have processed some, and those are still recorded and charged.
- **Usage appears a few minutes after the batch ends**, not while it runs.
- **The virtual key must map to a provider key stored in Archestra.** Archestra reads the results long after your request ended, so a provider credential sent only with the request is refused.

## Supported Providers

| Provider | Endpoints under `/v1/<provider>` | Notes |
| --- | --- | --- |
| Anthropic | `/v1/messages/batches` and its results, cancel, and delete calls | |
| OpenAI | `/batches` | Upload the input with the Files API as usual. |
| Azure AI Foundry | `/batches` | Upload the input with `purpose: batch`. Needs a Global Batch or Data Zone Batch deployment. Batches that read from Blob Storage are not supported. |
| Gemini API | `/v1beta/models/{model}:batchGenerateContent` and `/v1beta/batches` | Inline requests only. Batches that read an uploaded file, and embedding batches, are not supported. |
| Gemini on Vertex AI | `/v1/projects/{project}/locations/{location}/batchPredictionJobs` | Cloud Storage input and output. Google models only. |
| Amazon Bedrock | `/model-invocation-job` and `/model-invocation-jobs` | The connection must sign in with AWS access keys or IAM. A Bedrock API key cannot be used. |

### Batches That Read Your Own Storage

Vertex AI and Bedrock read a batch's requests from your bucket and write the results back to it. Archestra reads the same files: the input to count the requests, and the output to record usage. So the identity the connection signs in with needs read access to both places, on top of what the provider itself needs.

- **Vertex AI:** `storage.objects.get` and `storage.objects.list` on the input and output locations.
- **Bedrock:** `s3:GetObject` and `s3:ListBucket` on the input and output locations.

Archestra checks both when the batch is created. Without that access, creating it fails with a `400` that names the location Archestra could not read. Results must go to Cloud Storage or S3: a Vertex AI job that writes to BigQuery is refused.

## Example

:::tabs
@tab Anthropic

```python
from anthropic import Anthropic

client = Anthropic(
    base_url="https://<archestra-host>/v1/anthropic",
    api_key="<virtual-key>",
)

batch = client.messages.batches.create(
    requests=[
        {
            "custom_id": "ticket-1",
            "params": {
                "model": "claude-haiku-4-5",
                "max_tokens": 100,
                "messages": [{"role": "user", "content": "Summarize: ..."}],
            },
        }
    ]
)

# Later
batch = client.messages.batches.retrieve(batch.id)
if batch.processing_status == "ended":
    for result in client.messages.batches.results(batch.id):
        print(result.custom_id, result.result.type)
```

@tab OpenAI

```python
from openai import OpenAI

client = OpenAI(
    base_url="https://<archestra-host>/v1/openai",
    api_key="<virtual-key>",
)

input_file = client.files.create(file=open("requests.jsonl", "rb"), purpose="batch")
batch = client.batches.create(
    input_file_id=input_file.id,
    endpoint="/v1/chat/completions",
    completion_window="24h",
)

# Later
batch = client.batches.retrieve(batch.id)
if batch.status == "completed":
    print(client.files.content(batch.output_file_id).text)
```

:::

Batch ids that Archestra returns start with `batch-archestra-`. Use them as you would the provider's own. Vertex AI and Bedrock keep the provider's job names, because you need them to find the output in your bucket.

## When a Batch Cannot Be Recorded

Archestra keeps checking a batch until the provider says it ended, then reads its results. It gives up on a batch, and records no usage for it, when:

- the provider key was deleted, or now points at a different account;
- the results were deleted, moved, or made unreadable before Archestra read them;
- the provider has not finished the batch, or its results could not be read, for nine days;
- the provider never confirmed the batch was created, for example because the connection dropped mid-request. Requests charged for that batch are not refunded, because the provider may be running it.

Keep the provider key and the result files in place until a batch's usage shows up in the logs.
