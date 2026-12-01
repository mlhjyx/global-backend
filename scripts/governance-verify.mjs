#!/usr/bin/env node

import { readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  renderProviderRegistry,
  renderReleaseBundle,
} from "./governance-contracts.mjs";
import {
  readRepoRegularFile,
  resolveRepoOutputFile,
} from "./governance-path-contracts.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PROVIDER_REGISTRY = "docs/governance/provider-registry.json";
const PROVIDER_DOCUMENT = "docs/backend/provider-registry.md";

function absolute(repoPath) {
  return resolve(ROOT, repoPath);
}

async function readJson(repoPath) {
  return JSON.parse(await readFile(absolute(repoPath), "utf8"));
}

function optionValue(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

async function generateProviderDocument() {
  const registry = await readJson(PROVIDER_REGISTRY);
  await writeFile(absolute(PROVIDER_DOCUMENT), renderProviderRegistry(registry));
  console.log(`Generated ${PROVIDER_DOCUMENT} from ${PROVIDER_REGISTRY}.`);
}

async function generateReleaseDocument(args) {
  const input = optionValue(args, "--input");
  if (!input) throw new Error("render-release requires --input <bundle.release.json>");
  const bundle = JSON.parse((await readRepoRegularFile(ROOT, input)).toString("utf8"));
  const output =
    optionValue(args, "--output") ?? input.replace(/\.release\.json$/, ".md");
  if (output === input) {
    throw new Error("render-release input must end with .release.json or provide --output");
  }
  const outputFile = await resolveRepoOutputFile(ROOT, output);
  await writeFile(outputFile, renderReleaseBundle(bundle));
  console.log(`Generated ${output} from ${input}.`);
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === "generate-provider-doc") return generateProviderDocument();
  if (command === "render-release") return generateReleaseDocument(args);
  throw new Error(`unknown command: ${command}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
