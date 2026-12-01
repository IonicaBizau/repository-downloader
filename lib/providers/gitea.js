import { getJson, nextLink, basicAuth } from "../http.js";
import { authenticate } from "../ui.js";

function normalizeHost(host) {
    host = host.trim().replace(/\/+$/, "");
    return /^https?:\/\//.test(host) ? host : `https://${host}`;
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

    async listRepos(session, progress) {
        const auth = { authorization: `token ${session.token}` };
        progress("Fetching your organizations");
        const orgs = new Set();
        let url = `${session.host}/api/v1/user/orgs?limit=50`;
        while (url) {
            const { data, response } = await getJson(url, auth).catch(() => ({ data: [] }));
            data.forEach(o => orgs.add((o.username || o.name).toLowerCase()));
            url = data.length && response ? nextLink(response) : null;
        }

        const repos = [];
        url = `${session.host}/api/v1/user/repos?limit=50`;
        while (url) {
            const { data, response } = await getJson(url, auth);
            for (const r of data) {
                const owner = r.owner.login;
                repos.push({
                    provider: "gitea",
                    id: r.id,
                    fullName: r.full_name,
                    owner,
                    ownerKind: owner.toLowerCase() === session.login.toLowerCase() ? "you"
                        : orgs.has(owner.toLowerCase()) ? "org" : "collaborator",
                    name: r.name,
                    private: !!r.private,
                    fork: !!r.fork,
                    archived: !!r.archived,
                    httpsUrl: r.clone_url,
                    sshUrl: r.ssh_url,
                    sizeKb: r.size || 0,
                });
            }
            progress(`Fetching your repositories (${repos.length})`);
            url = data.length ? nextLink(response) : null;
        }
        return { repos, emptyOwners: [] };
    },
};
