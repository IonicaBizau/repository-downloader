import { getJson, nextLink, basicAuth } from "../http.js";
import { authenticate } from "../ui.js";

function normalizeHost(host) {
    host = host.trim().replace(/\/+$/, "");
    return /^https?:\/\//.test(host) ? host : `https://${host}`;
}

async function paginate(url, token) {
    const items = [];
    while (url) {
        const { data, response } = await getJson(url, { "private-token": token });
        items.push(...data);
        url = nextLink(response);
    }
    return items;
}

export default {
    id: "gitlab",
    name: "GitLab",

    async login() {
        const { config, account } = await authenticate({
            provider: "gitlab",
            label: "GitLab",
            help: [
                "GitLab needs a personal access token with the `read_api` and `read_repository` scopes.",
                "Create one at <your GitLab host>/-/user_settings/personal_access_tokens",
            ],
            fields: [
                { key: "host", message: "GitLab URL:", default: "https://gitlab.com" },
                { key: "token", message: "GitLab token:", secret: true },
            ],
            verify: async cfg => {
                const { data } = await getJson(`${normalizeHost(cfg.host)}/api/v4/user`, { "private-token": cfg.token });
                return { login: data.username, id: data.id };
            },
        });
        const host = normalizeHost(config.host);
        return {
            host,
            token: config.token,
            login: account.login,
            userId: account.id,
            gitAuth: basicAuth("oauth2", config.token),
            hosts: [new URL(host).host],
        };
    },

    async listOwners(session) {
        const groups = await paginate(`${session.host}/api/v4/groups?min_access_level=10&per_page=100`, session.token);
        // Subgroups are included in their parent group's download, so only list a subgroup when its parent is not listed.
        const ids = new Set(groups.map(g => g.id));
        const top = groups.filter(g => !g.parent_id || !ids.has(g.parent_id))
            .sort((a, b) => a.full_path.localeCompare(b.full_path));
        return [
            { id: session.login, label: session.login, kind: "you" },
            ...top.map(g => ({ id: g.id, label: g.full_path, kind: "org" })),
            { id: ":collaborator", label: "Projects shared with you", kind: "collaborator" },
        ];
    },

    async listRepos(session, owners, progress) {
        const api = `${session.host}/api/v4`;
        const byId = new Map();
        for (const owner of owners) {
            let list;
            if (owner.kind === "you") {
                progress("Fetching your projects");
                list = await paginate(`${api}/users/${session.userId}/projects?per_page=100`, session.token);
            } else if (owner.kind === "org") {
                progress(`Fetching projects of ${owner.label}`);
                list = await paginate(`${api}/groups/${owner.id}/projects?include_subgroups=true&per_page=100`, session.token);
            } else {
                progress("Fetching projects shared with you");
                list = (await paginate(`${api}/projects?membership=true&per_page=100`, session.token))
                    .filter(r => r.namespace?.kind === "user" && r.namespace.path.toLowerCase() !== session.login.toLowerCase());
            }
            for (const r of list) {
                byId.set(r.id, {
                    provider: "gitlab",
                    id: r.id,
                    fullName: r.path_with_namespace,
                    owner: r.namespace?.full_path || r.path_with_namespace.split("/")[0],
                    ownerKind: owner.kind,
                    name: r.path,
                    private: r.visibility !== "public",
                    fork: !!r.forked_from_project,
                    archived: !!r.archived,
                    httpsUrl: r.http_url_to_repo,
                    sshUrl: r.ssh_url_to_repo,
                    sizeKb: 0,
                });
            }
            progress(`Fetching projects (${byId.size})`);
        }
        return [...byId.values()];
    },
};
