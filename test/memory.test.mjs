import { test } from "node:test";
import assert from "node:assert/strict";
import { memoryCommand, readNotes, saveNotes, recallNotes } from "../src/memory.mjs";
import { needsSearch, spoken } from "../src/strategy.mjs";

function fake() {
	let value = [];
	return {getItem:()=>value,setItem:(_,next)=>{value=next;return true;}};
}
test("长期记忆限制 UTF-8 字节和条数，拒绝过期编辑，不淘汰已有条目",()=>{
	const store = fake();
	const rows = Array.from({length:32},(_,i)=>i+"：苹果🍎");
	const saved = saveNotes("",rows.join("\n"),store);
	assert.equal(saved.bytes,Buffer.byteLength(JSON.stringify(rows)));
	assert.throws(()=>saveNotes(saved.text,saved.text+"\n额外：甲",store),/超限/);
	assert.throws(()=>saveNotes(saved.text,rows.map(r=>r+"字".repeat(100)).join("\n"),store),/超限/);
	assert.throws(()=>saveNotes("","",store),/变动/);
	assert.deepEqual(readNotes(store),saved);
	assert.equal(saveNotes(saved.text,"",store).count,0);
});
test("长期记忆验证写入、去重、阻止明显敏感字段、限制发送范围",()=>{
	const store=fake();
	for (const result of [false,true]) assert.throws(()=>saveNotes("","手机：苹果",{...store,setItem:()=>result}),/写入/);
	assert.match(memoryCommand("记住密码是秘密",true,store),/无法保存/);
	assert.match(memoryCommand("记住手机是苹果",true,store),/已存/);
	assert.match(memoryCommand("记住手机是其他",true,store),/重复/);
	const {text}=readNotes(store);
	saveNotes(text,text+"\n通用：简短\n电影：喜剧\n音乐：民谣\n书籍：小说",store);
	assert.deepEqual(recallNotes("我的手机",store),["通用：简短","手机：苹果"]);
	assert.deepEqual(recallNotes("手机电影音乐书籍",store),["通用：简短","手机：苹果","电影：喜剧"]);
});
test("智能联网尊重显式选择，语音优化保留代码块",()=>{
	assert.ok(needsSearch("最新新闻"));
	assert.ok(!needsSearch("不要联网，今天聊聊音乐"));
	assert.ok(!needsSearch("为什么海水是咸的"));
	assert.equal(spoken("## **答案**"),"答案");
	assert.equal(spoken("```**代码**```"),"```**代码**```");
});

test("手机型号支持口语别名，旧条目不迁移也能召回",()=>{
	for (const text of ["Siri，记住我的手机型号是示例机","帮我记一下，我的手机是示例机","请帮我记住手机的型号是示例机"]) {
		const store=fake();
		assert.match(memoryCommand(text,true,store),/已存/);
		assert.deepEqual(recallNotes("我的手机是什么型号",store),["手机：示例机"]);
	}
	const store=fake();
	saveNotes("","手机型号：示例机",store);
	assert.deepEqual(recallNotes("我的手机是什么型号",store),["手机型号：示例机"]);
	assert.equal(memoryCommand("别记住手机是其他",true,store),null);
});
