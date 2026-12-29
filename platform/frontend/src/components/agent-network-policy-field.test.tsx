import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useFeature } from "@/lib/config/config.query";
import { useK8sCapabilities } from "@/lib/environment.query";
import { AgentNetworkPolicyField } from "./agent-network-policy-field";

vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/environment.query", () => ({ useK8sCapabilities: vi.fn() }));

type Policy = Parameters<typeof AgentNetworkPolicyField>[0]["value"];

const CUSTOM: NonNullable<Policy> = {
  egressMode: "restricted",
  domainPreset: "none",
  allowedDomains: [],
  allowedCidrs: [],
};

function Harness({
  initial,
  onChange,
}: {
  initial: Policy;
  onChange: (value: Policy) => void;
}) {
  const [value, setValue] = useState<Policy>(initial);
  return (
    <AgentNetworkPolicyField
      value={value}
      onChange={(next) => {
        setValue(next);
        onChange(next);
      }}
      disabled={false}
    />
  );
}

describe("AgentNetworkPolicyField", () => {
  beforeEach(() => {
    vi.mocked(useFeature).mockReturnValue(undefined as never);
    vi.mocked(useHasPermissions).mockReturnValue({ data: true } as never);
    vi.mocked(useK8sCapabilities).mockReturnValue({
      data: {
        networkPolicy: {
          supportsFqdn: true,
          enforcementStatus: "verified-enforced",
        },
      },
    } as never);
  });

  test("an inheriting agent shows no egress rules of its own", () => {
    render(<Harness initial={null} onChange={vi.fn()} />);

    expect(screen.getByText("Inherit from environment")).toBeInTheDocument();
    expect(screen.queryByLabelText("Allowed domains")).not.toBeInTheDocument();
  });

  test("Docker has nothing the policy applies to, so a stored one is hidden and kept", () => {
    vi.mocked(useFeature).mockImplementation(((name: string) =>
      name === "orchestratorBackend" ? "docker" : undefined) as never);
    const onChange = vi.fn();

    const { container } = render(
      <Harness initial={CUSTOM} onChange={onChange} />,
    );

    expect(container).toBeEmptyDOMElement();
    expect(onChange).not.toHaveBeenCalled();
  });

  test("typed domains reach the policy parsed, while the text keeps what was typed", () => {
    const onChange = vi.fn();
    render(<Harness initial={CUSTOM} onChange={onChange} />);

    const domains = screen.getByLabelText("Allowed domains");
    fireEvent.change(domains, {
      target: { value: "api.example.com\n api.example.com\n" },
    });

    expect(onChange).toHaveBeenLastCalledWith({
      ...CUSTOM,
      allowedDomains: ["api.example.com"],
    });
    expect(domains).toHaveValue("api.example.com\n api.example.com\n");
  });

  test("someone who cannot update environments sees the policy but cannot change it", () => {
    vi.mocked(useHasPermissions).mockReturnValue({ data: false } as never);
    render(<Harness initial={CUSTOM} onChange={vi.fn()} />);

    expect(
      screen.getByText(
        "Changing it requires permission to update environments.",
      ),
    ).toBeInTheDocument();
    for (const combobox of screen.getAllByRole("combobox")) {
      expect(combobox).toBeDisabled();
    }
    expect(screen.getByLabelText("Allowed domains")).toBeDisabled();
  });

  test("cluster capabilities are only fetched by someone who can update environments", () => {
    vi.mocked(useHasPermissions).mockReturnValue({ data: false } as never);
    render(<Harness initial={CUSTOM} onChange={vi.fn()} />);
    expect(useK8sCapabilities).toHaveBeenLastCalledWith(false);

    vi.mocked(useHasPermissions).mockReturnValue({ data: true } as never);
    render(<Harness initial={CUSTOM} onChange={vi.fn()} />);
    expect(useK8sCapabilities).toHaveBeenLastCalledWith(true);
  });
});
