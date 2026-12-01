import { getJson, nextLink, basicAuth } from "../http.js";
import { authenticate } from "../ui.js";

function normalizeHost(host) {
    host = host.trim().replace(/\/+$/, "");
    return /^https?:\/\//.test(host) ? host : `https://${host}`;
}

async function paginate(url, token) {
    const items = [];
    while (url) {
        const { data, response } = await getJson(url, { authorization: `token ${token}` });
        items.push(...data);
        url = data.length ? nextLink(response) : null;
    }
    return items;
}

/**
 * Gitea, Forgejo and Codeberg all share the same API.
 */
export default {
    id: "gitea",
    name: "Gitea / Forgejo / Codeberg",

    async login() {
        const { config, account } = await authenticate({
            provider: "gitea",
            label: "Gitea/Forgejo",
            help: [
                "Create an access token with read access to `repository`, `organization` and `user`",
                "under Settings → Applications on your instance (e.g. https://codeberg.org/user/settings/applications).",
            ],
            fields: [
                { key: "host", message: "Instance URL:", default: "https://codeberg.org" },
                { key: "token", message: "Access token:", secret: true },
            ],
            verify: async cfg => {
                const { data } = await getJson(`${normalizeHost(cfg.host)}/api/v1/user`, { authorization: `token ${cfg.token}` });
                return { login: data.login };
            },
        });
        const host = normalizeHost(config.host);
        return {
            host,
            token: config.token,
            login: account.login,
            gitAuth: basicAuth(account.login, config.token),
            hosts: [new URL(host).host],
        };
    },

    async listOwners(session) {
        const orgs = await paginate(`${session.host}/api/v1/user/orgs?limit=50`, session.token);
        return [
            { id: session.login, label: session.login, kind: "you" },
            ...orgs.map(o => ({ id: o.username || o.name, label: o.username || o.name, kind: "org" })),
            { id: ":collaborator", label: "Repositories shared with you", kind: "collaborator" },
        ];
    },

    async listRepos(session, owners, progress) {
        const byId = new Map();
        const me = session.login.toLowerCase();
        const orgIds = new Set(owners.filter(o => o.kind === "org").map(o => o.id.toLowerCase()));
        const add = (list, kind) => list.forEach(r => byId.set(r.id, {
            provider: "gitea",
            id: r.id,
            fullName: r.full_name,
            owner: r.owner.login,
            ownerKind: kind,
            name: r.name,
            private: !!r.private,
            fork: !!r.fork,
            archived: !!r.archived,
            httpsUrl: r.clone_url,
            sshUrl: r.ssh_url,
            sizeKb: r.size || 0,
        }));

        // `/user/repos` returns everything you can access: your own repositories and the ones shared with you.
        const wantMine = owners.some(o => o.kind === "you");
        const wantShared = owners.some(o => o.kind === "collaborator");
        if (wantMine || wantShared) {
            progress("Fetching your repositories");
            const all = await paginate(`${session.host}/api/v1/user/repos?limit=50`, session.token);
            const allOrgs = new Set((await paginate(`${session.host}/api/v1/user/orgs?limit=50`, session.token))
                .map(o => (o.username || o.name).toLowerCase()));
            if (wantMine) add(all.filter(r => r.owner.login.toLowerCase() === me), "you");
            if (wantShared) add(all.filter(r => r.owner.login.toLowerCase() !== me && !allOrgs.has(r.owner.login.toLowerCase())), "collaborator");
        }
        for (const org of orgIds) {
            progress(`Fetching repositories of ${org} (${byId.size})`);
            add(await paginate(`${session.host}/api/v1/orgs/${encodeURIComponent(org)}/repos?limit=50`, session.token), "org");
        }
        return [...byId.values()];
    },
};
