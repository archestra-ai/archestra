## Create a Pool Step by Step

1. Go to **LLM → Model Pools** and click **Create pool**.
2. Under **Model name**, pick or type the name clients ask for.
3. Under **Members**, click **Add member**. Pick a **Provider key**, then the **Model** ID that key uses for this model. If the key has no synced models, type the ID.
4. To share an order's traffic, click **Add member** inside that order and set each member's weight under **Traffic**. To add a fallback, click **Add order**. Drag a member to move it to another order.
5. Click **Create pool**, then add the pool to your apps' virtual keys or OAuth clients.

## Manage Pools with Terraform

Manage model pools in code with the [Archestra Terraform provider](https://registry.terraform.io/providers/archestra-ai/archestra/latest/docs/resources/model_pool).
