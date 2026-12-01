import { getJson, nextLink, basicAuth } from "../http.js";
import { authenticate } from "../ui.js";

function normalizeHost(host) {
    host = host.trim().replace(/\/+$/, "");
    return /^https?:\/\//.test(host) ? host : `https://${host}`;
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
                return { login: data.username };
            },
        });
        const host = normalizeHost(config.host);
        return {
            host,
            token: config.token,
            login: account.login,
            gitAuth: basicAuth("oauth2", config.token),
            hosts: [new URL(host).host],
        };
    },

    async listRepos(session, progress) {
        const repos = [];
        let url = `${session.host}/api/v4/projects?membership=true&per_page=100&order_by=id&sort=asc`;
        while (url) {
            const { data, response } = await getJson(url, { "private-token": session.token });
            for (const r of data) {
                const ns = r.namespace || {};
                const owner = ns.full_path || r.path_with_namespace.split("/")[0];
                repos.push({
                    provider: "gitlab",
                    id: r.id,
                    fullName: r.path_with_namespace,
                    owner,
                    ownerKind: ns.kind === "group" ? "org"
                        : owner.toLowerCase() === session.login.toLowerCase() ? "you" : "collaborator",
                    name: r.path,
                    private: r.visibility !== "public",
                    fork: !!r.forked_from_project,
                    archived: !!r.archived,
                    httpsUrl: r.http_url_to_repo,
                    sshUrl: r.ssh_url_to_repo,
                    sizeKb: 0,
                });
            }
            progress(`Fetching your projects (${repos.length})`);
            url = nextLink(response);
        }
        return { repos, emptyOwners: [] };
    },
};
