import type { VideoJobItem } from '../api-client.ts';
import {
  type JobDisplayContext,
  classifyJobStatus,
  escapeSafeJobText,
  formatJobAccount,
  formatJobDuration,
  formatJobTimestamp,
} from '../formatters/job-format.ts';

function renderJobErrorHtml(job: VideoJobItem): string {
  if (job.error === null) {
    return '';
  }
  const safeCode = escapeSafeJobText(job.error.code);
  const safeMessage = escapeSafeJobText(job.error.message);
  return (
    '<div class="job-error" data-section="job-error">' +
    `<span class="badge badge--error mono" data-job-error-code>${safeCode}</span>` +
    `<p class="job-error-message">${safeMessage}</p>` +
    '</div>'
  );
}

function renderJobOutputHtml(job: VideoJobItem): string {
  if (job.output === null) {
    return '';
  }
  const parts: string[] = [];
  if (job.output.videoUrl !== undefined && job.output.videoUrl.trim().length > 0) {
    const safeUrl = escapeSafeJobText(job.output.videoUrl.trim());
    parts.push(
      `<a class="btn btn--sm" href="${safeUrl}" target="_blank" rel="noopener noreferrer" data-job-output-link>Xem video</a>`,
    );
  }
  if (job.output.fileRef !== undefined && job.output.fileRef.trim().length > 0) {
    parts.push(
      '<span class="job-meta-item">' +
        '<span class="job-meta-label">File:</span>' +
        `<span class="mono">${escapeSafeJobText(job.output.fileRef.trim())}</span>` +
        '</span>',
    );
  }
  if (parts.length === 0) {
    return '';
  }
  return `<div class="job-output" data-section="job-output">${parts.join('')}</div>`;
}

/**
 * Renders a single persisted `muse-video` job card with semantic status badge, account label,
 * created/finished timestamps, wall-clock duration, the full stored error (code + upstream
 * message) for failures, and the output media reference for successes — so a dead job is
 * visible to the operator instead of being hidden behind pool-level counters.
 */
export function renderJobEntryHtml(
  job: VideoJobItem,
  context: JobDisplayContext = {},
): string {
  const classified = classifyJobStatus(job);
  const safeJobId = escapeSafeJobText(job.jobId);
  const safeUpstreamJobId = escapeSafeJobText(job.upstreamJobId);
  const safeAccount = escapeSafeJobText(formatJobAccount(job, context));
  const safeModel = escapeSafeJobText(job.model);
  const safeCreated = escapeSafeJobText(formatJobTimestamp(job.createdAt));
  const safeFinished = escapeSafeJobText(formatJobTimestamp(job.completedAt));
  const safeDuration = escapeSafeJobText(formatJobDuration(job));
  const callerMeta =
    job.caller !== undefined && job.caller !== null && job.caller.trim().length > 0
      ? '<span class="job-meta-item">' +
        '<span class="job-meta-label">Người gọi:</span>' +
        `<span class="mono">${escapeSafeJobText(job.caller)}</span>` +
        '</span>'
      : '';
  const routeMeta =
    job.route !== undefined && job.route !== null && job.route.trim().length > 0
      ? '<span class="job-meta-item">' +
        '<span class="job-meta-label">Tuyến:</span>' +
        `<span class="mono">${escapeSafeJobText(job.route)}</span>` +
        '</span>'
      : '';

  return (
    `<article class="${classified.entryVariantClass}" data-job-id="${safeJobId}" data-status="${escapeSafeJobText(job.status)}">` +
    '<header class="job-entry-header">' +
    '<div class="job-entry-badges">' +
    `<span class="badge ${classified.badgeClass}">${escapeSafeJobText(classified.badgeLabel)}</span>` +
    `<span class="badge badge--muted mono">${safeModel}</span>` +
    '</div>' +
    '<div class="job-entry-timing">' +
    `<span class="job-duration tabular-nums">${safeDuration}</span>` +
    `<span class="job-time tabular-nums">${safeCreated}</span>` +
    '</div>' +
    '</header>' +
    '<div class="job-entry-meta">' +
    '<span class="job-meta-item">' +
    '<span class="job-meta-label">Job:</span>' +
    `<span class="mono">${safeJobId}</span>` +
    '</span>' +
    '<span class="job-meta-item">' +
    '<span class="job-meta-label">Upstream:</span>' +
    `<span class="mono">${safeUpstreamJobId}</span>` +
    '</span>' +
    '<span class="job-meta-item">' +
    '<span class="job-meta-label">Tài khoản:</span>' +
    `<span>${safeAccount}</span>` +
    '</span>' +
    callerMeta +
    routeMeta +
    '<span class="job-meta-item">' +
    '<span class="job-meta-label">Hoàn tất:</span>' +
    `<span class="tabular-nums">${safeFinished}</span>` +
    '</span>' +
    '</div>' +
    renderJobErrorHtml(job) +
    renderJobOutputHtml(job) +
    '</article>'
  );
}

/**
 * Renders a list of job cards inside the shared vertical list container.
 */
export function renderJobEntriesHtml(
  jobs: readonly VideoJobItem[],
  context: JobDisplayContext = {},
): string {
  const entriesHtml = jobs.map((job) => renderJobEntryHtml(job, context)).join('');
  return `<div class="job-list">${entriesHtml}</div>`;
}
