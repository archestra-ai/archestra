// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise

import { createHash } from "node:crypto";
import { JWT } from "google-auth-library";
import { z } from "zod";
import { LRUCacheManager } from "@/in-memory-lru-cache";
import { resolveCredentialValue } from "@/services/credentials";
import type { BatteryInstall } from "@/types/openappa-batteries";
import { WORKSPACE_BATTERY, WORKSPACE_DIRECTORY } from "./battery-target";

/** The delegated account can read Directory only. Drive always uses the member's grant. */
export async function verifyDriveAccount(params: {
  install: BatteryInstall;
  email: string;
  accessToken: string;
}) {
  const { install, email, accessToken } = params;
  const { customerId, token } = await directory(install);
  const [user, about] = await Promise.all([
    lookupUser(token, email),
    getGoogleJson(
      "https://www.googleapis.com/drive/v3/about?fields=user(emailAddress,permissionId)",
      accessToken,
    ).then((body) => About.parse(body)),
  ]);
  if (
    !user ||
    user.customerId !== customerId ||
    user.suspended ||
    user.archived ||
    user.primaryEmail !== email ||
    about.user.emailAddress !== email
  )
    return null;
  return {
    customerId,
    directoryUserId: user.id,
    permissionId: about.user.permissionId,
  };
}

/** Who belongs to the Workspace. An address the Directory does not know does not. */
export async function workspaceDirectory(install: BatteryInstall) {
  const { customerId, token } = await directory(install);
  /** The primary address of an active user, whichever of their addresses is given. */
  const activeUser = async (email: string) => {
    const user = await lookupUser(token, email).catch(outsider);
    return user &&
      user.customerId === customerId &&
      !user.suspended &&
      !user.archived
      ? user.primaryEmail
      : null;
  };
  let everyone: Promise<string[]> | undefined;
  return {
    activeUser,
    everyone: () => (everyone ??= activeUsers(token, customerId)),
    /** Null for a group with outside members, or one the Directory will not list. */
    async activeMembers(group: string): Promise<string[] | null> {
      const members = new Set<string>();
      // Set iteration visits newly added groups once, even for a cycle.
      const groups = new Set([group]);
      try {
        for (const address of groups) {
          const path = `groups/${encodeURIComponent(address)}/members`;
          for await (const page of pages(token, path, { maxResults: "200" })) {
            for (const member of AnyMembers.parse(page).members ?? []) {
              if (member.type === "GROUP" && member.email)
                groups.add(member.email);
              else if (member.type !== "USER" || !member.email) return null;
              else if (member.status !== "SUSPENDED") {
                const user = await activeUser(member.email);
                if (!user) return null;
                members.add(user);
              }
            }
          }
        }
      } catch (error) {
        return outsider(error);
      }
      return [...members];
    },
  };
}

/**
 * Serve the same selectors and qualified member lookup as the bundled helper,
 * and the readers of one file, which only the member's own grant can list.
 */
export async function workspaceAudience(
  install: BatteryInstall,
  request: unknown,
  fileReaders: (fileId: string) => Promise<string[]>,
) {
  const { artifact } = AudienceRequest.parse(request);
  if ("selector" in artifact && artifact.selector.startsWith(FILE_PREFIX))
    return {
      members: await fileReaders(artifact.selector.slice(FILE_PREFIX.length)),
    };
  const { customerId, token } = await directory(install);
  if ("member" in artifact) {
    const email = z.email().parse(artifact.member.slice(MEMBER_PREFIX.length));
    const user = await lookupUser(token, email);
    if (user && user.customerId !== customerId)
      throw new Error("Different Workspace customer");
    return { principal: user?.primaryEmail ?? null };
  }
  if (artifact.selector === "full-members")
    return { members: await activeUsers(token, customerId) };
  const members = new Set<string>();
  const group = z.email().parse(artifact.selector.slice("group/".length));
  // Set iteration visits newly added groups once, even for a cycle.
  const groups = new Set([group]);
  for (const address of groups) {
    const path = `groups/${encodeURIComponent(address)}/members`;
    for await (const page of pages(token, path, { maxResults: "200" })) {
      for (const member of Members.parse(page).members ?? []) {
        if (member.type === "GROUP") groups.add(member.email);
        else if (member.status !== "SUSPENDED") members.add(member.email);
      }
    }
  }
  return { members: [...members] };
}

// === Google API boundaries ===

const ROOT = "https://admin.googleapis.com/admin/directory/v1";
const TIMEOUT_MS = 4000;
const MEMBER_PREFIX = `${WORKSPACE_BATTERY}:`;
const FILE_PREFIX = "file/";
const AudienceRequest = z.object({
  version: z.literal(1),
  name: z.literal(WORKSPACE_BATTERY),
  kind: z.literal("audience"),
  declaration: z.object({
    templates: z.tuple([
      z.literal("full-members"),
      z.literal("group/<group-address>"),
      z.literal(`${FILE_PREFIX}<file-id>`),
    ]),
  }),
  artifact: z.union([
    z.strictObject({ member: z.string().startsWith(MEMBER_PREFIX) }),
    z.strictObject({
      selector: z.union([
        z.literal("full-members"),
        z.string().startsWith("group/"),
        z.string().startsWith(FILE_PREFIX),
      ]),
    }),
  ]),
});
const ServiceAccount = z.object({
  type: z.literal("service_account"),
  client_email: z.email(),
  private_key: z.string().min(1),
  subject: z.email(),
  customer_id: z.string().regex(/^C[a-zA-Z0-9]+$/),
});
const About = z.object({
  user: z.object({ emailAddress: z.email(), permissionId: z.string().min(1) }),
});
const User = z.object({
  id: z.string().min(1),
  primaryEmail: z.email(),
  customerId: z.string().min(1),
  suspended: z.boolean(),
  archived: z.boolean().optional(),
});
// Google omits an empty array. An unrelated or malformed response cannot mean nobody.
const Users = z.object({
  kind: z.literal("admin#directory#users"),
  users: z.array(User).optional(),
});
const Members = z.object({
  kind: z.literal("admin#directory#members"),
  members: z
    .array(
      z.object({
        type: z.enum(["GROUP", "USER", "EXTERNAL"]),
        email: z.email(),
        status: z.string().optional(),
      }),
    )
    .optional(),
});
// A member can also stand for the whole customer, which has no address.
const AnyMembers = Members.extend({
  members: z
    .array(
      z.object({
        type: z.string(),
        email: z.string().optional(),
        status: z.string().optional(),
      }),
    )
    .optional(),
});
const Pagination = z.object({ nextPageToken: z.string().min(1).optional() });

// Reuse Google's short-lived token, never a roster, user or Drive grant. A
// rotated organization secret must not reuse the old delegated token.
const clients = new LRUCacheManager<JWT>({ maxSize: 64 });

async function directory(install: BatteryInstall) {
  const credentialId = install.credentialBindings[WORKSPACE_DIRECTORY];
  const value =
    credentialId &&
    (await resolveCredentialValue({
      organizationId: install.organizationId,
      credentialId,
      scope: "organization",
    }));
  if (!value) throw new Error("Workspace Directory is not connected");
  const account = ServiceAccount.parse(JSON.parse(value));
  const key = `${install.id}:${createHash("sha256").update(value).digest("hex")}`;
  let client = clients.get(key);
  if (!client) {
    client = new JWT({
      email: account.client_email,
      key: account.private_key,
      subject: account.subject,
      scopes: [
        "https://www.googleapis.com/auth/admin.directory.user.readonly",
        "https://www.googleapis.com/auth/admin.directory.group.member.readonly",
      ],
      transporterOptions: {
        timeout: TIMEOUT_MS,
        retry: false,
        redirect: "error",
      },
    });
    clients.set(key, client);
  }
  const { token } = await client.getAccessToken();
  if (!token) throw new Error("Workspace Directory did not issue a token");
  return { customerId: account.customer_id, token };
}

async function activeUsers(token: string, customerId: string) {
  const members = new Set<string>();
  for await (const page of pages(token, "users", {
    customer: customerId,
    maxResults: "500",
  })) {
    for (const user of Users.parse(page).users ?? []) {
      if (user.customerId !== customerId)
        throw new Error("Different Workspace customer");
      if (!user.suspended && !user.archived) members.add(user.primaryEmail);
    }
  }
  // No readers would pass every check on who may see a company file.
  if (!members.size) throw new Error("The Directory lists no active user");
  return [...members];
}

async function lookupUser(token: string, email: string) {
  const url = `${ROOT}/users/${encodeURIComponent(email)}?fields=id,primaryEmail,customerId,suspended,archived`;
  const body = await getGoogleJson(url, token, { missingUser: true });
  return body === undefined ? null : User.parse(body);
}

async function* pages(
  token: string,
  path: string,
  query: Record<string, string>,
) {
  const url = new URL(`${ROOT}/${path}`);
  url.search = new URLSearchParams(query).toString();
  const seen = new Set<string>();
  for (;;) {
    const page = await getGoogleJson(url.href, token);
    const { nextPageToken } = Pagination.parse(page);
    yield page;
    if (!nextPageToken) return;
    if (seen.has(nextPageToken)) throw new Error("Directory repeated a page");
    seen.add(nextPageToken);
    url.searchParams.set("pageToken", nextPageToken);
  }
}

export class GoogleStatusError extends Error {
  constructor(readonly status: number) {
    super(`Google returned ${status}`);
  }
}

/** The Directory answers 403 or 404 for an address outside the Workspace. */
function outsider(error: unknown) {
  if (
    error instanceof GoogleStatusError &&
    (error.status === 403 || error.status === 404)
  )
    return null;
  throw error;
}

export async function getGoogleJson(
  url: string,
  token: string,
  options?: { missingUser: true },
): Promise<unknown> {
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (response.status === 404 && options?.missingUser) return undefined;
  if (!response.ok) throw new GoogleStatusError(response.status);
  return response.json();
}
