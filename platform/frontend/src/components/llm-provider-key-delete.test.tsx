import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { DeleteApiKeyDescription } from "./llm-provider-key-delete";

const apiKey = { id: "key-1", name: "Team key" };

describe("what the delete dialog says about one provider key", () => {
  it("asks the bulk dialog's question when nothing else goes with the key", () => {
    // The bulk dialog reads "Delete 2 API keys? This cannot be undone." The
    // single one used to read "Are you sure you want to delete …? This action
    // cannot be undone.": two wordings for one action.
    const { container } = render(
      <DeleteApiKeyDescription
        apiKey={apiKey}
        isSubscription={false}
        githubAppOrganization={null}
        knowledgeBaseUsages={[]}
        virtualKeys={[]}
        oauthClients={[]}
        isLoading={false}
      />,
    );

    expect(container).toHaveTextContent(
      /^Delete "Team key"\? This cannot be undone\.$/,
    );
  });

  it("keeps the question in front of what stops when the key is deleted", () => {
    const { container } = render(
      <DeleteApiKeyDescription
        apiKey={apiKey}
        isSubscription={false}
        githubAppOrganization={null}
        knowledgeBaseUsages={["embedding"]}
        virtualKeys={[]}
        oauthClients={[]}
        isLoading={false}
      />,
    );

    expect(container).toHaveTextContent(
      'Delete "Team key"? This cannot be undone. Embedding for knowledge bases stops until you choose another key in Settings → Knowledge.',
    );
  });

  it("does not call a subscription disconnect a delete", () => {
    const { container } = render(
      <DeleteApiKeyDescription
        apiKey={apiKey}
        isSubscription
        githubAppOrganization={null}
        knowledgeBaseUsages={[]}
        virtualKeys={[]}
        oauthClients={[]}
        isLoading={false}
      />,
    );

    expect(container).toHaveTextContent(
      'Disconnect "Team key"? Anything using it stops working until you sign in again.',
    );
    expect(container).not.toHaveTextContent("cannot be undone");
  });
});
