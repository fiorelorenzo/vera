/**
 * TENANT-ONLY. The in-memory job store, with every job that waits for a person's answer also kept
 * in the database, so the question survives a head restart and an update (LOR-1611): whichever
 * process gets the answer reads the job, takes its record (only one can) and continues from the
 * checkpoint. A record this build cannot read closes the answer with "the question was lost".
 */
import mongoose from 'mongoose';
import { logger, createPausedJobRepository, PAUSED_JOB_VERSION } from '@librechat/data-schemas';
import type { PausedJob, PausedJobRepository } from '@librechat/data-schemas';
import type { Agents } from 'librechat-data-provider';
import type { SerializableJobData, JobStatusTransition } from '~/stream/interfaces/IJobStore';
import { APPROVAL_QUESTION_LOST_TEXT } from '~/agents/hitl/unsaved';
import { InMemoryJobStore } from './InMemoryJobStore';

/** A record outlives its action's deadline by this, so the expiry itself still finds it. */
const EXPIRY_GRACE_MS = 60 * 60 * 1000;
/** An action with no deadline is kept this long. */
const UNBOUNDED_PAUSE_MS = 30 * 24 * 60 * 60 * 1000;

/** The database could not say whether this process may answer: nothing changed, the answer can be sent again. */
export class PauseUnavailableError extends Error {
  readonly code = 'PAUSE_UNAVAILABLE';
  constructor(streamId: string, cause: unknown) {
    super(`The waiting question of ${streamId} could not be read; try again`, { cause });
    this.name = 'PauseUnavailableError';
  }
}

export class PausedJobStore extends InMemoryJobStore {
  private repository?: PausedJobRepository;
  /** The streams whose waiting job here has a record. */
  private readonly stored = new Set<string>();
  private readonly claiming = new Set<string>();
  /** The run steps of a restored job, which no graph of this process holds. */
  private readonly restoredSteps = new Map<
    string,
    { createdAt: number; steps: Agents.RunStep[] }
  >();

  private get pauses(): PausedJobRepository {
    this.repository ??= createPausedJobRepository();
    return this.repository;
  }

  override async getJob(streamId: string): Promise<SerializableJobData | null> {
    await this.load(streamId);
    return super.getJob(streamId);
  }

  override async hasJob(streamId: string): Promise<boolean> {
    await this.load(streamId);
    return super.hasJob(streamId);
  }

  override async getActiveJobIdsByUser(
    ...args: Parameters<InMemoryJobStore['getActiveJobIdsByUser']>
  ): Promise<string[]> {
    const [userId, tenantId] = args;
    try {
      for (const streamId of await this.pauses.streamIds(userId, tenantId)) {
        await this.load(streamId);
      }
    } catch (error) {
      logger.warn('[PausedJobStore] Could not list paused jobs', error);
    }
    return super.getActiveJobIdsByUser(...args);
  }

  /** The expiry sweep reads these: every waiting question, opened in this process or not. */
  override async getRequiresActionJobs(): Promise<SerializableJobData[]> {
    try {
      for (const streamId of await this.pauses.streamIds()) {
        await this.load(streamId);
      }
    } catch (error) {
      logger.warn('[PausedJobStore] Could not list paused jobs', error);
    }
    return super.getRequiresActionJobs();
  }

  override async createJob(
    ...args: Parameters<InMemoryJobStore['createJob']>
  ): ReturnType<InMemoryJobStore['createJob']> {
    const [streamId] = args;
    /** A waiting predecessor from another process is replaced like a local one. */
    await this.load(streamId).catch(() => {});
    const created = await super.createJob(...args);
    this.stored.delete(streamId);
    this.restoredSteps.delete(streamId);
    await this.drop(streamId);
    return created;
  }

  override async deleteJob(streamId: string, expectedCreatedAt?: number): Promise<boolean> {
    const deleted = await super.deleteJob(streamId, expectedCreatedAt);
    if (deleted) {
      this.restoredSteps.delete(streamId);
      if (this.stored.delete(streamId)) await this.drop(streamId);
    }
    return deleted;
  }

  override async updateJob(
    streamId: string,
    updates: Partial<SerializableJobData>,
    expectedCreatedAt?: number,
  ): Promise<void> {
    await super.updateJob(streamId, updates, expectedCreatedAt);
    await this.persist(streamId);
  }

  override async transitionStatus(streamId: string, args: JobStatusTransition): Promise<boolean> {
    const claim = args.from === 'requires_action' && args.to !== 'requires_action';
    if (!claim || !this.stored.has(streamId)) {
      const transitioned = await super.transitionStatus(streamId, args);
      if (transitioned && args.to === 'requires_action') {
        /** Only a new pause writes a new record; a later save never brings an answered one back. */
        await this.persist(streamId, args.from === 'running', args.expectActionId);
      }
      return transitioned;
    }
    if (this.claiming.has(streamId)) return false;
    this.claiming.add(streamId);
    try {
      const job = await super.getJob(streamId);
      if (
        job?.status !== 'requires_action' ||
        (args.expectActionId != null && job.pendingActionId !== args.expectActionId) ||
        (args.expectCreatedAt != null && job.createdAt !== args.expectCreatedAt)
      ) {
        return false;
      }
      if (!(await this.take(job))) {
        /** Another process answered it: nothing of it is left to do here. */
        this.stored.delete(streamId);
        await super.deleteJob(streamId, job.createdAt);
        return false;
      }
      this.stored.delete(streamId);
      let transitioned = false;
      try {
        transitioned = await super.transitionStatus(streamId, args);
        return transitioned;
      } finally {
        /** Taken here and not used: it is waiting again. */
        if (!transitioned) await this.persist(streamId, true);
      }
    } finally {
      this.claiming.delete(streamId);
    }
  }

  override async getRunSteps(
    streamId: string,
    expectedCreatedAt?: number,
  ): Promise<Agents.RunStep[]> {
    const steps = await super.getRunSteps(streamId, expectedCreatedAt);
    if (steps.length > 0) return steps;
    const restored = this.restoredSteps.get(streamId);
    if (restored == null) return steps;
    return expectedCreatedAt == null || restored.createdAt === expectedCreatedAt
      ? restored.steps
      : steps;
  }

  override clearContentState(streamId: string, expectedCreatedAt?: number): void {
    this.restoredSteps.delete(streamId);
    super.clearContentState(streamId, expectedCreatedAt);
  }

  override async destroy(): Promise<void> {
    this.stored.clear();
    this.claiming.clear();
    this.restoredSteps.clear();
    await super.destroy();
  }

  /** Brings the job here in line with the record: restores a newer pause, forgets a taken one. */
  private async load(streamId: string): Promise<void> {
    const local = await super.getJob(streamId);
    if (
      this.claiming.has(streamId) ||
      local?.status === 'running' ||
      (local?.status === 'requires_action' && !this.stored.has(streamId))
    ) {
      return;
    }
    let paused: PausedJob | null;
    try {
      paused = await this.pauses.find(streamId);
    } catch (error) {
      logger.warn(`[PausedJobStore] Could not read the pause of ${streamId}`, error);
      /** With no job here, "no job" would be a guess: refuse, so the caller asks again. A
       *  process that never opened a database has no records to miss. */
      if (local == null && mongoose.connection.host != null) {
        throw new PauseUnavailableError(streamId, error);
      }
      return;
    }
    /** Something else moved the job while the record was read. */
    if (this.claiming.has(streamId) || (await super.getJob(streamId)) !== local) return;
    if (paused == null) {
      if (local?.status === 'requires_action') {
        this.stored.delete(streamId);
        await super.deleteJob(streamId, local.createdAt);
      }
      return;
    }
    if (
      local != null &&
      (local.createdAt > paused.createdAt ||
        (local.createdAt === paused.createdAt &&
          (local.status !== 'requires_action' || local.pendingActionId === paused.actionId)))
    ) {
      return;
    }
    await this.restore(paused);
  }

  private async restore(paused: PausedJob): Promise<void> {
    const { streamId } = paused;
    let job: SerializableJobData;
    let content: Agents.MessageContentComplex[] | undefined;
    let steps: Agents.RunStep[];
    try {
      if (paused.version !== PAUSED_JOB_VERSION) {
        throw new Error(`Unknown paused job version ${paused.version}`);
      }
      job = JSON.parse(paused.job) as SerializableJobData;
      content = paused.content == null ? undefined : JSON.parse(paused.content);
      steps = paused.runSteps == null ? [] : JSON.parse(paused.runSteps);
    } catch (error) {
      logger.error(`[PausedJobStore] The question of ${streamId} cannot be restored`, error);
      await this.pauses.closeAnswer(paused, { type: 'error', error: APPROVAL_QUESTION_LOST_TEXT });
      await this.drop(streamId);
      return;
    }
    /** A paused segment has nothing left to send to its provider, whichever process ran it. */
    job.providerDrained = true;
    this.adoptJob(job);
    if (content != null) this.setContentParts(streamId, content);
    this.restoredSteps.set(streamId, { createdAt: job.createdAt, steps });
    this.stored.add(streamId);
  }

  private async persist(
    streamId: string,
    firstPause = false,
    previousActionId?: string,
  ): Promise<void> {
    const job = await super.getJob(streamId);
    if (job?.status !== 'requires_action' || job.pendingActionId == null) return;
    if (!firstPause && this.claiming.has(streamId)) return;
    try {
      const content = (await this.getContentParts(streamId))?.content;
      const steps = await this.getRunSteps(streamId);
      const expiresAt = job.pendingAction?.expiresAt;
      const paused: PausedJob = {
        streamId,
        userId: job.userId,
        ...(job.tenantId != null && { tenantId: job.tenantId }),
        createdAt: job.createdAt,
        actionId: job.pendingActionId,
        ...(job.responseMessageId != null && { responseMessageId: job.responseMessageId }),
        expiresAt: new Date(
          expiresAt == null ? Date.now() + UNBOUNDED_PAUSE_MS : expiresAt + EXPIRY_GRACE_MS,
        ),
        version: PAUSED_JOB_VERSION,
        job: JSON.stringify(job),
        ...(content != null && content.length > 0 && { content: JSON.stringify(content) }),
        ...(steps.length > 0 && { runSteps: JSON.stringify(steps) }),
      };
      if (firstPause) {
        await this.pauses.save(paused);
      } else if (!(await this.pauses.update(paused, previousActionId))) {
        return;
      }
      this.stored.add(streamId);
    } catch (error) {
      logger.error(
        `[PausedJobStore] The question of ${streamId} will not survive a restart: it could not be stored`,
        error,
      );
      /** A record left behind would be restored over the newer job here. */
      if (!firstPause && this.stored.delete(streamId)) await this.drop(streamId);
    }
  }

  /** Whether this process may answer. A database that cannot say refuses, so no call runs twice. */
  private async take(job: SerializableJobData): Promise<boolean> {
    try {
      return await this.pauses.take(job.streamId, job.createdAt, job.pendingActionId as string);
    } catch (error) {
      logger.warn(`[PausedJobStore] Could not take the pause of ${job.streamId}`, error);
      throw new PauseUnavailableError(job.streamId, error);
    }
  }

  private async drop(streamId: string): Promise<void> {
    try {
      await this.pauses.remove(streamId);
    } catch (error) {
      logger.warn(`[PausedJobStore] Could not remove the pause of ${streamId}`, error);
    }
  }
}
