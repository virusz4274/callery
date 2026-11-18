import { z } from 'zod';

export const ArchiveStateSchema = z.enum(['active', 'archived', 'all']);
export type ArchiveState = z.infer<typeof ArchiveStateSchema>;
export const TagsSchema = z.array(z.string().trim().min(1).max(64).refine(value => !/[\u0000-\u001f\u007f]/u.test(value), 'Tags cannot contain control characters.')).max(20)
    .transform(tags => [...new Map(tags.map(tag => [tag.toLocaleLowerCase('en-US'), tag])).values()]);
export const OrganizationFilterSchema = z.object({ archiveState: ArchiveStateSchema.optional(), isStarred: z.boolean().optional(), tags: TagsSchema.optional() });
export type OrganizationFilters = z.input<typeof OrganizationFilterSchema>;

export function organizationFilter(input: OrganizationFilters & { includeArchived?: boolean } = {}): Record<string, unknown> {
    const state = input.archiveState ?? (input.includeArchived ? 'all' : 'active');
    return {
        ...(state === 'active' ? { isArchived: { $ne: true } } : state === 'archived' ? { isArchived: true } : {}),
        ...(input.isStarred === undefined ? {} : { isStarred: input.isStarred }),
        ...(input.tags?.length ? { $and: input.tags.map(tag => ({ tags: { $regex: `^${tag.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' } })) } : {}),
    };
}
