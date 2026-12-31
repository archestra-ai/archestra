"use client";

import { Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { TEXT_LINK } from "@/app/connection/_parts/program-link";
import Link from "@/components/link";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PermissionButton } from "@/components/ui/permission-button";
import { SearchableSelect } from "@/components/ui/searchable-select";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  useChatOpsCommands,
  useCreateChatOpsCommand,
  useDeleteChatOpsCommand,
} from "@/lib/chatops/chatops.query";
import { useSkillsList } from "@/lib/skills/skill.query";

const COMMAND_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;

/**
 * The commands an agent's bot answers in one channel: the agent's own, offered
 * wherever it answers, and the ones added for this channel only. A command for
 * the channel replaces the agent's command of the same name there, so the list
 * shows what actually runs here.
 *
 * Commands save on their own, apart from the dialog's Save: each one is a
 * record with its own lifetime, and holding them back until the channel's
 * other settings are saved would lose them to a Cancel.
 */
export function ChannelCommands({
  agent,
  bindingId,
  botHandle,
  readOnly,
}: {
  agent: { id: string; name: string };
  bindingId: string;
  /** The name people mention, when the dialog knows it. */
  botHandle?: string;
  readOnly: boolean;
}) {
  const commands = useChatOpsCommands(agent.id);
  const remove = useDeleteChatOpsCommand();
  const [adding, setAdding] = useState(false);

  const all = commands.data ?? [];
  const here = all.filter((command) => command.channelBindingId === bindingId);
  const overridden = new Set(here.map((command) => command.name));
  const visible = [
    ...here,
    ...all.filter(
      (command) =>
        command.channelBindingId === null && !overridden.has(command.name),
    ),
  ].sort((a, b) => a.name.localeCompare(b.name));
  // Without a handle the bot could be the workspace's shared one, which is not
  // named after the agent, so the example leaves the mention out.
  const example = (command: string) =>
    botHandle ? `@${botHandle} ${command}` : command;

  return (
    <div className="space-y-2">
      <div>
        <p className="text-sm font-medium">Commands</p>
        <p className="mt-0.5 text-xs text-muted-foreground">
          Mention the bot, then a command, to run a skill: for example{" "}
          <code>{example("review <PR URL>")}</code>. Whatever follows the
          command is passed to the skill. <code>{example("help")}</code> lists
          the commands.
        </p>
      </div>

      {visible.length > 0 && (
        <ul className="divide-y rounded-md border">
          {visible.map((command) => (
            <li key={command.id} className="flex items-center gap-3 px-3 py-2">
              <div className="min-w-0 flex-1">
                <p className="truncate font-mono text-sm font-medium">
                  {[command.name, command.argumentHint]
                    .filter(Boolean)
                    .join(" ")}
                </p>
                <p className="mt-0.5 truncate text-xs text-muted-foreground">
                  Runs{" "}
                  <Link
                    href={`/skills/${command.skillId}`}
                    className={TEXT_LINK}
                  >
                    {command.skillName}
                  </Link>
                  {command.description ? ` · ${command.description}` : ""}
                </p>
              </div>
              <Badge variant="secondary" className="shrink-0">
                {command.channelBindingId ? "This channel" : "Every channel"}
              </Badge>
              {!readOnly && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="shrink-0"
                  aria-label={`Remove command ${command.name}`}
                  disabled={remove.isPending}
                  onClick={() => remove.mutate(command.id)}
                >
                  <Trash2 className="size-4" />
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}

      {!readOnly &&
        (adding ? (
          <AddCommandForm
            agent={agent}
            bindingId={bindingId}
            onDone={() => setAdding(false)}
          />
        ) : (
          <PermissionButton
            type="button"
            variant="outline"
            size="sm"
            permissions={{ organizationSettings: ["update"] }}
            onClick={() => setAdding(true)}
          >
            <Plus className="size-4" />
            <span>Add command</span>
          </PermissionButton>
        ))}
    </div>
  );
}

function AddCommandForm({
  agent,
  bindingId,
  onDone,
}: {
  agent: { id: string; name: string };
  bindingId: string;
  onDone: () => void;
}) {
  const create = useCreateChatOpsCommand();
  const skills = useSkillsList({});
  const [name, setName] = useState("");
  const [skillId, setSkillId] = useState("");
  const [argumentHint, setArgumentHint] = useState("");
  const [scope, setScope] = useState<"channel" | "agent">("channel");

  const trimmedName = name.trim().toLowerCase();
  const nameValid = COMMAND_NAME.test(trimmedName);

  return (
    <div className="space-y-3 rounded-md border bg-muted/30 p-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1 text-xs font-medium">
          <span>Command</span>
          <Input
            aria-label="Command name"
            placeholder="review"
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </div>
        <div className="space-y-1 text-xs font-medium">
          <span>What follows it (optional)</span>
          <Input
            aria-label="Argument hint"
            placeholder="<PR URL>"
            value={argumentHint}
            onChange={(event) => setArgumentHint(event.target.value)}
          />
        </div>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1 text-xs font-medium">
          <span>Skill it runs</span>
          <SearchableSelect
            ariaLabel="Skill"
            className="w-full"
            placeholder="Pick a skill"
            searchPlaceholder="Search skills"
            value={skillId}
            onValueChange={setSkillId}
            items={(skills.data ?? []).map((skill) => ({
              value: skill.id,
              label: skill.name,
              description: skill.description,
            }))}
          />
        </div>
        <div className="space-y-1 text-xs font-medium">
          <span>Where it works</span>
          <Select
            value={scope}
            onValueChange={(value) => setScope(value as "channel" | "agent")}
          >
            <SelectTrigger aria-label="Where it works" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="channel">This channel only</SelectItem>
              <SelectItem value="agent">
                Every channel {agent.name} answers in
              </SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>
      {name && !nameValid && (
        <p className="text-xs text-destructive">
          Use lower-case letters, digits or dashes, 32 at most.
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={onDone}>
          <span>Cancel</span>
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={!nameValid || !skillId || create.isPending}
          onClick={async () => {
            const created = await create.mutateAsync({
              agentId: agent.id,
              channelBindingId: scope === "channel" ? bindingId : null,
              name: trimmedName,
              skillId,
              argumentHint: argumentHint.trim() || null,
            });
            if (created) onDone();
          }}
        >
          <span>{create.isPending ? "Adding..." : "Add command"}</span>
        </Button>
      </div>
    </div>
  );
}
