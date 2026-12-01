import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import { createRequire } from "node:module";
import { select, checkbox, confirm, input } from "@inquirer/prompts";
import cliProgress from "cli-progress";

import { setConfigDir } from "./config.js";
import { downloadAll, targetPath, formatDuration } from "./downloader.js";
import { banner, section, c, icons, info, success, warn, error, withSpinner } from "./ui.js";
import github from "./providers/github.js";
import bitbucket from "./providers/bitbucket.js";
import gitlab from "./providers/gitlab.js";
import gitea from "./providers/gitea.js";

const pkg = createRequire(import.meta.url)("../package.json");

const PROVIDERS = [
    { value: github, name: "GitHub", description: "github.com — personal account, organizations, collaborations" },
    { value: bitbucket, name: "Bitbucket", description: "bitbucket.org — all your workspaces" },
    { value: gitlab, name: "GitLab", description: "gitlab.com or a self-hosted GitLab instance" },
    { value: gitea, name: "Gitea / Forgejo / Codeberg", description: "codeberg.org or any Gitea/Forgejo instance" },
];

const ORG_WORD = { github: "organization", bitbucket: "workspace", gitlab: "group", gitea: "organization" };

const TYPES = [
    { value: "all", name: "All repositories", test: () => true },
    { value: "public", name: "Public only", test: r => !r.private },
    { value: "private", name: "Private only", test: r => r.private },
    { value: "sources", name: "Sources only (no forks)", test: r => !r.fork },
    { value: "forks", name: "Forks only", test: r => r.fork },
];

const HELP = `
${c.bold("Usage:")} repository-downloader [options]

Interactively download all your repositories from GitHub, Bitbucket, GitLab and Gitea/Forgejo.

${c.bold("Options:")}
  -d, --dir <path>          Where to download repositories (default: ./downloads)
  -c, --concurrency <n>     Number of parallel downloads (asked if omitted)
      --config-dir <path>   Where to read/write *-config.json credential files (default: current directory)
  -h, --help                Show this help
  -v, --version             Show the version

Credentials are stored in github-config.json, bitbucket-config.json, gitlab-config.json and gitea-config.json.
`;

function plural(n, word) {
    if (n === 1) return `${n} ${word}`;
    return `${n} ${word.endsWith("y") ? word.slice(0, -1) + "ies" : word + "s"}`;
}

function count(n) {
    return c.dim(`(${n})`);
}

function folderFor(provider, session) {
    if (!session.host) return provider.id;
    const host = new URL(session.host).hostname;
    return provider.id === "gitlab" && host === "gitlab.com" ? "gitlab" : host;
}

function hasCommand(cmd) {
    return spawnSync(process.platform === "win32" ? "where" : "which", [cmd], { stdio: "ignore" }).status === 0;
}

async function chooseRepos(provider) {
    section(provider.name);
    const session = await provider.login();
    const folder = folderFor(provider, session);

    const { repos, emptyOwners } = await withSpinner(
        `Fetching your ${provider.name} repositories`,
        update => provider.listRepos(session, update),
        { successText: r => `Found ${c.bold(plural(r.repos.length, "repository"))} you have access to` }
    );

    if (!repos.length) {
        warn(`No repositories found on ${provider.name}.`);
        return [];
    }

    // 1. What kind of repositories?
    const type = await select({
        message: "What kind of repositories do you want?",
        choices: TYPES.map(t => {
            const n = repos.filter(t.test).length;
            return { value: t.value, name: `${t.name} ${count(n)}`, disabled: n ? false : "(none)" };
        }),
    });
    const typeTest = TYPES.find(t => t.value === type).test;
    let filtered = repos.filter(typeTest);

    const archivedCount = filtered.filter(r => r.archived).length;
    let includeArchived = true;
    if (archivedCount) {
        includeArchived = await confirm({ message: `Include archived repositories? ${count(archivedCount)}`, default: true });
        if (!includeArchived) filtered = filtered.filter(r => !r.archived);
    }

    // 2. From which accounts / organizations?
    const owners = new Map();
    for (const r of filtered) {
        if (!owners.has(r.owner)) owners.set(r.owner, { owner: r.owner, kind: r.ownerKind, repos: [] });
        owners.get(r.owner).repos.push(r);
    }
    const orgWord = ORG_WORD[provider.id];
    const kindOrder = { you: 0, org: 1, collaborator: 2 };
    const ownerList = [...owners.values()].sort((a, b) => kindOrder[a.kind] - kindOrder[b.kind] || a.owner.localeCompare(b.owner));
    const mine = filtered.filter(r => r.ownerKind === "you");
    const orgRepos = filtered.filter(r => r.ownerKind === "org");
    const orgCount = ownerList.filter(o => o.kind === "org").length;

    let selected = filtered;
    if (ownerList.length > 1) {
        const scope = await select({
            message: `From which accounts and ${orgWord}s?`,
            choices: [
                { value: "all", name: `Everything — my account and all ${orgWord}s ${count(filtered.length)}` },
                { value: "mine", name: `Only my personal repositories ${count(mine.length)}`, disabled: mine.length ? false : "(none)" },
                { value: "orgs", name: `Only ${orgWord}s (${plural(orgCount, orgWord)}) ${count(orgRepos.length)}`, disabled: orgRepos.length ? false : "(none)" },
                { value: "pick", name: `Let me pick specific accounts / ${orgWord}s…` },
            ],
        });

        if (scope === "mine") selected = mine;
        else if (scope === "orgs") selected = orgRepos;
        else if (scope === "pick") {
            const kindLabel = { you: c.ok("you"), org: c.accent(orgWord), collaborator: c.warn("collaborator") };
            const picked = await checkbox({
                message: `Select the accounts / ${orgWord}s to download from`,
                pageSize: 15,
                instructions: c.dim(" (space to toggle, a to toggle all, enter to confirm)"),
                choices: ownerList.map(o => ({
                    value: o.owner,
                    name: `${o.owner} ${c.dim("·")} ${kindLabel[o.kind]} ${count(o.repos.length)}`,
                    checked: o.kind === "you",
                })),
                validate: v => (v.length ? true : "Select at least one account"),
            });
            selected = filtered.filter(r => picked.includes(r.owner));
        }
    } else if (ownerList.length === 1) {
        info(`All matching repositories belong to ${c.accent(ownerList[0].owner)}.`);
    }
    if (emptyOwners?.length) {
        info(c.dim(`No matching repositories in: ${emptyOwners.join(", ")}`));
    }

    // 3. Extra: repositories the user contributed to (GitHub only).
    if (provider.supportsContributions) {
        const wantContrib = await confirm({
            message: "Also download repositories (owned by others) where you opened pull requests?",
            default: false,
        });
        if (wantContrib) {
            const known = new Set(selected.map(r => r.fullName.toLowerCase()));
            const contrib = await withSpinner(
                "Searching your pull requests",
                update => provider.listContributions(session, update, known),
                { successText: r => `Found ${r.length} additional repositories from your pull requests` }
            ).catch(() => []);
            selected = selected.concat(contrib.filter(r => typeTest(r) && (includeArchived || !r.archived)));
        }
    }

    selected.forEach(r => { r.session = session; r.folder = folder; });
    success(`${c.bold(selected.length)} ${provider.name} repositories selected`);
    return selected;
}

async function importGitStats(done) {
    if (!done.length || !hasCommand("git-stats-importer")) return;
    section("git-stats");
    const doImport = await confirm({ message: `Import the commits of ${done.length} repositories into git-stats?`, default: false });
    if (!doImport) return;
    const emails = await input({ message: "Only import commits from these emails (comma separated, leave empty for your git email):" });
    const args = emails.trim() ? ["-e", emails.trim()] : [];

    const progress = new cliProgress.SingleBar({
        format: `  ${c.brand("Importing")} {bar} {percentage}% | {value}/{total} | {name}`,
        barCompleteChar: "█", barIncompleteChar: "░", hideCursor: true,
    });
    progress.start(done.length, 0, { name: "" });
    let failed = 0;
    for (const r of done) {
        progress.update({ name: r.repo.fullName });
        const code = await new Promise(resolve => {
            spawn("git-stats-importer", args, { cwd: r.path, stdio: "ignore" }).on("close", resolve).on("error", () => resolve(1));
        });
        if (code !== 0) failed++;
        progress.increment();
    }
    progress.stop();
    failed ? warn(`git-stats import finished, ${failed} repositories failed.`) : success("git-stats import finished.");
}

export async function run(argv = process.argv.slice(2)) {
    const { values: opts } = parseArgs({
        args: argv,
        options: {
            dir: { type: "string", short: "d" },
            concurrency: { type: "string", short: "c" },
            "config-dir": { type: "string" },
            help: { type: "boolean", short: "h" },
            version: { type: "boolean", short: "v" },
        },
    });

    if (opts.help) return console.log(HELP);
    if (opts.version) return console.log(pkg.version);
    if (opts["config-dir"]) setConfigDir(opts["config-dir"]);

    banner(pkg.version);

    if (!hasCommand("git")) {
        error("git is not installed or not in your PATH. Please install git first: https://git-scm.com/downloads");
        process.exitCode = 1;
        return;
    }

    // Where are the repositories hosted?
    const providers = await checkbox({
        message: "Where do you want to download repositories from?",
        instructions: c.dim(" (space to toggle, enter to confirm)"),
        choices: PROVIDERS.map((p, i) => ({ ...p, checked: i === 0 })),
        validate: v => (v.length ? true : "Select at least one source"),
    });

    let repos = [];
    for (const provider of providers) {
        try {
            repos = repos.concat(await chooseRepos(provider));
        } catch (err) {
            if (err.name === "ExitPromptError") throw err;
            error(`${provider.name}: ${err.message}`);
            if (providers.length > 1 && !(await confirm({ message: "Continue with the other sources?", default: true }))) return;
        }
    }

    if (!repos.length) {
        warn("Nothing to download.");
        return;
    }

    // Download options
    section("Download options");
    const dir = path.resolve(opts.dir || await input({
        message: "Download repositories to:",
        default: "./downloads",
    }));

    const method = await select({
        message: "How should repositories be cloned?",
        choices: [
            { value: "https", name: "HTTPS using your saved token", description: "Works out of the box, including private repositories." },
            { value: "ssh", name: "SSH using your SSH keys", description: "Requires SSH keys added to your account(s)." },
        ],
    });

    const existingCount = repos.filter(r => fs.existsSync(path.join(targetPath(dir, r), ".git"))).length;
    let existing = "skip";
    if (existingCount) {
        existing = await select({
            message: `${plural(existingCount, "repository")} already downloaded. What should happen to them?`,
            choices: [
                { value: "skip", name: "Skip them" },
                { value: "update", name: "Update them (git fetch + fast-forward)" },
            ],
        });
    }

    let concurrency = Number(opts.concurrency);
    if (!(concurrency > 0)) {
        concurrency = await select({
            message: "How many repositories to download in parallel?",
            default: 4,
            choices: [2, 4, 8, 16].map(n => ({ value: n, name: String(n) })),
        });
    }

    // Summary
    section("Summary");
    const byFolder = new Map();
    repos.forEach(r => byFolder.set(r.folder, (byFolder.get(r.folder) || []).concat(r)));
    for (const [folder, list] of byFolder) {
        const priv = list.filter(r => r.private).length;
        const forks = list.filter(r => r.fork).length;
        console.log(`  ${icons.arrow} ${c.bold(folder.padEnd(16))} ${String(list.length).padStart(5)} repos  ` +
            c.dim(`${priv} private · ${list.length - priv} public · ${forks} forks`));
    }
    console.log(`  ${icons.arrow} ${c.bold("destination".padEnd(16))} ${c.accent(dir)}`);
    console.log();

    const go = await confirm({ message: `Start downloading ${c.bold(repos.length)} repositories?`, default: true });
    if (!go) return;

    console.log();
    const { results, stats, duration } = await downloadAll(repos, { dir, concurrency, method, existing });

    // Final report
    section("Done");
    console.log(`  ${icons.ok} ${c.bold(stats.cloned)} cloned   ${icons.update} ${c.bold(stats.updated)} updated   ` +
        `${icons.skip} ${c.bold(stats.skipped)} skipped   ${icons.err} ${c.bold(stats.failed)} failed   ` +
        c.dim(`in ${formatDuration(duration)}`));
    console.log(`  ${c.dim("Saved in")} ${c.accent(dir)}`);

    const failed = results.filter(r => r.status === "failed");
    if (failed.length) {
        console.log();
        warn(`${failed.length} repositories could not be downloaded:`);
        failed.forEach(f => console.log(`    ${icons.err} ${f.repo.folder}/${f.repo.fullName} ${c.dim("— " + f.error)}`));
        if (method === "ssh") info(c.dim("Tip: SSH failures are often caused by missing SSH keys; try the HTTPS option."));
        process.exitCode = 1;
    }

    await importGitStats(results.filter(r => r.status !== "failed"));
    console.log();
}
