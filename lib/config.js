import fs from "node:fs";
import path from "node:path";

let configDir = process.cwd();

export function setConfigDir(dir) {
    configDir = path.resolve(dir);
}

export function configPath(provider) {
    return path.join(configDir, `${provider}-config.json`);
}

/**
 * Reads `<provider>-config.json` (e.g. `github-config.json`). Returns `{}` when missing or unreadable.
 */
export function loadConfig(provider) {
    try {
        return JSON.parse(fs.readFileSync(configPath(provider), "utf8")) || {};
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
