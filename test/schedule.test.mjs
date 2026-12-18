import {test} from "node:test";
import assert from "node:assert/strict";
import {surge} from "./surge-global.mjs";
import {saveSettings} from "../src/settings.mjs";
import {handleApi} from "../src/web-api.mjs";
import {schedule,validatePlan} from "../src/schedule.mjs";

const now=new Date(2026,11,18,10);
const item={kind:"event",title:"会议",start:"2026-12-21 10:00",end:"2026-12-21 12:00"};
const parse = data=>validatePlan(JSON.stringify(data),now);
test("日程使用明确时长，未说时长时注明默认一小时，支持跨年",()=>{
	assert.deepEqual(parse(item),{...item,preview:"日程 · 会议\n2026-12-21 10:00 至 2026-12-21 12:00"});
	const result=parse({...item,start:"2026-12-31 23:30",end:undefined});
	assert.equal(result.end,"2027-01-01 00:30");
	assert.match(result.preview,/默认一小时/);
});
test("拒绝过期、不存在、结束时间倒置、非创建和非法格式",()=>{
	for(const change of [{start:"2026-12-18 10:00"},{end:item.start},{end:"2026-12-20 10:00"},{end:"2027-02-29 08:30"},{start:"tomorrow"},{kind:"delete"},{title:"\n"},{title:"取消\n已确认"}])
		assert.equal(parse({...item,...change}).kind,"error");
	for (const reply of ["null","{}","明天","[{}]"]) assert.equal(validatePlan(reply).kind,"error");
});
test("配对码可轮换和撤销，仅将本次指令交给 DeepSeek，错误不泄漏",async()=>{
	surge.reset();
	saveSettings({set:{Provider:"deepseek",DeepSeekKey:"demo",Search:"1"}});
	let calls=0;
	const phrase="明天下午三点提醒我取快递";
	const model=async(cfg,messages,options)=>{
		calls++;
		assert.equal(cfg.provider,"deepseek");
		assert.equal(options.serverTools,undefined);
		assert.deepEqual(messages,[{role:"user",parts:[{type:"text",text:phrase}]}]);
		return {text:JSON.stringify({kind:"reminder",title:"取快递",start:"2099-12-19 15:00"})};
	};
	const request=code=>({method:"POST",url:"https://siri-personal.invalid/plan",body:JSON.stringify({code,text:phrase})});
	const old=await handleApi("pair");
	const {code}=await handleApi("pair");
	assert.notEqual(code,old.code);
	assert.ok(!JSON.stringify(await handleApi("state")).includes(code));
	for(const req of [request(old.code),request(""),{...request(code),method:"GET"},{...request(code),url:"https://other.invalid/plan"}])
		assert.equal((await schedule(req,model)).kind,"error");
	assert.equal(calls,0);
	assert.equal((await schedule(request(code),model)).preview,"提醒 · 取快递\n2099-12-19 15:00");
	assert.equal(calls,1);
	assert.doesNotMatch((await schedule(request(code),()=>{throw Error(code)})).preview,new RegExp(code));
	await handleApi("pair",'{"revoke":true}');
	assert.equal((await schedule(request(code),model)).kind,"error");
	assert.equal(calls,1);
});

import vm from "node:vm";
import {readFileSync} from "node:fs";
test("发布脚本在代理模拟环境中处理已配对请求，不外传配对码或写入对话",async()=>{
	surge.reset();
	saveSettings({set:{Provider:"deepseek",DeepSeekKey:"demo",DeepSeekModel:"deepseek-flash"}});
	const {code}=await handleApi("pair");
	const before=[...surge.store];
	const requests=[];
	const ctx={...surge.globals,setTimeout,clearTimeout,console:{log(){}},
		$request:{method:"POST",url:"https://siri-personal.invalid/plan",body:JSON.stringify({code,text:"明天中午提醒我吃饭"})},
		$httpClient:{post(opts,cb){
			requests.push(opts);
			const content=JSON.stringify({kind:"reminder",title:"吃饭",start:"2099-12-19 12:00"});
			cb(null,{status:200,headers:{}},JSON.stringify({choices:[{message:{content}}]}));
		}}};
	vm.runInNewContext(readFileSync(new URL("../scripts/SiriLLM.schedule.js",import.meta.url),"utf8"),ctx);
	const {response}=await surge.waitDone();
	assert.equal(requests.length,1);
	assert.ok(!JSON.stringify(requests).includes(code));
	assert.equal(JSON.parse(response.body).kind,"reminder");
	assert.deepEqual([...surge.store],before);
});
