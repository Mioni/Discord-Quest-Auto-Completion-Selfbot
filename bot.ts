import { GatewayDispatchEvents } from 'discord-api-types/v10';
import { ClientQuest } from './src/client';
import type { Quest } from './src/quest';

function formatError(err: any): string {
	if (err?.rawError) {
		try {
			return `${err.message ?? 'Request failed'}: ${JSON.stringify(err.rawError)}`;
		} catch {
			/* fall through */
		}
	}
	if (err instanceof Error) return err.stack ?? err.message;
	return typeof err === 'string' ? err : JSON.stringify(err);
}

if (!process.env.TOKEN) {
	console.error(
		'TOKEN is missing. Put your Discord user token in .env (TOKEN=...) or in the TOKEN environment variable.',
	);
	process.exit(1);
}

const client = new ClientQuest(process.env.TOKEN);

client.once(GatewayDispatchEvents.Ready, async ({ data }) => {
	let exitCode = 0;
	try {
		client.currentUserId = data.user.id;
		if (process.env.GITHUB_ACTIONS === 'true') {
			console.log('Logged in!');
		} else {
			console.log(`Logged in as @${data.user.username}`);
		}

		await client.fetchQuests(false);
		const manager = client.questManager!;
		const questsValid = manager.filterQuestsValidToDo();
		console.log(`Found ${questsValid.length} valid quests to do.`);

		const failures: { quest: Quest; error: unknown }[] = [];
		let nextIndex = 0;
		const concurrency = Math.min(8, questsValid.length);
		const worker = async () => {
			while (true) {
				const index = nextIndex++;
				if (index >= questsValid.length) return;
				const quest = questsValid[index];
				try {
					await manager.doingQuest(quest);
				} catch (err) {
					failures.push({ quest, error: err });
				}
			}
		};
		await Promise.all(
			Array.from({ length: concurrency }, () => worker()),
		);
		for (const { quest, error } of failures) {
			exitCode = 1;
			console.error(
				`Quest "${quest.config.messages.quest_name}" failed: ${formatError(error)}`,
			);
		}

		// ! Redeem rewards for completed quests
		// Todo: Cache quests
		/*
		await client.fetchQuests(false);
		const questsToRedeem = client.questManager!.filterQuestsValidToRedeem();
		console.log(`Found ${questsToRedeem.length} quests to redeem rewards for.`);
		for (const quest of questsToRedeem) {
			await client.questManager!.redeemQuest(quest);
		}
		*/

		// Re-fetch to confirm what Discord actually credited.
		try {
			await client.fetchQuests(false);
			const fresh = client.questManager!;
			const pending = fresh.filterQuestsValidToDo();
			console.log(
				`Summary: ${fresh.getCompleted().length} completed, ${pending.length} still pending.`,
			);
			for (const quest of pending) {
				const config: any = quest.getTaskConfig();
				const parts = Object.keys(config?.tasks ?? {}).map((key) => {
					const target = config.tasks[key]?.target;
					return `${key} ${Math.floor(quest.getProgress(key))}/${target}s`;
				});
				console.log(
					` - "${quest.config.messages.quest_name}"${parts.length ? `: ${parts.join(', ')}` : ''}`,
				);
			}
		} catch (err) {
			console.warn(
				'Could not re-fetch quests for the summary:',
				formatError(err),
			);
		}
	} catch (err: any) {
		exitCode = 1;
		const message = formatError(err);
		console.error('Fatal error while processing quests:', message);
		await client.sendWebhookMessage(
			`Quest bot error: ${String(err?.message ?? err).slice(0, 500)}`,
		);
	} finally {
		console.log('All quests processed. Disconnecting...');
		try {
			await client.destroy();
		} catch {
			/* ignore */
		}
		// Give stdout a moment to flush before forcing the process to end.
		await new Promise((resolve) => setTimeout(resolve, 500));
		process.exit(exitCode);
	}
});

process.on('unhandledRejection', (reason) => {
	console.error('[Error] Unhandled Rejection:', formatError(reason));
});

process.on('uncaughtException', (error) => {
	console.error('Uncaught Exception:', formatError(error));
});

client.connect().catch((err) => {
	console.error('Failed to connect:', formatError(err));
	process.exit(1);
});
