import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { ensurePrivateDirectory, runtimePaths } from "../system/paths.js";

const SETTINGS_FILE = "dashboard-settings.json";

export async function loadAutoSave(): Promise<boolean> {
  const file = path.join(runtimePaths().stateDir, SETTINGS_FILE);
  try {
    const settings: unknown = JSON.parse(await fs.readFile(file, "utf8"));
    if (
      settings &&
      typeof settings === "object" &&
      "autoSave" in settings &&
      typeof settings.autoSave === "boolean"
    )
      return settings.autoSave;
    throw new Error("Auto-save must be a boolean.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}

export async function saveAutoSave(autoSave: boolean): Promise<void> {
  const { stateDir } = runtimePaths();
  await ensurePrivateDirectory(stateDir);
  const file = path.join(stateDir, SETTINGS_FILE);
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, `${JSON.stringify({ autoSave })}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
  }
}
