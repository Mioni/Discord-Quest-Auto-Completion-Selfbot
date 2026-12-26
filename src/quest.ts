import type {
	Quest as QuestShape,
} from './interface';

export class Quest {
	private readonly data: QuestShape;

	private constructor(data: QuestShape) {
		this.data = data;
	}

	static create(data: QuestShape): Quest {
		return new Quest(data);
	}

	get id() {
		return this.data.id;
	}

	get config() {
		return this.data.config;
	}

	get userStatus(){
		return this.data.user_status;
	}

	get targetedContent() {
		return this.data.targeted_content;
	}

	get preview(): boolean {
		return this.data.preview;
	}

	get raw() {
		return this.data;
	}

	isExpired(reference: Date = new Date()): boolean {
		return reference.getTime() > new Date(this.data.config.expires_at).getTime();
	}

	isCompleted(): boolean {
		return Boolean(this.userStatus?.completed_at);
	}

    isEnrolledQuest(): boolean {
        return Boolean(this.userStatus?.enrolled_at);
    }

	hasClaimedRewards(): boolean {
		return Boolean(this.userStatus?.claimed_at);
	}

    updateUserStatus(userStatus: QuestShape["user_status"] | null | undefined) {
        if (userStatus && typeof userStatus === 'object') {
            this.data.user_status = userStatus;
        }
    }

    /**
     * Returns the task configuration, preferring the current v2 shape.
     */
    getTaskConfig() {
        const cfg = this.data.config as any;
        const v2 = cfg?.task_config_v2 ?? cfg?.taskConfigV2;
        if (v2?.tasks && Object.keys(v2.tasks).length > 0) return v2;
        const legacy = cfg?.task_config ?? cfg?.taskConfig;
        if (legacy?.tasks && Object.keys(legacy.tasks).length > 0) return legacy;
        return v2 ?? legacy ?? null;
    }

    getProgress(taskName: string): number {
        const raw = this.userStatus?.progress?.[taskName]?.value;
        const value = typeof raw === 'number' ? raw : Number(raw);
        return Number.isFinite(value) ? value : 0;
    }

    isTaskComplete(taskName: string, target: number): boolean {
        return this.isCompleted() || this.getProgress(taskName) >= target;
    }
}
