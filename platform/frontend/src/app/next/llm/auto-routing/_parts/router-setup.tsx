"use client";

import { KeyRound, Layers, Plus, Power, Sparkles } from "lucide-react";
import { TIER_NAMES } from "@/app/llm/auto-routing/_parts/tiers";
import { Button } from "@/components/kit/button";
import type { SetupStep } from "@/components/kit/setup-steps";
import Link from "@/components/link";
import type { AutoRouter, AutoRoutingState } from "@/lib/auto-routing.query";
import { ADD_JEV_KEY_HREF } from "./past-sessions";

const MODEL_PROVIDERS_HREF = "/next/llm/model-providers";
const ORGANIZATION_SWITCH_HREF = "/settings/llm";
const ORGANIZATION_DEFAULT_HREF = "/settings/agents";
const NEW_ROUTER_HREF = "/next/llm/auto-routing/new";

/**
 * What a router needs before it routes and is used, in order: a Jev key to
 * score sessions, its three models, the organization switch, and something
 * running on it.
 */
export function routerSetupSteps({
  router,
  canUpdate,
  onChooseModels,
}: {
  router: AutoRouter;
  canUpdate: boolean;
  /** Opens the Models editor. */
  onChooseModels: () => void;
}): SetupStep[] {
  const modelsSet = TIER_NAMES.filter(
    (tier) => router.tiers[tier] !== null,
  ).length;
  const { agentCount, organizationDefault } = router.usage;
  return [
    jevStep(router.status.scorer === "ready"),
    {
      id: "models",
      icon: <Layers />,
      title: "Choose models",
      description: `${modelsSet} of 3 set. Each tier needs a model and a key shared with the whole organization.`,
      done: modelsSet === TIER_NAMES.length,
      action: (variant) =>
        canUpdate && (
          <Button type="button" variant={variant} onClick={onChooseModels}>
            Choose models
          </Button>
        ),
    },
    switchStep(router.enabled),
    {
      id: "use",
      icon: <Sparkles />,
      title: "Use it",
      description: `Pick ${router.name} as an agent's model or in a chat, or make it the organization default.`,
      done:
        agentCount > 0 ||
        organizationDefault ||
        router.virtualApiKeyIds.length > 0,
      action: (variant) => (
        <Button variant={variant} asChild>
          <Link href={ORGANIZATION_DEFAULT_HREF}>
            Set the organization default
          </Link>
        </Button>
      ),
      manageHref: ORGANIZATION_DEFAULT_HREF,
    },
  ];
}

/**
 * Before the first router: the organization's Jev key, the router itself,
 * and the organization switch.
 */
export function firstRouterSetupSteps(state: AutoRoutingState): SetupStep[] {
  const jevKeys =
    state.decisionProviders.find((entry) => entry.provider === "jev")
      ?.apiKeys ?? [];
  return [
    jevStep(jevKeys.length > 0),
    {
      id: "router",
      icon: <Plus />,
      title: "Create an auto router",
      description:
        "It sends easy work to a cheap model and hard work to a smart one, within a daily budget.",
      done: false,
      action: (variant) => (
        <Button variant={variant} asChild>
          <Link href={NEW_ROUTER_HREF}>New auto router</Link>
        </Button>
      ),
    },
    switchStep(state.enabled),
  ];
}

// ===== Internal =====

function jevStep(done: boolean): SetupStep {
  return {
    id: "jev",
    icon: <KeyRound />,
    title: "Connect Jev",
    description:
      "Jev reads each session to judge how hard it is. It needs a Jev key shared with the whole organization.",
    done,
    action: (variant) => (
      <Button variant={variant} asChild>
        <Link href={ADD_JEV_KEY_HREF}>Add an organization-wide Jev key</Link>
      </Button>
    ),
    manageHref: MODEL_PROVIDERS_HREF,
  };
}

function switchStep(done: boolean): SetupStep {
  return {
    id: "switch",
    icon: <Power />,
    title: "Turn on auto routing",
    description:
      "No router is offered or answers requests until it is on for the organization.",
    done,
    action: (variant) => (
      <Button variant={variant} asChild>
        <Link href={ORGANIZATION_SWITCH_HREF}>Turn it on in Settings</Link>
      </Button>
    ),
    manageHref: ORGANIZATION_SWITCH_HREF,
  };
}
