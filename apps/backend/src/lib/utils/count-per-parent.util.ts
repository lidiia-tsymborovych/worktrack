import { ObjectLiteral, SelectQueryBuilder } from 'typeorm';

/**
 * How many rows of `qb` belong to each of `parentIds`, counted in one grouped
 * query: a list's per-row counts (a project's members, a person's projects).
 * A parent with no rows is missing from the map, so read it with `?? 0`.
 */
export const countPerParent = async <T extends ObjectLiteral>(
  qb: SelectQueryBuilder<T>,
  parentColumn: string,
  parentIds: string[],
): Promise<Map<string, number>> => {
  if (!parentIds.length) return new Map();

  const rows = await qb
    .andWhere(`${parentColumn} IN (:...parentIds)`, { parentIds })
    .select(parentColumn, 'parentId')
    .addSelect('COUNT(*)', 'count')
    .groupBy(parentColumn)
    .getRawMany<{ parentId: string; count: string }>();

  return new Map(rows.map((row) => [row.parentId, Number(row.count)]));
};
