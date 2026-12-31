import { z } from "zod";

const title = z.string().trim().min(1).max(100);
const text = z.string().trim().min(1).max(2000);
export const spaceTemplates = {
  brief: { name: "Brief", schema: z.strictObject({ summary: text, sections: z.array(z.strictObject({
    heading: title, text,
  })).max(12) }), example: { summary: "Project summary", sections: [{ heading: "Next steps", text: "Confirm owners and dates." }] } },
  checklist: { name: "Checklist", schema: z.strictObject({ items: z.array(z.strictObject({
    label: z.string().trim().min(1).max(280), done: z.boolean(),
  })).min(1).max(40) }), example: { items: [{ label: "Review the plan", done: false }] } },
  metrics: { name: "Metrics", schema: z.strictObject({ metrics: z.array(z.strictObject({
    label: title, value: z.string().trim().min(1).max(80), note: z.string().trim().max(280).optional(),
  })).min(1).max(12) }), example: { metrics: [{ label: "Completed", value: "12", note: "This week" }] } },
};

export const spaceContent = z.discriminatedUnion("template", [
  z.strictObject({ template: z.literal("brief"), title, data: spaceTemplates.brief.schema }),
  z.strictObject({ template: z.literal("checklist"), title, data: spaceTemplates.checklist.schema }),
  z.strictObject({ template: z.literal("metrics"), title, data: spaceTemplates.metrics.schema }),
]);
export type SpaceContent = z.infer<typeof spaceContent>;
export type Space = SpaceContent & { id: string; channelId: string; version: number; updatedAt: number };
export const spaceVersion = z.int().positive();
export const spaceCatalog = () => Object.entries(spaceTemplates).map(([id, t]) =>
  ({ id, name: t.name, example: t.example, dataSchema: z.toJSONSchema(t.schema, { io: "input" }) }));
