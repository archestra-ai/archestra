---
title: "Content Encryption at Rest"
sidebarTitle: Encryption
description: Encrypt stored messages and tool results and rotate their keys
order: 7
enterpriseOnly: true
---

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->
<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

Encrypt saved conversations, model payloads, and tool results with a deployment-held key, independently of [stored credentials](/docs/admin/credentials#secrets-storage). It is disabled by default.

[Encrypted chats](/docs/chat#encrypted-chats) instead use a browser-held key with organization escrow. Both features protect stored content; the server still processes plaintext while handling requests.

## What Is Encrypted

- LLM proxy request and response payloads — the LLM Logs records.
- Chat message bodies.
- MCP tool call arguments and results — the MCP Logs records. A tool result carries whatever the tool returned — an email inbox, for example — so it is treated as content, not metadata.
- Guardrail analyses and the unsafe context boundary, which quote the content they judged.

Metadata stays in plaintext: timestamps, model names, token counts, tool and server names, and cost figures. Statistics, cost limits, and usage metering keep working unchanged.

## Behavior Changes While Encryption Is On

- Conversation search matches titles only — message bodies are ciphertext.
- MCP log search matches server names and methods only — tool arguments and results are ciphertext.
- OTel spans stop carrying message/tool content by default — the [`ARCHESTRA_OTEL_CAPTURE_CONTENT`](/docs/admin/deployment/configuration#ARCHESTRA_OTEL_CAPTURE_CONTENT) default flips to `false` so plaintext content does not reach the telemetry backend while the database copies are encrypted. An explicit `true` re-enables capture (see the [observability docs](/docs/admin/observability)) and logs a startup warning.

## Enabling on a Running Deployment

Use two rollouts so every replica can decrypt content before any replica writes it encrypted.

1. Check [disk headroom](#disk-headroom), back up the database, and preserve the new encryption key separately from the stored-secrets key.
2. Set the new key in [`ARCHESTRA_CONTENT_ENCRYPTION_SECRET_PREVIOUS`](/docs/admin/deployment/configuration#ARCHESTRA_CONTENT_ENCRYPTION_SECRET_PREVIOUS) and finish a rollout of all replicas. They can now decrypt with it while writes remain unchanged.
3. Move the key to [`ARCHESTRA_CONTENT_ENCRYPTION_SECRET`](/docs/admin/deployment/configuration#ARCHESTRA_CONTENT_ENCRYPTION_SECRET) and finish a second rollout. New writes are encrypted, and a background sweep encrypts older rows.
4. After every replica has updated, run the sweep once more to cover plaintext written during rollout. From `/app/backend` inside an upgraded application container:

   ```bash
   node dist/standalone-scripts/reencrypt-content.ee.mjs
   ```

For a source checkout configured with the deployment's database and keys, run `pnpm --filter @backend db:reencrypt-content` from `platform/` instead. Confirm the sweep exits successfully before removing the previous key. It rechecks the full table, including rows missed during rollout.

## Rotating the Key

Replace the key without downtime: every replica learns the new key before any replica writes with it, then a sweep moves stored content to it. Change the variables as in [Change a Platform Secret](/docs/admin/deployment/secret-rotation#change-a-platform-secret), and let each rollout finish on every web and worker pod before you go on.

1. Keep the current key in [`ARCHESTRA_CONTENT_ENCRYPTION_SECRET`](/docs/admin/deployment/configuration#ARCHESTRA_CONTENT_ENCRYPTION_SECRET) and put the new key in [`ARCHESTRA_CONTENT_ENCRYPTION_SECRET_PREVIOUS`](/docs/admin/deployment/configuration#ARCHESTRA_CONTENT_ENCRYPTION_SECRET_PREVIOUS). Finish a rollout.
2. Swap them: the new key in [`ARCHESTRA_CONTENT_ENCRYPTION_SECRET`](/docs/admin/deployment/configuration#ARCHESTRA_CONTENT_ENCRYPTION_SECRET), the old key in [`ARCHESTRA_CONTENT_ENCRYPTION_SECRET_PREVIOUS`](/docs/admin/deployment/configuration#ARCHESTRA_CONTENT_ENCRYPTION_SECRET_PREVIOUS). Finish a rollout.
3. Once every web and worker pod runs with the swapped keys, run the sweep:

   ```bash
   kubectl -n archestra exec deploy/archestra-platform -- \
     node /app/backend/dist/standalone-scripts/reencrypt-content.ee.mjs
   ```

   It exits successfully and its last line shows `"status":"completed"`. Run it again: `"totalRewritten":0` confirms no content is left under the old key.

4. Remove the old key from [`ARCHESTRA_CONTENT_ENCRYPTION_SECRET_PREVIOUS`](/docs/admin/deployment/configuration#ARCHESTRA_CONTENT_ENCRYPTION_SECRET_PREVIOUS), or set it to the new key, and finish a rollout.

- The background sweep is not enough on its own. It can mark itself complete while a pod that has not restarted still writes with the old key, and those rows would become unreadable once the old key is gone.
- During the swap rollout, workers that have not restarted yet can move some rows back to the old key. This is harmless, and it is why the sweep runs only after the rollout finishes.
- The database cannot show which key a row uses. The second sweep run is the check.
- The sweep skips [archived logs](/docs/insights/logs#archive-old-logs). Keep their key in [`ARCHESTRA_CONTENT_ENCRYPTION_SECRET_PREVIOUS`](/docs/admin/deployment/configuration#ARCHESTRA_CONTENT_ENCRYPTION_SECRET_PREVIOUS) to keep opening them.

### Roll Back a Rotation

Roll back by keeping every key that any pod has written with:

- **During the first rollout:** restore the original values.
- **During the swap or before the sweep finishes:** set the old key active and the new key previous. Never drop the new key once a pod has run with it active.
- **After you removed the old key:** if conversations or LLM Logs pages fail to load, put the old key back as the previous key, finish a rollout, and run the sweep again.

For every other secret, see [Secret Rotation](/docs/admin/deployment/secret-rotation).

## Disk Headroom

Before enabling encryption, provide at least **2.5×** the current combined size of the message, interaction, and tool-call tables. Encryption increases stored size and needs temporary space during the sweep. Backups and replication also need capacity for that write volume.

## Startup Verification

On every startup Archestra verifies the configured key against previously encrypted content and aborts on a mismatch or a missing key. Unlike stored secrets, there is deliberately no accept-new-key override: chat history cannot be re-entered. Disabling encryption after enabling it is not currently supported.

## Key Escrow for Encrypted Chats

<span id="key-escrow"></span>

Configure an organization escrow public key so designated key holders can recover [encrypted chats](/docs/chat#encrypted-chats) if local browser storage is lost.

Setting [`ARCHESTRA_ENCRYPTED_CHAT_ESCROW_PUBLIC_KEY`](/docs/admin/deployment/configuration#ARCHESTRA_ENCRYPTED_CHAT_ESCROW_PUBLIC_KEY) enables encrypted chats across your organization. When enabled, the browser generates an AES key per chat, and Archestra encrypts that key with your escrow public key before storing the conversation.

Use an **ML-KEM-1024** key. The wrapped chat keys sit in your database, and anyone who copies it today could open RSA-wrapped keys once quantum computers are large enough. ML-KEM-1024 is the quantum-resistant key exchange from NIST FIPS 203, and the one the NSA's CNSA 2.0 suite requires. With OpenSSL 3.5 or later:

```bash
openssl genpkey -algorithm ML-KEM-1024 -out escrow-private.pem
openssl pkey -in escrow-private.pem -pubout | base64
```

Set the base64 output as the variable, and give `escrow-private.pem` to your recovery operators. RSA public keys of at least 2048 bits still work, so existing deployments keep running unchanged.

To move from RSA to ML-KEM-1024, set the new public key. Only chats created afterwards use it, and older chats still need the RSA private key, as [rotating the escrow key](/docs/admin/deployment/secret-rotation#encrypted-chat-escrow-key) describes.

## Recovering an Encrypted Chat

Recovery requires the escrow **private key** and direct database access, outside Archestra. Keep that key with designated recovery operators and test your organization's recovery process before enabling encrypted chats. Archestra has no in-app recovery workflow. Content that was redacted before storage cannot be recovered.

Each conversation stores its wrapped key in `encrypted_chat_escrow`. Its `alg` field tells you how to open it, and `escrowKeyFingerprint` tells you which private key to use:

- `RSA-OAEP-256` (`v: 1`): decrypt `wrappedDek` with RSA-OAEP and SHA-256.
- `ML-KEM-1024+HKDF-SHA384+A256GCM` (`v: 2`):
  1. Decapsulate `kemCiphertext` with the ML-KEM-1024 private key to get a shared secret.
  2. Derive a 32-byte key from it with HKDF-SHA-384, using an empty salt and the info string `archestra encrypted-chat escrow v2 ` followed by `escrowKeyFingerprint`.
  3. Decrypt `wrappedDek` with AES-256-GCM, using that key, `iv` and `tag`.

All binary fields are base64. The result is the chat's AES key.
