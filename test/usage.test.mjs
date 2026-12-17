import {surge} from "./surge-global.mjs";
import {test} from "node:test";
import assert from "node:assert/strict";
import {readUsage,priceRange,summarizeDays,updateDays} from "../src/usage.mjs";
import {readState,recordRequest,resetStats} from "../src/state.mjs";
import {normalizeValues} from "../src/settings-rules.mjs";
import {readSettings} from "../src/settings.mjs";
import {openPanel} from "./panel-harness.mjs";
import {recallConversation,rememberConversation} from "../src/session.mjs";

test("usage 只读数字，支持 OpenAI、DeepSeek、Claude 和缺失缓存明细",()=>{
	assert.deepEqual(readUsage({input_tokens:4,output_tokens:7,extra:"hidden"}),{tokens:11,usage:{input:4,output:7}});
	assert.deepEqual(readUsage({prompt_tokens:6,completion_tokens:4,prompt_cache_hit_tokens:2}),{tokens:10,usage:{input:6,output:4,hit:2}});
	assert.deepEqual(readUsage({prompt_tokens:6,completion_tokens:4,total_tokens:15}),{tokens:15});
	assert.deepEqual(readUsage({prompt_tokens:6,completion_tokens:4,prompt_tokens_details:{cached_tokens:20}}),{tokens:10,usage:{input:6,output:4}});
	assert.deepEqual(readUsage({prompt_tokens:-1,completion_tokens:4}),{});
});
test("价目按服务商、模型和缓存给出范围；第三方与旧记录不估价",()=>{
	const row={model:"deepseek-flash",provider:"deepseek",usage:{input:1e6,output:1e6,hit:1e6}};
	assert.deepEqual(priceRange(row),{low:4.02,high:8.04});
	assert.equal(priceRange({...row,provider:"relay"}),undefined);
	assert.equal(priceRange({...row,usage:undefined}),undefined);
	assert.deepEqual(priceRange({...row,model:"deepseek-v4-pro",usage:{input:1e6,output:0}}),{low:.15,high:9});
});
test("北京时间周一及跨月日界，旧版历史只补一次，放行不计入",()=>{
	const t=Date.parse("2026-12-06T16:00:00Z");
	const history=[{tokens:12,t:t-1},{tokens:24,t},{pass:true,t},{tokens:10,t:t-7*86400000}];
	const days=updateDays({history},{tokens:5,t},t);
	const x=summarizeDays({history,days},t);
	assert.equal(x.today.tokens,29);
	assert.equal(x.week.tokens,29);
	assert.equal(x.month.tokens,41);
	assert.equal(x.today.calls,2);
	assert.deepEqual(x.trend.map(d=>d.calls),[0,0,0,0,0,1,2]);
});
test("日报跨过 20 条保留上限，清除统计同步清除日报",()=>{
	surge.reset();
	for(let i=0;i<25;i++) recordRequest({ok:true,tokens:9,usage:{input:6,output:3},provider:"deepseek",model:"deepseek-flash"});
	assert.equal(readState().history.length,20);
	const summary=summarizeDays(readState()).today;
	assert.equal(summary.tokens,225);
	assert.equal(summary.input,150);
	assert.equal(summary.output,75);
	assert.equal(summary.priced,25);
	resetStats();
	assert.equal(summarizeDays(readState()).today.calls,0);
});
test("记忆时长从上次答复开始，五分钟到期",()=>{
	surge.reset();
	rememberConversation("a",[{role:"user",parts:[{type:"text",text:"hi"}]}],100);
	assert.equal(recallConversation("a",300099,300000).length,1);
	assert.equal(recallConversation("a",300100,300000).length,0);
	assert.equal(normalizeValues({PrivateMode:"2",MemoryMinutes:"-1",VoiceStyle:"x",ReplyLength:"x"}).errors.length,4);
});
test("面板偏好支持保存、切换隐私和周期，不展示已移除的账号名",async()=>{
	const panel=await openPanel({args:{Provider:"deepseek",DeepSeekKey:"test"}});
	assert.ok(!panel.app.textContent.includes("设置页账号名"));
	panel.button("本周").click();
	assert.match(panel.section("用量与费用").textContent,/近七日/);
	panel.choose(panel.select("对话偏好","人格预设"),"expert");
	panel.choose(panel.select("对话偏好","上下文记忆"),"15");
	panel.button("简短").click();
	panel.switchOf("隐私模式").click();
	panel.switchOf("联网搜索").click();
	panel.button("保存").click();
	await panel.settle();
	assert.deepEqual(readSettings(),{PrivateMode:"1",VoiceStyle:"expert",ReplyLength:"brief",MemoryMinutes:"15",WebSearch:"1"});
	assert.equal(panel.pill().text,"隐私模式");
});

test("DeepSeek 兼容开关默认关闭，未保存的测试可放弃且不更改配置",async()=>{
	const panel=await openPanel({args:{Provider:"deepseek"}});
	panel.go("模型");
	assert.equal(panel.switchOf("流式兼容"),undefined);
	panel.toggle("联网搜索");
	assert.equal(panel.switchOf("流式兼容").getAttribute("aria-checked"),"false");
	panel.switchOf("流式兼容").click();
	assert.equal(panel.switchOf("流式兼容").getAttribute("aria-checked"),"true");
	panel.button("放弃").click();
	assert.equal(panel.switchOf("流式兼容"),undefined);
	assert.deepEqual(readSettings(),{});
});
