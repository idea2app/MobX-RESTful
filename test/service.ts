import { ReadableStream } from 'web-streams-polyfill';

Reflect.set(globalThis, 'ReadableStream', ReadableStream);

import { HTTPClient } from 'koajax';
import { configure } from 'mobx';

configure({ enforceActions: 'never' });

export const client = new HTTPClient({
    baseURI: 'https://api.github.test/',
    responseType: 'json'
});

const organizationRepositories = Array.from({ length: 50 }, (_, index) => ({
    id: index + 1,
    full_name: `idea2app/repository-${index + 1}`
}));
const userRepositories = Array.from({ length: 50 }, (_, index) => ({
    id: index + 51,
    full_name: `TechQuery/repository-${index + 1}`
}));

client.use(({ request, response }) => {
    const { pathname, searchParams } = new URL(request.path, client.baseURI);

    response.status = 200;
    response.statusText = 'OK';
    response.headers = {};

    if (pathname === '/repos/idea2app/MobX-RESTful')
        return (response.body = { full_name: 'idea2app/MobX-RESTful', private: false });

    if (pathname === '/orgs/idea2app')
        return (response.body = { public_repos: organizationRepositories.length });

    if (pathname === '/users/TechQuery')
        return (response.body = { public_repos: userRepositories.length });

    const repositories =
        pathname === '/orgs/idea2app/repos'
            ? organizationRepositories
            : pathname === '/users/TechQuery/repos'
              ? userRepositories
              : undefined;
    if (!repositories) throw new Error(`Unexpected test request: ${request.path}`);

    const page = Number(searchParams.get('page') || 1);
    const pageSize = Number(searchParams.get('per_page') || repositories.length);

    response.body = repositories.slice((page - 1) * pageSize, page * pageSize);
});
