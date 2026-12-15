/**
 * settings.ts — the small plugin-owned settings file the web UI writes (currently: the UE MCP port).
 *
 * DSH keeps a plugin's configuration in the profile's `cordis.patch.yml` and asks plugins to save
 * edits there through `ctx.configEditor`. The port chosen from the composer button is a runtime
 * control, not a profile edit, so it lives in its own JSON file beside that profile instead:
 *
 *   $DSH_HOME/profiles/<profile>/dsh-unreal-engine.settings.json
 *
 * The file outranks the `port` field of the plugin row, which outranks the engine default 8000:
 *
 *   UI setting  >  plugin config `port`  >  8000
 *
 * Nothing here is required for the plugin to work: a missing, unreadable or malformed file simply
 * means "no UI override", and the config/default layers decide. Writes are atomic (temp file +
 * rename) so a crash never leaves a half-written file that would silently drop the setting.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** What the plugin persists on its own between runs. */
export interface UeBridgeSettings {
  /** UE MCP port chosen through the plugin UI; absent when the user never set one. */
  mcpPort?: number
}

/** File name inside the profile directory. */
export const SETTINGS_FILE_NAME = 'dsh-unreal-engine.settings.json'

/**
 * Read the DSH profile directory. `DSH_PROFILE_DIR` is exported for every shell a
 * profile-launched Harness starts, and the Host inherits it; the `DSH_HOME` fallbacks keep the
 * file in the same place when the plugin runs without that variable.
 */
export function settingsFilePath(): string {
  const profileDir = process.env.DSH_PROFILE_DIR
  if (profileDir !== undefined && profileDir.length > 0) return join(profileDir, SETTINGS_FILE_NAME)
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const profile = process.env.DSH_PROFILE ?? 'desktop'
  return join(home, 'profiles', profile, SETTINGS_FILE_NAME)
}

/** Accept only a real TCP port; anything else is treated as "not set". */
function readPort(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535 ? value : undefined
}

/** Read the settings file; an absent or unreadable file yields an empty object. */
export function loadSettings(): UeBridgeSettings {
  try {
    // Editors such as Notepad may save UTF-8 with a byte-order mark; JSON.parse rejects the BOM.
    const text = readFileSync(settingsFilePath(), 'utf8').replace(/^\uFEFF/, '')
    const parsed = JSON.parse(text) as UeBridgeSettings
    const mcpPort = readPort(parsed.mcpPort)
    return mcpPort === undefined ? {} : { mcpPort }
  } catch {
    return {}
  }
}

/** Replace the settings file atomically. */
export function saveSettings(settings: UeBridgeSettings): void {
  const file = settingsFilePath()
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.tmp`
  writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`, 'utf8')
  renameSync(temporary, file)
}
