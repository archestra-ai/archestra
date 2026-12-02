## Create a Pool Step by Step

1. Go to **LLM → Model Pools** and click **Create pool**.
2. Under **Model name**, pick or type the name clients ask for.
3. Under **Members**, click **Add member**. Pick a **Provider key**, then the **Model** ID that key uses for this model. If the key has no synced models, type the ID.
4. To share an order's traffic, click **Add member** inside that order and set each member's weight under **Traffic**. To add a fallback, click **Add order**. Drag a member to move it to another order.
5. Click **Create pool**, then add the pool to your apps' virtual keys or OAuth clients.

## Add a Pool to a Key

Edit the virtual key or OAuth client and pick the pool under **Model pools**. Setting **Model pools** needs [`llmModel:update`](/docs/reference/permissions#llmModel:update).

## Manage Pools with Terraform

Manage model pools in code with the [Archestra Terraform provider](https://registry.terraform.io/providers/archestra-ai/archestra/latest/docs/resources/model_pool).

## Use a Pool from Each Client

```bash
curl "https://<archestra-host>/v1/unified-model/chat/completions" \
  -H "Authorization: Bearer $ARCHESTRA_VIRTUAL_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"claude-sonnet-5-5","messages":[{"role":"user","content":"Hello"}]}'
```

- **Claude Code:** for a pool not named after a Claude model, pick it with `claude --model gpt-6.1-sol`.
- **Chat:** open the model menu, go to **Key**, and pick the pool under **Model pools**.
- **Agents:** in the agent's form, pick the pool under **Model pools** in the key picker. An agent on an [Agent Runtime](/docs/agents/runtime) can't pick a pool. Its requests go through a pool when the agent's model has the pool's name and its provider key is one of the pool's members.

## Test a Failover

To see a failover before a real outage, change the order 1 member's model to an ID that doesn't exist and send a request. The log shows the failed try and the answer from order 2. Then put the model back.
