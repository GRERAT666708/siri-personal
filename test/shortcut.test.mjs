import assert from "node:assert/strict";
import {test} from "node:test";
import {openPanel} from "./panel-harness.mjs";
import {runClient} from "./fake-dom.mjs";
import {client} from "../src/web-client.mjs";
import {handleApi} from "../src/web-api.mjs";
import {rememberConversation,latestAnswer} from "../src/session.mjs";

const store = (id,text,feature,t=Date.now()) => rememberConversation(id,[
	{role:"user",parts:[{type:"text",text:"private question"}]},
	{role:"assistant",parts:[{type:"text",text}]}
],t,60000,feature);

test("仅在用户请求时返回最新有效 Siri 回答，排除旧版、视觉和写作", async()=>{
	const now=Date.now();
	await openPanel({seed:()=>{
		store("one","old","chat",now-300);
		store("two","yes","chat",now-100);
		store("three","vision","vision",now-70);
		store("four","legacy",undefined,now-50);
		store("five","compose","compose",now);
	}});
	assert.equal(latestAnswer(100,now),"");
	assert.equal(latestAnswer(101,now),"yes");
	assert.deepEqual(await handleApi("answer"),{ok:true,text:"yes"});
	assert.ok(!JSON.stringify(await handleApi("state")).includes('"yes"'));
});

test("隐私模式阻止读取，手动输入仍可用", async()=>{
	const panel=await openPanel({args:{PrivateMode:"1"},seed:()=>store("id","secret","chat")});
	assert.ok(!panel.hasButton("读取最近回答"));
	assert.ok(panel.hasButton("确认运行"));
	await assert.rejects(handleApi("answer"),/隐私模式/);
});

test("快捷指令先预览，取消不跳转，确认后仅传编辑过的文字",async()=>{
	const location={};
	let approved=false;
	const panel=await openPanel({seed:()=>store("id","answer","chat"),
		runner:env=>runClient(client,{...env,globals:{location,window:{confirm:()=>approved}}})});
	const card=panel.section("快捷指令");
	const text=card.querySelector("textarea");
	panel.button("读取最近回答").click();
	await panel.settle();
	assert.equal(text.value,"answer");
	text.value="早上 & 下午?#\n😀";
	card.querySelector("input").value="收藏&测";
	panel.button("确认运行").click();
	assert.equal(location.href,undefined);
	approved=true;
	panel.button("确认运行").click();
	const url=new URL(location.href);
	assert.equal(url.protocol,"shortcuts:");
	assert.equal(url.host,"run-shortcut");
	assert.deepEqual([...url.searchParams],[["name","收藏&测"],["input","text"],["text",text.value]]);
});

test("系统分享仅由用户点击发起，清空后不能重复分享",async()=>{
	const shared=[];
	const panel=await openPanel({runner:env=>runClient(client,{...env,globals:{navigator:{share:async item=>shared.push(item)}}})});
	panel.section("快捷指令").querySelector("textarea").value="会议";
	assert.equal(shared.length,0);
	panel.button("系统分享").click();
	panel.section("快捷指令").findAll(item=>item.textContent==="清空" && item.tagName==="BUTTON")[0].click();
	panel.button("系统分享").click();
	assert.equal(JSON.stringify(shared),'[{"text":"会议"}]');
});
