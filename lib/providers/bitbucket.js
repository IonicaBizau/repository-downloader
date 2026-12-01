import { getJson, mapLimit, basicAuth } from "../http.js";
import { authenticate } from "../ui.js";

const API = "https://api.bitbucket.org/2.0";

async function paginate(url, auth, onPage) {
    const items = [];
    while (url) {
        const { data } = await getJson(url, { authorization: auth });
        items.push(...(data.values || []));
        onPage?.(items.length);
        url = data.next || null;
    }
    return items;
}

async function listWorkspaces(auth) {
    // Bitbucket has moved this endpoint around over the years; try the newest first.
    const endpoints = [
        `${API}/user/workspaces?pagelen=100`,
        `${API}/user/permissions/workspaces?pagelen=100`,
        `${API}/workspaces?role=member&pagelen=100`,
    ];
    let lastError;
    for (const url of endpoints) {
        try {
            const values = await paginate(url, auth);
            return values.map(v => v.workspace || v).filter(w => w?.slug);
        } catch (err) {
            lastError = err;
        }
    }
    throw lastError;
}

function cloneLink(repo, name) {
    const href = repo.links?.clone?.find(l => l.name === name)?.href;
    return name === "https" && href ? href.replace(/\/\/[^@/]+@/, "//") : href;
}

export default {
    id: "bitbucket",
    name: "Bitbucket",

    async login() {
        const { config, account } = await authenticate({
            provider: "bitbucket",
            label: "Bitbucket",
            help: [
                "Bitbucket needs your Atlassian account email and an API token.",
                "Create one at https://id.atlassian.com/manage-profile/security/api-tokens",
                "(\"Create API token with scopes\" → Bitbucket → read:user, read:workspace, read:repository)",
                "Legacy app passwords still work: enter your Bitbucket username instead of the email.",
            ],
            fields: [
                { key: "username", message: "Atlassian email (or Bitbucket username):" },
                { key: "token", message: "API token (or app password):", secret: true },
            ],
            verify: async cfg => {
                const { data } = await getJson(`${API}/user`, { authorization: basicAuth(cfg.username, cfg.token) });
                return { login: data.username || data.nickname || data.display_name };
            },
        });
        const apiToken = config.username.includes("@");
        return {
            login: account.login,
            apiAuth: basicAuth(config.username, config.token),
            gitAuth: basicAuth(apiToken ? "x-bitbucket-api-token-auth" : config.username, config.token),
            hosts: ["bitbucket.org"],
        };
    },

    async listOwners(session) {
        const workspaces = await listWorkspaces(session.apiAuth);
        const isMine = slug => slug.toLowerCase() === String(session.login).toLowerCase();
        return workspaces
            .map(ws => ({ id: ws.slug, label: ws.name && ws.name !== ws.slug ? `${ws.slug} (${ws.name})` : ws.slug, kind: isMine(ws.slug) ? "you" : "org" }))
            .sort((a, b) => (a.kind === "you" ? -1 : b.kind === "you" ? 1 : 0));
    },

    async listRepos(session, owners, progress) {
        const repos = [];
        await mapLimit(owners, 4, async ws => {
            progress(`Fetching repositories of ${ws.id}`);
            const list = await paginate(`${API}/repositories/${encodeURIComponent(ws.id)}?pagelen=100`, session.apiAuth);
            for (const r of list) {
                repos.push({
                    provider: "bitbucket",
                    id: r.uuid,
                    fullName: r.full_name,
                    owner: ws.id,
                    ownerKind: ws.kind,
                    name: r.slug || r.name,
                    private: !!r.is_private,
                    fork: !!r.parent,
                    archived: false,
                    httpsUrl: cloneLink(r, "https"),
                    sshUrl: cloneLink(r, "ssh"),
                    sizeKb: Math.round((r.size || 0) / 1024),
                });
            }
            progress(`Fetching repositories (${repos.length})`);
        });
        return repos;
    },
};
