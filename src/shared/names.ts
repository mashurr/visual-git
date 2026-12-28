import { count, type Repo, type Worktree } from './model';

// How things are called that have no name of their own, or one that says nothing.

/** What git calls the commit that joins two branches. */
export function mergeSubject(repo: Pick<Repo, 'branches'>, from: string, into: string): string {
    const kind = repo.branches[from]?.local ? 'branch' : 'remote-tracking branch';
    return `Merge ${kind} '${from}'${['main', 'master'].includes(into) ? '' : ` into ${into}`}`;
}

/** What a stash is called: its own words, else the file that changed most and how many more. */
export function stashTitle(repo: Pick<Repo, 'stashes'>, id: string): string {
    const stash = repo.stashes.find(s => s.id === id);
    if (!stash) { return 'stash'; }
    // Nobody finds anything back under "wip"
    const said = /^(wip|tmp|temp|stash|save|asdf?|x+|\.+)?$/i.test(stash.message.trim()) ? '' : stash.message.trim();
    return said || filesTitle(stash.files);
}

/** `styles.css +2`. */
export function filesTitle(files: readonly string[]): string {
    const [first = 'nothing'] = files;
    return `${first.split('/').pop()}${files.length > 1 ? ` +${files.length - 1}` : ''}`;
}

/** `styles.css and 2 other files are also changed in web-dark`. */
export function clashText(files: readonly string[], folder: Worktree): string {
    const more = files.length > 1 ? ` and ${count(files.length - 1, 'other file')} are` : ' is';
    return `${files[0].split('/').pop()}${more} also changed in ${folder.current ? 'your folder' : folder.name}`;
}
