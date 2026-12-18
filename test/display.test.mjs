import assert from "node:assert/strict";
import {test} from "node:test";
import vm from "node:vm";
import {build} from "esbuild";
import {bundleOptions} from "../bundle-options.mjs";
import {createShadowrocket} from "./platform-env.mjs";

const {outputFiles:[file]}=await build({...bundleOptions,entryPoints:["src/display.entry.mjs"],write:false});
const original={id:"fixture",name:"old",extra:{untouched:true}};
test("设置页只改显示名，支持原账号、自定义、品牌和模型余额",async()=>{
	const env=createShadowrocket();
	let calls=0;
	env.globals.$httpClient.get=(req,cb)=>{
		calls++;
		assert.equal(req.url,"https://api.deepseek.com/user/balance");
		cb(null,{status:calls===1?200:503,headers:{}},JSON.stringify({balance_infos:[{total_balance:"12.3",currency:"CNY"}]}));
	};
	async function run(mode,body=JSON.stringify(original),status="HTTP/1.1 200 OK"){
		env.store.set("SiriLLMSettings", JSON.stringify({Provider:"deepseek",DeepSeekKey:"mock",DeepSeekModel:"deepseek-flash",DisplayMode:mode,DisplayName:"小助手"}));
		env.done.length=0;
		vm.runInNewContext(file.text,{...env.globals,$response:{body,status},console:{log(){}}});
		const out=await env.waitDone();
		return out.body ? JSON.parse(out.body) : null;
	}
	for(const mode of [undefined,"original","other"]) assert.equal(await run(mode),null);
	assert.deepEqual(await run("custom"),{...original,name:"小助手"});
	assert.deepEqual(await run("brand"),{...original,name:"Siri Personal · DeepSeek"});
	assert.equal(await run("balance","{}",200),null);
	assert.equal(await run("balance","not json"),null);
	assert.equal(await run("balance",undefined,401),null);
	assert.equal(calls,0);
	assert.deepEqual(await run("balance"),{...original,name:"DeepSeek Flash · ¥12.30"});
	assert.deepEqual(await run("balance"),{...original,name:"DeepSeek Flash"});
	assert.equal(calls,2);
});
