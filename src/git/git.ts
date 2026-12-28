import { spawn } from 'node:child_process';
import { basename } from 'node:path';

/** Settings that would mix something else into what git prints. */
const PLAIN = ['-c', 'log.showSignature=false'];
/** How often a command is tried while another program holds git's lock. */
const LOCK_ATTEMPTS = 6;

export class GitError extends Error {
    constructor(
        readonly args: readonly string[],
        readonly folder: string,
        readonly code: number | null,
        readonly stderr: string,
        readonly stdout: string,
    ) {
        super(overwritten(stderr, folder) ?? (explain(stderr) || explain(stdout) || `git ${args[0]} failed`));
    }
}

/** The part of git's message a person needs, without its prefixes and hints. */
function explain(output: string): string {
    const lines = output
        .split('\n')
        .map(l => l.trim())
        .filter(l => l && !/^(hint|warning):/.test(l));
    const taken = lines.map(l => /^(.+) already exists, no checkout$/.exec(l)?.[1]).find(Boolean);
    if (taken) { return `There is a ${basename(taken)} in the way`; }
    const line = lines.find(l => /^(fatal|error):/.test(l)) ?? lines[0] ?? '';
    return line.replace(/^(fatal|error): /, '');
}

/** Git's several ways to say that it won't write over uncommitted changes, in one sentence that says what to do. */
function overwritten(stderr: string, folder: string): string | undefined {
    const listed = /(?:would be overwritten|would lose untracked files)[^\n]*:\n((?:[\t ]+[^\n]+\n?)+)/
        .exec(stderr)?.[1]
        .split('\n')
        .map(f => f.trim())
        .filter(Boolean);
    const single = [
        ...stderr.matchAll(/Entry '(.+)' (?:not uptodate|would be overwritten)|untracked working tree file '(.+)' would be/gi),
    ].map(m => m[1] ?? m[2]);
    const files = listed ?? single;
    if (!files.length) { return undefined; }
    const some = files.length > 1 ? `${basename(files[0])} and ${files.length - 1} more` : basename(files[0]);
    return `${some} in ${basename(folder)} ${files.length > 1 ? 'have' : 'has'} changes that this would overwrite. Commit or set them aside first`;
}

export interface RunOptions {
    readonly cwd?: string;
    readonly env?: Record<string, string>;
    readonly input?: string;
    /** Exit codes that aren't failures. */
    readonly ok?: readonly number[];
    /** The arguments name files as they are, not patterns: `[id].ts` is one file. Hooks would inherit this, so it is said where needed. */
    readonly literal?: boolean;
    /** Leave it out of the log: it changes nothing anyone can see. */
    readonly quiet?: boolean;
}

export interface Result {
    readonly code: number;
    readonly stdout: string;
    readonly stderr: string;
    /** What `stdout` was before it became text. */
    readonly bytes: Buffer;
}

/** Runs git in one repository. Every command that changes something is passed to `log`. */
export class Git {
    constructor(
        readonly root: string,
        private readonly path = 'git',
        private readonly log: (line: string) => void = () => {},
    ) {}

    /** The same repository, from another of its folders. */
    at(folder: string): Git {
        return new Git(folder, this.path, this.log);
    }

    /** A command that only reads. It never waits for, or takes, git's locks. */
    async read(args: readonly string[], options: RunOptions = {}): Promise<string> {
        return (await this.start(args, { ...options, env: { GIT_OPTIONAL_LOCKS: '0', ...options.env } })).stdout;
    }

    /** Like {@link read}, for a single value. Empty when git has none. */
    async value(args: readonly string[]): Promise<string> {
        const { stdout, code } = await this.start(args, { ok: [0, 1, 128], env: { GIT_OPTIONAL_LOCKS: '0' } });
        return code === 0 ? stdout.trim() : '';
    }

    /** The first line of a commit's message. */
    subject(commit: string): Promise<string> {
        return this.value(['log', '-1', '--format=%s', commit]);
    }

    /** Like {@link read}, for a file that may not be text. */
    async bytes(args: readonly string[]): Promise<Buffer> {
        return (await this.start(args, { env: { GIT_OPTIONAL_LOCKS: '0' } })).bytes;
    }

    /** A command that changes the repository. Another program may hold git's lock for a moment, so that is tried again. */
    async write(args: readonly string[], options: RunOptions = {}): Promise<Result> {
        if (!options.quiet) { this.log(`${options.cwd ?? this.root}$ git ${args.map(quote).join(' ')}`); }
        for (let attempt = 1; ; attempt++) {
            try {
                return await this.start(args, options);
            } catch (error) {
                const locked = error instanceof GitError && /\.lock': File exists|cannot lock ref .* File exists/.test(error.stderr);
                if (!locked || attempt === LOCK_ATTEMPTS) {
                    if (!options.quiet) { this.log(error instanceof GitError ? error.stderr.trim() : String(error)); }
                    throw error;
                }
                await new Promise(resolve => setTimeout(resolve, 60 * attempt));
            }
        }
    }

    private start(args: readonly string[], options: RunOptions): Promise<Result> {
        return new Promise((resolve, reject) => {
            const child = spawn(this.path, ['--no-pager', ...PLAIN, ...args], {
                cwd: options.cwd ?? this.root,
                env: {
                    ...process.env,
                    LC_ALL: 'C',
                    LANGUAGE: '',
                    GIT_TERMINAL_PROMPT: '0',
                    GIT_EDITOR: 'true',
                    ...(options.literal && { GIT_LITERAL_PATHSPECS: '1' }),
                    ...options.env,
                },
                windowsHide: true,
            });
            const out: Buffer[] = [];
            const err: Buffer[] = [];
            child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
            child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
            child.on('error', reject);
            child.on('close', code => {
                const bytes = Buffer.concat(out);
                const stdout = bytes.toString('utf8');
                const stderr = Buffer.concat(err).toString('utf8');
                if (code !== null && (options.ok ?? [0]).includes(code)) {
                    resolve({ code, stdout, stderr, bytes });
                } else {
                    reject(new GitError(args, options.cwd ?? this.root, code, stderr, stdout));
                }
            });
            child.stdin.on('error', () => { /* git closed its input early; its exit code tells why */ });
            child.stdin.end(options.input ?? '');
        });
    }
}

/** Splits a line such as `100644 1a2b3c 0<tab>name` where the name begins. A name may have tabs of its own. */
export function parseEntry(line: string): [info: string, name: string] {
    const tab = line.indexOf('\t');
    return [line.slice(0, tab), line.slice(tab + 1)];
}

/** Splits git's lists of names. */
export function splitNames(listing: string): string[] {
    return listing.split('\0').filter(Boolean);
}

/** An argument as it would be typed in a terminal. */
export function quote(arg: string): string {
    return /^[\w@%+=:,./~^{}-]+$/.test(arg) ? arg : `"${arg.replace(/(["\\$`])/g, '\\$1')}"`;
}
