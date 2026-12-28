// What the view and the extension say to each other. Everything is plain JSON.
import type { Repo } from './model';
import type { Operation, Seen } from './operations';

/** Something that happened in the repository, whoever did it. */
export interface Happening {
    /** Unique for as long as the editor runs. */
    readonly id: number;
    readonly time: number;
    /** What happened, in a few words: `committed “Add totals row”`. */
    readonly title: string;
    /** The folder it happened in or the remote it came from. Empty when git doesn't say. */
    readonly where: string;
    /** It came from outside the graph: a terminal, an agent, another program, or a remote. */
    readonly outside: boolean;
    /** It came from a remote. */
    readonly fetched?: boolean;
    readonly branch?: string;
    /** Commits that weren't there before. */
    readonly commits: readonly string[];
    /** For a step of the graph: the git commands that do the same. */
    readonly commands?: readonly string[];
    /** For a step of the graph: why it can't be undone. */
    readonly stuck?: string;
}

/** What a fetch brought, by branch. */
export interface Fetched {
    readonly changed: readonly string[];
    readonly added: readonly string[];
    readonly deleted: readonly string[];
}

export interface State {
    readonly repo: Repo;
    /** The color of each branch, by number. */
    readonly colors: Readonly<Record<string, number>>;
    /** Latest first. */
    readonly history: readonly Happening[];
    /** Steps that were undone and can be done again, latest first. */
    readonly undone: readonly Happening[];
}

/** A line about a branch, for the list of all of them. */
export interface Listed {
    readonly name: string;
    readonly author: string;
    readonly time: number;
    readonly own: boolean;
    /** It exists on this machine. */
    readonly local: boolean;
    readonly merged: boolean;
    /** Not on any remote, or with commits that aren't. */
    readonly loose: boolean;
    readonly gone: boolean;
    /** The folder it is open in. */
    readonly folder?: string;
}

/** What a step led to. */
export interface Done {
    /** Why nothing was done. */
    readonly error?: string;
    readonly title?: string;
    readonly canUndo?: boolean;
    /** Something the person should know, now that it is done. */
    readonly note?: string;
    /** A stash left on this branch earlier, to offer back. */
    readonly left?: string;
    /** The folder where it stopped, because files clash. */
    readonly stoppedIn?: string;
}

/** What the extension can say about a step before it is done. */
export interface Foreseen {
    readonly error?: string;
    readonly clashes: readonly string[];
}

/** A commit of the main repository that moves a submodule to another commit. */
export interface Move {
    readonly path: string;
    /** Its files are on this machine. */
    readonly ready: boolean;
    /** The commit's message if it is known here, else its id. Missing when it came or went. */
    readonly from?: string;
    readonly to?: string;
    readonly toId?: string;
    /** Nobody else can get the new commit yet. */
    readonly unpushed?: boolean;
}

export interface Details {
    readonly added: number;
    readonly removed: number;
    readonly files: number;
    /** What follows the first line of the message. */
    readonly body: string;
}

/** One file both sides changed, and who has settled it. */
export interface Clash {
    readonly path: string;
    readonly ours: string;
    readonly theirs: string;
    /** Someone has to read the lines. Otherwise picking a side is enough. */
    readonly code: boolean;
    /** No conflict marks are left in the file, so it can be used as it is. */
    readonly edited?: boolean;
    readonly settled?: Side;
}

/** Which version of a file to keep: one of the two, or what someone made of them. */
export type Side = 'ours' | 'theirs' | 'edited';

export interface Conflict {
    /** The folder it waits in. */
    readonly folder: string;
    readonly files: readonly Clash[];
    /** Files that only one side changed, which git settled by itself. */
    readonly automatic: number;
    /** Names for the two sides. */
    readonly ours: string;
    readonly theirs: string;
}

/** A choice about what the graph shows. */
export type Choice =
    | { readonly kind: 'show' | 'hide'; readonly branch: string }
    /** Nothing but this branch, and the one you're on. */
    | { readonly kind: 'focus'; readonly branch: string }
    /** Back to what the graph shows by itself. */
    | { readonly kind: 'suggested' }
    /** Open up the newest commits of a folded stretch. */
    | { readonly kind: 'unfold'; readonly commit: string }
    /** Go further back on the main branch. */
    | { readonly kind: 'older' }
    /** How many lanes fit on the screen. */
    | { readonly kind: 'room'; readonly lanes: number };

/** Questions the view asks, and their answers. */
export interface Requests {
    readonly do: {
        readonly ask: { readonly op: Operation; /** What the graph showed when it was chosen. */ readonly saw: Seen };
        readonly answer: Done;
    };
    readonly foresee: { readonly ask: { readonly op: Operation }; readonly answer: Foreseen };
    readonly undo: { readonly ask: { /** Take back everything down to this one. */ readonly to?: number }; readonly answer: Done };
    readonly redo: { readonly ask: object; readonly answer: Done };
    readonly fetch: { readonly ask: object; readonly answer: Done };
    readonly branches: { readonly ask: object; readonly answer: readonly Listed[] };
    readonly details: { readonly ask: { readonly commit: string }; readonly answer: Details };
    readonly moves: { readonly ask: { readonly commit: string }; readonly answer: readonly Move[] };
    readonly conflict: { readonly ask: { readonly folder: string }; readonly answer: Conflict | undefined };
    readonly settle: {
        readonly ask: { readonly folder: string; readonly file: string; /** Missing to open it up again. */ readonly side?: Side };
        readonly answer: Done;
    };
    readonly finish: { readonly ask: { readonly folder: string }; readonly answer: Done };
    readonly abort: { readonly ask: { readonly folder: string }; readonly answer: Done };
}

export type RequestName = keyof Requests;

/** Things in the editor that the view can open. */
export type Target =
    | { readonly kind: 'commit'; readonly commit: string }
    | { readonly kind: 'commits'; readonly from: string; readonly to: string }
    /** A folder's graph in a tab, or the folder itself in a window of the editor. */
    | { readonly kind: 'worktree' | 'window'; readonly folder: string }
    | { readonly kind: 'submodule'; readonly path: string; readonly commit?: string }
    | { readonly kind: 'outer' }
    | { readonly kind: 'change'; readonly folder: string; readonly file: string }
    | { readonly kind: 'stashed'; readonly stash: string; readonly file?: string }
    | { readonly kind: 'merge'; readonly folder: string; readonly file: string }
    | { readonly kind: 'sourceControl' };

export type ToHost =
    | { readonly type: 'ready' }
    | { readonly type: 'choose'; readonly choice: Choice }
    | { readonly type: 'open'; readonly target: Target }
    | { readonly type: 'copy'; readonly text: string }
    | { readonly type: 'focus'; readonly focused: boolean }
    | {
          [K in RequestName]: { readonly type: 'ask'; readonly id: number; readonly name: K; readonly ask: Requests[K]['ask'] };
      }[RequestName];

export type ToView =
    | {
          readonly type: 'state';
          readonly state: State;
          /** What happened outside since the last one. */ readonly news: readonly Happening[];
          readonly fetched?: Fetched;
      }
    | { readonly type: 'answer'; readonly id: number; readonly answer?: unknown; readonly failed?: string }
    /** Something the editor's own buttons asked for. */
    | { readonly type: 'command'; readonly command: ViewCommand }
    | { readonly type: 'visible' };

export type ViewCommand =
    | { readonly kind: 'undo' | 'redo' | 'history' | 'branches' | 'cleanUp' | 'submodules' }
    | { readonly kind: 'do'; readonly op: Operation }
    | { readonly kind: 'select'; readonly commit: string }
    | { readonly kind: 'showBranch'; readonly branch: string }
    | { readonly kind: 'showStash'; readonly stash: string };
