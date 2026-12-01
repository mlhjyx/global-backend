#!/usr/bin/env node

import { readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { renderProviderRegistry } from "./governance-contracts.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PROVIDER_REGISTRY = "docs/governance/provider-registry.json";
const PROVIDER_DOCUMENT = "docs/backend/provider-registry.md";

function absolute(repoPath) {
  return resolve(ROOT, repoPath);
}

async function readJson(repoPath) {
  return JSON.parse(await readFile(absolute(repoPath), "utf8"));
}

async function generateProviderDocument() {
  const registry = await readJson(PROVIDER_REGISTRY);
  await writeFile(absolute(PROVIDER_DOCUMENT), renderProviderRegistry(registry));
  console.log(`Generated ${PROVIDER_DOCUMENT} from ${PROVIDER_REGISTRY}.`);
}

async function main() {
  const [command] = process.argv.slice(2);
  if (command === "generate-provider-doc") return generateProviderDocument();
  throw new Error(`unknown command: ${command}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
