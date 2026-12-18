import {execFileSync} from "node:child_process";
import {readFileSync, writeFileSync} from "node:fs";
import assert from "node:assert/strict";
import {renderShadowrocket} from "./src/module.mjs";

const repo = process.argv[2] || "";
assert.match(repo, /^[a-z\d-]+\/[\w.-]+$/i, "请提供 GitHub 用户名/仓库名");
const git = (...args) => execFileSync("git", args, {encoding:"utf8"}).trim();
const sha = git("rev-parse","HEAD");
assert.match(sha,/^[a-f\d]{40}$/);
const {version} = JSON.parse(readFileSync("package.json","utf8"));
const date = git("show","-s","--format=%ci",sha).slice(0,19);
const scriptBase = "https://raw.githubusercontent.com/"+repo+"/"+sha+"/scripts";
const content = renderShadowrocket({version, date, scriptBase})
  .replace(/^SiriLLM\.account = type=http-request,(.*)$/m, (_,options) =>
    "SiriLLM.display = type=http-response,requires-body=true,max-size=65536,"+options.replace("SiriLLM.account.js","SiriLLM.display.js"))
  .replace("[Script]", "[Script]\nSiriLLM.schedule = type=http-request,pattern=^https:\\/\\/siri-personal\\.invalid\\/plan$,script-path="+scriptBase+"/SiriLLM.schedule.js,requires-body=true,max-size=8192,timeout=35,engine=webview")
  .replace("hostname = %APPEND% ", "hostname = %APPEND% siri-personal.invalid, ")
  .replace(/^#!name=.*/m, "#!name=Siri Personal · v" + version)
  .replace(/^#!desc=.*/m, "#!desc=Siri 对话统计、耗时和 Token 用量。设置 > 千问 > 反馈与申诉。请勿与其他 Siri 大模型模块同时启用。")
  .replace(/^#!author=.*/m, "#!author=Siri Personal · upstream baby");
assert.equal([...content.matchAll(/script-path=/g)].length,5);
for(const part of ["request","web","image","display","schedule"]){
  const file = "SiriLLM."+part+".js";
  assert.ok(content.includes("script-path="+scriptBase+"/"+file+","));
  assert.equal(git("show",sha+":scripts/"+file),readFileSync("scripts/"+file,"utf8").trim());
}
writeFileSync("Siri-Personal.sgmodule",content);
console.log("https://raw.githubusercontent.com/"+repo+"/main/Siri-Personal.sgmodule");
