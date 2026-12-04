import { readFileSync } from "node:fs";
import { assertUuid, parseArgs, queryTsv } from "./lib/psql.mjs";

const args = parseArgs(process.argv.slice(2));
if (args.help === true) {
  console.log("node scripts/metrics/discovery-run-calls.mjs --run-id <uuid> [--show-sql]");
  process.exit(0);
}

const runId = assertUuid(args["run-id"], "--run-id");
const template = readFileSync(new URL("./discovery-run-calls.sql", import.meta.url), "utf8");
const sql = template.replaceAll(":'run_id'", `'${runId}'`);

if (args["show-sql"] === true) {
  process.stdout.write(sql);
} else {
  const [[json]] = queryTsv(sql);
  const report = JSON.parse(json);
  console.log(JSON.stringify(report, null, 2));
  if (!report.found) process.exitCode = 1;
}
