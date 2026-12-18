import {build} from "esbuild";
import {createHash} from "node:crypto";
import {readFileSync, writeFileSync} from "node:fs";
import {bundleOptions} from "./bundle-options.mjs";

const entryPoints = Object.fromEntries(Object.entries(bundleOptions.entryPoints)
  .filter(([key]) => /\.(web|request|image)$/.test(key)));
entryPoints["SiriLLM.display"] = "src/display.entry.mjs";
entryPoints["SiriLLM.schedule"] = "src/schedule.entry.mjs";
await build({...bundleOptions, outdir:"scripts", entryPoints});
const checks = Object.keys(entryPoints).sort().map(key => {
  const name = key + ".js";
  const script = readFileSync("scripts/" + name);
  new Function(script.toString());
  return createHash("sha256").update(script).digest("hex") + "  " + name;
});
writeFileSync("scripts/SHA256SUMS",checks.join("\n")+"\n");
