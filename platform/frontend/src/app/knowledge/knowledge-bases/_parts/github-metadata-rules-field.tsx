"use client";

import type { FieldValues, UseFormReturn } from "react-hook-form";
import {
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Textarea } from "@/components/ui/textarea";
import {
  GITHUB_METADATA_RULES_EXAMPLE,
  githubMetadataRulesToYaml,
  parseGithubMetadataRulesYaml,
} from "./github-metadata-rules-yaml";

/**
 * Connector-wide metadata rules for repository files, edited as YAML. The
 * field holds the stored list until edited and the text afterwards;
 * `transformConfigArrayFields` parses the text back into a list on submit.
 */
export function GithubMetadataRulesField({
  form,
  prefix,
}: {
  form: UseFormReturn<FieldValues>;
  prefix: string;
}) {
  return (
    <FormField
      control={form.control}
      name={`${prefix}.metadataRules`}
      rules={{
        validate: (value: unknown) => {
          if (typeof value !== "string") return true;
          const parsed = parseGithubMetadataRulesYaml(value);
          return "error" in parsed ? parsed.error : true;
        },
      }}
      render={({ field }) => (
        <FormItem>
          <FormLabel>Metadata rules (optional)</FormLabel>
          <FormDescription>
            YAML list of rules that label repository files by path. Labels come
            back with search results and can be used to filter a search. Rules
            apply in order: a later match replaces an earlier value for the same
            key, and notes add up. Labels are hints for retrieval and do not
            change who can read a file.
          </FormDescription>
          <FormControl>
            <Textarea
              name={field.name}
              ref={field.ref}
              onBlur={field.onBlur}
              value={githubMetadataRulesToYaml(field.value)}
              onChange={(event) => field.onChange(event.target.value)}
              placeholder={GITHUB_METADATA_RULES_EXAMPLE}
              spellCheck={false}
              className="min-h-40 font-mono text-xs"
            />
          </FormControl>
          <FormMessage />
        </FormItem>
      )}
    />
  );
}
