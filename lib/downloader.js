import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import cliProgress from "cli-progress";
import { c, icons } from "./ui.js";

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const NAME_WIDTH = 38;
const BAR_WIDTH = 22;

// Map git's progress stages onto one 0–100 scale, so each repository has a single bar that only moves forward.
const STAGES = {
    "Enumerating objects": [0, 3],
    "Counting objects": [3, 8],
    "Compressing objects": [8, 15],
    "Receiving objects": [15, 88],
    "Resolving deltas": [88, 98],
    "Updating files": [98, 100],
    "Checking out files": [98, 100],
};

function bar(progress, width, color) {
    const done = Math.round(Math.max(0, Math.min(1, progress)) * width);
    return color("█".repeat(done)) + c.dim("░".repeat(width - done));
}

function fit(text, width) {
    if (text.length > width) return "…" + text.slice(text.length - width + 1);
    return text.padEnd(width);
}

function formatDuration(ms) {
    const s = Math.round(ms / 1000);
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

/**
 * Builds the environment for a git process. Credentials are passed through GIT_CONFIG_* variables so they are
 * neither written to `.git/config` nor visible in the process list, and are only sent to the provider's host.
 */
function gitEnv(session, method) {
    const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
    if (method === "ssh") {
        env.GIT_SSH_COMMAND = process.env.GIT_SSH_COMMAND || "ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new";
        return env;
    }
    let n = Number(process.env.GIT_CONFIG_COUNT) || 0;
    for (const host of session.hosts) {
        env[`GIT_CONFIG_KEY_${n}`] = `http.https://${host}/.extraHeader`;
        env[`GIT_CONFIG_VALUE_${n}`] = `Authorization: ${session.gitAuth}`;
        n++;
    }
    env.GIT_CONFIG_COUNT = String(n);
    return env;
}

function runGit(args, { cwd, env, onProgress, children }) {
    return new Promise(resolve => {
        const child = spawn("git", args, { cwd, env, stdio: ["ignore", "ignore", "pipe"] });
        children.add(child);
        const messages = [];
        let buffer = "";
        let percent = 0;

        child.stderr.on("data", chunk => {
            buffer += chunk.toString();
            const parts = buffer.split(/[\r\n]/);
            buffer = parts.pop();
            for (const raw of parts) {
                const line = raw.replace(/^remote:\s*/, "").trim();
                if (!line) continue;
                const m = line.match(/^([A-Za-z ]+):\s+(\d+)%/);
                if (m && STAGES[m[1]]) {
                    const [from, to] = STAGES[m[1]];
                    percent = Math.max(percent, from + (to - from) * Number(m[2]) / 100);
                    const speed = line.match(/\|\s*([\d.]+ \w+\/s)/);
                    onProgress?.(percent, m[1].toLowerCase(), speed ? speed[1] : "");
                } else if (!m) {
                    messages.push(line);
                }
            }
        });

        child.on("error", err => { children.delete(child); resolve({ code: 1, error: err.message }); });
        child.on("close", code => {
            children.delete(child);
            const important = messages.filter(l => /^(fatal|error|ERROR)/.test(l));
            resolve({ code, error: (important.length ? important : messages).slice(-1)[0] || `git exited with code ${code}` });
        });
    });
}

export function targetPath(dir, repo) {
    return path.join(dir, repo.folder, ...repo.fullName.split("/"));
}

function isGitRepo(dir) {
    return fs.existsSync(path.join(dir, ".git"));
}

function isNonEmptyDir(dir) {
    try { return fs.readdirSync(dir).length > 0; } catch { return false; }
}

/**
 * Clones (or updates) `repos` into `dir`, showing an overall progress bar plus one bar per active clone.
 *
 * Each repo must carry `session` (with `gitAuth`/`hosts`) and `folder` (top-level folder name for its provider).
 */
export async function downloadAll(repos, { dir, concurrency, method, existing }) {
    const isTTY = process.stdout.isTTY;
    const started = Date.now();
    const children = new Set();
    const results = [];
    const stats = { cloned: 0, updated: 0, skipped: 0, failed: 0 };
    const queue = repos.map(repo => ({ repo, attempt: 1 }));

    const multibar = isTTY ? new cliProgress.MultiBar({
        hideCursor: true,
        clearOnComplete: false,
        stopOnComplete: false,
        forceRedraw: true,
        fps: 12,
        format: (options, params, payload) => {
            const frame = SPINNER[Math.floor(Date.now() / 80) % SPINNER.length];
            if (payload.kind === "total") {
                const pct = String(Math.floor(params.progress * 100)).padStart(3);
                const elapsed = Date.now() - started;
                const eta = params.value > 0 && params.value < params.total
                    ? formatDuration(elapsed / params.value * (params.total - params.value)) : "—";
                return `  ${c.brand.bold("Total")}  ${bar(params.progress, 30, c.brand)} ${c.bold(pct + "%")}  ` +
                    `${c.bold(`${params.value}/${params.total}`)}  ` +
                    `${icons.ok} ${stats.cloned}  ${icons.update} ${stats.updated}  ${icons.skip} ${stats.skipped}  ${icons.err} ${stats.failed}  ` +
                    c.dim(`· ${formatDuration(elapsed)} elapsed · ETA ${eta}`);
            }
            if (!payload.name) return c.dim("  · idle");
            const pct = String(Math.floor(params.progress * 100)).padStart(3);
            const detail = [payload.stage, payload.speed].filter(Boolean).join(" · ");
            return `  ${c.accent(frame)} ${fit(payload.name, NAME_WIDTH)} ${bar(params.progress, BAR_WIDTH, c.accent)} ${pct}% ${c.dim(detail)}`;
        },
    }) : null;

    const log = line => (multibar ? multibar.log(line + "\n") : console.log(line));
    const totalBar = multibar?.create(repos.length, 0, { kind: "total" });
    const workerCount = Math.max(1, Math.min(concurrency, repos.length));
    const workerBars = multibar ? Array.from({ length: workerCount }, () => multibar.create(100, 0, { kind: "worker" })) : [];

    const onSigint = () => {
        children.forEach(ch => ch.kill("SIGTERM"));
        multibar?.stop();
        console.log("\n" + c.warn("Interrupted. Partially cloned repositories were removed by git; re-run to resume."));
        process.exit(130);
    };
    process.once("SIGINT", onSigint);

    const finish = (repo, status, extra = {}) => {
        stats[status]++;
        results.push({ repo, status, ...extra });
        totalBar?.increment();
        const label = `${repo.folder}/${repo.fullName}`;
        if (status === "cloned") log(`${icons.ok} ${label}`);
        else if (status === "updated") log(`${icons.update} ${label} ${c.dim(extra.note || "updated")}`);
        else if (status === "skipped") log(`${icons.skip} ${c.dim(`${label} (already downloaded)`)}`);
        else log(`${icons.err} ${label} ${c.err(extra.error)}`);
        if (!isTTY) console.log(c.dim(`  ${results.length}/${repos.length}`));
    };

    const worker = async idx => {
        const wbar = workerBars[idx];
        while (queue.length) {
            const { repo, attempt } = queue.shift();
            const target = targetPath(dir, repo);
            const env = gitEnv(repo.session, method);
            const name = repo.fullName + (attempt > 1 ? " (retry)" : "");
            wbar?.update(0, { name, stage: "starting", speed: "" });
            const onProgress = (pct, stage, speed) => wbar?.update(Math.floor(pct), { name, stage, speed });

            let outcome;
            if (isGitRepo(target)) {
                if (existing === "skip") {
                    finish(repo, "skipped", { path: target });
                    continue;
                }
                const res = await runGit(["fetch", "--all", "--prune", "--progress"], { cwd: target, env, onProgress, children });
                if (res.code === 0) {
                    const ff = await runGit(["merge", "--ff-only", "--quiet", "@{u}"], { cwd: target, env, children });
                    outcome = { status: "updated", note: ff.code === 0 ? "updated" : "fetched (could not fast-forward)" };
                } else {
                    outcome = { status: "failed", error: res.error };
                }
            } else if (isNonEmptyDir(target)) {
                outcome = { status: "failed", error: "folder exists but is not a git repository" };
            } else {
                const url = method === "ssh" ? repo.sshUrl : repo.httpsUrl;
                if (!url) {
                    outcome = { status: "failed", error: `no ${method.toUpperCase()} clone URL available` };
                } else {
                    fs.mkdirSync(path.dirname(target), { recursive: true });
                    const res = await runGit(["clone", "--progress", url, target], { env, onProgress, children });
                    outcome = res.code === 0 ? { status: "cloned" } : { status: "failed", error: res.error };
                }
            }

            if (outcome.status === "failed" && attempt === 1 && !/not a git repository|no .* clone URL/.test(outcome.error)) {
                queue.push({ repo, attempt: 2 });
                continue;
            }
            finish(repo, outcome.status, { ...outcome, path: target });
        }
        wbar?.update(0, { name: "" });
    };

    await Promise.all(Array.from({ length: workerCount }, (_, i) => worker(i)));
    workerBars.forEach(b => multibar.remove(b));
    multibar?.stop();
    process.removeListener("SIGINT", onSigint);

    return { results, stats, duration: Date.now() - started };
}

export { formatDuration };
