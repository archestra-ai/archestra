"use client";

import { DocsPage, getDocsUrl } from "@archestra/shared";
import { Field, Textarea } from "@/components/kit/field";
import { Notice } from "@/components/kit/notice";
import { Select } from "@/components/kit/select";
import Link from "@/components/link";
import {
  DOCKER_EGRESS_MODES,
  EGRESS_MODE_LABELS,
} from "@/components/network-policy-fields";
import type {
  EnvironmentWithAssignedCount,
  K8sCapabilities,
} from "@/lib/environment.query";
import { useOrchestrator } from "@/lib/mcp/use-orchestrator";

type NetworkPolicy = NonNullable<EnvironmentWithAssignedCount["networkPolicy"]>;
export type EgressMode = NetworkPolicy["egressMode"];
export type DomainPreset = NetworkPolicy["domainPreset"];

export type EgressDraft = {
  egressMode: EgressMode;
  domainPreset: DomainPreset;
  allowedDomainsText: string;
  allowedCidrsText: string;
};

/**
 * Where an environment's workloads may connect: the mode, then the CIDRs,
 * domain preset and domains it allows. A cluster that ignores NetworkPolicy
 * keeps the fields read-only; one nobody has checked, or one without an FQDN
 * provider, says so above them.
 */
export function EgressFields({
  value,
  onChange,
  capabilities,
  baselineLoaded,
  disabled,
}: {
  value: EgressDraft;
  onChange: (next: Partial<EgressDraft>) => void;
  capabilities: K8sCapabilities | null | undefined;
  baselineLoaded: boolean;
  disabled: boolean;
}) {
  const enforcementStatus = capabilities?.networkPolicy.enforcementStatus;
  const notEnforced = enforcementStatus === "verified-not-enforced";
  const unverified =
    enforcementStatus == null || enforcementStatus === "unknown";
  const supportsFqdn = capabilities?.networkPolicy.supportsFqdn === true;
  const locked = disabled || notEnforced || !baselineLoaded;
  const { egressMode } = value;
  const { isDocker } = useOrchestrator();
  if (isDocker) {
    return (
      <Field
        label="Egress"
        hint={
          egressMode === "restricted"
            ? "An allowlist needs Kubernetes. Servers here don't start until you choose another."
            : egressMode === "unrestricted"
              ? "Everything the Docker host can reach, private networks too."
              : undefined
        }
      >
        <Select
          aria-label="Egress"
          options={[
            ...DOCKER_EGRESS_MODES,
            ...(egressMode === "restricted"
              ? [
                  {
                    value: "restricted" as const,
                    label: EGRESS_MODE_LABELS.restricted,
                    badge: "Not available",
                  },
                ]
              : []),
          ]}
          value={egressMode}
          onValueChange={(mode) => onChange({ egressMode: mode as EgressMode })}
          disabled={disabled || !baselineLoaded}
        />
      </Field>
    );
  }
  return (
    <div className="space-y-4">
      {notEnforced ? (
        <Notice tone="warning" title="Your cluster ignores these rules">
          It doesn't enforce NetworkPolicy, so they stay read-only until it
          does.{" "}
          <DocsLink href={NETWORK_ENFORCEMENT_DOCS_URL}>
            How to turn it on
          </DocsLink>
        </Notice>
      ) : unverified ? (
        <Notice tone="info" title="Enforcement not verified">
          Nothing has confirmed this cluster acts on NetworkPolicy, so these
          rules may be accepted and then ignored. The check runs on the next
          upgrade. <DocsLink href={NETWORK_POLICY_DOCS_URL}>View docs</DocsLink>
        </Notice>
      ) : !baselineLoaded ? (
        <Notice tone="info" title="Organization default not loaded">
          This environment inherits its egress from the Default environment,
          which hasn't loaded. Editing waits for it, so a change isn't saved
          against the wrong baseline.
        </Notice>
      ) : !supportsFqdn ? (
        <Notice tone="info" title="Domain allowlists unavailable">
          Standard Kubernetes NetworkPolicy allows IP and CIDR rules only.
          Domains need a supported FQDN policy provider.{" "}
          <DocsLink href={NETWORK_POLICY_DOCS_URL}>View docs</DocsLink>
        </Notice>
      ) : null}
      <Field
        label="Egress"
        hint={
          <>
            Public internet still blocks private and reserved ranges.{" "}
            <DocsLink href={PUBLIC_INTERNET_FLOOR_DOCS_URL}>
              View blocked ranges
            </DocsLink>
          </>
        }
      >
        <Select
          aria-label="Egress"
          options={MODE_OPTIONS}
          value={egressMode}
          onValueChange={(mode) => onChange({ egressMode: mode as EgressMode })}
          disabled={locked}
        />
      </Field>
      <Field
        label={
          egressMode === "unrestricted"
            ? "Additional allowed CIDRs"
            : "Allowed CIDRs"
        }
        optional={egressMode === "unrestricted"}
        hint={
          egressMode === "off"
            ? "Unavailable while all egress is blocked."
            : "IPv4 or IPv6 ranges, one per line."
        }
      >
        <Textarea
          value={value.allowedCidrsText}
          onChange={(event) =>
            onChange({ allowedCidrsText: event.target.value })
          }
          placeholder={"10.20.0.0/16\nfd00:1234::/64"}
          className="font-mono"
          disabled={locked || egressMode === "off"}
        />
      </Field>
      <Field
        label="Domain preset"
        hint={
          <>
            A maintained allowlist for common dependency or package manager
            traffic.{" "}
            <DocsLink href={DOMAIN_PRESETS_DOCS_URL}>View presets</DocsLink>
          </>
        }
      >
        <Select
          aria-label="Domain preset"
          options={PRESET_OPTIONS}
          value={value.domainPreset}
          onValueChange={(preset) =>
            onChange({ domainPreset: preset as DomainPreset })
          }
          disabled={locked || egressMode !== "restricted" || !supportsFqdn}
        />
      </Field>
      <Field
        label="Allowed domains"
        hint="Domains or wildcard domains, one per line. Allowlist only."
      >
        <Textarea
          value={value.allowedDomainsText}
          onChange={(event) =>
            onChange({ allowedDomainsText: event.target.value })
          }
          placeholder={"api.example.com\n*.registry.example.com"}
          className="font-mono"
          disabled={locked || egressMode !== "restricted" || !supportsFqdn}
        />
      </Field>
    </div>
  );
}

// === Internal helpers

const MODE_OPTIONS: {
  value: EgressMode;
  label: string;
  description: string;
}[] = [
  {
    value: "off",
    label: EGRESS_MODE_LABELS.off,
    description: "No outbound traffic.",
  },
  {
    value: "restricted",
    label: EGRESS_MODE_LABELS.restricted,
    description: "Only the CIDRs and domains below.",
  },
  {
    value: "unrestricted",
    label: EGRESS_MODE_LABELS.unrestricted,
    description: "Public destinations, plus any CIDRs below.",
  },
];

const PRESET_OPTIONS: { value: DomainPreset; label: string }[] = [
  { value: "none", label: "None" },
  { value: "common_dependencies", label: "Common dependencies" },
  { value: "package_managers", label: "Package managers" },
];

function DocsLink({
  href,
  children,
}: {
  href: string;
  children: React.ReactNode;
}) {
  return (
    <Link
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="underline underline-offset-2"
    >
      {children}
    </Link>
  );
}

const NETWORK_POLICY_DOCS_URL = getDocsUrl(
  DocsPage.PlatformEnvironments,
  "network-egress-policies",
);
const NETWORK_ENFORCEMENT_DOCS_URL = getDocsUrl(
  DocsPage.PlatformDeploymentNetworking,
  "enforce-workload-egress",
);
const PUBLIC_INTERNET_FLOOR_DOCS_URL = getDocsUrl(
  DocsPage.PlatformEnvironments,
  "the-public-internet-floor",
);
const DOMAIN_PRESETS_DOCS_URL = getDocsUrl(
  DocsPage.PlatformEnvironments,
  "domain-presets",
);
