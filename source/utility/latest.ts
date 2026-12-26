import { CancellablePromise, flow, FlowCancellationError, isFlowCancellationError } from 'mobx';

export const ignoreFlowCancellation = (promise: Promise<unknown>) =>
    promise.catch(error => {
        if (!isFlowCancellationError(error)) throw error;
    });

export function* waitFor<T>(promise: Promise<T>): Generator<Promise<T>, Awaited<T>, Awaited<T>> {
    return yield promise;
}

/**
 * Run only the latest invocation of a generator, cancelling the previous MobX flow.
 */
export type LatestFunction<T, A extends any[], R> = ((
    this: T,
    ...args: A
) => CancellablePromise<R>) & {
    cancel(): void;
};

class Task<R> {
    private iterator!: Pick<Generator<any, R, any>, 'next' | 'throw' | 'return'>;
    private executing = false;
    private finished = false;
    private settled = false;
    private delivered = false;
    private cancelFlow?: () => void;
    cancelled = false;

    constructor(private onSettled: () => void) {}

    private flush = () => {
        if (
            this.cancelled &&
            !this.executing &&
            !this.settled &&
            !this.delivered &&
            this.cancelFlow
        ) {
            this.delivered = true;
            this.cancelFlow();
        }
    };

    cancel = () => {
        if (this.settled || this.cancelled) return;
        this.cancelled = true;
        this.flush();
    };

    private settle = () => {
        this.settled = true;
        this.onSettled();
    };

    private step(method: 'next' | 'throw' | 'return', value: any): IteratorResult<any, R> {
        this.executing = true;
        try {
            const result = this.iterator[method](value);
            this.finished = !!result.done;

            if (this.cancelled && !this.delivered && this.finished) {
                Promise.resolve(result.value).then(undefined, () => {});
                throw new FlowCancellationError();
            }
            return result;
        } catch (error) {
            this.finished = true;
            throw error;
        } finally {
            this.executing = false;
            // Let MobX register the yielded promise before cancelling it.
            if (this.cancelled && !this.finished && !this.delivered)
                Promise.resolve().then(this.flush);
        }
    }

    private next(value: any) {
        return this.step('next', value);
    }

    private throw(error: any) {
        return this.step('throw', error);
    }

    private return(value: R) {
        return this.step('return', value);
    }

    private *execute<T, A extends any[]>(
        generator: (this: T, ...args: A) => Generator<any, R, any>,
        context: T,
        args: A
    ): Generator<any, R, any> {
        const iterator = generator.apply(context, args);

        this.iterator = {
            next: iterator.next.bind(iterator),
            throw: iterator.throw.bind(iterator),
            return: iterator.return.bind(iterator)
        };
        Object.assign(iterator, {
            next: this.next.bind(this),
            throw: this.throw.bind(this),
            return: this.return.bind(this)
        });
        const value = yield* iterator;
        const returned: unknown = value;

        // A returned thenable must remain cancellable until it settles.
        if (
            returned !== null &&
            (typeof returned === 'object' || typeof returned === 'function') &&
            'then' in returned &&
            typeof returned.then === 'function'
        )
            return yield returned;

        return value;
    }

    start<T, A extends any[]>(
        generator: (this: T, ...args: A) => Generator<any, R, any>,
        context: T,
        args: A
    ) {
        const result = flow(this.execute.bind(this))(generator, context, args);

        this.cancelFlow = result.cancel.bind(result);
        result.cancel = this.cancel;
        this.flush();
        result.then(this.settle, this.settle);
        return result;
    }

    reject() {
        const result = flow(function* (): Generator<never, R, never> {
            throw new FlowCancellationError();
        })();

        result.then(this.settle, this.settle);
        return result;
    }
}

function createLatest<T, A extends any[], R>(
    generator: (this: T, ...args: A) => Generator<any, R, any>,
    tasks?: Set<{ cancel(): void }>
): LatestFunction<T, A, R> {
    let revision = 0;
    let pending: Task<R> | undefined;

    const invoke = function (this: T, ...args: A): CancellablePromise<R> {
        const task = new Task<R>(() => {
            if (pending === task) pending = undefined;
            tasks?.delete(task);
        });
        tasks?.add(task);

        const current = ++revision;
        const previous = pending;

        pending = undefined;
        previous?.cancel();

        if (current !== revision || task.cancelled) return task.reject();

        pending = task;
        return task.start(generator, this, args);
    };

    return Object.assign(invoke, {
        cancel() {
            revision++;
            const previous = pending;
            pending = undefined;
            previous?.cancel();
        }
    });
}

export function latest<T, A extends any[], R>(
    generator: (this: T, ...args: A) => Generator<any, R, any>
): LatestFunction<T, A, R> {
    return createLatest(generator);
}

/**
 * Group independently latest-only functions for explicit cancellation.
 */
export function latestScope() {
    const tasks = new Set<{ cancel(): void }>();

    return {
        wrap<T, A extends any[], R>(
            generator: (this: T, ...args: A) => Generator<any, R, any>
        ): LatestFunction<T, A, R> {
            return createLatest(generator, tasks);
        },
        cancel() {
            const pending = [...tasks];
            tasks.clear();
            for (const task of pending) task.cancel();
        }
    };
}
