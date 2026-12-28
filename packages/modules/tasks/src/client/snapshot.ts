/**
 * K6 (ADR 0014 §3, ADR 0018 §5): an admin may make any field of a tasks type non-public, and the server then sends the
 * snapshot WITHOUT that key. The client reads every tasks entity through this table of neutral values — an empty
 * description, no date, no list, no estimate — so a screen draws a neutral state instead of throwing; `hiddenKeys` (from
 * `@koles/client`) tells which keys the server withheld (the task page shows no description editor for a hidden one).
 * `satisfies` keeps each table complete: a new field of a snapshot type fails the build until it gets a neutral value.
 */
import { complete, completeData, type ClientEntity, type SnapshotDefaults } from '@koles/client';
import {
  BASELINE,
  CADENCE,
  CYCLE,
  LABEL,
  PROJECT,
  REMINDER,
  TASK,
  TEMPLATE,
  VIEW,
  type BaselineData,
  type CadenceData,
  type CycleData,
  type LabelData,
  type ProjectData,
  type ReminderData,
  type TaskData,
  type TemplateData,
  type ViewData,
} from '../shared.ts';

export const TASKS_DEFAULTS: SnapshotDefaults = {
  [TASK]: {
    title: '',
    key: '',
    aliases: [],
    description: '',
    projectId: null,
    parentId: null,
    statusId: '',
    category: 'todo',
    priority: null,
    assigneeId: null,
    createdBy: '',
    watcherIds: [],
    labelIds: [],
    deps: [],
    startOn: null,
    startTime: null,
    dueOn: null,
    recurrence: null,
    recurFromCompletion: false,
    repeatOf: null,
    occurrence: null,
    milestone: false,
    rank: '',
    completedAt: null,
    createdAt: '',
    source: 'ui',
    fromTemplate: null,
    sourceMessageId: null,
    linked: [],
    type: null,
    estimate: null,
    cycleId: null,
    cycleAt: null,
    rolloverCount: 0,
  } satisfies TaskData,
  [PROJECT]: {
    key: '',
    name: '',
    color: 0,
    isPrivate: false,
    memberIds: [],
    archived: false,
    development: false,
    cadenceId: null,
    statuses: [],
    createdBy: '',
    createdAt: '',
  } satisfies ProjectData,
  [LABEL]: { name: '', color: 0 } satisfies LabelData,
  [REMINDER]: { taskId: '', personId: '', remindAt: '', firedAt: null } satisfies ReminderData,
  [TEMPLATE]: { name: '', title: '', description: '', priority: null, labelIds: [], projectId: null, subtasks: [], ownerId: '', createdAt: '' } satisfies TemplateData,
  [VIEW]: {
    name: '',
    scope: 'all',
    layout: 'list',
    query: {},
    groupBy: 'none',
    sortBy: 'manual',
    board: null,
    cycleBoard: null,
    sharedProjectId: null,
    ownerId: '',
    createdAt: '',
  } satisfies ViewData,
  [BASELINE]: { scope: '', takenAt: '', takenBy: '', dates: {} } satisfies BaselineData,
  [CADENCE]: { weeks: 2, startDay: 1, cooldownWeeks: 0, ahead: 1, createdAt: '' } satisfies CadenceData,
  [CYCLE]: {
    cadenceId: '',
    number: 0,
    name: null,
    goal: null,
    startOn: '',
    endOn: '',
    closeAt: '',
    closedAt: null,
    rolledOut: null,
    capacity: null,
    closedStats: null,
  } satisfies CycleData,
};

/** A tasks entity with every key of its type present (a withheld one takes its neutral value). */
export const snap = <E extends ClientEntity>(e: E): E => complete(e, TASKS_DEFAULTS);
/** The snapshot of a tasks entity, complete, typed. */
// Caller-declared data shape over the untyped store — the type parameter is the API.
// eslint-disable-next-line typescript/no-unnecessary-type-parameters
export const dataOf = <D>(e: ClientEntity): D => completeData<D>(e, TASKS_DEFAULTS);
