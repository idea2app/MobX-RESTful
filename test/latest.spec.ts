import { describe, it } from 'node:test';
import { expect } from 'expect';
import * as jest from 'jest-mock';
import { CancellablePromise, configure, observable } from 'mobx';

import { BaseModel, ignoreFlowCancellation, latest, latestScope, toggle, waitFor } from '../source';

describe('latest', () => {
    it('ignores flow cancellation while preserving results and other errors', async () => {
        const run = latest(function* () {
            yield new Promise(() => {});
        });
        const result = run();
        const handled = ignoreFlowCancellation(result);
        const error = new Error('failed');

        result.cancel();

        await expect(handled).resolves.toBeUndefined();
        await expect(ignoreFlowCancellation(Promise.resolve('done'))).resolves.toBe('done');
        await expect(ignoreFlowCancellation(Promise.reject(error))).rejects.toBe(error);
    });

    it('infers yielded promise values and propagates rejections', async () => {
        const run = latest(function* (request: Promise<string>) {
            const text = yield* waitFor(request);
            const count = yield* waitFor(Promise.resolve(text.length));
            // @ts-expect-error The resolved string is not a number.
            const invalid: number = text;
            void invalid;
            return count;
        });
        const error = new Error('request failed');

        await expect(run(Promise.resolve('hello'))).resolves.toBe(5);
        await expect(run(Promise.reject(error))).rejects.toBe(error);
    });

    it('keeps task and promise cancellation when decorated as a field', async () => {
        class Model extends BaseModel {
            @toggle('downloading')
            load = latest(function* (request: Promise<string>) {
                return yield request;
            });
        }
        const model = new Model();
        const first = model.load(new Promise<string>(() => {}));
        const second = model.load(new Promise<string>(() => {}));

        await expect(first).rejects.toMatchObject({ message: 'FLOW_CANCELLED' });
        expect(model.downloading).toBe(1);
        second.cancel();
        await expect(second).rejects.toMatchObject({ message: 'FLOW_CANCELLED' });
        expect(model.downloading).toBe(0);

        const third = model.load(new Promise<string>(() => {}));
        model.load.cancel();
        await expect(third).rejects.toMatchObject({ message: 'FLOW_CANCELLED' });
        expect(model.downloading).toBe(0);
    });

    it('cancels the previous flow and preserves this, arguments and MobX actions', async () => {
        configure({ enforceActions: 'always' });

        class Model {
            @observable accessor state = '';

            load = latest(function* (this: Model, request: Promise<string>, suffix: string) {
                const data: string = yield request;
                return (this.state = data + suffix);
            });
        }
        try {
            const model = new Model();
            const first = Promise.withResolvers<string>();
            const second = Promise.withResolvers<string>();
            const old = model.load(first.promise, ' old');
            const current = model.load(second.promise, ' new');

            await expect(old).rejects.toMatchObject({ message: 'FLOW_CANCELLED' });
            second.resolve('second');
            await expect(current).resolves.toBe('second new');
            first.resolve('first');
            await Promise.resolve();
            expect(model.state).toBe('second new');
        } finally {
            configure({ enforceActions: 'never' });
        }
    });

    it('runs cleanup and rejects promptly even when the previous operation never settles', async () => {
        const cleanup = jest.fn();
        const run = latest(function* (request: Promise<string>) {
            try {
                return yield request;
            } finally {
                cleanup();
            }
        });
        const old = run(new Promise<string>(() => {}));
        const current = run(Promise.resolve('new'));

        await expect(old).rejects.toMatchObject({ message: 'FLOW_CANCELLED' });
        await expect(current).resolves.toBe('new');
        expect(cleanup).toHaveBeenCalledTimes(2);
    });

    it('propagates rejected yields and allows generators to handle them', async () => {
        const error = new Error('failed');
        const run = latest(function* (request: Promise<string>) {
            try {
                return yield request;
            } catch (reason) {
                if (reason === error) return 'handled';
                throw reason;
            }
        });
        await expect(run(Promise.reject(error))).resolves.toBe('handled');
        await expect(run(Promise.reject(new Error('other')))).rejects.toThrow('other');
    });

    it('keeps independently wrapped methods and instances independent', async () => {
        class Model {
            run = latest(function* (request: Promise<string>) {
                return yield request;
            });
        }
        const first = Promise.withResolvers<string>();
        const second = Promise.withResolvers<string>();
        const firstResult = new Model().run(first.promise);
        const secondResult = new Model().run(second.promise);

        first.resolve('first');
        second.resolve('second');
        await expect(firstResult).resolves.toBe('first');
        await expect(secondResult).resolves.toBe('second');
    });

    it('does not start an obsolete invocation when cancellation starts another one', async () => {
        let newest: Promise<string>;
        const run = latest(function* (value: string): Generator<Promise<string>, string, string> {
            if (value !== 'first') return value;
            try {
                return yield new Promise<string>(() => {});
            } finally {
                newest = run('newest');
            }
        });
        const first = run('first');
        const obsolete = run('obsolete');

        await expect(first).rejects.toMatchObject({ message: 'FLOW_CANCELLED' });
        await expect(obsolete).rejects.toMatchObject({ message: 'FLOW_CANCELLED' });
        await expect(newest!).resolves.toBe('newest');
    });

    it('cancels the active invocation through the wrapper', async () => {
        const cleanup = jest.fn();
        const run = latest(function* () {
            try {
                yield new Promise(() => {});
            } finally {
                cleanup();
            }
        });
        const result = run();

        run.cancel();
        run.cancel();

        await expect(result).rejects.toMatchObject({ message: 'FLOW_CANCELLED' });
        expect(cleanup).toHaveBeenCalledTimes(1);
        const next = run();
        next.cancel();
        await expect(next).rejects.toMatchObject({ message: 'FLOW_CANCELLED' });
    });

    it('cancels a pending promise returned by a completed generator', async () => {
        const run = latest(function* () {
            return new Promise<string>(() => {});
        });
        const result = run();

        run.cancel();
        await expect(result).rejects.toMatchObject({ message: 'FLOW_CANCELLED' });
    });

    it('propagates returned promise values and errors', async () => {
        const error = new Error('returned promise failed');
        const run = latest(function* (value: Promise<string>) {
            return value;
        });

        await expect(run(Promise.resolve('done'))).resolves.toBe('done');
        await expect(run(Promise.reject(error))).rejects.toBe(error);
    });

    it('defers cancellation requested while the generator is running', async () => {
        const gate = Promise.withResolvers<void>();
        const cleanup = jest.fn();
        let result: CancellablePromise<void>;
        const run = latest(function* () {
            try {
                yield gate.promise;
                result.cancel();
                yield Promise.resolve();
                throw new Error('continued after cancellation');
            } finally {
                cleanup();
            }
        });
        result = run();
        gate.resolve();

        await expect(result).rejects.toMatchObject({ message: 'FLOW_CANCELLED' });
        expect(cleanup).toHaveBeenCalledTimes(1);
    });

    it('rejects when a synchronous invocation cancels itself before returning', async () => {
        const run = latest(function* (): Generator<never, string, never> {
            run.cancel();
            return 'obsolete';
        });

        await expect(run()).rejects.toMatchObject({ message: 'FLOW_CANCELLED' });
    });

    it('observes a rejected promise returned after synchronous cancellation', async () => {
        const run = latest(function* () {
            run.cancel();
            return Promise.reject(new Error('discarded result'));
        });

        await expect(run()).rejects.toMatchObject({ message: 'FLOW_CANCELLED' });
        await Promise.resolve();
    });

    it('keeps scoped methods independent until the scope is cancelled', async () => {
        const scope = latestScope();
        const first = scope.wrap(function* (value: Promise<string>) {
            return yield value;
        });
        const second = scope.wrap(function* (value: Promise<string>) {
            return yield value;
        });
        const previous = first(new Promise<string>(() => {}));
        const next = first(new Promise<string>(() => {}));
        const other = second(new Promise<string>(() => {}));

        await expect(previous).rejects.toMatchObject({ message: 'FLOW_CANCELLED' });
        scope.cancel();

        await expect(next).rejects.toMatchObject({ message: 'FLOW_CANCELLED' });
        await expect(other).rejects.toMatchObject({ message: 'FLOW_CANCELLED' });
        await expect(first(Promise.resolve('reused'))).resolves.toBe('reused');
    });

    it('does not cancel tasks started by cleanup after scope cancellation', async () => {
        const scope = latestScope();
        const second = scope.wrap(function* (value: Promise<string>) {
            return yield value;
        });
        let newest: Promise<string>;
        const first = scope.wrap(function* () {
            try {
                yield new Promise(() => {});
            } finally {
                newest = second(Promise.resolve('new'));
            }
        });
        const firstResult = first();
        const oldSecond = second(new Promise<string>(() => {}));

        scope.cancel();

        await expect(firstResult).rejects.toMatchObject({ message: 'FLOW_CANCELLED' });
        await expect(oldSecond).rejects.toMatchObject({ message: 'FLOW_CANCELLED' });
        await expect(newest!).resolves.toBe('new');
    });

    it('cancels a scoped invocation during synchronous startup', async () => {
        const scope = latestScope();
        const cleanup = jest.fn();
        const run = scope.wrap(function* () {
            try {
                scope.cancel();
                yield Promise.resolve();
                throw new Error('continued after cancellation');
            } finally {
                cleanup();
            }
        });

        await expect(run()).rejects.toMatchObject({ message: 'FLOW_CANCELLED' });
        expect(cleanup).toHaveBeenCalledTimes(1);
    });

    it('does not start a scoped invocation invalidated by previous cleanup', async () => {
        const scope = latestScope();
        const started = jest.fn();
        const run = scope.wrap(function* (value: string): Generator<Promise<void>, string, void> {
            started(value);
            if (value !== 'old') return value;
            try {
                yield new Promise<void>(() => {});
            } finally {
                scope.cancel();
            }
            return value;
        });
        const old = run('old');
        const obsolete = run('obsolete');

        await expect(old).rejects.toMatchObject({ message: 'FLOW_CANCELLED' });
        await expect(obsolete).rejects.toMatchObject({ message: 'FLOW_CANCELLED' });
        expect(started).toHaveBeenCalledTimes(1);
    });

    it('keeps a new invocation started after cancellation during previous cleanup', async () => {
        const scope = latestScope();
        let newest: Promise<string>;
        const run = scope.wrap(function* (value: string): Generator<Promise<void>, string, void> {
            if (value !== 'old') return value;
            try {
                yield new Promise<void>(() => {});
            } finally {
                scope.cancel();
                newest = run('newest');
            }
            return value;
        });
        const old = run('old');
        const obsolete = run('obsolete');

        await expect(old).rejects.toMatchObject({ message: 'FLOW_CANCELLED' });
        await expect(obsolete).rejects.toMatchObject({ message: 'FLOW_CANCELLED' });
        await expect(newest!).resolves.toBe('newest');
    });

    it('preserves a real error thrown after a reentrant cancellation', async () => {
        const error = new Error('failed');
        const run = latest(function* (): Generator<never, void, never> {
            run.cancel();
            throw error;
        });

        await expect(run()).rejects.toBe(error);
    });

    it('propagates errors thrown by cancellation cleanup', async () => {
        const error = new Error('cleanup failed');
        const run = latest(function* () {
            try {
                yield new Promise(() => {});
            } finally {
                throw error;
            }
        });
        const result = run();

        run.cancel();
        await expect(result).rejects.toBe(error);
    });

    it('preserves this and isolates the scopes of separate model instances', async () => {
        class Model {
            readonly tasks = latestScope();
            @observable accessor state = '';

            load = this.tasks.wrap(function* (this: Model, value: Promise<string>) {
                const data: string = yield value;
                return (this.state = data);
            });
        }
        const first = new Model();
        const second = new Model();
        const firstResult = first.load(new Promise<string>(() => {}));
        const secondResult = second.load(Promise.resolve('second'));

        first.tasks.cancel();

        await expect(firstResult).rejects.toMatchObject({ message: 'FLOW_CANCELLED' });
        await expect(secondResult).resolves.toBe('second');
        expect(second.state).toBe('second');
    });

    it('handles a newer invocation started while the old generator is running', async () => {
        let newer: Promise<string>;
        const run = latest(function* (value: string): Generator<Promise<void>, string, void> {
            if (value === 'old') {
                newer = run('new');
                yield Promise.resolve();
            }
            return value;
        });
        const old = run('old');

        await expect(old).rejects.toMatchObject({ message: 'FLOW_CANCELLED' });
        await expect(newer!).resolves.toBe('new');
    });

    it('cancels nested scoped flows without affecting another scope', async () => {
        const scope = latestScope();
        const otherScope = latestScope();
        const child = scope.wrap(function* () {
            yield new Promise(() => {});
        });
        const parent = scope.wrap(function* () {
            yield child();
        });
        const other = otherScope.wrap(function* () {
            return yield Promise.resolve('independent');
        });
        const result = parent();
        const otherResult = other();

        scope.cancel();

        await expect(result).rejects.toMatchObject({ message: 'FLOW_CANCELLED' });
        await expect(otherResult).resolves.toBe('independent');
    });
});
