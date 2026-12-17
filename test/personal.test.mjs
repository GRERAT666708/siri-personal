import "./surge-global.mjs";
import {test} from "node:test";
import assert from "node:assert/strict";
import {speechRoute} from "../src/siri.mjs";
import {parseResponse} from "../src/llm.mjs";
import {recordRequest,recordPass} from "../src/state.mjs";
import {openPanel} from "./panel-harness.mjs";

test("首问和追问分类不受历史消息影响",()=>{
 const route=(content,url)=>speechRoute({input:["问千问，上一题",content].map(content=>({type:"message",message:{role:"user",content}}))},url);
 assert.equal(route("嘿 Siri，问千问，为什么？"),"named");
 assert.equal(route([{text:"让千问讲个笑话"}]),"named");
 assert.equal(route("嘿 Siri，千问是什么"),"plain");
 assert.equal(route("为什么？","/v1/sessions/abc/responses"),"follow");
 assert.equal(route([{type:"image_url"}]),undefined);
});
test("只取服务商返回的有效总量",()=>{
 for(const total_tokens of [0,432,-1,"1024",undefined]){
  const result=parseResponse(200,JSON.stringify({choices:[{message:{content:"ok"}}],usage:{total_tokens}}));
  assert.equal(result.tokens,[0,432].includes(total_tokens)?total_tokens:undefined);
 }
});
test("直问面板兼容旧记录、排除放行和写作请求",async()=>{
 const panel=await openPanel({seed(){
  const base={ok:true,model:"flash",feature:"chat",ms:1500};
  recordRequest(base);
  recordRequest({...base,route:"plain",tokens:345});
  recordRequest({...base,route:"named",ok:false});
  recordRequest({...base,feature:"compose",tokens:888});
  recordPass("chat");
 }});
 const text=panel.section("Siri 直问实验").textContent;
 assert.match(text,/未见前缀1.5 秒1 成功 \/ 1 条/);
 assert.match(text,/显式千问—0 成功 \/ 1 条/);
 assert.match(panel.section("用量与费用").textContent,/已上报 Token1,233/);
 assert.match(text,/1.5 秒 均值 · 2 次/);
});
