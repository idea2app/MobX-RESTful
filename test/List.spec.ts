import { describe, it } from 'node:test';
import { expect } from 'expect';
import { isEmpty, buildURLData, mergeStream } from 'web-utility';
import { components } from '@octokit/openapi-types';

import { Filter, ListModel, Buffer, Stream } from '../source/List';
import { client } from './service';

type User = components['schemas']['public-user'];
type Organization = components['schemas']['organization-full'];
type Repository = components['schemas']['minimal-repository'];

describe('List model', () => {
    class RepositoryModel<
        D extends Repository = Repository,
        F extends Filter<D> = Filter<D>
    > extends ListModel<D, F> {
        client = client;
        baseURI = 'orgs/idea2app/repos';

        async loadPage(page: number, per_page: number) {
            const { body } = await this.client.get<D[]>(
                `${this.baseURI}?${buildURLData({ page, per_page })}`
            );
            const [_, organization] = this.baseURI.split('/');
            const { body: org } = await this.client.get<Organization>(`orgs/${organization}`);

            if (!body || !org) throw new Error('Response body is missing');

            return { pageData: body, totalCount: org.public_repos };
        }
    }
    describe('Single List model', () => {
        const store = new RepositoryModel();

        it('should get a List data of the First page', async () => {
            expect(store.pageIndex).toBe(0);

            const list = await store.getList();

            expect(store.pageIndex).toBe(1);
            expect(store.pageSize).toBe(10);
            expect(store.totalCount).toBeGreaterThan(10);
            expect(list).toHaveLength(10);

            expect(store.pageList).toEqual([list]);
            expect(store.currentPage).toEqual(list);
            expect(store.allItems).toEqual(list);
        });

        it('should get a List data of the Second page', async () => {
            expect(store.pageIndex).toBe(1);

            const list = await store.getList();

            expect(store.pageIndex).toBe(2);
            expect(store.pageSize).toBe(10);
            expect(store.totalCount).toBeGreaterThan(20);
            expect(list).toHaveLength(10);

            expect(store.pageList).toHaveLength(2);
            expect(store.pageList[1]).toEqual(list);
            expect(store.currentPage).toEqual(list);
            expect(store.allItems).toHaveLength(20);
            expect(store.allItems.slice(10)).toEqual(list);
        });

        it('should turn to a Previous Page', () => {
            store.turnTo(1);

            expect(store.pageIndex).toBe(1);
            expect(store.pageSize).toBe(10);
            expect(store.currentPage).toEqual(store.pageList[0]);
        });

        it('should regroup Paginated lists', () => {
            store.turnTo(2, 5);

            expect(store.pageSize).toBe(5);
            expect(store.pageList).toHaveLength(4);
            expect(store.currentPage).toEqual(store.allItems.slice(5, 10));
        });

        it('should clear states', () => {
            store.clear();

            const { pageIndex, pageSize, filter, totalCount, noMore, pageList } = store;

            expect([pageIndex, pageSize, totalCount, noMore]).toEqual([0, 10, undefined, false]);
            expect([filter, pageList].map(isEmpty)).toEqual([true, true]);
        });

        it('should accept going to a Middle Page directly', async () => {
            const list = await store.getList({}, 2);

            expect(list).toEqual(store.currentPage);
            expect(store.totalCount).toBeGreaterThan(20);
            expect(store.allItems).toHaveLength(20);
            expect(isEmpty(store.pageList[0])).toBe(true);
        });

        it('should get all items in stream mode', async () => {
            let count = 0;
            const items: Repository[] = [];

            store.clear();

            for await (const item of store.getAllInStream()) {
                items.push(item);

                if (++count === 16) break;
            }
            expect(count).toBe(16);
            expect(items).toHaveLength(16);
            expect(items).toEqual(store.allItems.slice(0, 16));
        });

        it('should get all items with Async Iterator', async () => {
            let count = 0;
            const items: Repository[] = [];

            store.clear();

            for await (const item of store) {
                items.push(item);

                if (++count === 16) break;
            }
            expect(count).toBe(16);
            expect(items).toHaveLength(16);
            expect(items).toEqual(store.allItems.slice(0, 16));
        });
    });

    describe.skip('Preload List model', () => {
        class PreloadRepositoryModel extends Buffer<Repository>(RepositoryModel) {
            client = client;
            baseURI = 'orgs/idea2app/repos';

            loadPage = RepositoryModel.prototype.loadPage;
        }

        const store = new PreloadRepositoryModel();

        // Type checking for now
    });

    it('returns a cached page in a buffered list', async () => {
        class CachedModel extends Buffer<Repository>(RepositoryModel) {
            client = client;
            baseURI = 'orgs/idea2app/repos';

            async loadPage(page: number) {
                return { pageData: [{ id: page } as Repository], totalCount: 2 };
            }
        }
        const store = new CachedModel();
        const cached = [{ id: 1 } as Repository];

        store.pageList = [cached];

        expect(await store.getList({}, 1)).toEqual(cached);
    });

    describe('Multiple List model', () => {
        class MultipleRepositoryModel extends Stream<Repository>(RepositoryModel) {
            declare baseURI: string;
            client = client;

            async *getOrgRepos() {
                const { body: org } = await this.client.get<Organization>('orgs/idea2app');

                if (!org) throw new Error('Response body is missing');
                this.totalCount = org.public_repos;

                for (let i = 1; ; i++) {
                    const { body } = await this.client.get<Repository[]>(
                        'orgs/idea2app/repos?page=' + i
                    );
                    if (!body) throw new Error('Response body is missing');
                    if (!body[0]) break;

                    yield* body;
                }
            }

            async *getUserRepos() {
                const { body: user } = await this.client.get<User>('users/TechQuery');

                if (!user) throw new Error('Response body is missing');
                this.totalCount = user.public_repos;

                for (let i = 1; ; i++) {
                    const { body } = await this.client.get<Repository[]>(
                        'users/TechQuery/repos?page=' + i
                    );
                    if (!body) throw new Error('Response body is missing');
                    if (!body[0]) break;

                    yield* body;
                }
            }

            openStream(): AsyncGenerator<Repository, void, any> {
                return mergeStream(this.getOrgRepos.bind(this), this.getUserRepos.bind(this));
            }
        }
        const store = new MultipleRepositoryModel();

        it('should load a Page with items in every stream', async () => {
            const list = await store.getList({}, 1, 3);

            expect(list.map(({ full_name }) => full_name.split('/')[0])).toEqual([
                'idea2app',
                'TechQuery',
                'idea2app'
            ]);
        });

        it('should load all items before current page', async () => {
            store.clear();

            expect(store.pageList).toHaveLength(0);

            const list = await store.getList({}, 2, 4);

            expect(list.map(({ full_name }) => full_name.split('/')[0])).toEqual([
                'idea2app',
                'TechQuery',
                'idea2app',
                'TechQuery'
            ]);

            expect(store.pageList[0].map(({ full_name }) => full_name.split('/')[0])).toEqual([
                'idea2app',
                'TechQuery',
                'idea2app',
                'TechQuery'
            ]);

            expect(store.allItems).toHaveLength(8);
        });
    });
});
