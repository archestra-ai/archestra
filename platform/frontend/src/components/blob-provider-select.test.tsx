import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { BlobProvider } from "@/lib/blob-provider.query";
import { BlobProviderSelect } from "./blob-provider-select";

const PROVIDER = {
  id: "p1",
  name: "Company bucket",
  type: "s3",
  config: {
    type: "s3",
    bucket: "my-bucket",
    region: "us-east-1",
    keyPrefix: "",
    endpoint: null,
    forcePathStyle: false,
    authMethod: "default_chain",
    roleArn: null,
    externalId: null,
  },
} as unknown as BlobProvider;

describe("BlobProviderSelect", () => {
  it("lists adding a provider first, and opens it instead of picking", async () => {
    const onValueChange = vi.fn();
    const onAddProvider = vi.fn();
    render(
      <BlobProviderSelect
        ariaLabel="Blob provider"
        providers={[PROVIDER]}
        value="none"
        onValueChange={onValueChange}
        onAddProvider={onAddProvider}
        noneOption={{ value: "none", label: "Don't archive" }}
      />,
    );

    await userEvent.click(screen.getByRole("combobox"));
    const options = screen.getAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual([
      "Add blob provider",
      "Don't archive",
      "Company buckets3://my-bucket/",
    ]);

    await userEvent.click(options[0]);
    expect(onAddProvider).toHaveBeenCalledOnce();
    expect(onValueChange).not.toHaveBeenCalled();
  });
});
