import type { Lane, Repo } from '../src/shared/model';

/**
 * The order of the lanes after something changed. Lanes that are there already keep their places for now, so that nothing
 * moves away under a pointer. New ones go where they belong, and the branch you're on goes to the top.
 */
export function keepOrder(repo: Repo, before: Repo | undefined): readonly Lane[] {
    if (!before) { return repo.lanes; }
    const current = repo.head.branch ?? '',
        old = before.lanes.map(l => l.name);
    const rank = ({ name }: Lane) => (name === current ? -1 : old.indexOf(name));
    const stay = repo.lanes.filter(l => l.name === current || old.includes(l.name)).sort((a, b) => rank(a) - rank(b));
    return repo.lanes
        .filter(l => !stay.includes(l))
        .reduce((lanes, lane) => {
            const next = repo.lanes.slice(repo.lanes.indexOf(lane) + 1).find(l => lanes.includes(l));
            return lanes.toSpliced(next && next.name !== current ? lanes.indexOf(next) : lanes.length, 0, lane);
        }, stay);
}
