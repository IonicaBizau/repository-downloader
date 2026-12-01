import chalk from "chalk";
import ora from "ora";
import { input, password, confirm } from "@inquirer/prompts";
import { loadConfig, saveConfig } from "./config.js";

export const c = {
    brand: chalk.hex("#7C5CFF"),
    accent: chalk.hex("#3BA3FF"),
    ok: chalk.hex("#2ECC71"),
    warn: chalk.hex("#F5A623"),
    err: chalk.hex("#FF5C5C"),
    dim: chalk.dim,
    bold: chalk.bold,
};

export const icons = {
    ok: c.ok("✔"),
    warn: c.warn("▲"),
    err: c.err("✖"),
    skip: c.dim("↷"),
    update: c.accent("↻"),
    info: c.accent("ℹ"),
    arrow: c.brand("›"),
};

export function banner(version) {
    const title = " Repository Downloader ";
    const subtitle = `GitHub · Bitbucket · GitLab · Gitea  ·  v${version}`;
    const width = Math.max(title.length, subtitle.length) + 6;
    const center = (text, len = text.length) => {
        const left = Math.floor((width - len) / 2);
        return " ".repeat(left) + text + " ".repeat(width - len - left);
    };
    console.log();
    console.log("  " + c.brand(`╭${"─".repeat(width)}╮`));
    console.log("  " + c.brand("│") + center(chalk.bgHex("#7C5CFF").white.bold(title), title.length) + c.brand("│"));
    console.log("  " + c.brand("│") + c.dim(center(subtitle)) + c.brand("│"));
    console.log("  " + c.brand(`╰${"─".repeat(width)}╯`));
    console.log();
}

export function section(title) {
    console.log();
    console.log(c.brand.bold(`◆ ${title}`));
}

export function info(msg) { console.log(`${icons.info} ${msg}`); }
export function success(msg) { console.log(`${icons.ok} ${msg}`); }
export function warn(msg) { console.log(`${icons.warn} ${c.warn(msg)}`); }
export function error(msg) { console.log(`${icons.err} ${c.err(msg)}`); }

/**
 * Runs `task` while showing a spinner. `task` receives a function to update the spinner text.
 */
export async function withSpinner(text, task, { successText } = {}) {
    const spinner = ora({ text, color: "magenta" }).start();
    try {
        const result = await task(t => { spinner.text = t; });
        spinner.succeed(typeof successText === "function" ? successText(result) : successText || spinner.text);
        return result;
    } catch (err) {
        spinner.fail(`${spinner.text} ${c.err("— " + err.message)}`);
        throw err;
    }
}

/**
 * Loads saved credentials from `<provider>-config.json`, verifies them, and falls back to
 * prompting for new ones. Returns `{ config, account }` where `account` is whatever `verify` returns.
 */
export async function authenticate({ provider, label, fields, help, verify }) {
    const saved = loadConfig(provider);
    const hasSaved = fields.every(f => f.optional || saved[f.key]);

    if (hasSaved) {
        try {
            const account = await withSpinner(`Checking saved ${label} credentials`, () => verify(saved), {
                successText: a => `Saved ${label} credentials are valid ${c.dim(`(${a.login})`)}`,
            });
            const reuse = await confirm({ message: `Use the saved credentials for ${c.accent(account.login)}?`, default: true });
            if (reuse) return { config: saved, account };
        } catch {
            warn(`The saved ${label} credentials did not work. Let's set up new ones.`);
        }
    }

    if (help) {
        console.log();
        help.forEach(line => console.log("  " + c.dim(line)));
        console.log();
    }

    while (true) {
        const config = { ...saved };
        for (const f of fields) {
            const ask = f.secret ? password : input;
            const value = await ask({
                message: f.message,
                mask: f.secret ? "•" : undefined,
                default: f.secret ? undefined : (saved[f.key] || f.default),
                validate: v => (f.optional || v.trim() ? true : `${f.message.replace(/:$/, "")} is required`),
            });
            config[f.key] = value.trim();
        }
        try {
            const account = await withSpinner(`Verifying ${label} credentials`, () => verify(config), {
                successText: a => `Signed in to ${label} as ${c.accent(a.login)}`,
            });
            const file = saveConfig(provider, config);
            success(`Credentials saved to ${c.dim(file)}`);
            return { config, account };
        } catch {
            const retry = await confirm({ message: "Those credentials were rejected. Try again?", default: true });
            if (!retry) throw new Error(`${label} authentication cancelled`);
        }
    }
}
