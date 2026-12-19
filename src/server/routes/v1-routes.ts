import type { IncomingMessage } from 'node:http';

import {
  STATION_ERROR_CATALOG,
  type StationErrorCode,
  isStationError,
  notFoundError,
  validationError,
} from '../../errors/station-error.ts';
import { REDACTED_VALUE, SecretRedactor, type StationLogger } from '../../logger.ts';
import type { AccountPool, PickAccountOptions } from '../../pool/account-pool.ts';
import { extractCookieSecretValues } from '../../pool/cookie-parser.ts';
import type { AccountCookies, AccountRecord } from '../../pool/types.ts';
import type { EgressRouter } from '../../proxy/egress-router.ts';
import {
  type JobStore,
  type VideoJobError,
  type VideoJobOutput,
  type VideoJobRecord,
  isTerminalVideoJobStatus,
} from '../../storage/job-store.ts';
import type { MediaStore } from '../../storage/media-store.ts';
import type { TelemetryStore } from '../../storage/telemetry-store.ts';
import type { PoolDispatcher } from '../../upstream/pool-dispatcher.ts';
import type { NanoBananaProvider } from '../../upstream/nano-banana-client.ts';
import {
  MODEL_MUSE_IMAGE,
  MODEL_MUSE_SPARK,
  MODEL_MUSE_VIDEO,
  MODEL_NANO_BANANA,
  type UpstreamChatMessage,
  type UpstreamChatRequest,
  type UpstreamChatResponse,
  type UpstreamChatRole,
  type UpstreamClient,
  type UpstreamImageRequest,
  type UpstreamImageResponse,
  type UpstreamVideoJob,
  type UpstreamVideoRequest,
} from '../../upstream/upstream-client.ts';
import { readJsonBody, sendJson } from '../http-utils.ts';
import type { JobDrainGuard } from '../restart-drain.ts';
import type { RouteRegistrar } from './account-routes.ts';

/** Canonical list of supported Muse Station model IDs exposed by `/v1/models`. */
export const SUPPORTED_V1_MODELS = [
  MODEL_MUSE_SPARK,
  MODEL_MUSE_IMAGE,
  MODEL_MUSE_VIDEO,
  MODEL_NANO_BANANA,
] as const;

/** Dependencies injected into {@link registerV1Routes}. */
export interface V1RoutesDependencies {
  readonly poolDispatcher: PoolDispatcher;
  readonly accountPool: AccountPool;
  readonly upstreamClient: UpstreamClient;
  readonly jobStore: JobStore;
  readonly mediaStore?: MediaStore;
  readonly telemetryStore?: TelemetryStore;
  readonly egressRouter?: EgressRouter;
  readonly nanoBananaProvider?: NanoBananaProvider;
  readonly jobDrainGuard?: JobDrainGuard;
  readonly onJobStateChanged?: () => void;
  readonly logger?: StationLogger;
  readonly redactor?: SecretRedactor;
  readonly clock?: () => Date;
}

const SUPPORTED_MODELS_SUMMARY = SUPPORTED_V1_MODELS.join(', ');
const ALLOWED_CHAT_ROLES = new Set<string>(['system', 'user', 'assistant']);
const TERMINAL_JOB_ERROR_CODES = new Set<StationErrorCode>([
  'upstream_policy_block',
  'agent_no_media',
  'region_blocked',
  'upstream_integrity_check_failed',
  'vm_unreachable_after_wake',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isChatRole(value: unknown): value is UpstreamChatRole {
  return typeof value === 'string' && ALLOWED_CHAT_ROLES.has(value);
}

function parsePinAccountId(body: unknown): string | undefined {
  if (!isPlainRecord(body) || body['account_id'] === undefined) {
    return undefined;
  }
  const raw = body['account_id'];
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw validationError('Field "account_id" must be a non-empty string when provided', {
      param: 'account_id',
    });
  }
  return raw.trim();
}

function pinPickOptions(pinAccountId: string | undefined): PickAccountOptions | undefined {
  return pinAccountId === undefined ? undefined : { pinAccountId };
}

function validateEndpointModel(
  rawModel: unknown,
  expectedModel: string | readonly string[],
  options: { readonly required: boolean; readonly endpointPath: string },
): string {
  const allowed = Array.isArray(expectedModel) ? expectedModel : [expectedModel];
  const defaultModel = allowed[0] ?? '';
  const expectedText = allowed.map((id) => `"${id}"`).join(' or ');

  if (rawModel === undefined) {
    if (!options.required) {
      return defaultModel;
    }
    throw validationError(
      `Field "model" is required and must be ${expectedText} for ${options.endpointPath}. Supported models: ${SUPPORTED_MODELS_SUMMARY}`,
      { param: 'model' },
    );
  }

  if (typeof rawModel !== 'string' || !allowed.includes(rawModel.trim())) {
    const displayed = typeof rawModel === 'string' ? `"${rawModel}"` : typeof rawModel;
    throw validationError(
      `Unsupported model ${displayed} for ${options.endpointPath}; expected ${expectedText}. Supported models: ${SUPPORTED_MODELS_SUMMARY}`,
      { param: 'model' },
    );
  }

  return rawModel.trim();
}

function parseChatMessages(rawMessages: unknown): readonly UpstreamChatMessage[] {
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    throw validationError('Field "messages" is required and must be a non-empty array', {
      param: 'messages',
    });
  }

  const parsed: UpstreamChatMessage[] = [];
  for (let index = 0; index < rawMessages.length; index += 1) {
    const item = rawMessages[index];
    if (!isPlainRecord(item)) {
      throw validationError(`Field "messages[${index}]" must be an object with role and content`, {
        param: 'messages',
      });
    }
    const role = item['role'];
    if (!isChatRole(role)) {
      throw validationError(
        `Field "messages[${index}].role" must be one of "system", "user", or "assistant"`,
        { param: 'messages' },
      );
    }
    const content = item['content'];
    if (typeof content !== 'string') {
      throw validationError(`Field "messages[${index}].content" must be a string`, {
        param: 'messages',
      });
    }
    parsed.push({ role, content });
  }

  return parsed;
}

function parseChatCompletionRequest(body: unknown): UpstreamChatRequest {
  if (!isPlainRecord(body)) {
    throw validationError('Request body must be a JSON object');
  }

  const model = validateEndpointModel(body['model'], MODEL_MUSE_SPARK, {
    required: true,
    endpointPath: '/v1/chat/completions',
  });

  if (body['stream'] !== undefined) {
    if (typeof body['stream'] !== 'boolean') {
      throw validationError('Field "stream" must be a boolean', { param: 'stream' });
    }
    if (body['stream'] === true) {
      throw validationError('Streaming responses are not supported', { param: 'stream' });
    }
  }

  const messages = parseChatMessages(body['messages']);

  let temperature: number | undefined;
  if (body['temperature'] !== undefined) {
    const rawTemp = body['temperature'];
    if (typeof rawTemp !== 'number' || !Number.isFinite(rawTemp) || rawTemp < 0 || rawTemp > 2) {
      throw validationError('Field "temperature" must be a finite number between 0 and 2', {
        param: 'temperature',
      });
    }
    temperature = rawTemp;
  }

  let maxTokens: number | undefined;
  const hasSnakeMaxTokens = body['max_tokens'] !== undefined;
  const rawMaxTokens = hasSnakeMaxTokens ? body['max_tokens'] : body['maxTokens'];
  if (rawMaxTokens !== undefined) {
    if (typeof rawMaxTokens !== 'number' || !Number.isInteger(rawMaxTokens) || rawMaxTokens <= 0) {
      throw validationError('Field "max_tokens" must be a positive integer', {
        param: hasSnakeMaxTokens ? 'max_tokens' : 'maxTokens',
      });
    }
    maxTokens = rawMaxTokens;
  }

  return {
    model,
    messages,
    ...(temperature !== undefined ? { temperature } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
  };
}

function parseImageGenerationRequest(body: unknown): UpstreamImageRequest {
  if (!isPlainRecord(body)) {
    throw validationError('Request body must be a JSON object');
  }

  const model = validateEndpointModel(body['model'], [MODEL_MUSE_IMAGE, MODEL_NANO_BANANA], {
    required: false,
    endpointPath: '/v1/images/generations',
  });

  const rawPrompt = body['prompt'];
  if (typeof rawPrompt !== 'string' || rawPrompt.trim().length === 0) {
    throw validationError('Field "prompt" is required and must be a non-empty string', {
      param: 'prompt',
    });
  }
  const prompt = rawPrompt.trim();

  let size: string | undefined;
  if (body['size'] !== undefined) {
    const rawSize = body['size'];
    if (typeof rawSize !== 'string' || rawSize.trim().length === 0) {
      throw validationError('Field "size" must be a non-empty string', { param: 'size' });
    }
    size = rawSize.trim();
  }

  let aspectRatio: string | undefined;
  const hasSnakeAspect = body['aspect_ratio'] !== undefined;
  const rawAspectRatio = hasSnakeAspect ? body['aspect_ratio'] : body['aspectRatio'];
  if (rawAspectRatio !== undefined) {
    if (typeof rawAspectRatio !== 'string' || rawAspectRatio.trim().length === 0) {
      throw validationError('Field "aspect_ratio" must be a non-empty string', {
        param: hasSnakeAspect ? 'aspect_ratio' : 'aspectRatio',
      });
    }
    aspectRatio = rawAspectRatio.trim();
  }

  const imageUrls: string[] = [];
  if (body['image_url'] !== undefined) {
    const rawImageUrl = body['image_url'];
    if (typeof rawImageUrl !== 'string' || rawImageUrl.trim().length === 0) {
      throw validationError('Field "image_url" must be a non-empty string', { param: 'image_url' });
    }
    imageUrls.push(rawImageUrl.trim());
  }
  if (body['image_urls'] !== undefined) {
    const rawImageUrls = body['image_urls'];
    if (!Array.isArray(rawImageUrls)) {
      throw validationError('Field "image_urls" must be an array of strings', {
        param: 'image_urls',
      });
    }
    for (let index = 0; index < rawImageUrls.length; index += 1) {
      const entry = rawImageUrls[index];
      if (typeof entry !== 'string' || entry.trim().length === 0) {
        throw validationError(`Field "image_urls[${index}]" must be a non-empty string`, {
          param: 'image_urls',
        });
      }
      if (!imageUrls.includes(entry.trim())) {
        imageUrls.push(entry.trim());
      }
    }
  }

  let n: number | undefined;
  if (body['n'] !== undefined) {
    const rawN = body['n'];
    if (typeof rawN !== 'number' || !Number.isInteger(rawN) || rawN < 1 || rawN > 4) {
      throw validationError('Field "n" must be an integer between 1 and 4', { param: 'n' });
    }
    n = rawN;
  }

  return {
    model,
    prompt,
    ...(size !== undefined ? { size } : {}),
    ...(aspectRatio !== undefined ? { aspectRatio } : {}),
    ...(imageUrls.length > 0 ? { imageUrls } : {}),
    ...(n !== undefined ? { n } : {}),
  };
}

function serializeChatCompletionResponse(
  result: UpstreamChatResponse,
  accountId?: string,
): Record<string, unknown> {
  return {
    id: result.id,
    ...(accountId !== undefined ? { account_id: accountId } : {}),
    object: result.object,
    created: result.created,
    model: result.model,
    choices: result.choices.map((choice) => ({
      index: choice.index,
      message: {
        role: choice.message.role,
        content: choice.message.content,
      },
      finish_reason: choice.finishReason,
    })),
    usage: {
      prompt_tokens: result.usage.promptTokens,
      completion_tokens: result.usage.completionTokens,
      total_tokens: result.usage.totalTokens,
    },
  };
}

function serializeImageGenerationResponse(
  result: UpstreamImageResponse,
  accountId?: string,
): Record<string, unknown> {
  return {
    created: result.created,
    ...(accountId !== undefined ? { account_id: accountId } : {}),
    model: result.model,
    data: result.data.map((item) => ({
      url: item.url,
      ...(item.revisedPrompt !== undefined ? { revised_prompt: item.revisedPrompt } : {}),
    })),
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function scrubMessageWithCookies(
  rawMessage: string,
  redactor: SecretRedactor,
  cookies?: AccountCookies,
): string {
  let scrubbed = redactor.redactString(rawMessage);
  if (cookies !== undefined) {
    const cookieValues = extractCookieSecretValues(cookies).sort(
      (left, right) => right.length - left.length,
    );

    for (const secret of cookieValues) {
      scrubbed = scrubbed.replace(new RegExp(escapeRegExp(secret), 'g'), REDACTED_VALUE);
    }
  }
  return scrubbed;
}

function parseCreateVideoRequest(body: unknown): UpstreamVideoRequest {
  if (!isPlainRecord(body)) {
    throw validationError('Request body must be a JSON object');
  }

  const model = validateEndpointModel(body['model'], MODEL_MUSE_VIDEO, {
    required: false,
    endpointPath: '/v1/videos',
  });

  const rawPrompt = body['prompt'];
  if (typeof rawPrompt !== 'string' || rawPrompt.trim().length === 0) {
    throw validationError('Field "prompt" is required and must be a non-empty string', {
      param: 'prompt',
    });
  }
  const prompt = rawPrompt.trim();

  let aspectRatio: string | undefined;
  const hasSnakeAspect = body['aspect_ratio'] !== undefined;
  const rawAspectRatio = hasSnakeAspect ? body['aspect_ratio'] : body['aspectRatio'];
  if (rawAspectRatio !== undefined) {
    if (typeof rawAspectRatio !== 'string' || rawAspectRatio.trim().length === 0) {
      throw validationError('Field "aspect_ratio" must be a non-empty string', {
        param: hasSnakeAspect ? 'aspect_ratio' : 'aspectRatio',
      });
    }
    aspectRatio = rawAspectRatio.trim();
  }

  let durationSeconds: number | undefined;
  const hasSnakeDuration = body['duration_seconds'] !== undefined;
  const rawDuration = hasSnakeDuration ? body['duration_seconds'] : body['durationSeconds'];
  if (rawDuration !== undefined) {
    if (
      typeof rawDuration !== 'number' ||
      !Number.isInteger(rawDuration) ||
      rawDuration < 1 ||
      rawDuration > 60
    ) {
      throw validationError('Field "duration_seconds" must be an integer between 1 and 60', {
        param: hasSnakeDuration ? 'duration_seconds' : 'durationSeconds',
      });
    }
    durationSeconds = rawDuration;
  }

  return {
    model,
    prompt,
    ...(aspectRatio !== undefined ? { aspectRatio } : {}),
    ...(durationSeconds !== undefined ? { durationSeconds } : {}),
  };
}

function extractVideoOutput(job: UpstreamVideoJob): VideoJobOutput | null {
  if ('output' in job && isPlainRecord(job.output)) {
    const rawOut = job.output;
    const videoUrl = typeof rawOut['videoUrl'] === 'string' ? rawOut['videoUrl'] : undefined;
    const fileRef = typeof rawOut['fileRef'] === 'string' ? rawOut['fileRef'] : undefined;
    const urls = Array.isArray(rawOut['urls'])
      ? rawOut['urls'].filter((item): item is string => typeof item === 'string' && item.length > 0)
      : undefined;
    if (videoUrl !== undefined || fileRef !== undefined || (urls !== undefined && urls.length > 0)) {
      return {
        ...(videoUrl !== undefined ? { videoUrl } : {}),
        ...(fileRef !== undefined ? { fileRef } : {}),
        ...(urls !== undefined && urls.length > 0 ? { urls } : {}),
      };
    }
  }

  if (typeof job.videoUrl === 'string' && job.videoUrl.length > 0) {
    return {
      videoUrl: job.videoUrl,
      urls: [job.videoUrl],
    };
  }

  return null;
}

function extractVideoError(
  job: UpstreamVideoJob,
  redactor: SecretRedactor,
  cookies?: AccountCookies,
): VideoJobError | null {
  if (job.errorCode !== undefined) {
    const rawMessage =
      'errorMessage' in job && typeof job.errorMessage === 'string' && job.errorMessage.trim().length > 0
        ? job.errorMessage
        : STATION_ERROR_CATALOG[job.errorCode].defaultMessage;
    return {
      code: job.errorCode,
      message: scrubMessageWithCookies(rawMessage, redactor, cookies),
    };
  }
  if (job.status === 'failed') {
    return {
      code: 'internal_error',
      message: 'Upstream video job failed',
    };
  }
  return null;
}

function resolveCallerLabel(
  apiKeyLabel: string | undefined,
  apiKeyPrefix: string | undefined,
  req: IncomingMessage,
  redactor: SecretRedactor,
): string | null {
  const cleanKeyLabel = typeof apiKeyLabel === 'string' ? apiKeyLabel.trim() : '';
  if (cleanKeyLabel.length > 0) {
    return redactor.redactString(cleanKeyLabel).slice(0, 120);
  }
  const rawCallerHeader = req.headers['x-caller'];
  const headerVal = Array.isArray(rawCallerHeader) ? rawCallerHeader[0] : rawCallerHeader;
  if (typeof headerVal === 'string' && headerVal.trim().length > 0) {
    return redactor.redactString(headerVal.trim()).slice(0, 120);
  }
  if (typeof apiKeyPrefix === 'string' && apiKeyPrefix.trim().length > 0) {
    return redactor.redactString(apiKeyPrefix.trim()).slice(0, 120);
  }
  return null;
}

function resolveRequestBytes(req: IncomingMessage, parsedBody: unknown): number {
  const rawLen = req.headers['content-length'];
  const lenText = Array.isArray(rawLen) ? rawLen[0] : rawLen;
  if (typeof lenText === 'string' && /^\d+$/.test(lenText.trim())) {
    const parsed = Number.parseInt(lenText.trim(), 10);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  try {
    return Buffer.byteLength(JSON.stringify(parsedBody ?? {}), 'utf8');
  } catch {
    return 0;
  }
}

async function measureMediaUrlsBytes(
  urls: readonly string[],
  mediaStore: MediaStore | undefined,
): Promise<number> {
  let total = 0;
  for (const url of urls) {
    if (url.startsWith('data:')) {
      const commaIdx = url.indexOf(',');
      if (commaIdx !== -1) {
        const b64 = url.slice(commaIdx + 1);
        total += Math.floor((b64.length * 3) / 4);
      }
      continue;
    }
    if (mediaStore !== undefined) {
      const filename = mediaStore.resolveFilenameFromUrl(url);
      if (filename !== null) {
        const statSize = await mediaStore.statFileBytes(filename);
        if (statSize !== null) {
          total += statSize;
        }
      }
    }
  }
  return total;
}

function resolveRouteString(
  account: AccountRecord | null | undefined,
  egressRouter: EgressRouter | undefined,
): string | null {
  if (account === null || account === undefined) {
    return null;
  }
  if (egressRouter !== undefined) {
    return egressRouter.resolveRoute(account).proxyId;
  }
  const trimmed = account.proxyId.trim();
  return trimmed.length > 0 ? trimmed : 'direct';
}

function serializeVideoJobResponse(
  record: VideoJobRecord,
  accountRemoved: boolean,
): Record<string, unknown> {
  return {
    id: record.jobId,
    jobId: record.jobId,
    object: 'video.job',
    model: record.model,
    status: record.status,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    completedAt: record.completedAt,
    account_id: record.accountId,
    output: record.output,
    error: record.error,
    accountRemoved,
  };
}

/**
 * Registers the public OpenAI-compatible `/v1/*` endpoints:
 * - `GET /v1/models`
 * - `POST /v1/chat/completions` (`muse-spark`)
 * - `POST /v1/images/generations` (`muse-image`)
 * - `POST /v1/videos` (`muse-video` async creation)
 * - `GET /v1/videos/:id` (owning-account-only poll & deleted-account contract)
 * - `DELETE /v1/videos/:id` (owning-account-only cancel & deleted-account contract)
 *
 * Authentication (`m2a_` Bearer) and `Idempotency-Key` middleware are applied automatically
 * by {@link StationServer} for all `/v1/*` routes.
 */
export function registerV1Routes(
  registrar: RouteRegistrar,
  deps: V1RoutesDependencies,
): void {
  const redactor = deps.redactor ?? new SecretRedactor();
  const clock = deps.clock ?? (() => new Date());

  registrar.registerRoute({
    method: 'GET',
    pattern: '/v1/models',
    handler: (ctx) => {
      sendJson(ctx.res, 200, {
        object: 'list',
        data: SUPPORTED_V1_MODELS.map((id) => ({
          id,
          object: 'model',
          created: 0,
          owned_by: id === MODEL_NANO_BANANA ? 'gemini-web' : 'muse-station',
        })),
      });
    },
  });

  if (deps.nanoBananaProvider !== undefined) {
    const nanoBananaProvider = deps.nanoBananaProvider;
    registrar.registerRoute({
      method: 'GET',
      pattern: '/v1/nano-banana/status',
      handler: async (ctx) => {
        const status = await nanoBananaProvider.getStatus();
        sendJson(ctx.res, 200, status);
      },
    });
  }

  registrar.registerRoute({
    method: 'POST',
    pattern: '/v1/chat/completions',
    handler: async (ctx) => {
      deps.jobDrainGuard?.assertAcceptingNewJobs();
      const jobHandle = deps.jobDrainGuard?.beginInFlightJob({
        kind: 'chat',
        model: MODEL_MUSE_SPARK,
      });
      try {
        const startDate = clock();
        const body = await readJsonBody(ctx.req, {
          maxBytes: ctx.config.maxBodyBytes,
          allowEmpty: false,
        });
        const request = parseChatCompletionRequest(body);
        const pinAccountId = parsePinAccountId(body);
        jobHandle?.updateModel(request.model ?? MODEL_MUSE_SPARK);
        const reqBytes = resolveRequestBytes(ctx.req, body);
        const caller = resolveCallerLabel(ctx.apiKey?.label, ctx.apiKey?.prefix, ctx.req, redactor);
        const attemptRef: { account: AccountRecord | null } = { account: null };
        try {
          const dispatched = await deps.poolDispatcher.chatCompletion(
            request,
            {
              onAttempt: (account) => {
                attemptRef.account = account;
              },
            },
            pinPickOptions(pinAccountId),
          );
          const serialized = serializeChatCompletionResponse(dispatched.result, dispatched.accountId);
          const resBytes = Buffer.byteLength(JSON.stringify(serialized), 'utf8');
          const account =
            attemptRef.account ?? (await deps.accountPool.getAccountInternal(dispatched.accountId));
          const endDate = clock();
          await deps.telemetryStore
            ?.recordEvent({
              jobId: dispatched.result.id,
              jobType: 'chat',
              model: request.model ?? MODEL_MUSE_SPARK,
              accountId: dispatched.accountId,
              accountLabel: account?.label ?? null,
              caller,
              route: resolveRouteString(account, deps.egressRouter),
              status: 'completed',
              durationMs: Math.max(0, endDate.getTime() - startDate.getTime()),
              bytes: reqBytes + resBytes,
              bytesSource: 'measured',
              createdAt: startDate.toISOString(),
              completedAt: endDate.toISOString(),
            })
            .catch(() => undefined);
          sendJson(ctx.res, 200, serialized);
        } catch (error: unknown) {
          const endDate = clock();
          const failedAccount = attemptRef.account;
          await deps.telemetryStore
            ?.recordEvent({
              jobType: 'chat',
              model: request.model ?? MODEL_MUSE_SPARK,
              accountId: failedAccount !== null ? failedAccount.id : null,
              accountLabel: failedAccount !== null ? failedAccount.label : null,
              caller,
              route: resolveRouteString(failedAccount, deps.egressRouter),
              status: 'failed',
              durationMs: Math.max(0, endDate.getTime() - startDate.getTime()),
              bytes: reqBytes,
              bytesSource: 'measured',
              errorCode: isStationError(error) ? error.errorCode : 'internal_error',
              createdAt: startDate.toISOString(),
              completedAt: endDate.toISOString(),
            })
            .catch(() => undefined);
          throw error;
        }
      } finally {
        jobHandle?.release();
      }
    },
  });

  registrar.registerRoute({
    method: 'POST',
    pattern: '/v1/images/generations',
    handler: async (ctx) => {
      deps.jobDrainGuard?.assertAcceptingNewJobs();
      const jobHandle = deps.jobDrainGuard?.beginInFlightJob({
        kind: 'image',
        model: MODEL_MUSE_IMAGE,
      });
      try {
        const startDate = clock();
        const body = await readJsonBody(ctx.req, {
          maxBytes: ctx.config.maxBodyBytes,
          allowEmpty: false,
        });
        const request = parseImageGenerationRequest(body);
        const pinAccountId = parsePinAccountId(body);
        jobHandle?.updateModel(request.model ?? MODEL_MUSE_IMAGE);
        const reqBytes = resolveRequestBytes(ctx.req, body);
        const caller = resolveCallerLabel(ctx.apiKey?.label, ctx.apiKey?.prefix, ctx.req, redactor);
        if (request.model === MODEL_NANO_BANANA) {
          if (pinAccountId !== undefined) {
            throw validationError(
              'Field "account_id" pinning is not supported for the nano-banana model',
              { param: 'account_id' },
            );
          }
          if (deps.nanoBananaProvider === undefined) {
            throw notFoundError('Nano Banana provider is not configured on this station');
          }
          try {
            const result = await deps.nanoBananaProvider.generateImage(request);
            const serialized = serializeImageGenerationResponse(result, 'nano-banana-8200');
            const resBytes = Buffer.byteLength(JSON.stringify(serialized), 'utf8');
            const mediaBytes = await measureMediaUrlsBytes(
              result.data.map((item) => item.url),
              deps.mediaStore,
            );
            const endDate = clock();
            await deps.telemetryStore
              ?.recordEvent({
                jobType: 'nano-banana',
                model: request.model,
                accountId: 'nano-banana-8200',
                accountLabel: 'Nano Banana (8200)',
                caller,
                route: 'bridge:8200',
                status: 'completed',
                durationMs: Math.max(0, endDate.getTime() - startDate.getTime()),
                bytes: reqBytes + resBytes + mediaBytes,
                bytesSource: 'measured',
                createdAt: startDate.toISOString(),
                completedAt: endDate.toISOString(),
              })
              .catch(() => undefined);
            sendJson(ctx.res, 200, serialized);
          } catch (error: unknown) {
            const endDate = clock();
            await deps.telemetryStore
              ?.recordEvent({
                jobType: 'nano-banana',
                model: request.model,
                accountId: 'nano-banana-8200',
                accountLabel: 'Nano Banana (8200)',
                caller,
                route: 'bridge:8200',
                status: 'failed',
                durationMs: Math.max(0, endDate.getTime() - startDate.getTime()),
                bytes: reqBytes,
                bytesSource: 'measured',
                errorCode: isStationError(error) ? error.errorCode : 'internal_error',
                createdAt: startDate.toISOString(),
                completedAt: endDate.toISOString(),
              })
              .catch(() => undefined);
            throw error;
          }
          return;
        }

        const attemptRef: { account: AccountRecord | null } = { account: null };
        try {
          const dispatched = await deps.poolDispatcher.generateImage(
            request,
            {
              onAttempt: (account) => {
                attemptRef.account = account;
              },
            },
            pinPickOptions(pinAccountId),
          );
          const serialized = serializeImageGenerationResponse(dispatched.result, dispatched.accountId);
          const resBytes = Buffer.byteLength(JSON.stringify(serialized), 'utf8');
          const mediaBytes = await measureMediaUrlsBytes(
            dispatched.result.data.map((item) => item.url),
            deps.mediaStore,
          );
          const account =
            attemptRef.account ?? (await deps.accountPool.getAccountInternal(dispatched.accountId));
          const endDate = clock();
          await deps.telemetryStore
            ?.recordEvent({
              jobType: 'image',
              model: request.model ?? MODEL_MUSE_IMAGE,
              accountId: dispatched.accountId,
              accountLabel: account?.label ?? null,
              caller,
              route: resolveRouteString(account, deps.egressRouter),
              status: 'completed',
              durationMs: Math.max(0, endDate.getTime() - startDate.getTime()),
              bytes: reqBytes + resBytes + mediaBytes,
              bytesSource: 'measured',
              createdAt: startDate.toISOString(),
              completedAt: endDate.toISOString(),
            })
            .catch(() => undefined);
          sendJson(ctx.res, 200, serialized);
        } catch (error: unknown) {
          const endDate = clock();
          const failedAccount = attemptRef.account;
          await deps.telemetryStore
            ?.recordEvent({
              jobType: 'image',
              model: request.model ?? MODEL_MUSE_IMAGE,
              accountId: failedAccount !== null ? failedAccount.id : null,
              accountLabel: failedAccount !== null ? failedAccount.label : null,
              caller,
              route: resolveRouteString(failedAccount, deps.egressRouter),
              status: 'failed',
              durationMs: Math.max(0, endDate.getTime() - startDate.getTime()),
              bytes: reqBytes,
              bytesSource: 'measured',
              errorCode: isStationError(error) ? error.errorCode : 'internal_error',
              createdAt: startDate.toISOString(),
              completedAt: endDate.toISOString(),
            })
            .catch(() => undefined);
          throw error;
        }
      } finally {
        jobHandle?.release();
      }
    },
  });

  registrar.registerRoute({
    method: 'POST',
    pattern: '/v1/videos',
    handler: async (ctx) => {
      deps.jobDrainGuard?.assertAcceptingNewJobs();
      const jobHandle = deps.jobDrainGuard?.beginInFlightJob({
        kind: 'video',
        model: MODEL_MUSE_VIDEO,
      });
      try {
        const startDate = clock();
        const body = await readJsonBody(ctx.req, {
          maxBytes: ctx.config.maxBodyBytes,
          allowEmpty: false,
        });
        const request = parseCreateVideoRequest(body);
        const pinAccountId = parsePinAccountId(body);
        jobHandle?.updateModel(request.model ?? MODEL_MUSE_VIDEO);
        const reqBytes = resolveRequestBytes(ctx.req, body);
        const caller = resolveCallerLabel(ctx.apiKey?.label, ctx.apiKey?.prefix, ctx.req, redactor);
        const attemptRef: { account: AccountRecord | null } = { account: null };
        let dispatched;
        try {
          dispatched = await deps.poolDispatcher.createVideoJob(
            request,
            {
              onAttempt: (account) => {
                attemptRef.account = account;
              },
            },
            pinPickOptions(pinAccountId),
          );
        } catch (error: unknown) {
          const endDate = clock();
          const failedAccount = attemptRef.account;
          await deps.telemetryStore
            ?.recordEvent({
              jobType: 'video',
              model: request.model ?? MODEL_MUSE_VIDEO,
              accountId: failedAccount !== null ? failedAccount.id : null,
              accountLabel: failedAccount !== null ? failedAccount.label : null,
              caller,
              route: resolveRouteString(failedAccount, deps.egressRouter),
              status: 'failed',
              durationMs: Math.max(0, endDate.getTime() - startDate.getTime()),
              bytes: reqBytes,
              bytesSource: 'measured',
              errorCode: isStationError(error) ? error.errorCode : 'internal_error',
              createdAt: startDate.toISOString(),
              completedAt: endDate.toISOString(),
            })
            .catch(() => undefined);
          throw error;
        }
        const owningAccount = await deps.accountPool.getAccountInternal(dispatched.accountId);
        const output = extractVideoOutput(dispatched.result);
        const error = extractVideoError(dispatched.result, redactor, owningAccount?.cookies);
        const route = resolveRouteString(owningAccount, deps.egressRouter);
        const outputBytes =
          output !== null
            ? await measureMediaUrlsBytes(
                output.urls ?? (output.videoUrl !== undefined ? [output.videoUrl] : []),
                deps.mediaStore,
              )
            : 0;
        const record = await deps.jobStore.create({
          upstreamJobId: dispatched.result.id,
          accountId: dispatched.accountId,
          accountLabelSnapshot: owningAccount?.label ?? null,
          caller,
          route,
          bytes: reqBytes + outputBytes,
          model: dispatched.result.model || MODEL_MUSE_VIDEO,
          status: dispatched.result.status,
          output,
          error,
        });
        deps.onJobStateChanged?.();
        sendJson(ctx.res, 201, serializeVideoJobResponse(record, false));
      } finally {
        jobHandle?.release();
      }
    },
  });

  registrar.registerRoute({
    method: 'GET',
    pattern: '/v1/videos/:id',
    handler: async (ctx) => {
      const jobId = ctx.params['id'] ?? '';
      const job = await deps.jobStore.get(jobId);
      if (job === null) {
        throw notFoundError(`Video job "${jobId}" not found`);
      }

      const owningAccount = await deps.accountPool.getAccountInternal(job.accountId);
      if (owningAccount === null) {
        sendJson(ctx.res, 200, serializeVideoJobResponse(job, true));
        return;
      }

      if (isTerminalVideoJobStatus(job.status)) {
        sendJson(ctx.res, 200, serializeVideoJobResponse(job, false));
        return;
      }

      try {
        if (typeof deps.upstreamClient.resumeVideoJob === 'function') {
          deps.upstreamClient.resumeVideoJob(owningAccount, {
            id: job.upstreamJobId,
            model: job.model,
            status: job.status,
            createdAt: job.createdAt,
            updatedAt: job.updatedAt,
          });
        }
        const upstreamJob = await deps.upstreamClient.getVideoJob(owningAccount, job.upstreamJobId);
        const output = extractVideoOutput(upstreamJob);
        const error = extractVideoError(upstreamJob, redactor, owningAccount.cookies);
        const resolvedOutput = output ?? job.output;
        const mediaBytes =
          resolvedOutput !== null
            ? await measureMediaUrlsBytes(
                resolvedOutput.urls ??
                  (resolvedOutput.videoUrl !== undefined ? [resolvedOutput.videoUrl] : []),
                deps.mediaStore,
              )
            : 0;
        const nextBytes =
          mediaBytes > 0 ? Math.max(job.bytes ?? 0, mediaBytes) : job.bytes;
        const updated =
          (await deps.jobStore.update(job.jobId, {
            status: upstreamJob.status,
            output: resolvedOutput,
            error,
            ...(nextBytes !== undefined ? { bytes: nextBytes } : {}),
          })) ?? job;
        deps.onJobStateChanged?.();
        sendJson(ctx.res, 200, serializeVideoJobResponse(updated, false));
      } catch (error: unknown) {
        if (isStationError(error)) {
          if (TERMINAL_JOB_ERROR_CODES.has(error.errorCode)) {
            const safeMessage = scrubMessageWithCookies(
              error.message,
              redactor,
              owningAccount.cookies,
            );
            const failed =
              (await deps.jobStore.update(job.jobId, {
                status: 'failed',
                error: {
                  code: error.errorCode,
                  message: safeMessage,
                },
              })) ?? job;
            deps.onJobStateChanged?.();
            sendJson(ctx.res, 200, serializeVideoJobResponse(failed, false));
            return;
          }

          if (error.errorCode === 'session_expired') {
            const safeError = scrubMessageWithCookies(
              error.message,
              redactor,
              owningAccount.cookies,
            );
            await deps.accountPool.patchKeepAlive(owningAccount.id, {
              lastPingAt: clock().toISOString(),
              lastStatus: 'session_expired',
              lastError: safeError,
            });
            throw error;
          }
        }

        const safeMessage = scrubMessageWithCookies(
          error instanceof Error ? error.message : String(error),
          redactor,
          owningAccount.cookies,
        );
        deps.logger?.warn('Transient upstream video job refresh failed; returning last known stored state', {
          jobId: job.jobId,
          upstreamJobId: job.upstreamJobId,
          accountId: owningAccount.id,
          message: safeMessage,
        });
        const latestStored = (await deps.jobStore.get(job.jobId)) ?? job;
        sendJson(ctx.res, 200, serializeVideoJobResponse(latestStored, false));
      }
    },
  });

  registrar.registerRoute({
    method: 'DELETE',
    pattern: '/v1/videos/:id',
    handler: async (ctx) => {
      const jobId = ctx.params['id'] ?? '';
      const job = await deps.jobStore.get(jobId);
      if (job === null) {
        throw notFoundError(`Video job "${jobId}" not found`);
      }

      const owningAccount = await deps.accountPool.getAccountInternal(job.accountId);
      if (owningAccount === null) {
        throw notFoundError(`Video job "${jobId}" owning account no longer exists`);
      }

      if (job.status === 'cancelled') {
        sendJson(ctx.res, 200, serializeVideoJobResponse(job, false));
        return;
      }

      await deps.upstreamClient.cancelVideoJob(owningAccount, job.upstreamJobId);
      const updated =
        (await deps.jobStore.update(job.jobId, {
          status: 'cancelled',
        })) ?? job;
      deps.onJobStateChanged?.();
      sendJson(ctx.res, 200, serializeVideoJobResponse(updated, false));
    },
  });

  if (deps.mediaStore !== undefined) {
    const mediaStore = deps.mediaStore;
    registrar.registerRoute({
      method: 'GET',
      pattern: '/v1/media/:filename',
      handler: async (ctx) => {
        const filename = ctx.params['filename'] ?? '';
        const loaded = await mediaStore.read(filename);
        if (loaded === null) {
          throw notFoundError(`Media file "${filename}" not found`);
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
}
