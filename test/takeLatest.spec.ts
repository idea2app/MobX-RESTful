import { describe, it } from 'node:test';
import { expect } from 'expect';
import * as jest from 'jest-mock';
import { configure, observable } from 'mobx';

import { takeLatest } from '../source';

function deferred<T>() {
    let resolve: (value: T) => void;
    let reject: (error: Error) => void;
    const promise = new Promise<T>((success, failure) => {
        resolve = success;
        reject = failure;
    });
    return { promise, resolve: resolve!, reject: reject! };
}

describe('takeLatest', () => {
    it('cancels the previous flow and preserves this, arguments and MobX actions', async () => {
        configure({ enforceActions: 'always' });

        class Model {
            @observable accessor state = '';

            load = takeLatest(function* (this: Model, request: Promise<string>, suffix: string) {
                const data: string = yield request;
                return (this.state = data + suffix);
            });
        }
        try {
            const model = new Model();
            const first = deferred<string>();
            const second = deferred<string>();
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
        const run = takeLatest(function* (request: Promise<string>) {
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
        const run = takeLatest(function* (request: Promise<string>) {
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
            run = takeLatest(function* (request: Promise<string>) {
                return yield request;
            });
        }
        const first = deferred<string>();
        const second = deferred<string>();
        const firstResult = new Model().run(first.promise);
        const secondResult = new Model().run(second.promise);

        first.resolve('first');
        second.resolve('second');
        await expect(firstResult).resolves.toBe('first');
        await expect(secondResult).resolves.toBe('second');
    });

    it('does not start an obsolete invocation when cancellation starts another one', async () => {
        let newest: Promise<string>;
        const run = takeLatest(function* (
            value: string
        ): Generator<Promise<string>, string, string> {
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
});
