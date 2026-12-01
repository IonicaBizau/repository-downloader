import { getJson, nextLink, mapLimit, basicAuth } from "../http.js";
import { authenticate } from "../ui.js";

const API = "https://api.github.com";

function headers(token) {
    return {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
    };
}

async function paginate(url, token, onPage) {
    const items = [];
    while (url) {
        const { data, response } = await getJson(url, headers(token));
        items.push(...data);
        onPage?.(items.length);
        url = nextLink(response);
    }
    return items;
}

function normalize(r, login) {
    const ownerKind = r.owner.login.toLowerCase() === login.toLowerCase()
        ? "you"
        : r.owner.type === "Organization" ? "org" : "collaborator";
    return {
        provider: "github",
        id: r.id,
        fullName: r.full_name,
        owner: r.owner.login,
        ownerKind,
        name: r.name,
        private: !!r.private,
        fork: !!r.fork,
        archived: !!r.archived,
        httpsUrl: r.clone_url,
        sshUrl: r.ssh_url,
        sizeKb: r.size || 0,
    };
}

export default {
    id: "github",
    name: "GitHub",
    supportsContributions: true,

    async login() {
        const { config, account } = await authenticate({
            provider: "github",
            label: "GitHub",
            help: [
                "A personal access token is needed to list your repositories (including private ones).",
                "Create one at https://github.com/settings/tokens",
                "  • classic token: select the `repo` and `read:org` scopes",
                "  • fine-grained token: grant read access to repository Contents and Metadata",
            ],
            fields: [{ key: "token", message: "GitHub token:", secret: true }],
            verify: async cfg => {
                const { data } = await getJson(`${API}/user`, headers(cfg.token));
                return { login: data.login };
            },
        });
        return {
            token: config.token,
            login: account.login,
            gitAuth: basicAuth("x-access-token", config.token),
            hosts: ["github.com"],
        };
    },

    /**
     * Your profile, your organizations and the "shared with you" bucket — without fetching any repositories.
     */
    async listOwners(session) {
        const orgs = await paginate(`${API}/user/orgs?per_page=100`, session.token);
        session.memberOrgs = new Set(orgs.map(o => o.login.toLowerCase()));
        return [
            { id: session.login, label: session.login, kind: "you" },
            ...orgs.map(o => ({ id: o.login, label: o.login, kind: "org" })),
            { id: ":collaborator", label: "Repositories shared with you (as outside collaborator)", kind: "collaborator" },
        ];
    },

    async listRepos(session, owners, progress) {
        const { token, login } = session;
        const byId = new Map();
        const add = list => list.forEach(r => byId.set(r.id, normalize(r, login)));
        const total = () => byId.size;

        await mapLimit(owners, 8, async owner => {
            if (owner.kind === "you") {
                add(await paginate(`${API}/user/repos?per_page=100&affiliation=owner`, token,
                    () => progress(`Fetching repositories (${total()})`)));
            } else if (owner.kind === "org") {
                add(await paginate(`${API}/orgs/${encodeURIComponent(owner.id)}/repos?per_page=100&type=all`, token,
                    () => progress(`Fetching repositories of ${owner.id} (${total()})`)));
            } else {
                // Repositories of other users, or of organizations you are not a member of, where you were added
                // as a collaborator. Repositories of your own organizations are covered by the organization entries.
                const member = session.memberOrgs || new Set();
                const list = await paginate(`${API}/user/repos?per_page=100&affiliation=collaborator`, token);
                add(list.filter(r => !member.has(r.owner.login.toLowerCase())));
            }
            progress(`Fetching repositories (${total()})`);
        });

        return [...byId.values()];
    },

    /**
     * Repositories (owned by others) where the user authored pull requests.
     */
    async listContributions(session, progress, exclude) {
        const { token, login } = session;
        const names = new Set();
        let url = `${API}/search/issues?q=${encodeURIComponent(`author:${login} is:pr`)}&per_page=100`;
        while (url) {
            const { data, response } = await getJson(url, headers(token));
            data.items.forEach(i => names.add(i.repository_url.replace(`${API}/repos/`, "")));
            progress(`Searching your pull requests (${names.size} repositories)`);
            url = nextLink(response);
        }

        const todo = [...names].filter(n => !exclude.has(n.toLowerCase()));
        let done = 0;
        const repos = await mapLimit(todo, 8, async name => {
            try {
                const { data } = await getJson(`${API}/repos/${name}`, headers(token));
                return normalize(data, login);
            } catch {
                return null; // deleted or inaccessible repository
            } finally {
                progress(`Loading contributed repositories (${++done}/${todo.length})`);
            }
        });
        return repos.filter(r => r && r.owner.toLowerCase() !== login.toLowerCase());
    },
};
