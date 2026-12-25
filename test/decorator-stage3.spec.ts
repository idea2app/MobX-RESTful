import 'core-js/stable/structured-clone';
import 'fake-indexeddb/auto';

import { describe, it } from 'node:test';
import { Blob } from 'buffer';
import { expect } from 'expect';
import { get } from 'idb-keyval';
import * as jest from 'jest-mock';
import { observable } from 'mobx';
import { sleep } from 'web-utility';

import {
    BaseModel,
    destroy,
    latest,
    ListModel,
    persist,
    PersistBox,
    persistList,
    restore,
    toggleNotification
} from '../source';
import { client } from './service';

describe('toggleNotification', () => {
    it('supports detached instance functions and prototype methods', async () => {
        const permission = Promise.withResolvers<NotificationPermission>();
        const requestPermission = jest
            .fn<() => Promise<NotificationPermission>>()
            .mockReturnValueOnce(permission.promise)
            .mockResolvedValueOnce('granted')
            .mockResolvedValueOnce('denied')
            .mockResolvedValue('granted');
        const show = jest.fn();
        const close = jest.fn();
        const previous = Object.getOwnPropertyDescriptor(globalThis, 'Notification');

        class TestNotification {
            static requestPermission = requestPermission;

            constructor(message: string) {
                show(message);
            }

            close = close;
        }
        Object.defineProperty(globalThis, 'Notification', {
            configurable: true,
            writable: true,
            value: TestNotification
        });

        try {
            class Model extends BaseModel {
                constructor(readonly name: string) {
                    super();
                }

                @toggleNotification<Model>(model => model.name)
                run = async (value: string) => `${this.name}: ${value}`;

                @toggleNotification<Model>('method')
                async fail() {
                    throw new Error('failed');
                }

                @toggleNotification<Model>('latest')
                pending = latest(function* () {
                    yield new Promise(() => {});
                });
            }
            const first = new Model('first');
            const second = new Model('second');
            const run = first.run;

            await expect(run('value')).resolves.toBe('first: value');
            expect(show).not.toHaveBeenCalled();
            permission.resolve('granted');
            await permission.promise;
            await Promise.resolve();
            expect(show).toHaveBeenCalledWith('first');
            expect(close).toHaveBeenCalledTimes(1);

            await expect(second.fail()).rejects.toThrow('failed');
            await Promise.resolve();
            expect(show).toHaveBeenCalledWith('method');
            expect(close).toHaveBeenCalledTimes(2);

            await expect(second.run('value')).resolves.toBe('second: value');
            await Promise.resolve();
            expect(show).toHaveBeenCalledTimes(2);
            expect(close).toHaveBeenCalledTimes(2);

            const pending = second.pending();
            pending.cancel();
            await expect(pending).rejects.toMatchObject({ message: 'FLOW_CANCELLED' });
            expect(close).toHaveBeenCalledTimes(3);

            const another = second.pending();
            second.pending.cancel();
            await expect(another).rejects.toMatchObject({ message: 'FLOW_CANCELLED' });
            expect(close).toHaveBeenCalledTimes(4);
        } finally {
            if (previous) Object.defineProperty(globalThis, 'Notification', previous);
            else Reflect.deleteProperty(globalThis, 'Notification');
        }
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
