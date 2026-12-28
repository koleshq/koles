/**
 * Who sees a task (ADR 0013 §1; prototype ai/rights.ts:48-54). The audience comes from the root of the tree:
 *  - root in a project → the project's audience: null (everyone in the space) or the members of a private one (D13);
 *  - root without a project → its creator and assignee, plus the assignee of the subtask itself (D12).
 * The result is sorted, so equal audiences compare equal.
 */

export interface VisibleTask {
  id: string;
  parentId: string | null;
  projectId: string | null;
  createdBy: string;
  assigneeId: string | null;
}

export interface VisibleProject {
  isPrivate: boolean;
  memberIds: ReadonlyArray<string>;
}

const people = (ids: Iterable<string | null | undefined>) => [...new Set([...ids].filter((x): x is string => !!x))].toSorted();

export const projectAudience = (p: VisibleProject): string[] | null => (p.isPrivate ? people(p.memberIds) : null);

export function taskAudience(task: VisibleTask, taskOf: (id: string) => VisibleTask | undefined, projectOf: (id: string) => VisibleProject | undefined): string[] | null {
  let root = task;
  for (let i = 0; root.parentId && i < 64; i++) {
    const p = taskOf(root.parentId);
    if (!p) break;
    root = p;
  }
  if (root.projectId) {
    const p = projectOf(root.projectId);
    // an unknown project is treated as private to nobody but the people on the task — never as public
    return p ? projectAudience(p) : people([root.createdBy, root.assigneeId, task.assigneeId]);
  }
  return people([root.createdBy, root.assigneeId, task.assigneeId]);
}

export const canSee = (audience: ReadonlyArray<string> | null, personId: string) => audience === null || audience.includes(personId);
