import { and, eq } from "drizzle-orm";
import db, { schema } from "@/database";
import type {
  MyAiHarness,
  MyAiPlatform,
  MyAiReportedServer,
  MyAiStoredSkill,
} from "@/types/my-ai";

/** What people's `archestra` programs found in their coding harnesses. */
class MyAiInventoryModel {
  /** The person's last report, or null before the first. */
  static async findForUser(owner: Owner) {
    const [row] = await db
      .select()
      .from(schema.myAiInventoriesTable)
      .where(ownedBy(owner))
      .limit(1);
    return row ?? null;
  }

  /** Replaces the person's report. */
  static async replace(params: {
    owner: Owner;
    hostname: string;
    platform: MyAiPlatform;
    harnesses: MyAiHarness[];
    mcpServers: MyAiReportedServer[];
    skills: MyAiStoredSkill[];
    reportedAt: Date;
  }): Promise<void> {
    const { owner, ...report } = params;
    const table = schema.myAiInventoriesTable;
    await db
      .insert(table)
      .values({ ...owner, ...report })
      .onConflictDoUpdate({
        target: [table.organizationId, table.userId],
        set: { ...report, updatedAt: new Date() },
      });
  }
}

export default MyAiInventoryModel;

// === internal ===

type Owner = { organizationId: string; userId: string };

function ownedBy(owner: Owner) {
  const table = schema.myAiInventoriesTable;
  return and(
    eq(table.organizationId, owner.organizationId),
    eq(table.userId, owner.userId),
  );
}
