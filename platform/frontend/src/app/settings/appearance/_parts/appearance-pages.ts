export const APPEARANCE_PAGES = [
  {
    id: "branding",
    label: "Branding",
    description: "Name, logos, and colors for your organization.",
    sections: ["brand", "logos", "theme"],
  },
  {
    id: "chat",
    label: "Chat",
    description: "Input placeholders, helpful links, and support messages.",
    sections: ["placeholders", "links", "support"],
  },
  {
    id: "other",
    label: "Onboarding and notifications",
    description: "A guided introduction and a notification across the app.",
    sections: ["onboarding", "notification"],
  },
] as const;

export type AppearancePageId = (typeof APPEARANCE_PAGES)[number]["id"];
export type AppearanceSectionId =
  (typeof APPEARANCE_PAGES)[number]["sections"][number];
