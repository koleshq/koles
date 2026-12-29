/**
 * Outbox → subscribers (principle 8): events written in the command's transaction are fanned out to one
 * pg-boss queue per subscribing module. Delivery is at-least-once; subscribers are idempotent because every
 * command they run carries a key derived from the event id.
 *
 * Any process may dispatch (SKIP LOCKED); only the process hosting a module consumes its queue — which is
 * exactly what makes an extracted module keep working: the queue is the network transport for events.
 *
 * Module jobs (ADR 0017 §1) ride the same pg-boss: the process hosting a module owns its schedules — one queue
 * `job.<module>.<name>` per job (policy `stately`: ticks never overlap; no retries: a failed tick waits for the next),
 * `boss.schedule(…, { tz: 'UTC' })`, and a worker that runs one tick through `Kernel.runJob`. Schedules of jobs that no
 * module of this process (or no installed module at all) declares any more are dropped on the same start. The core's own
 * internal jobs (`CORE_JOBS`: `job.core.<name>`, e.g. the purge of deleted messages' text, ADR 0018 §2) ride the same way;
 * every process schedules them (one schedule by name, a stately queue: one tick runs once).
 *
 * The transcription of an uploaded recording (M4, D40) is a queue of its own, `core.file.transcribe`: the upload's commit
 * sends `{ tenantId, fileId }` (`Kernel.onTranscribe`, one job per file), any consuming process runs it, a failure is
 * retried with backoff; the core job `file.transcribe` sweeps what the queue lost.
 *
 * Webhooks (ADR 0027): an event some webhook wants goes to `core.webhook.event`, which makes the deliveries; each is sent through
 * `core.webhook.send` and queued there again until it arrives or is given up.
 *
 * Web push (ADR 0026) is a queue too, `core.push.send`: one job per inbox item, sent after its commit; what a push service did
 * not take is queued again for those browsers alone. Jobs of different people run side by side, those of one person in turn;
 * a job cut short by a crash runs again (the browser shows one notification per item).
 */
import { PgBoss } from 'pg-boss';
import { CORE_JOBS, type Kernel } from './kernel.ts';
import type { DomainEvent } from './manifest.ts';
import { JOB_PREFIX, jobQueue, tickOf } from './jobs.ts';
import { PUSH_QUEUE, PUSH_WORKERS, type PushJob } from './push/push.ts';
import { WEBHOOK_EVENT_QUEUE, WEBHOOK_SEND_QUEUE, type EventJob, type SendJob } from './webhooks/outgoing.ts';
import { TRANSCRIBE_QUEUE, transcribePending, type TranscribeJob } from './ai/transcribe.ts';

const queueOf = (module: string) => `evt.${module}`;

export class EventBus {
  private boss: PgBoss;
  private running = false;
  private again = false;
  private timer?: NodeJS.Timeout;
  readonly delivered: Array<{ module: string; event: string; commands: number }> = [];

  private readonly k: Kernel;
  constructor(k: Kernel, queueUrl: string) {
    this.k = k;
    this.boss = new PgBoss({ connectionString: queueUrl, useListenNotify: true });
    this.boss.on('error', (e) => console.error('[pg-boss]', e));
  }

  /** `jobs`: schedule and run the jobs of this process's modules (the server does; the test harness runs them by hand). */
  async start({ dispatch = true, consume = true, jobs: schedule = false } = {}) {
    await this.boss.start();
    if (schedule) await this.startJobs();
    for (const m of this.k.moduleNames) {
      const q = queueOf(m);
      if (!(await this.boss.getQueue(q))) await this.boss.createQueue(q, { notify: true, retryLimit: 5, retryBackoff: true });
    }
    if (!(await this.boss.getQueue(TRANSCRIBE_QUEUE))) await this.boss.createQueue(TRANSCRIBE_QUEUE, { retryLimit: 5, retryDelay: 2, retryBackoff: true });
    this.k.onTranscribe = (job) =>
      void this.boss.send(TRANSCRIBE_QUEUE, job, { singletonKey: job.fileId }).catch((e: unknown) => console.error(`[transcribe] not queued ${job.fileId} (the sweep takes it):`, e));
    const { push } = this.k;
    if (push) {
      if (!(await this.boss.getQueue(PUSH_QUEUE))) await this.boss.createQueue(PUSH_QUEUE, { notify: true, retryLimit: 2, expireInSeconds: 60 });
      const send = (job: PushJob, startAfter = 0) => this.boss.send(PUSH_QUEUE, job, { startAfter, group: { id: job.recipient } }).catch((e: unknown) => console.error('[push] not queued:', e));
      this.k.onPush = (job) => void send(job);
      if (consume)
        // Two at a time (never of one person): pg-boss goes on at once only after a full batch, and one job is never a batch to it,
        // so with one a backlog left at one job per worker and poll.
        await this.boss.work<PushJob>(PUSH_QUEUE, { batchSize: 2, localConcurrency: PUSH_WORKERS, localGroupConcurrency: 1, burstWhenBatchFull: true, notifyPollingIntervalSeconds: 2 }, async (jobs) => {
          await Promise.all(
            jobs.map(async (job) => {
              for (const again of await push.deliver(job.data)) await send(again, 30 * again.attempt! ** 2);
            }),
          );
        });
    }
    const { webhooks } = this.k;
    if (webhooks) {
      if (!(await this.boss.getQueue(WEBHOOK_EVENT_QUEUE))) await this.boss.createQueue(WEBHOOK_EVENT_QUEUE, { notify: true, retryLimit: 5, retryBackoff: true });
      if (!(await this.boss.getQueue(WEBHOOK_SEND_QUEUE))) await this.boss.createQueue(WEBHOOK_SEND_QUEUE, { notify: true, retryLimit: 0 });
      const send = (job: SendJob, startAfter = 0) => this.boss.send(WEBHOOK_SEND_QUEUE, job, { startAfter }).catch((e: unknown) => console.error('[webhook] not queued (the sweep takes it):', e));
      this.k.onWebhook = (job) => void send(job);
      if (consume) {
        await this.boss.work<EventJob>(WEBHOOK_EVENT_QUEUE, { batchSize: 10, burstWhenBatchFull: true, notifyPollingIntervalSeconds: 2 }, async (jobs) => {
          for (const job of jobs) for (const d of await webhooks.accept(job.data)) await send(d);
        });
        // together, so one slow receiver holds up its own batch only by the time limit of one request
        await this.boss.work<SendJob>(WEBHOOK_SEND_QUEUE, { batchSize: 20, burstWhenBatchFull: true, notifyPollingIntervalSeconds: 2 }, async (jobs) => {
          await Promise.all(
            jobs.map(async (job) => {
              const again = await webhooks.send(job.data).catch((e: unknown) => {
                console.error('[webhook]', e);
                return null;
              });
              if (again) await send(job.data, again);
            }),
          );
        });
      }
    }
    if (consume) {
      // a failure throws: pg-boss retries it (5 times, backing off); what never succeeds stays pending for the sweep
      await this.boss.work<TranscribeJob>(TRANSCRIBE_QUEUE, async (jobs) => {
        const t = this.k.transcriber;
        if (!t) return; // switched off since the upload: the recording keeps waiting
        for (const job of jobs) this.transcribed.push({ fileId: job.data.fileId, result: await transcribePending(this.k, t, job.data) });
      });
      for (const m of this.k.localModules) {
        if (!m.subscribes || !Object.keys(m.subscribes).length) continue;
        // A full batch means more is waiting: fetch again at once; and a notify sent while the worker was busy is not lost
        // for 30 s (pg-boss's default backstop with NOTIFY) — 2 s at most. Without these an event burst (the messenger seed)
        // left the last events waiting up to 30 s (found in K6).
        await this.boss.work<DomainEvent>(queueOf(m.name), { batchSize: 10, burstWhenBatchFull: true, notifyPollingIntervalSeconds: 2 }, async (jobs) => {
          for (const job of jobs) {
            const n = await this.k.consume(m.name, job.data);
            this.delivered.push({ module: m.name, event: job.data.name, commands: n });
          }
        });
      }
    }
    if (dispatch) {
      this.k.onOutbox = () => this.kick();
      this.timer = setInterval(() => this.kick(), 1000);
      this.kick();
    }
  }

  private async startJobs() {
    const wanted = new Map<string, { module: string; name: string; schedule: string; input: unknown }>();
    for (const m of this.k.localModules) for (const [name, j] of Object.entries(m.jobs ?? {})) wanted.set(jobQueue(m.name, name), { module: m.name, name, schedule: j.schedule, input: j.input });
    for (const [name, j] of Object.entries(CORE_JOBS)) wanted.set(jobQueue('core', name), { module: 'core', name, schedule: j.schedule, input: null });
    const installed = await this.k.db.systemTx(async (tx) => new Set((await tx.query(`select module from core.module_install`)).rows.map((r) => r.module as string)));
    const here = new Set(this.k.localModules.map((m) => m.name));
    for (const sch of await this.boss.getSchedules()) {
      if (!sch.name.startsWith(JOB_PREFIX) || wanted.has(sch.name)) continue;
      const module = sch.name.slice(JOB_PREFIX.length).split('.')[0]!;
      // Another process's module keeps its schedules; ours that lost a job, and modules nobody installs, lose theirs.
      if (here.has(module) || !installed.has(module)) await this.boss.unschedule(sch.name, sch.key);
    }
    for (const [queue, j] of wanted) {
      if (!(await this.boss.getQueue(queue))) await this.boss.createQueue(queue, { policy: 'stately', retryLimit: 0 });
      const data = j.input && typeof j.input === 'object' ? j.input : null;
      await this.boss.schedule(queue, j.schedule, data, { tz: 'UTC', missed: 'once' });
      await this.boss.work(queue, { includeMetadata: true }, async (delivered) => {
        for (const job of delivered) {
          const run = j.module === 'core' ? await this.k.runCoreJob(j.name) : await this.k.runJob(j.module, j.name, { tick: tickOf(job.createdOn) });
          this.ticks.push({ job: run.job, tick: run.tick, ran: run.ran.length, failed: run.failed.length });
        }
      });
    }
  }

  /** Transcription jobs this process ran (tests read them). */
  readonly transcribed: Array<{ fileId: string; result: 'done' | 'skipped' }> = [];

  /** Ticks this process ran (tests read them). */
  readonly ticks: Array<{ job: string; tick: string; ran: number; failed: number }> = [];

  /** The job schedules registered in pg-boss (`job.*`). */
  async jobSchedules() {
    return (await this.boss.getSchedules()).filter((s) => s.name.startsWith(JOB_PREFIX)).map((s) => ({ name: s.name, cron: s.cron, timezone: s.timezone }));
  }

  /** Put one tick of a job into its queue now, as the cron would (tests; an operator's "run now"). */
  fireJob(module: string, name: string) {
    return this.boss.send(jobQueue(module, name), {});
  }

  kick() {
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = true;
    this.dispatchOnce()
      .catch((e) => console.error('[outbox]', e))
      .finally(() => {
        this.running = false;
        if (this.again) {
          this.again = false;
          this.kick();
        }
      });
  }

  /** One pass: claim pending outbox rows, enqueue per subscriber, mark dispatched. */
  async dispatchOnce(): Promise<number> {
    return this.k.db.systemTx(async (tx) => {
      const rows = (await tx.query(`select * from core.outbox where dispatched_at is null order by at limit 100 for update skip locked`)).rows;
      const events = rows.map((r): DomainEvent => ({ id: r.id, name: r.name, tenantId: r.tenant_id, actorId: r.actor_id, payload: r.payload, at: r.at.toISOString() }));
      for (const event of (await this.k.webhooks?.wanted(tx, events)) ?? []) await this.boss.send(WEBHOOK_EVENT_QUEUE, { tenantId: event.tenantId, event }, { singletonKey: event.id });
      for (const [i, r] of rows.entries()) {
        const event = events[i]!;
        const enabled = new Set((await tx.query(`select module from core.tenant_module where tenant_id = $1 and enabled`, [r.tenant_id])).rows.map((x) => x.module));
        for (const m of this.k.subscribersOf(r.name)) {
          if (enabled.has(m)) await this.boss.send(queueOf(m), event, { singletonKey: `${event.id}:${m}` });
        }
        await tx.query(`update core.outbox set dispatched_at = now() where id = $1`, [r.id]);
      }
      return rows.length;
    });
  }

  async stop() {
    clearInterval(this.timer);
    this.k.onTranscribe = undefined;
    this.k.onPush = undefined;
    this.k.onWebhook = undefined;
    await this.boss.stop({ graceful: true, timeout: 3000 });
  }
}
