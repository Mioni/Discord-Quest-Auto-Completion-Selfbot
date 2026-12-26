import { APIApplication } from 'discord-api-types/v10';
import { solveCaptcha } from './captcha';
import { ClientQuest } from './client';
import type {
	AllQuestsResponse,
	CaptchaDataFromRequest,
} from './interface';
import { Quest } from './quest';
import { Utils } from './utils';
import { buildConnector, Client } from 'undici';

type ResolvedTask = {
	taskKey: string;
	taskType: string;
	target: number;
	applicationId: string | null;
};

/**
 * Which task to drive when a quest offers more than one.
 * Mirrors the current Discord client / Orion / Questify priority:
 * exact activity/achievement first, then video, then desktop play.
 */
const TASK_PRIORITY: { match: (key: string) => boolean; prefer?: string[] }[] =
	[
		{ match: (key) => key === 'ACHIEVEMENT_IN_ACTIVITY' },
		{ match: (key) => key === 'PLAY_ACTIVITY' },
		{ match: (key) => key.includes('VIDEO'), prefer: ['WATCH_VIDEO'] },
		{
			match: (key) =>
				key === 'PLAY_ON_DESKTOP' || key === 'PLAY_ON_DESKTOP_V2',
			prefer: ['PLAY_ON_DESKTOP', 'PLAY_ON_DESKTOP_V2'],
		},
		{ match: (key) => key.startsWith('PLAY'), prefer: ['PLAY_ON_DESKTOP'] },
	];

/** Console-only tasks cannot be completed from a desktop session. */
const CONSOLE_ONLY_TASKS = new Set(['PLAY_ON_XBOX', 'PLAY_ON_PLAYSTATION']);

export class QuestManager implements Iterable<Quest> {
	private readonly quests = new Map<string, Quest>();
	public readonly client: ClientQuest;
	constructor(client: ClientQuest, quests: Quest[] = []) {
		this.client = client;
		quests.forEach((quest) => this.quests.set(quest.id, quest));
	}

	static async fromResponse(
		client: ClientQuest,
		response: AllQuestsResponse,
		fetchExcludedQuests = false,
	): Promise<QuestManager> {
		const now = Date.now();
		const blockedUntil = response.quest_enrollment_blocked_until;
		if (blockedUntil && new Date(blockedUntil).getTime() > now) {
			throw new Error(
				`Quest enrollment is blocked until ${blockedUntil}. This is a Discord-side block; wait until it expires.`,
			);
		}
		const suspendedUntil = response.quest_access_suspended_until;
		if (suspendedUntil && new Date(suspendedUntil).getTime() > now) {
			throw new Error(
				`Quest access is suspended on this account until ${suspendedUntil}. This is Discord-side enforcement; no script change can bypass it.`,
			);
		}
		const questManager = new QuestManager(
			client,
			(response.quests ?? []).map((quest) => Quest.create(quest)),
		);
		if (fetchExcludedQuests) {
			for (const quest of response.excluded_quests ?? []) {
				if (quest.id) {
					await questManager.addExcludedQuest(quest.id);
				}
			}
		}
		return Promise.resolve(questManager);
	}

	protected addExcludedQuest(questId: string) {
		// fetch quest details and add to quests
		return this.client.rest
			.get(`/quests/${questId}`)
			.then((response) => {
				const quest = Quest.create({
					id: questId,
					config: response as any,
					user_status: null,
					targeted_content: 0,
					preview: false,
				});
				console.log(
					`Added excluded quest "${quest.config.messages.quest_name}" to the quest manager.`,
				);
				this.quests.set(quest.id, quest);
			})
			.catch((err) => {
				console.error(
					`Failed to fetch excluded quest "${questId}".`,
					err.message,
				);
			});
	}

	[Symbol.iterator](): IterableIterator<Quest> {
		return this.quests.values();
	}

	get size(): number {
		return this.quests.size;
	}

	list(): Quest[] {
		return Array.from(this.quests.values());
	}

	get(id: string): Quest | undefined {
		return this.quests.get(id);
	}

	upsert(quest: Quest): void {
		this.quests.set(quest.id, quest);
	}

	remove(id: string): boolean {
		return this.quests.delete(id);
	}

	clear(): void {
		this.quests.clear();
	}

	getExpired(date: Date = new Date()): Quest[] {
		return this.list().filter((quest) => quest.isExpired(date));
	}

	getCompleted(): Quest[] {
		return this.list().filter((quest) => quest.isCompleted());
	}

	getClaimable(): Quest[] {
		return this.list().filter(
			(quest) => quest.isCompleted() && !quest.hasClaimedRewards(),
		);
	}

	hasQuest(id: string): boolean {
		return this.quests.has(id);
	}

	filterQuestsValidToDo() {
		return this.list().filter(
			(quest) => !quest.isCompleted() && !quest.isExpired(),
		);
	}

	filterQuestsValidToRedeem() {
		return this.list().filter(
			(quest) => quest.isCompleted() && !quest.hasClaimedRewards(),
		);
	}

	getApplicationData(ids: string[]) {
		const query = new URLSearchParams();
		ids.forEach((id) => query.append('application_ids', id));
		return this.client.rest.get(`/applications/public`, {
			query,
		}) as Promise<
			{
				// Partial<ApplicationData>
				id: string;
				name: string;
				icon: string;
				description: string;
				executables: {
					os: string;
					name: string;
					is_launcher: boolean;
				}[];
			}[]
		>;
	}

	/**
	 * Picks the task Discord should credit on this client and resolves its
	 * application id. Since July 2026 Discord stores the id per task at
	 * `task_config_v2.tasks.<KEY>.applications[0].id`; `config.application.id`
	 * is only a legacy fallback.
	 */
	resolveTask(quest: Quest): ResolvedTask | null {
		const taskConfig: any = quest.getTaskConfig();
		const tasks: Record<string, any> = taskConfig?.tasks ?? {};
		const keys = Object.keys(tasks).filter((key) => tasks[key] != null);

		for (const rule of TASK_PRIORITY) {
			let key: string | undefined;
			if (rule.prefer) {
				key = keys.find(
					(k) =>
						rule.prefer!.includes(k) && !CONSOLE_ONLY_TASKS.has(k),
				);
			}
			key ??= keys.find(
				(k) => rule.match(k) && !CONSOLE_ONLY_TASKS.has(k),
			);
			if (!key) continue;

			const task = tasks[key];
			const taskType = String(task.type ?? key);
			const target = Number(task.target ?? 0);
			const applicationId =
				task.applications?.[0]?.id ??
				quest.config.application?.id ??
				(quest.config as any).applicationId ??
				null;

			return {
				taskKey: key,
				taskType,
				target,
				applicationId: applicationId ? String(applicationId) : null,
			};
		}

		return null;
	}

	private enrollTail: Promise<unknown> = Promise.resolve();
	private lastEnrollAt = 0;

	/**
	 * Enroll in a quest.
	 * @param quest quest to enroll in
	 * @param isAndroid boolean
	 * @warning This API is heavily rate-limited. Requests are serialized and
	 * spaced out: firing 20+ enroll calls in parallel makes Discord start
	 * rejecting them with 401/429.
	 */
	acceptQuest(quest: Quest, isAndroid = false): Promise<Quest | undefined> {
		const run = this.enrollTail.then(async () => {
			const wait = Math.max(0, 2500 - (Date.now() - this.lastEnrollAt));
			if (wait > 0) await this.timeout(wait);
			try {
				const r = await this.client.rest.post(
					`/quests/${quest.id}/enroll`,
					{
						body: {
							location: isAndroid ? 12 : 11, // QUEST_HOME_MOBILE : QUEST_HOME_DESKTOP
							metadata_sealed: null,
							traffic_metadata_sealed:
								quest.raw.traffic_metadata_sealed ?? null,
						},
						headers: {
							AndroidRequest: isAndroid ? 'true' : 'false',
						},
					},
				);
				const q = this.get(quest.id);
				q?.updateUserStatus(this.extractStatus(r));
				return q;
			} finally {
				this.lastEnrollAt = Date.now();
			}
		});
		this.enrollTail = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	private async timeout(ms: number) {
		return new Promise((resolve) => setTimeout(resolve, ms));
	}

	/**
	 * Heartbeat and video-progress return the quest user status object
	 * directly, but newer responses can wrap it. Accept both shapes.
	 */
	private extractStatus(res: any): any | null {
		if (!res || typeof res !== 'object') return null;
		const candidate =
			res.user_status ??
			res.userStatus ??
			res.enrolled_quest_user_status ??
			res.enrolledQuestUserStatus ??
			res;
		return candidate && typeof candidate === 'object' ? candidate : null;
	}

	private async refreshQuestStatus(quest: Quest): Promise<Quest> {
		const response = (await this.client.rest.get(
			'/quests/@me',
		)) as AllQuestsResponse;
		const latest = (response.quests ?? []).find((q) => q.id === quest.id);
		if (latest?.user_status) {
			quest.updateUserStatus(latest.user_status);
		}
		return quest;
	}

	async redeemQuest(
		quest: Quest,
		retry = 0,
		captchaHeaders?: Record<string, string>,
	): Promise<void> {
		if (retry === 3) {
			console.error(
				`Failed to redeem quest "${quest.config.messages.quest_name}" after ${retry} attempts.`,
			);
			return;
		}
		if (!quest.isCompleted()) {
			console.error(`Cannot redeem rewards for an incomplete quest.`);
			return;
		}
		if (quest.hasClaimedRewards()) {
			console.error(`Rewards for this quest have already been claimed.`);
			return;
		}
		try {
			const agent = new Client('https://discord.com', {
				connect: buildConnector({
					ciphers: [
						'TLS_AES_128_GCM_SHA256',
						'TLS_AES_256_GCM_SHA384',
						'TLS_CHACHA20_POLY1305_SHA256',
						'ECDHE-ECDSA-AES128-GCM-SHA256',
						'ECDHE-RSA-AES128-GCM-SHA256',
						'ECDHE-ECDSA-AES256-GCM-SHA384',
						'ECDHE-RSA-AES256-GCM-SHA384',
						'ECDHE-ECDSA-CHACHA20-POLY1305',
						'ECDHE-RSA-CHACHA20-POLY1305',
						'ECDHE-RSA-AES128-SHA',
						'ECDHE-RSA-AES256-SHA',
						'AES128-GCM-SHA256',
						'AES256-GCM-SHA384',
						'AES128-SHA',
						'AES256-SHA',
					].join(':'),
				}),
			});
			const res = (await this.client.rest.post(
				`/quests/${quest.id}/claim-reward`,
				{
					body: {
						platform:
							quest.raw.config.rewards_config?.platforms?.[0] ??
							0,
						location: 11, // QUEST_HOME_DESKTOP
						metadata_sealed: null,
						traffic_metadata_sealed:
							quest.raw.traffic_metadata_sealed ?? null,
					},
					headers: captchaHeaders,
					dispatcher: agent,
				},
			)) as any;
			console.log(
				`Claimed rewards for quest "${quest.config.messages.quest_name}"!`,
			);
			quest.updateUserStatus(this.extractStatus(res));
		} catch (err: any) {
			const rawError = err.rawError as CaptchaDataFromRequest;
			if (rawError?.['captcha_key'] && rawError?.['captcha_sitekey']) {
				console.warn(
					`Captcha required to redeem rewards for quest "${quest.config.messages.quest_name}".`,
					rawError,
				);
				const solvedCaptchaKey = await solveCaptcha(rawError);
				console.log(
					`Captcha Key solved: ${solvedCaptchaKey.slice(0, 30)}<0,30>. Retrying reward redemption...`,
				);
				return this.redeemQuest(quest, retry + 1, {
					'x-captcha-key': solvedCaptchaKey,
					'x-captcha-rqtoken': rawError['captcha_rqtoken'],
					'x-captcha-session-id': rawError['captcha_session_id'],
				});
			} else {
				console.error(
					`Failed to redeem rewards for quest "${quest.config.messages.quest_name}".`,
					err.message,
				);
			}
		}
	}

	async doingQuest(quest: Quest) {
		const questName = quest.config.messages.quest_name;
		const resolved = this.resolveTask(quest);
		const taskConfig: any = quest.getTaskConfig();
		const availableKeys = Object.keys(taskConfig?.tasks ?? {}).filter(
			(k) => taskConfig.tasks[k] != null,
		);

		if (!resolved) {
			console.log(
				`Skipping quest "${questName}": unsupported task type (${
					availableKeys.join(', ') || 'none'
				}). Use the Discord desktop app for this one.`,
			);
			return;
		}

		const { taskKey, taskType, target: secondsNeeded, applicationId } =
			resolved;

		if (!Number.isFinite(secondsNeeded) || secondsNeeded <= 0) {
			console.log(
				`Skipping quest "${questName}": invalid task target (${secondsNeeded}).`,
			);
			return;
		}

		const isAndroid =
			(taskType === 'WATCH_VIDEO_ON_MOBILE' ||
				taskKey === 'WATCH_VIDEO_ON_MOBILE') &&
			!Boolean(taskConfig?.tasks?.WATCH_VIDEO);

		if (!quest.isEnrolledQuest()) {
			console.log(
				`Enrolling in quest "${questName}" (${isAndroid ? 'Android' : 'Desktop'} version)...`,
			);
			try {
				await this.acceptQuest(quest, isAndroid);
			} catch (err: any) {
				console.error(
					`Failed to enroll in quest "${questName}".`,
					err?.rawError
						? JSON.stringify(err.rawError)
						: (err?.message ?? err),
				);
				return;
			}
		} else {
			console.log(`Already enrolled in quest "${questName}".`);
		}

		const applicationName =
			quest.config.application?.name ?? applicationId ?? questName;
		const secondsDone = quest.getProgress(taskKey);

		switch (taskType) {
			case 'WATCH_VIDEO':
			case 'WATCH_VIDEO_ON_MOBILE': {
				await this.doingWatchVideoQuest(
					quest,
					questName,
					taskKey,
					secondsNeeded,
					secondsDone,
					isAndroid,
				);
				break;
			}
			case 'PLAY_ON_DESKTOP':
			case 'PLAY_ON_DESKTOP_V2': {
				await this.doingPlayOnPlatformQuest(
					quest,
					questName,
					taskKey,
					secondsNeeded,
					applicationId,
				);
				break;
			}
			case 'PLAY_ACTIVITY': {
				await this.doingPlayActivityQuest(
					quest,
					questName,
					taskKey,
					secondsNeeded,
					applicationId,
					applicationName,
				);
				break;
			}
			case 'ACHIEVEMENT_IN_ACTIVITY': {
				await this.doingAchievementInActivityQuest(
					quest,
					questName,
					taskKey,
					secondsNeeded,
					applicationId,
					applicationName,
				);
				break;
			}
			case 'STREAM_ON_DESKTOP': {
				console.log(
					'Skipping stream quest',
					questName,
					'- streaming cannot be completed from a headless session.',
				);
				break;
			}
			default: {
				console.log(
					`Skipping quest "${questName}": unsupported task type "${taskType}".`,
				);
			}
		}
	}

	async doingWatchVideoQuest(
		quest: Quest,
		questName: string,
		taskKey: string,
		secondsNeeded: number,
		secondsDone: number,
		isAndroid = false,
	) {
		const maxFuture = 10,
			speed = 7,
			interval = 7;
		const enrolledRaw = quest.userStatus?.enrolled_at
			? new Date(quest.userStatus.enrolled_at).getTime()
			: Date.now();
		const enrolledAt = Number.isFinite(enrolledRaw)
			? enrolledRaw
			: Date.now();
		let completed = false;
		let lastProgress: number | null = null;

		const report = async (timestamp: number) => {
			const res: any = await this.client.rest.post(
				`/quests/${quest.id}/video-progress`,
				{
					body: { timestamp },
					headers: {
						AndroidRequest: isAndroid ? 'true' : 'false',
					},
				},
			);
			const status = this.extractStatus(res);
			if (status) quest.updateUserStatus(status);
			lastProgress =
				typeof res?.progress?.[taskKey]?.value === 'number'
					? res.progress[taskKey].value
					: null;
			return res;
		};

		console.log(`Spoofing video for ${questName}.`);

		while (true) {
			const maxAllowed =
				Math.floor((Date.now() - enrolledAt) / 1000) + maxFuture;
			const diff = maxAllowed - secondsDone;
			const timestamp = secondsDone + speed;
			if (diff >= speed) {
				const res = await report(
					Math.min(secondsNeeded, timestamp + Math.random()),
				);
				completed = res?.completed_at != null;
				secondsDone = Math.min(secondsNeeded, timestamp);
			}

			if (timestamp >= secondsNeeded) {
				break;
			}
			await this.timeout(interval * 1000);
		}

		if (!completed) {
			const res = await report(secondsNeeded);
			completed = res?.completed_at != null || quest.isCompleted();
		}

		if (completed || quest.isCompleted()) {
			console.log(`Quest "${questName}" completed!`);
			this.client.emitQuestCompleted(quest.id);
		} else {
			console.warn(
				`Quest "${questName}": video progress sent (target ${secondsNeeded}s) but Discord has not marked it completed yet.`,
			);
		}
	}

	async doingPlayOnPlatformQuest(
		quest: Quest,
		questName: string,
		taskKey: string,
		secondsNeeded: number,
		applicationId: string | null,
	) {
		if (!applicationId) {
			console.error(
				`Quest "${questName}" has no application id in task_config_v2.tasks.${taskKey}.applications[0].id (nor a legacy config.application.id). Skipping.`,
			);
			return;
		}

		const interval = 20;
		let lastProgress = quest.getProgress(taskKey);
		let noProgressBeats = 0;
		let firstBeat = true;

		while (!quest.isTaskComplete(taskKey, secondsNeeded)) {
			const res = await this.client.rest.post(
				`/quests/${quest.id}/heartbeat`,
				{
					body: {
						application_id: applicationId,
						terminal: false,
					},
				},
			);
			const status = this.extractStatus(res);
			if (status) quest.updateUserStatus(status);

			const progress = quest.getProgress(taskKey);
			const remaining = Math.max(0, secondsNeeded - progress);
			console.log(
				`Spoofed your game to ${quest.config.application?.name ?? applicationId}. Wait for ${Math.ceil(
					remaining / 60,
				)} more minute(s). (${Math.floor(progress)}/${secondsNeeded}s)`,
			);

			if (progress > lastProgress) {
				lastProgress = progress;
				noProgressBeats = 0;
			} else if (firstBeat || noProgressBeats < 2) {
				// The first heartbeat can legitimately credit 0 seconds; give it a couple of beats.
				noProgressBeats++;
			} else if (++noProgressBeats >= 6) {
				throw new Error(
					`Discord is not crediting progress for "${questName}" (task ${taskKey}, application_id ${applicationId}). The heartbeat is being accepted but progress stays at ${progress}/${secondsNeeded}s.`,
				);
			}
			firstBeat = false;

			if (quest.isTaskComplete(taskKey, secondsNeeded)) break;
			await this.timeout(interval * 1000);
		}

		const finalRes = await this.client.rest.post(
			`/quests/${quest.id}/heartbeat`,
			{
				body: {
					application_id: applicationId,
					terminal: true,
				},
			},
		);
		const finalStatus = this.extractStatus(finalRes);
		if (finalStatus) quest.updateUserStatus(finalStatus);

		if (quest.isCompleted()) {
			console.log(`Quest "${questName}" completed!`);
			this.client.emitQuestCompleted(quest.id);
		} else {
			console.warn(
				`Quest "${questName}": reached target progress but Discord has not set completed_at yet.`,
			);
		}
	}

	async doingPlayActivityQuest(
		quest: Quest,
		questName: string,
		taskKey: string,
		secondsNeeded: number,
		applicationId: string | null,
		applicationName: string,
	) {
		if (!applicationId) {
			console.error(
				`Quest "${questName}" has no application id in task_config_v2.tasks.${taskKey}.applications[0].id (nor a legacy config.application.id). Skipping.`,
			);
			return;
		}

		const interval = 20;
		const userId = this.client.currentUserId ?? '1';
		// call:<channelId>:<ownerId>; a DM-like key with the real owner id is accepted.
		const streamKey = `call:${userId}:${userId}`;
		const bodyBase = {
			stream_key: streamKey,
			application_id: applicationId,
		};
		let stalledBeats = 0;
		let lastProgress = quest.getProgress(taskKey);

		while (!quest.isTaskComplete(taskKey, secondsNeeded)) {
			const res = await this.client.rest.post(
				`/quests/${quest.id}/heartbeat`,
				{
					body: { ...bodyBase, terminal: false },
				},
			);
			const status = this.extractStatus(res);
			if (status) quest.updateUserStatus(status);

			const rawProgress = (res as any)?.progress?.[taskKey]?.value;
			const progress = quest.getProgress(taskKey);
			const credited =
				typeof rawProgress === 'number' && rawProgress > lastProgress
					? rawProgress
					: progress > lastProgress
						? progress
						: null;

			if (credited !== null) {
				lastProgress = progress;
				stalledBeats = 0;
			} else if (++stalledBeats >= 5) {
				throw new Error(
					`Discord credited no progress for activity quest "${questName}" after ${stalledBeats} heartbeats.`,
				);
			}

			console.log(
				`Spoofed your activity to ${applicationName}. Wait for ${Math.ceil(
					Math.max(0, secondsNeeded - progress) / 60,
				)} more minute(s). (${Math.floor(progress)}/${secondsNeeded}s)`,
			);

			if (quest.isTaskComplete(taskKey, secondsNeeded)) break;
			await this.timeout(interval * 1000);
		}

		const finalRes = await this.client.rest.post(
			`/quests/${quest.id}/heartbeat`,
			{
				body: { ...bodyBase, terminal: true },
			},
		);
		const finalStatus = this.extractStatus(finalRes);
		if (finalStatus) quest.updateUserStatus(finalStatus);

		if (quest.isCompleted()) {
			console.log(`Quest "${questName}" completed!`);
			this.client.emitQuestCompleted(quest.id);
		} else {
			console.warn(
				`Quest "${questName}": reached target progress but Discord has not set completed_at yet.`,
			);
		}
	}

	async doingAchievementInActivityQuest(
		quest: Quest,
		questName: string,
		taskKey: string,
		questTarget: number,
		applicationId: string | null,
		applicationName: string,
	) {
		if (!applicationId) {
			console.error(
				`Quest "${questName}" has no application id in task_config_v2.tasks.${taskKey}.applications[0].id (nor a legacy config.application.id). Skipping.`,
			);
			return;
		}

		// Remember whether the user already had a grant for this app: we only
		// revoke the grant this script creates itself.
		let existingGrant = false;
		try {
			const tokens = (await this.client.rest.get(
				'/oauth2/tokens',
			)) as any[];
			existingGrant = Array.isArray(tokens)
				? tokens.some((t) => t.application?.id === applicationId)
				: false;
		} catch (err: any) {
			console.warn(
				`Could not list existing OAuth grants for ${applicationName}: ${err?.message ?? err}`,
			);
		}

		const query = new URLSearchParams({
			response_type: 'code',
			client_id: applicationId,
			scope: 'identify applications.entitlements',
			state: '',
		});
		const res2 = (await this.client.rest.post(`/oauth2/authorize`, {
			query,
			body: {
				permissions: '0',
				authorize: true,
				integration_type: 1,
				location_context: {
					guild_id: '10000',
					channel_id: '10000',
					channel_type: 10000,
				},
			},
		})) as Record<string, any>;
		console.log(`Authorized application ${applicationName}`);
		const location = res2?.location;
		let authCode: string | null = null;
		if (location) {
			authCode = new URL(location).searchParams.get('code');
		}
		if (!authCode) {
			console.error(
				`No auth code received for application ${applicationName}. Cannot complete the quest.`,
			);
			return;
		}

		const {
			token,
			error: authError,
			activityReferrer,
		} = await Utils.authorizeDiscordSays(
			applicationId,
			quest.id,
			authCode,
			this.client,
		);
		if (authError || !token) {
			console.error(
				`Failed to authorize with Discord Says for application ${applicationName}. Cannot complete the quest.`,
				authError,
			);
			return;
		}
		const { success, error: progressError } =
			await Utils.progressDiscordSays(
				applicationId,
				quest.id,
				token,
				questTarget,
				activityReferrer,
			);
		if (progressError || !success) {
			console.error(
				`Failed to progress quest with Discord Says for application ${applicationName}. Cannot complete the quest.`,
				progressError,
			);
			return;
		}

		if (!existingGrant) {
			try {
				const res3 = (await this.client.rest.get(
					'/oauth2/tokens',
				)) as {
					id: string;
					scopes: string[];
					application: APIApplication;
					disclosures: number[];
				}[];
				const tokenInfo = res3.find(
					(t) => t.application.id === applicationId,
				);
				if (tokenInfo) {
					await this.client.rest.delete(
						`/oauth2/tokens/${tokenInfo.id}`,
					);
					console.log(`Deauthorized application ${applicationName}`);
				}
			} catch (err: any) {
				console.error(
					`Failed to deauthorize token for application ${applicationName}.`,
					(err as Error).message,
				);
			}
		}

		// Discord Says updates the quest server-side; read the fresh status.
		try {
			await this.refreshQuestStatus(quest);
		} catch (err: any) {
			console.warn(
				`Could not refresh quest status for "${questName}": ${err?.message ?? err}`,
			);
		}

		if (quest.isCompleted()) {
			console.log(`Quest "${questName}" completed!`);
			this.client.emitQuestCompleted(quest.id);
		} else {
			console.warn(
				`Quest "${questName}": Discord Says accepted progress (${questTarget}) but completed_at is not set yet.`,
			);
		}
	}
}
