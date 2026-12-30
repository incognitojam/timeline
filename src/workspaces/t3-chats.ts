import { createHash } from "node:crypto";
import { z } from "zod";
import { parseT3ProjectIcon } from "../platforms/t3code/shared/project-icon";
import { getT3Connection, type T3Call, T3ConnectionError, withT3 } from "./t3-client";
import { listT3Projects, project } from "./t3-projects";
import type { T3Target, T3Choice } from "../shared/t3-integration";

const choice: z.ZodType<T3Choice> = z.object({ id: z.string().min(1), title: z.string().min(1) });
export const targetSchema: z.ZodType<T3Target> = z.object({ project: choice, chat: choice });
const threadPage = z.object({
  projectId: z.string(),
  nextCursor: z.int().nonnegative().nullable(),
  threads: z.array(z.object({
    threadId: z.string().min(1), link: z.string().nullish(), title: z.string(), projectId: z.string().nullish(),
    archivedAt: z.string().nullish(), movedTo: z.unknown().optional(), readOnly: z.boolean().nullish(),
    delegatedFrom: z.unknown().optional(), relationshipToParent: z.string().nullish(),
  })),
});

async function chats(call: T3Call, projectId: string, findId?: string, environmentId?: string) {
  const rows = new Map<string, T3Choice & { link: string | null | undefined }>();
  for (let cursor = 0; ; ) {
    const page = threadPage.parse(await call("t3_thread_list", {
      projectId, environmentId, archived: false, includeSubagents: false, cursor, limit: 100,
    }));
    if (page.projectId !== projectId) throw new T3ConnectionError("unavailable");
    for (const thread of page.threads) {
      if (findId && thread.threadId !== findId) continue;
      if (thread.archivedAt || thread.movedTo || thread.readOnly || thread.delegatedFrom ||
        thread.relationshipToParent === "subagent" || !thread.title.trim() ||
        (thread.projectId && thread.projectId !== projectId)) continue;
      rows.set(thread.threadId, { id: thread.threadId, title: thread.title, link: thread.link });
    }
    if (page.nextCursor === null || (findId && rows.has(findId))) return rows;
    if (page.nextCursor <= cursor) throw new T3ConnectionError("unavailable");
    cursor = page.nextCursor;
  }
}

const projectDetails = project.extend({ projectIcon: z.unknown().optional() });

async function activeProject(call: T3Call, projectId: string, environmentId?: string) {
  const row = projectDetails.parse(await call("t3_project_read", { projectId, environmentId }));
  if (row.archivedAt || row.id !== projectId) throw new T3ConnectionError("unavailable");
  return row;
}

export async function readProjectIcon(target: T3Target & { environmentId: string }, signal: AbortSignal) {
  const connection = getT3Connection();
  if (!connection) throw new T3ConnectionError("unauthorized");
  return withT3(connection, signal, async call => {
    const row = await activeProject(call, target.project.id, target.environmentId);
    return parseT3ProjectIcon(row.projectIcon);
  });
}

export async function destinations(projectId: string | undefined, signal: AbortSignal) {
  const connection = getT3Connection();
  if (!connection) throw new T3ConnectionError("unauthorized");
  return withT3(connection, signal, async call => {
    if (projectId) {
      await activeProject(call, projectId);
      return [...(await chats(call, projectId)).values()].map(({ id, title }) => ({ id, title }));
    }
    return [...await listT3Projects(call)].filter(row => !row.archivedAt && row.title.trim())
      .map(({ id, title }) => ({ id, title })).sort((a, b) => a.title.localeCompare(b.title));
  });
}

const identifier = z.string().min(1).max(512).regex(/^[\w:.-]+$/);
export const chatAddress = z.object({ environment: z.uuid(), project: identifier, thread: identifier }).strict();
export type ChatAddress = z.infer<typeof chatAddress>;

async function lookup(call: T3Call, projectId: string, threadId: string, environment?: string) {
  const owner = await activeProject(call, projectId, environment);
  const chat = (await chats(call, owner.id, threadId, environment)).get(threadId);
  if (!chat) return { error: "The T3 destination changed. Reopen and choose a chat again." } as const;
  // The environment is in T3's thread link even when peer linking is disabled.
  const environmentId = /(?:^|\]\()<?(?:t3-thread:\/\/v2|https:\/\/[^/]+\/threads)\/([^/\s]+)\/\S+$/.exec(chat.link ?? "")?.[1];
  if (!environmentId) return { error: "Couldn’t verify this chat’s T3 environment. Check the T3 version." } as const;
  return {
    environmentId,
    project: { id: owner.id, title: owner.title },
    chat: { id: chat.id, title: chat.title },
  };
}

export function chatProblem(error: unknown) {
  if (error instanceof T3ConnectionError) {
    if (error.reason === "unauthorized") return "Reconnect T3 Code in Timeline Settings.";
    if (error.reason === "permission") return "Check T3 access and enable linked environments for a remote chat.";
    if (error.reason === "unknown_link") return "This machine is not linked. Link it from Timeline’s T3 Code environment.";
    if (error.reason === "expired") return "The T3 link expired. Link the machine again from Timeline’s T3 Code environment.";
    if (error.reason === "unreachable") return "The linked machine is temporarily unreachable. Try again later. Existing deliveries will retry.";
  }
  return "Couldn’t reach the selected chat. Check the T3 environment, project and active chat IDs.";
}

export async function resolveChat(address: ChatAddress, signal: AbortSignal) {
  const connection = getT3Connection();
  if (!connection) throw new T3ConnectionError("unauthorized");
  return withT3(connection, signal, async call => {
    const target = await lookup(call, address.project, address.thread, address.environment);
    if ("error" in target || !target.project.title.trim() || target.environmentId !== address.environment) throw new T3ConnectionError("unavailable");
    return target;
  });
}

export function t3Session(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

// Ongoing follows stay pinned by ID across renames. A one-off approval also pins the displayed names.
export async function checkChat(target: T3Target, signal?: AbortSignal, batch?: {
  environmentId: string;
  deliveryId: string;
  requireTitles?: boolean;
  prepare: (session: string) => Promise<{ message: string } | { error: string }>;
}): Promise<{ environmentId: string } | { error: string }> {
  const connection = getT3Connection();
  if (!connection) return { error: "Reconnect T3 Code in Settings to use this chat." };
  return withT3(connection, signal, async call => {
    const result = await lookup(call, target.project.id, target.chat.id, batch?.environmentId);
    if ("error" in result) return result;
    const { project: owner, chat, environmentId } = result;
    if ((!batch || batch.requireTitles) && (owner.title !== target.project.title || chat.title !== target.chat.title)) {
      return { error: "The T3 destination changed. Reopen and choose a chat again." };
    }
    if (batch && environmentId !== batch.environmentId) return { error: "Reconnect the original T3 environment to resume." };
    if (batch) {
      // T3 deduplicates clientRequestId within one OAuth session.
      const data = await batch.prepare(t3Session(connection.token));
      if ("error" in data) return data;
      if (getT3Connection()?.token !== connection.token) return { error: "The T3 connection changed. Check Settings." };
      z.object({ threadId: z.literal(chat.id), delivery: z.enum(["started", "queued"]) }).parse(
        await call("t3_thread_send", {
          threadId: chat.id, environmentId, mode: "queue", message: data.message, clientRequestId: batch.deliveryId,
        }),
      );
    }
    return { environmentId };
  }).catch(error => ({ error: chatProblem(error) }));
}
