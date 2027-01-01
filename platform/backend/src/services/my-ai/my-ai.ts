import { assertNotManaged } from "@/auth/iac-managed-lock";
import { userHasPermission } from "@/auth/utils";
import logger from "@/logging";
import { InternalMcpCatalogModel, SkillLabelModel, SkillModel } from "@/models";
import MyAiInventoryModel from "@/models/my-ai-inventory";
import { registryViewerOptions } from "@/services/mcp-registry-viewer";
import { assertSkillEnvironmentsAssignable } from "@/services/skill-access";
import {
  parseSkillManifest,
  SKILL_MANIFEST_FILENAME,
  SkillParseError,
} from "@/skills/parser";
import {
  findNewSkillDescriptionProblem,
  findNewSkillNameProblem,
  isSkillNameConflict,
  SkillFileInputSchema,
  toSkillFiles,
  toSkillInsertFields,
} from "@/skills/validation";
import { ApiError } from "@/types";
import type {
  MyAiReportedSkill,
  MyAiSkillMarketplace,
  MyAiStoredSkill,
  MyAiView,
  PutMyAiInventoryBody,
  PutMyAiInventoryResponse,
} from "@/types/my-ai";
import { mergeServers, mergeSkills } from "./inventory-view";

/**
 * The My AI inventory: the MCP servers and skills a person's `archestra`
 * program finds in their coding harnesses. A report replaces the person's
 * last one. The person's own skills (source `user`) are added to the skill
 * marketplace as their personal skills; the MCP servers are only kept, for a
 * runtime to come: nothing here installs or runs a server.
 */
class MyAiService {
  async putInventory(params: {
    owner: Owner;
    body: PutMyAiInventoryBody;
  }): Promise<PutMyAiInventoryResponse> {
    const { owner, body } = params;
    const previous = await MyAiInventoryModel.findForUser(owner);
    const results = await this.uploadSkills({
      owner,
      skills: body.skills,
      previous: previous?.skills ?? [],
    });
    const skills: MyAiStoredSkill[] = body.skills.map((skill, index) => {
      const { content: _content, files: _files, ...entry } = skill;
      return { ...entry, marketplace: results[index].marketplace };
    });
    await MyAiInventoryModel.replace({
      owner,
      hostname: body.device.hostname,
      platform: body.device.platform,
      harnesses: body.harnesses,
      mcpServers: body.mcpServers,
      skills,
      reportedAt: new Date(),
    });
    const count = (outcome: UploadOutcome) =>
      results.filter((result) => result.outcome === outcome).length;
    return {
      mcpServers: body.mcpServers.length,
      skills: body.skills.length,
      skillsUploaded: count("written"),
      skillsUnchanged: count("unchanged"),
      skillsFailed: count("failed"),
    };
  }

  /** What the My AI page shows; empty before the program reports. */
  async view(owner: Owner): Promise<MyAiView> {
    const row = await MyAiInventoryModel.findForUser(owner);
    if (!row) {
      return {
        device: null,
        harnesses: [],
        reportedAt: null,
        servers: [],
        skills: [],
      };
    }
    return {
      device: { hostname: row.hostname, platform: row.platform },
      harnesses: row.harnesses,
      reportedAt: row.reportedAt,
      servers: mergeServers(
        row.mcpServers,
        row.mcpServers.length > 0 ? await registryEntriesOf(owner) : [],
      ),
      skills: mergeSkills(row.skills),
    };
  }

  // === private ===

  /**
   * What became of each reported skill, in the order reported. One upload per
   * skill name: when both harnesses have the person's skill under one name,
   * Claude Code's goes to the marketplace, and the other shares its result
   * when it is the same skill.
   */
  private async uploadSkills(params: {
    owner: Owner;
    skills: MyAiReportedSkill[];
    previous: MyAiStoredSkill[];
  }): Promise<UploadResult[]> {
    const results: UploadResult[] = params.skills.map((skill) => ({
      outcome: "skipped",
      marketplace: {
        status: "not_uploaded",
        reason: NOT_UPLOADED_REASON[skill.source],
      },
    }));
    const byName = new Map<string, number[]>();
    params.skills.forEach((skill, index) => {
      if (skill.source !== "user") return;
      const key = skill.name.toLowerCase();
      byName.set(key, [...(byName.get(key) ?? []), index]);
    });
    let canCreate: boolean | undefined;
    for (const indexes of byName.values()) {
      const [chosen, ...others] = [...indexes].sort(
        (a, b) =>
          HARNESS_ORDER[params.skills[a].harness] -
          HARNESS_ORDER[params.skills[b].harness],
      );
      canCreate ??= await userHasPermission(
        params.owner.userId,
        params.owner.organizationId,
        "skill",
        "create",
      );
      const skill = params.skills[chosen];
      results[chosen] = await this.uploadSkill({
        owner: params.owner,
        skill,
        canCreate,
        previous: params.previous,
      });
      for (const other of others) {
        results[other] =
          params.skills[other].digest === skill.digest
            ? { ...results[chosen], outcome: "skipped" }
            : {
                outcome: "skipped",
                marketplace: {
                  status: "not_uploaded",
                  reason:
                    "Another version of this skill, the one in Claude Code, is in Skills.",
                },
              };
      }
    }
    return results;
  }

  /**
   * Adds the person's skill to the marketplace, or a new version of their
   * skill of that name when it changed. Validated as POST and PUT
   * /api/skills validate; a refusal is the skill's result, never the
   * report's.
   */
  private async uploadSkill(params: {
    owner: Owner;
    skill: MyAiReportedSkill;
    canCreate: boolean;
    previous: MyAiStoredSkill[];
  }): Promise<UploadResult> {
    const { owner, skill } = params;
    try {
      if (skill.content === undefined) {
        return failed("The app sent no SKILL.md for this skill.");
      }
      const parsed = parseSkillManifest(skill.content);
      const files = this.skillFiles(skill);
      if (typeof files === "string") return failed(files);

      const existing = (
        await SkillModel.findAllByName(owner.organizationId, parsed.name)
      ).find((row) => row.authorId === owner.userId);

      if (!existing) {
        if (!params.canCreate) {
          return failed("Your role cannot add skills.");
        }
        const nameProblem = await findNewSkillNameProblem({
          organizationId: owner.organizationId,
          ownerKey: await SkillModel.nameOwnerKeyForPrincipal({
            organizationId: owner.organizationId,
            principalId: owner.userId,
          }),
          name: parsed.name,
        });
        if (nameProblem) return failed(nameProblem.message);
        const descriptionProblem = findNewSkillDescriptionProblem(
          parsed.description,
        );
        if (descriptionProblem) return failed(descriptionProblem.message);
        await assertSkillEnvironmentsAssignable({
          ...owner,
          environmentIds: [],
        });
        const created = await SkillModel.createWithFiles({
          skill: {
            ...toSkillInsertFields(parsed),
            organizationId: owner.organizationId,
            authorId: owner.userId,
            sourceType: "manual",
          },
          files,
          environmentIds: [],
        });
        if (!created) {
          return failed(`A skill named "${parsed.name}" already exists.`);
        }
        await SkillLabelModel.syncLabels(created.id, [DEVICE_LABEL]);
        return uploaded(created.id, "written");
      }

      const unchanged = params.previous.some(
        (entry) =>
          entry.source === "user" &&
          entry.digest === skill.digest &&
          entry.marketplace.status === "uploaded" &&
          entry.marketplace.skillId === existing.id,
      );
      if (unchanged) return uploaded(existing.id, "unchanged");

      if (existing.githubSyncInterval !== null) {
        return failed(
          `Skills has a skill named "${existing.name}" that syncs from Git, so it was not changed.`,
        );
      }
      await assertNotManaged({
        organizationId: owner.organizationId,
        kind: "skill",
        ids: [existing.id],
      });
      if (parsed.description !== existing.description) {
        const descriptionProblem = findNewSkillDescriptionProblem(
          parsed.description,
        );
        if (descriptionProblem) return failed(descriptionProblem.message);
      }
      const updated = await SkillModel.updateWithFiles({
        id: existing.id,
        skill: toSkillInsertFields(parsed),
        files,
      });
      if (!updated) return failed("The skill was deleted while it was saved.");
      // A new version when the instructions or files changed; a changed
      // description alone updates the skill in place.
      return uploaded(updated.id, "written");
    } catch (error) {
      if (error instanceof SkillParseError || error instanceof ApiError) {
        return failed(error.message);
      }
      if (isSkillNameConflict(error)) {
        return failed("A skill of the same name already exists.");
      }
      logger.error(
        { error, skill: skill.name },
        "[MyAi] Could not add a skill to the marketplace",
      );
      return failed("The skill could not be saved.");
    }
  }

  /** The skill's resource files, or why they cannot be saved. */
  private skillFiles(
    skill: MyAiReportedSkill,
  ): ReturnType<typeof toSkillFiles> | string {
    const files = (skill.files ?? []).filter(
      (file) => file.path !== SKILL_MANIFEST_FILENAME,
    );
    const seen = new Set<string>();
    const valid = [];
    for (const file of files) {
      const result = SkillFileInputSchema.safeParse(file);
      if (!result.success) {
        return `${file.path}: ${result.error.issues[0]?.message ?? "not a valid file"}`;
      }
      if (seen.has(file.path)) {
        return `Duplicate resource file path: ${file.path}`;
      }
      seen.add(file.path);
      valid.push(result.data);
    }
    return toSkillFiles(valid);
  }
}

export const myAiService = new MyAiService();

/** The MCP registry as the person finds it, with what each entry connects to. */
async function registryEntriesOf(owner: Owner) {
  const { options } = await registryViewerOptions(owner);
  const [entries, mine] = await Promise.all(
    (["reachable", "mine"] as const).map((list) =>
      InternalMcpCatalogModel.findConnectionTargets({
        ...options,
        access: { list },
      }),
    ),
  );
  const inList = new Set(mine.map(({ id }) => id));
  return entries.map((entry) => ({ ...entry, inList: inList.has(entry.id) }));
}

// === internal ===

type Owner = { organizationId: string; userId: string };

/** `written`: a new skill or version; `skipped`: not this entry's upload. */
type UploadOutcome = "written" | "unchanged" | "failed" | "skipped";

type UploadResult = {
  outcome: UploadOutcome;
  marketplace: MyAiSkillMarketplace;
};

/** Marks a skill the program added from the person's computer. */
const DEVICE_LABEL = { key: "source", value: "my-ai" };

const HARNESS_ORDER = { claude_code: 0, codex: 1 } as const;

const NOT_UPLOADED_REASON: Record<MyAiReportedSkill["source"], string> = {
  user: "",
  project: "Belongs to a project.",
  plugin: "Comes with a plugin.",
  system: "Comes with the harness.",
  synced: "Synced from another place.",
};

function failed(reason: string): UploadResult {
  return { outcome: "failed", marketplace: { status: "failed", reason } };
}

function uploaded(
  skillId: string,
  outcome: "written" | "unchanged",
): UploadResult {
  return { outcome, marketplace: { status: "uploaded", skillId } };
}
