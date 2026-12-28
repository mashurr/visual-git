import type { RequestName, Requests, ToHost, ToView } from '../src/shared/protocol';

declare function acquireVsCodeApi(): { postMessage(message: ToHost): void; setState(state: unknown): void };

type Answered = { resolve(answer: unknown): void; reject(error: Error): void };

/** The extension on the other side. */
export class Host {
    private readonly api = acquireVsCodeApi();
    private readonly waiting = new Map<number, Answered>();
    private asked = 0;

    constructor(receive: (message: Exclude<ToView, { type: 'answer' }>) => void) {
        // The editor hands this back after a restart, to open the same graph again
        this.api.setState(JSON.parse(document.body.dataset.state!));
        addEventListener('message', ({ data }: MessageEvent<ToView>) => {
            if (data.type !== 'answer') {
                receive(data);
                return;
            }
            const asked = this.waiting.get(data.id);
            this.waiting.delete(data.id);
            if (data.failed === undefined) {
                asked?.resolve(data.answer);
            } else {
                asked?.reject(new Error(data.failed));
            }
        });
    }

    send(message: ToHost): void {
        this.api.postMessage(message);
    }

    ask<K extends RequestName>(name: K, ask: Requests[K]['ask']): Promise<Requests[K]['answer']> {
        const id = ++this.asked;
        return new Promise((resolve, reject) => {
            this.waiting.set(id, { resolve: answer => resolve(answer as Requests[K]['answer']), reject });
            this.send({ type: 'ask', id, name, ask } as ToHost);
        });
    }
}
