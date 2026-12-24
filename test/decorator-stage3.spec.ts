import 'core-js/stable/structured-clone';
import 'fake-indexeddb/auto';

import { describe, it } from 'node:test';
import { Blob } from 'buffer';
import { expect } from 'expect';
import { get } from 'idb-keyval';
import * as jest from 'jest-mock';
import { CancellablePromise, configure, observable } from 'mobx';
import { sleep } from 'web-utility';

import {
    BaseModel,
    destroy,
    latest,
    latestScope,
    ListModel,
    persist,
    PersistBox,
    persistList,
    restore
} from '../source';
import { client } from './service';

describe('latest', () => {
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

describe('Persist base', () => {
    class TestModel extends BaseModel {
        @persist()
        @observable
        accessor name: string | undefined;

        @persist({
            set: text => new Blob([text]),
            get: blob => blob!.text()
        })
        @observable
        accessor file = '';

        @persist({ expireIn: 1000 })
        @observable
        accessor token = '';

        restored = restore(this, 'Test');
    }
    const testStore = new TestModel();

    it('should save a property to IndexedDB', async () => {
        await testStore.restored;

        testStore.name = 'Test';
        await sleep();
        expect(await get('Test-name')).toEqual({
            expireAt: Infinity,
            value: 'Test'
        });
        testStore.name = 'Example';
        await sleep();
        expect(await get('Test-name')).toEqual({
            expireAt: Infinity,
            value: 'Example'
        });
    });

    it('should restore a property from IndexedDB', async () => {
        const newTestStore = new TestModel();

        expect(newTestStore.name).toBeUndefined();

        await newTestStore.restored;

        expect(newTestStore.name).toBe('Example');
    });

    it('should write/read a serialized property to/from IndexedDB', async () => {
        testStore.file = 'Test';

        await sleep();

        const saved = await get<PersistBox<string, Blob>>('Test-file');
        const { value } = saved!;

        expect(value).toBeInstanceOf(Blob);
        expect(await (value as Blob).text()).toBe('Test');

        const newTestStore = new TestModel();

        await newTestStore.restored;

        expect(newTestStore.file).toBe('Test');
    });

    it('should delete an expired property from IndexedDB', async () => {
        testStore.token = 'xyz';

        await sleep(1);

        const saved = await get<PersistBox>('Test-token');
        const { value } = saved!;

        expect(value).toBe('xyz');

        const newTestStore = new TestModel();

        await newTestStore.restored;

        expect(newTestStore.token).toBe('');
        expect(await get('Test-token')).toBeUndefined();
    });

    it('should destroy IndexedDB values & MobX reactions of Persist properties', async () => {
        await destroy(testStore, 'Test');

        expect(await get('Test-name')).toBeUndefined();

        testStore.name = 'Test';

        expect(await get('Test-name')).toBeUndefined();
    });
});

describe('Persist list', () => {
    interface Test {
        id: number;
    }
    const pageData = Array.from({ length: 10 }, (_, i) => ({ id: ++i }));

    @persistList({ storeKey: 'TestList' })
    class TestListModel extends ListModel<Test> {
        baseURI = 'test';
        client = client;
        declare restored?: Promise<void>;

        async loadPage() {
            return { pageData, totalCount: 10 };
        }
    }
    const testListStore = new TestListModel();

    it('should save a list to IndexedDB', async () => {
        await testListStore.restored;

        expect(testListStore.allItems).toEqual([]);

        await testListStore.getList();

        const pageList = await get<Test[]>('TestList-pageList');

        expect(pageList).toEqual({
            expireAt: Infinity,
            value: [pageData]
        });
        expect(testListStore.noMore).toBeTruthy();
    });

    it('should restore a list from IndexedDB', async () => {
        const newTestListStore = new TestListModel();

        expect(newTestListStore.allItems).toEqual([]);

        await newTestListStore.restored;

        expect(newTestListStore.allItems).toEqual(pageData);
        expect(newTestListStore.noMore).toBeTruthy();
    });
});
