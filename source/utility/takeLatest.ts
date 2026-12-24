import { CancellablePromise, flow, FlowCancellationError } from 'mobx';

/**
 * Run only the latest invocation of a generator, cancelling the previous MobX flow.
 */
export function takeLatest<T, A extends any[], R>(
    generator: (this: T, ...args: A) => Generator<any, R, any>
) {
    const run = flow(generator);
    let revision = 0;
    let pending: CancellablePromise<R> | undefined;

    return function (this: T, ...args: A): CancellablePromise<R> {
        const current = ++revision;
        const previous = pending;

        pending = undefined;
        previous?.cancel();

        if (current !== revision)
            return flow(function* (): Generator<never, R, never> {
                throw new FlowCancellationError();
            })();

        const result = run.apply(this, args);

        if (current !== revision) result.cancel();
        else {
            pending = result;
            result.then(
                () => {
                    if (pending === result) pending = undefined;
                },
                () => {
                    if (pending === result) pending = undefined;
                }
            );
        }
        return result;
    };
}
