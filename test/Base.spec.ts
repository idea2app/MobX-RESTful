import { describe, it } from 'node:test';
import { expect } from 'expect';
import { observable } from 'mobx';
import { sleep } from 'web-utility';

import { BaseModel, BaseListModel } from '../source/Base';
import { toggle } from '../source/utility';
import { client } from './service';

describe('Base model', () => {
    it('should toggle Numeric fields with Async method called', async () => {
        class SimpleModel extends BaseModel {
            @toggle('downloading')
            async getFirst() {
                await sleep(0.25);
            }

            @toggle('downloading')
            async getSecond() {
                await sleep(0.5);
            }
        }
        const store = new SimpleModel();

        expect(store.downloading).toBe(0);

        const resultOne = store.getFirst();

        expect(store.downloading).toBe(1);

        const resultTwo = store.getSecond();

        expect(store.downloading).toBe(2);

        await resultOne;

        expect(store.downloading).toBe(1);

        await resultTwo;

        expect(store.downloading).toBe(0);
    });

    it('toggles instance function fields, including detached and concurrent calls', async () => {
        class SimpleModel extends BaseModel {
            constructor(readonly name: string) {
                super();
            }

            @observable accessor busy = false;

            @toggle('downloading')
            load = async (request: Promise<string>, suffix: string) =>
                `${this.name}: ${await request}${suffix}`;

            @toggle<SimpleModel>('busy')
            save = async (request: Promise<void>) => request;

            @toggle('downloading')
            fail = (): Promise<void> => {
                throw new Error('synchronous failure');
            };
        }
        const first = new SimpleModel('first');
        const second = new SimpleModel('second');
        const request = Promise.withResolvers<string>();
        const failure = Promise.withResolvers<string>();
        const load = first.load;
        const result = load(request.promise, '!');
        const rejected = first.load(failure.promise, '?');
        const other = second.load(Promise.resolve('other'), '!');

        expect(first.downloading).toBe(2);
        expect(second.downloading).toBe(1);
        await expect(other).resolves.toBe('second: other!');
        expect(second.downloading).toBe(0);

        request.resolve('done');
        await expect(result).resolves.toBe('first: done!');
        expect(first.downloading).toBe(1);
        failure.reject(new Error('failed'));
        await expect(rejected).rejects.toThrow('failed');
        expect(first.downloading).toBe(0);

        const save = Promise.withResolvers<void>();
        const saving = first.save(save.promise);
        expect(first.busy).toBe(true);
        save.resolve();
        await saving;
        expect(first.busy).toBe(false);

        const syncFailure = first.fail();
        expect(first.downloading).toBe(0);
        await expect(syncFailure).rejects.toThrow('synchronous failure');
    });

    it('should get an Item Detail data for a RESTful API', async () => {
        class SimpleListModel extends BaseListModel<{
            full_name: string;
            private: boolean;
        }> {
            client = client;
            baseURI = 'repos';
        }
        const store = new SimpleListModel();

        const detail = await store.getOne('idea2app/MobX-RESTful');

        expect(detail).toEqual(store.currentOne);

        const { full_name, private: visibility } = detail;

        expect({ full_name, visibility }).toEqual({
            full_name: 'idea2app/MobX-RESTful',
            visibility: false
        });
    });
});
