const USER_AGENT = "repository-downloader";

export class HttpError extends Error {
    constructor(message, status, response) {
        super(message);
        this.status = status;
        this.response = response;
    }
}

/**
 * Performs a GET request and parses the JSON body.
 * Resolves with `{ data, response }`.
 */
export async function getJson(url, headers = {}) {
    let response;
    try {
        response = await fetch(url, {
            headers: { "user-agent": USER_AGENT, accept: "application/json", ...headers },
        });
    } catch (err) {
        throw new Error(`Network error while requesting ${url}: ${err.cause?.message || err.message}`);
    }

    const text = await response.text();
    let data = null;
    try {
        data = text ? JSON.parse(text) : null;
    } catch {
        data = text;
    }

    if (!response.ok) {
        let reason = data?.message || data?.error?.message || data?.error || response.statusText;
        if (typeof reason !== "string") reason = JSON.stringify(reason);
        if (response.headers.get("x-ratelimit-remaining") === "0") {
            const reset = Number(response.headers.get("x-ratelimit-reset")) * 1000;
            reason = `API rate limit exceeded${reset ? `, resets at ${new Date(reset).toLocaleTimeString()}` : ""}`;
        }
        throw new HttpError(`${response.status} ${reason} (${url})`, response.status, response);
    }

    return { data, response };
}

/**
 * Parses an RFC 5988 `Link` header and returns the `next` URL (if any).
 */
export function nextLink(response) {
    const link = response.headers.get("link");
    if (!link) return null;
    const match = link.split(",").map(s => s.trim()).find(s => /rel="next"/.test(s));
    return match ? match.slice(match.indexOf("<") + 1, match.indexOf(">")) : null;
}

/**
 * Runs `worker` over `items` with at most `limit` concurrent tasks.
 */
export async function mapLimit(items, limit, worker) {
    const results = new Array(items.length);
    let index = 0;
    const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (index < items.length) {
            const i = index++;
            results[i] = await worker(items[i], i);
        }
    });
    await Promise.all(runners);
    return results;
}

export function basicAuth(user, password) {
    return "Basic " + Buffer.from(`${user}:${password}`).toString("base64");
}
