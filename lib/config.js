import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

let explicitDir = null;

export function setConfigDir(dir) {
    explicitDir = path.resolve(dir);
}

/**
 * Folders searched for `<provider>-config.json`, in order: `--config-dir` (if given, only that one), otherwise the
 * current directory, the tool's own folder and the home directory.
 */
function searchDirs() {
    if (explicitDir) return [explicitDir];
    return [...new Set([process.cwd(), PACKAGE_DIR, os.homedir()])];
}

/**
 * Path of the existing config file, or where a new one should be created (the first search folder).
 * Both `<provider>-config.json` and the hidden `.<provider>-config.json` are recognized in every folder.
 */
export function configPath(provider) {
    const name = `${provider}-config.json`;
    const dirs = searchDirs();
    const found = dirs
        .flatMap(d => [path.join(d, name), path.join(d, "." + name)])
        .find(f => fs.existsSync(f));
    return found || path.join(dirs[0], name);
}

/**
 * Reads `<provider>-config.json` (e.g. `github-config.json`). Returns `{}` when missing or unreadable.
 * `access_token` / `password` are accepted as aliases of `token`.
 */
export function loadConfig(provider) {
    try {
        const data = JSON.parse(fs.readFileSync(configPath(provider), "utf8")) || {};
        if (!data.token) data.token = data.access_token || data.password;
        return data;
    } catch {
        return {};
    }
}

/**
 * Writes `<provider>-config.json` readable only by the current user, since it holds a token.
 */
export function saveConfig(provider, data) {
    const file = configPath(provider);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch {}
    return file;
}
