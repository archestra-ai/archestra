"use client";

import type { Ref } from "react";
import { Avatar } from "@/components/kit/avatar";
import { Field, Input } from "@/components/kit/field";
import { CardRow, RowCard } from "@/components/kit/row-card";
import { Section } from "@/components/kit/section";
import { Skeleton } from "@/components/kit/skeleton";

/**
 * Who you are. The name is typed into in place and saved with the page's
 * save bar; the email comes from sign-in and can't be changed here.
 */
export function ProfileSection({
  pending,
  name,
  savedName,
  email,
  image,
  error,
  nameRef,
  onNameChange,
}: {
  pending: boolean;
  name: string;
  savedName: string;
  email: string;
  image: string | null;
  error: string | null;
  nameRef?: Ref<HTMLInputElement>;
  onNameChange: (name: string) => void;
}) {
  return (
    <Section title="Profile">
      <RowCard>
        {/* The avatar lines up with the input, under the field's 14px label
            and its 8px gap, and stays there when an error shows below. */}
        <div className="flex items-start gap-3 px-4 py-3">
          {pending ? (
            <Skeleton className="mt-[22px] size-8 shrink-0 rounded-full" />
          ) : (
            <Avatar
              src={image}
              alt=""
              className="mt-[22px]"
              fallback={(savedName || email).slice(0, 2).toUpperCase()}
            />
          )}
          <Field label="Name" error={error} className="min-w-0 flex-1">
            {pending ? (
              <Skeleton className="h-8 w-full" />
            ) : (
              <Input
                ref={nameRef}
                value={name}
                autoComplete="name"
                onChange={(event) => onNameChange(event.target.value)}
              />
            )}
          </Field>
        </div>
        <CardRow
          label="Email"
          value={
            pending ? (
              <Skeleton className="h-5 w-48" />
            ) : (
              <span className="select-text">{email}</span>
            )
          }
        />
      </RowCard>
    </Section>
  );
}
