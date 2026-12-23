import fs from "node:fs";
import path from "node:path";
import type { Logger } from "@bluecadet/launchpad-utils/logger";
import { okAsync, ResultAsync } from "neverthrow";
import { type AckLease, readAckLeases } from "./acks.js";
import * as ManifestUtils from "./manifest.js";
import * as FileUtils from "./utils/file-utils.js";

/** Directory under `downloadPath` holding one dir per minted version. */
const VERSIONS_DIRNAME = "versions";

export const REMOVE_MAX_RETRIES = 3;
export const REMOVE_RETRY_DELAY_MS = 100;

/**
 * Temp-manifest files older than this are treated as crash debris and reaped by the sweep. A
 * conservative hour is far longer than any legitimate write-then-rename window, so a temp file
 * this old can only be the residue of a crash between `writeManifest`'s temp write and rename.
 */
const STALE_TEMP_MANIFEST_AGE_MS = 60 * 60 * 1000;

export type SweepResult = {
	/** Manifest's current version when a valid manifest was available during the sweep. */
	activeVersion?: {
		versionId: string;
		promotedAt: Date;
	};
	retainedVersionIds: string[];
	deletedVersionIds: string[];
	pendingDeleteVersionIds: string[];
	acks: AckLease[];
};

export function getVersionsDirPath(downloadPath: string): string {
	return path.join(downloadPath, VERSIONS_DIRNAME);
}

function listVersionDirs(
	versionsDir: string,
	logger: Pick<Logger, "warn">,
): ResultAsync<string[], never> {
	return ResultAsync.fromPromise(
		fs.promises.readdir(versionsDir, { withFileTypes: true }),
		(error) => error,
	)
		.map((entries) =>
			entries
				.filter((entry) => entry.isDirectory())
				.map((entry) => entry.name)
				.sort(),
		)
		.orElse((error) => {
			if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
				logger.warn(`Skipping version cleanup: failed to list ${versionsDir}: ${String(error)}`);
			}
			return okAsync<string[]>([]);
		});
}

/**
 * Best-effort reap of stale temp-manifest scratch files left in `downloadPath` by a crash
 * between `writeManifest`'s temp write and rename. `writeManifest` cleans up its own temp on a
 * handled failure, so anything still here older than `STALE_TEMP_MANIFEST_AGE_MS` is crash
 * debris. Never fails the sweep: an unreadable entry or a failed delete is logged and skipped.
 */
function reapStaleTempManifests(
	downloadPath: string,
	logger: Pick<Logger, "warn">,
	now: Date,
): ResultAsync<void, never> {
	return FileUtils.listDir(downloadPath)
		.orElse(() => okAsync<string[]>([]))
		.andThen((entries) => {
			const tempManifests = entries.filter((entry) =>
				entry.startsWith(ManifestUtils.MANIFEST_TEMP_PREFIX),
			);

			return ResultAsync.combine(
				tempManifests.map((entry) => {
					const filePath = path.join(downloadPath, entry);
					return ResultAsync.fromPromise(fs.promises.stat(filePath), (error) => error)
						.andThen((stats) => {
							if (now.getTime() - stats.mtime.getTime() < STALE_TEMP_MANIFEST_AGE_MS) {
								return okAsync(undefined);
							}
							return FileUtils.remove(filePath).orElse((error) => {
								logger.warn(`Failed to reap stale temp manifest ${filePath}: ${error.message}`);
								return okAsync(undefined);
							});
						})
						.orElse(() => okAsync(undefined));
				}),
			).map(() => undefined);
		});
}

function readActiveVersion(
	downloadPath: string,
	versionIds: string[],
	logger: Pick<Logger, "warn">,
): ResultAsync<SweepResult["activeVersion"], never> {
	if (versionIds.length === 0) return okAsync(undefined);

	return ResultAsync.fromSafePromise(ManifestUtils.readManifest(downloadPath)).map((result) => {
		if (result.status !== "ok") {
			const reason = result.status === "missing" ? "file not found" : result.error.message;
			logger.warn(
				`Skipping version cleanup at ${downloadPath}: cannot read manifest.json (${reason}).`,
			);
			return undefined;
		}

		const { versionId, versionPath, generatedAt } = result.manifest;
		if (versionPath !== `${VERSIONS_DIRNAME}/${versionId}` || !versionIds.includes(versionId)) {
			logger.warn(
				`Skipping version cleanup at ${downloadPath}: manifest.json does not identify an existing version directory for ${versionId}.`,
			);
			return undefined;
		}

		return { versionId, promotedAt: new Date(generatedAt) };
	});
}

function applyRetention(
	versionsDir: string,
	sortedIds: string[],
	activeVersion: SweepResult["activeVersion"],
	keepVersions: number,
	acks: AckLease[],
	logger: Pick<Logger, "warn">,
): ResultAsync<SweepResult, never> {
	if (!activeVersion) {
		return okAsync({
			retainedVersionIds: sortedIds,
			deletedVersionIds: [],
			pendingDeleteVersionIds: [],
			acks,
		});
	}

	const retentionSet = new Set(keepVersions > 0 ? sortedIds.slice(-keepVersions) : []);
	retentionSet.add(activeVersion.versionId);
	for (const ack of acks) {
		if (ack.fresh) retentionSet.add(ack.versionId);
	}

	const retainedVersionIds = sortedIds.filter((versionId) => retentionSet.has(versionId));
	const candidateVersionIds = sortedIds.filter((versionId) => !retentionSet.has(versionId));

	return ResultAsync.combine(
		candidateVersionIds.map((versionId) =>
			FileUtils.remove(path.join(versionsDir, versionId), {
				maxRetries: REMOVE_MAX_RETRIES,
				retryDelay: REMOVE_RETRY_DELAY_MS,
			})
				.map(() => ({ versionId, deleted: true as const }))
				.orElse((error) => {
					logger.warn(
						`Failed to remove version directory ${versionId} during retention sweep, will retry next sweep: ${error.message}`,
					);
					return okAsync({ versionId, deleted: false as const });
				}),
		),
	).map((outcomes) => ({
		activeVersion,
		retainedVersionIds,
		deletedVersionIds: outcomes
			.filter((outcome) => outcome.deleted)
			.map((outcome) => outcome.versionId),
		pendingDeleteVersionIds: outcomes
			.filter((outcome) => !outcome.deleted)
			.map((outcome) => outcome.versionId),
		acks,
	}));
}

/** Recompute retention on each sweep so failed deletes and orphans are retried without a journal. */
export function sweepVersions(
	downloadPath: string,
	retention: { keepVersions: number; ackTimeout: number },
	logger: Pick<Logger, "warn">,
	now: Date = new Date(),
): ResultAsync<SweepResult, never> {
	const versionsDir = getVersionsDirPath(downloadPath);
	return reapStaleTempManifests(downloadPath, logger, now)
		.andThen(() => listVersionDirs(versionsDir, logger))
		.andThen((versionIds) =>
			readActiveVersion(downloadPath, versionIds, logger).andThen((activeVersion) =>
				// Sample leases last. A renewal after this read cannot cancel a pending deletion.
				readAckLeases(downloadPath, retention.ackTimeout, logger, now).andThen((acks) =>
					applyRetention(
						versionsDir,
						versionIds,
						activeVersion,
						retention.keepVersions,
						acks,
						logger,
					),
				),
			),
		);
}
