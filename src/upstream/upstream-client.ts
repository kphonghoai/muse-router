import type { StationErrorCode } from '../errors/station-error.ts';
import type { AccountRecord } from '../pool/types.ts';
import type { KeepAlivePingResult, SessionPinger } from '../scheduler/session-pinger.ts';

/** Canonical Muse model identifier for chat completions. */
export const MODEL_MUSE_SPARK = 'muse-spark';

/** Canonical Muse model identifier for image generation. */
export const MODEL_MUSE_IMAGE = 'muse-image';

/** Canonical Muse model identifier for asynchronous video generation. */
export const MODEL_MUSE_VIDEO = 'muse-video';

/** Canonical model identifier for Nano Banana (local Gemini web bridge on port 8200). */
export const MODEL_NANO_BANANA = 'nano-banana';

/** Supported chat message roles for `muse-spark`. */
export type UpstreamChatRole = 'system' | 'user' | 'assistant';

/** Single chat message in an OpenAI-compatible chat completion request. */
export interface UpstreamChatMessage {
  readonly role: UpstreamChatRole;
  readonly content: string;
}

/** Request payload accepted by {@link UpstreamClient.chatCompletion}. */
export interface UpstreamChatRequest {
  readonly model?: string;
  readonly messages: readonly UpstreamChatMessage[];
  readonly temperature?: number;
  readonly maxTokens?: number;
}

/** Single completion choice returned by {@link UpstreamClient.chatCompletion}. */
export interface UpstreamChatChoice {
  readonly index: number;
  readonly message: {
    readonly role: 'assistant';
    readonly content: string;
  };
  readonly finishReason: 'stop' | 'length' | 'content_filter';
}

/** Token usage accounting returned by {@link UpstreamClient.chatCompletion}. */
export interface UpstreamChatUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
}

/** OpenAI-compatible response returned by {@link UpstreamClient.chatCompletion}. */
export interface UpstreamChatResponse {
  readonly id: string;
  readonly object: 'chat.completion';
  readonly created: number;
  readonly model: string;
  readonly choices: readonly [UpstreamChatChoice, ...UpstreamChatChoice[]];
  readonly usage: UpstreamChatUsage;
}

/** Request payload accepted by {@link UpstreamClient.generateImage}. */
export interface UpstreamImageRequest {
  readonly model?: string;
  readonly prompt: string;
  readonly size?: string;
  readonly aspectRatio?: string;
  readonly imageUrls?: readonly string[];
  readonly n?: number;
}

/** Single generated image item returned by {@link UpstreamClient.generateImage}. */
export interface UpstreamImageItem {
  readonly url: string;
  readonly revisedPrompt?: string;
}

/** Response payload returned by {@link UpstreamClient.generateImage}. */
export interface UpstreamImageResponse {
  readonly created: number;
  readonly model: string;
  readonly data: readonly UpstreamImageItem[];
}

/** Lifecycle status values for an asynchronous `muse-video` job. */
export type UpstreamVideoJobStatus =
  | 'queued'
  | 'in_progress'
  | 'completed'
  | 'failed'
  | 'cancelled';

/** Request payload accepted by {@link UpstreamClient.createVideoJob}. */
export interface UpstreamVideoRequest {
  readonly model?: string;
  readonly prompt: string;
  readonly aspectRatio?: string;
  readonly durationSeconds?: number;
}

/** Asynchronous video generation job resource returned by `muse-video` endpoints. */
export interface UpstreamVideoJob {
  readonly id: string;
  readonly object: 'video.job';
  readonly model: string;
  readonly status: UpstreamVideoJobStatus;
  readonly prompt: string;
  readonly accountId: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly videoUrl?: string;
  readonly errorCode?: StationErrorCode;
}

/** Named upstream operations exposed by {@link UpstreamClient}. */
export type UpstreamOperationName =
  | 'chatCompletion'
  | 'generateImage'
  | 'createVideoJob'
  | 'getVideoJob'
  | 'cancelVideoJob'
  | 'pingSession';

/** Persisted non-terminal video job metadata passed to {@link UpstreamClient.resumeVideoJob}. */
export interface ResumeVideoJobInput {
  readonly id: string;
  readonly model: string;
  readonly status: UpstreamVideoJobStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly prompt?: string;
}

/**
 * TypeScript boundary representing the upstream integration with `muse.ai`.
 * Track 1 supplies {@link MockUpstreamClient}; live `muse.ai` transport is implemented in a later track.
 */
export interface UpstreamClient {
  chatCompletion(account: AccountRecord, request: UpstreamChatRequest): Promise<UpstreamChatResponse>;
  generateImage(account: AccountRecord, request: UpstreamImageRequest): Promise<UpstreamImageResponse>;
  createVideoJob(account: AccountRecord, request: UpstreamVideoRequest): Promise<UpstreamVideoJob>;
  getVideoJob(account: AccountRecord, jobId: string): Promise<UpstreamVideoJob>;
  cancelVideoJob(account: AccountRecord, jobId: string): Promise<UpstreamVideoJob>;
  pingSession(account: AccountRecord): Promise<KeepAlivePingResult>;
  resumeVideoJob?(account: AccountRecord, job: ResumeVideoJobInput): void;
}

/** Adapts any {@link UpstreamClient} into a {@link SessionPinger} for {@link KeepAliveScheduler}. */
export function createSessionPingerFromUpstream(client: UpstreamClient): SessionPinger {
  return {
    ping: (account: AccountRecord): Promise<KeepAlivePingResult> => client.pingSession(account),
  };
}
