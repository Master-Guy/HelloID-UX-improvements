// What the bulk tools share: selecting items by name, the short/full output option, and the error
// of an all-or-nothing plan (every problem of every item, in one message).

import { z } from 'zod';

/** The output of the plan and apply tools: everything, or per item only the name, the status and what needs attention. */
export const detailInput = z
  .enum(['full', 'short'])
  .default('full')
  .describe(
    'full: everything the plan or apply knows. short: per item its name, status and warnings only (less to transfer and to read); ' +
      'what failed or needs attention is always in full.',
  );

export const nameFilterInput = z
  .object({
    nameContains: z.string().min(1).optional().describe('Items whose name contains this text (case ignored)'),
    nameRegex: z.string().min(1).optional().describe('Items whose name matches this regular expression (case ignored)'),
  })
  .describe('Select items by name. Give nameContains, nameRegex or both (both must match).');

/** The test of a name filter; throws when the filter is empty (it will not select everything) or the regular expression is invalid. */
export function nameFilter(filter: { nameContains?: string | undefined; nameRegex?: string | undefined }): (name: string | null) => boolean {
  if (!filter.nameContains && !filter.nameRegex) throw new Error('The filter needs nameContains or nameRegex (it will not select every item).');
  let regex: RegExp | undefined;
  if (filter.nameRegex) {
    try {
      regex = new RegExp(filter.nameRegex, 'i');
    } catch (e) {
      throw new Error(`nameRegex is not a valid regular expression: ${(e as Error).message}`);
    }
  }
  const contains = filter.nameContains?.toLowerCase();
  return (name) => typeof name === 'string' && (!contains || name.toLowerCase().includes(contains)) && (!regex || regex.test(name));
}

/** The error of an all-or-nothing plan or apply: nothing was done, and every problem is listed. */
export const refusedAll = (problems: string[], what = 'planned'): Error =>
  new Error(`Nothing is ${what}: ${problems.length} problem(s). Fix them and plan again (all or nothing).\n${problems.map((p) => `- ${p}`).join('\n')}`);

/** Names, for a message: at most `max`, then "and n more". */
export const nameList = (names: string[], max = 8): string =>
  names.length <= max ? names.map((n) => `"${n}"`).join(', ') : `${names.slice(0, max).map((n) => `"${n}"`).join(', ')} and ${names.length - max} more`;
