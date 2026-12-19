import { validationError } from '../../errors/station-error.ts';
import type { AccountPool } from '../../pool/account-pool.ts';
import type { JobStore } from '../../storage/job-store.ts';
import type { MediaStore } from '../../storage/media-store.ts';
import { isTerminalVideoJobStatus } from '../../storage/job-store.ts';
import type { PoolDispatcher } from '../../upstream/pool-dispatcher.ts';
import { MODEL_MUSE_VIDEO, type UpstreamClient } from '../../upstream/upstream-client.ts';
import { readJsonBody, sendJson } from '../http-utils.ts';
import type { RouteRegistrar } from './account-routes.ts';

/** Dependencies injected into {@link registerBatchRoutes}. */
export interface BatchRoutesDependencies {
  readonly poolDispatcher: PoolDispatcher;
  readonly accountPool: AccountPool;
  readonly upstreamClient: UpstreamClient;
  readonly jobStore: JobStore;
  readonly mediaStore?: MediaStore;
}

type BatchItemStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

interface BatchItem {
  topic: string;
  workerId: string;
  accountId: string;
  accountLabel: string | null;
  status: BatchItemStatus;
  jobId: string | null;
  videoUrl: string | null;
  error: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

interface BatchState {
  status: 'idle' | 'running' | 'paused' | 'stopped' | 'completed';
  items: BatchItem[];
  startedAt: string | null;
  format: { aspectRatio: string; durationSeconds: number; language: string } | null;
}

const state: BatchState = { status: 'idle', items: [], startedAt: null, format: null };
let generation = 0;

function snapshot(): Record<string, unknown> {
  const done = state.items.filter((i) => i.status === 'completed').length;
  const failed = state.items.filter((i) => i.status === 'failed').length;
  const running = state.items.filter((i) => i.status === 'running').length;
  return {
    status: state.status,
    startedAt: state.startedAt,
    format: state.format,
    total: state.items.length,
    completed: done,
    failed,
    running,
    items: state.items,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function runItem(deps: BatchRoutesDependencies, item: BatchItem, gen: number): Promise<void> {
  const fmt = state.format ?? { aspectRatio: '9:16', durationSeconds: 6, language: 'Tiếng Việt' };
  item.status = 'running';
  item.startedAt = new Date().toISOString();
  item.error = null;
  const code = `BATCH-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const prompt =
    `${item.topic}. Vertical ${fmt.aspectRatio} video, about ${fmt.durationSeconds} seconds, ` +
    `bright cheerful animation, smooth camera movement, no text overlay. Fresh scene code ${code}.`;
  try {
    const dispatched = await deps.poolDispatcher.createVideoJob(
      { model: MODEL_MUSE_VIDEO, prompt, aspectRatio: fmt.aspectRatio, durationSeconds: fmt.durationSeconds },
      undefined,
      { pinAccountId: item.accountId },
    );
    let job = dispatched.result;
    const account = await deps.accountPool.getAccountInternal(dispatched.accountId);
    item.accountLabel = account?.label ?? item.accountLabel;
    const deadline = Date.now() + 12 * 60 * 1000;
    while (!isTerminalVideoJobStatus(job.status) && Date.now() < deadline && gen === generation) {
      await sleep(5000);
      if (account !== null) {
        job = await deps.upstreamClient.getVideoJob(account, job.id);
      } else {
        break;
      }
    }
    const rawOut: unknown = 'output' in job ? job.output : undefined;
    const outVideoUrl = isRecord(rawOut) && typeof rawOut['videoUrl'] === 'string' ? rawOut['videoUrl'] : undefined;
    const outUrls = isRecord(rawOut) && Array.isArray(rawOut['urls']) ? rawOut['urls'] : [];
    const firstUrl = outUrls.find((u): u is string => typeof u === 'string' && u.length > 0);
    const videoUrl = outVideoUrl ?? firstUrl ?? job.videoUrl ?? null;
    const record = await deps.jobStore.create({
      upstreamJobId: job.id,
      accountId: dispatched.accountId,
      accountLabelSnapshot: account?.label ?? null,
      caller: 'batch-engine',
      model: job.model || MODEL_MUSE_VIDEO,
      status: job.status,
      output: videoUrl !== null ? { videoUrl, urls: [videoUrl] } : null,
      error: job.status === 'failed' ? { code: 'internal_error', message: 'Upstream video job failed' } : null,
    });
    item.jobId = record.jobId;
    const mediaName = videoUrl !== null ? videoUrl.split('/').pop() ?? null : null;
    item.videoUrl = mediaName !== null && mediaName.length > 0 ? `/admin/api/batch/media/${mediaName}` : videoUrl;
    item.status = job.status === 'completed' && videoUrl !== null ? 'completed' : 'failed';
    if (item.status === 'failed' && item.error === null) {
      item.error = `Job ${job.status}${videoUrl === null ? ' (không có video)' : ''}`;
    }
  } catch (error: unknown) {
    item.status = 'failed';
    item.error = error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300);
  }
  item.completedAt = new Date().toISOString();
}

async function runWorker(deps: BatchRoutesDependencies, workerId: string, gen: number): Promise<void> {
  for (;;) {
    if (gen !== generation || state.status === 'stopped') return;
    while (state.status === 'paused' && gen === generation) {
      await sleep(1000);
    }
    const statusNow: string = state.status;
    if (gen !== generation || statusNow === 'stopped') return;
    const next = state.items.find((i) => i.workerId === workerId && i.status === 'queued');
    if (next === undefined) return;
    await runItem(deps, next, gen);
  }
}

function launch(deps: BatchRoutesDependencies): void {
  const gen = generation;
  const workerIds = [...new Set(state.items.filter((i) => i.status === 'queued').map((i) => i.workerId))];
  void Promise.all(workerIds.map((w) => runWorker(deps, w, gen))).then(() => {
    if (gen === generation && state.status === 'running') {
      state.status = 'completed';
    }
  });
}

/**
 * Batch engine routes (Tạo hàng loạt):
 * - `GET /admin/api/batch` current queue state
 * - `POST /admin/api/batch/start` {topics, workers:[{workerId,accountId}], aspectRatio, durationSeconds, language}
 * - `POST /admin/api/batch/pause` toggle pause/resume
 * - `POST /admin/api/batch/stop` cancel queued items
 * - `POST /admin/api/batch/retry` requeue failed items
 * Each worker runs its assigned topics sequentially, pinned to its account; workers run in parallel.
 */
export function registerBatchRoutes(registrar: RouteRegistrar, deps: BatchRoutesDependencies): void {
  registrar.registerRoute({
    method: 'GET',
    pattern: '/admin/api/batch',
    handler: (ctx) => {
      sendJson(ctx.res, 200, snapshot());
    },
  });

  if (deps.mediaStore !== undefined) {
    const mediaStore = deps.mediaStore;
    registrar.registerRoute({
      method: 'GET',
      pattern: '/admin/api/batch/media/:filename',
      handler: async (ctx) => {
        const loaded = await mediaStore.read(ctx.params['filename'] ?? '');
        if (loaded === null) {
          ctx.res.writeHead(404, { 'Content-Type': 'application/json' });
          ctx.res.end(JSON.stringify({ error: 'media not found' }));
          return;
        }
        ctx.res.writeHead(200, {
          'Content-Type': loaded.mimeType,
          'Content-Length': String(loaded.data.length),
          'Cache-Control': 'private, max-age=3600',
        });
        ctx.res.end(loaded.data);
      },
    });
  }

  registrar.registerRoute({
    method: 'POST',
    pattern: '/admin/api/batch/start',
    handler: async (ctx) => {
      const rawBody: unknown = await readJsonBody(ctx.req, { maxBytes: ctx.config.maxBodyBytes, allowEmpty: false });
      const body: Record<string, unknown> = isRecord(rawBody) ? rawBody : {};
      const topicsRaw = body['topics'];
      const workersRaw = body['workers'];
      if (!Array.isArray(topicsRaw) || topicsRaw.length === 0) {
        throw validationError('Field "topics" must be a non-empty array', { param: 'topics' });
      }
      if (!Array.isArray(workersRaw) || workersRaw.length === 0) {
        throw validationError('Field "workers" must be a non-empty array', { param: 'workers' });
      }
      const topics = topicsRaw.map((t) => String(t).trim()).filter((t) => t.length > 0).slice(0, 50);
      const workers = workersRaw
        .map((w) => {
          const rec: Record<string, unknown> = isRecord(w) ? w : {};
          return { workerId: String(rec['workerId'] ?? ''), accountId: String(rec['accountId'] ?? '') };
        })
        .filter((w) => w.workerId.length > 0 && w.accountId.length > 0)
        .slice(0, 4);
      if (topics.length === 0 || workers.length === 0) {
        throw validationError('Cần ít nhất 1 chủ đề và 1 worker đã gắn tài khoản');
      }
      if (state.status === 'running') {
        throw validationError('Batch đang chạy; dừng hoặc chờ xong trước khi bắt đầu lượt mới');
      }
      const labels = new Map<string, string | null>();
      for (const w of workers) {
        const acc = await deps.accountPool.getAccountInternal(w.accountId);
        labels.set(w.accountId, acc?.label ?? null);
      }
      generation += 1;
      state.status = 'running';
      state.startedAt = new Date().toISOString();
      state.format = {
        aspectRatio: typeof body['aspectRatio'] === 'string' ? body['aspectRatio'] : '9:16',
        durationSeconds: typeof body['durationSeconds'] === 'number' ? body['durationSeconds'] : 6,
        language: typeof body['language'] === 'string' ? body['language'] : 'Tiếng Việt',
      };
      state.items = topics.map((topic, idx) => {
        const w = workers[idx % workers.length] ?? workers[0] ?? { workerId: 'w0', accountId: '' };
        return {
          topic,
          workerId: w.workerId,
          accountId: w.accountId,
          accountLabel: labels.get(w.accountId) ?? null,
          status: 'queued',
          jobId: null,
          videoUrl: null,
          error: null,
          startedAt: null,
          completedAt: null,
        };
      });
      launch(deps);
      sendJson(ctx.res, 201, snapshot());
    },
  });

  registrar.registerRoute({
    method: 'POST',
    pattern: '/admin/api/batch/pause',
    handler: (ctx) => {
      if (state.status === 'running') state.status = 'paused';
      else if (state.status === 'paused') state.status = 'running';
      sendJson(ctx.res, 200, snapshot());
    },
  });

  registrar.registerRoute({
    method: 'POST',
    pattern: '/admin/api/batch/stop',
    handler: (ctx) => {
      state.status = 'stopped';
      for (const item of state.items) {
        if (item.status === 'queued') item.status = 'cancelled';
      }
      sendJson(ctx.res, 200, snapshot());
    },
  });

  registrar.registerRoute({
    method: 'POST',
    pattern: '/admin/api/batch/retry',
    handler: (ctx) => {
      let requeued = 0;
      for (const item of state.items) {
        if (item.status === 'failed' || item.status === 'cancelled') {
          item.status = 'queued';
          item.error = null;
          item.completedAt = null;
          requeued += 1;
        }
      }
      if (requeued > 0 && state.status !== 'running') {
        state.status = 'running';
        launch(deps);
      }
      sendJson(ctx.res, 200, snapshot());
    },
  });
}
