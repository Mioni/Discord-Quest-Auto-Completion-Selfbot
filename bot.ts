import { GatewayDispatchEvents } from 'discord-api-types/v10';
import { fetch } from 'undici';
import { ClientQuest } from './src/client';
import { Constants } from './src/constants';
import { Utils } from './src/utils';

async function runRestDiagnostics(token: string) {
	const results: Record<string, string> = {};
	const probe = async (name: string, headers: any) => {
		try {
			const res = await fetch('https://discord.com/api/v10/users/@me', {
				headers,
			});
			results[name] = String(res.status);
		} catch (err: any) {
			results[name] = `ERR ${err?.message ?? err}`;
		}
	};
	const currentHeaders = () =>
		Object.fromEntries(
			Utils.makeHeaders({ Authorization: `Bot ${token}` } as any).entries() as any,
		);
	await probe('current', currentHeaders());
	await probe('raw-no-super', {
		Authorization: token,
		'User-Agent': Constants.USER_AGENT,
	});
	await probe('browser-ua-no-super', {
		Authorization: token,
		'User-Agent':
			'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36',
	});
	await probe('bot-prefix', {
		Authorization: `Bot ${token}`,
		'User-Agent': Constants.USER_AGENT,
	});
	const originalBuild = Constants.Properties.client_build_number;
	for (const build of [698700, 700817]) {
		Constants.Properties.client_build_number = build;
		await probe(`current-build-${build}`, currentHeaders());
	}
	Constants.Properties.client_build_number = originalBuild;
	console.log('REST DIAG:', JSON.stringify(results));
}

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
		console.log('DIAG isBot:', Boolean((data.user as any).bot));

		await client.fetchQuests(false);
		const manager = client.questManager!;
		const questsValid = manager.filterQuestsValidToDo();
		console.log(`Found ${questsValid.length} valid quests to do.`);

		const results = await Promise.allSettled(
			questsValid.map((quest) => manager.doingQuest(quest)),
		);
		results.forEach((result, index) => {
			if (result.status === 'rejected') {
				exitCode = 1;
				const quest = questsValid[index];
				console.error(
					`Quest "${quest.config.messages.quest_name}" failed: ${formatError(result.reason)}`,
				);
			}
		});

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
		process.exit(exitCode);
	}
});

process.on('unhandledRejection', (reason) => {
	console.error('[Error] Unhandled Rejection:', formatError(reason));
});

process.on('uncaughtException', (error) => {
	console.error('Uncaught Exception:', formatError(error));
});

runRestDiagnostics(process.env.TOKEN!)
	.catch((err) => console.error('REST DIAG failed:', err))
	.finally(() => {
		client.connect().catch((err) => {
			console.error('Failed to connect:', formatError(err));
			process.exit(1);
		});
	});
