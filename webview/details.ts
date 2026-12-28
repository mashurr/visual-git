import type { Details } from '../src/shared/protocol';
import type { Host } from './host';

/** What only git knows about a commit: how much it changed, and the rest of its message. Asked once per commit. */
export class DetailsCache {
    private readonly known = new Map<string, Details>();

    constructor(private readonly host: Host) {}

    get(commit: string): Details | undefined {
        return this.known.get(commit);
    }

    /** Asks for them if they aren't known yet, and calls back when they are. */
    async of(commit: string, arrived: () => void): Promise<void> {
        const details = this.known.get(commit) ?? (await this.host.ask('details', { commit }).catch(() => undefined));
        if (!details) { return; }
        this.known.set(commit, details);
        arrived();
    }
}
