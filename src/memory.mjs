import { Storage } from "./deps.mjs";

const KEY = "SiriPersonalMemory1";
const size = value => encodeURIComponent(JSON.stringify(value)).replace(/%../g,"x").length;
const sensitive = /\u5bc6\u7801|\u53e3\u4ee4|\u5bc6\u94a5|\u9a8c\u8bc1\u7801|\u8eab\u4efd\u8bc1|\u94f6\u884c\u5361|sk-[\w-]{8,}|\d{11,}/i;

export function parseNotes(text) {
	if (typeof text !== "string") throw Error("记忆格式错误");
	const notes = new Map();
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		const match = /^([^:\uff1a]{1,24})[:\uff1a](.+)$/.exec(line.trim());
		const key = match?.[1].trim(), value = match?.[2].trim();
		if (!key || !value || value.length > 120) throw Error("每行填写「关键词：内容」，分别最多 24 和 120 字");
		if (sensitive.test(line)) throw Error("请勿保存敏感信息");
		if (notes.has(key.toLowerCase())) throw Error("关键词重复，请先合并");
		notes.set(key.toLowerCase(), key+"："+value);
	}
	const items = [...notes.values()];
	if (items.length > 32 || size(items) > 8192) throw Error("记忆已超限，请先整理，最多 32 条、8192 字节");
	return items;
}

export function readNotes(store = Storage) {
	const items = store.getItem(KEY, []);
	if (!Array.isArray(items) || JSON.stringify(parseNotes(items.join("\n"))) !== JSON.stringify(items)) throw Error("记忆数据异常");
	return { text:items.join("\n"), count:items.length, bytes:size(items) };
}

export function saveNotes(before, text, store = Storage) {
	const items = parseNotes(text);
	if (readNotes(store).text !== before) throw Error("记忆已变动，请重新打开后再编辑");
	if (!store.setItem(KEY,items) || readNotes(store).text !== items.join("\n")) throw Error("记忆写入未确认，请重新查看");
	return readNotes(store);
}

// 转写预览仅在用户开启后附在最后一次识别状态里。
const STATUS = KEY + "Status";
export function noteStatus(store = Storage) {
	const last = store.getItem(STATUS);
	return last && Number.isFinite(last.at) ? last : null;
}

export function clearPreview() {
	const last = noteStatus();
	if (last?.preview) Storage.setItem(STATUS,{at:last.at,result:last.result});
}

const command = new RegExp("^(?:Siri[,，、:：\\s]*)?(?:问千问[，, ]*)?(?:请|麻烦)?(?:帮我|给我|替我)?(?:记住一下|记住|记一下|记下来|记下|保存到长期记忆)[，,、：:。\\s]*(.*)$","i");
const phone = new RegExp("^(?:我的|我用的|我使用的)?手机(?:的)?(?:型号|机型)?$");
const split = new RegExp("^(.+?)(?:是|[，,：:]是?|用的是|使用的是)(.+)$");

export function memoryCommand(query, enabled, store = Storage, test = false) {
	const match = command.exec(query.trim());
	if (!match) return null;
	if (enabled === "paused") return "隐私模式下不保存记忆。";
	if (!enabled) return null;
	const pair = split.exec(match[1].replace(/[\u3002\uff01!]$/, ""));
	if (!pair) return "请说记住，再说关键词和内容，例如记住，手机是苹果手机。";
	const label = pair[1].trim().replace(/^\u6211\u7684/,"").trim();
	const key = phone.test(label) ? "手机" : label;
	const value = pair[2].trim();
	if (!key || !value) return "请说完整的关键词和内容。";
	try {
		const {text} = readNotes(store);
		if (test) {
			parseNotes(text+"\n"+key+"："+value);
			return "可保存 · "+key+"："+value;
		}
		saveNotes(text,text+"\n"+key+"："+value,store);
		return "已存到本地长期记忆。";
	} catch (error) {
		return "无法保存。" + (error.message?.startsWith("记忆") || error.message?.startsWith("请勿") || error.message?.startsWith("关键词") ? error.message : "请在提示词页检查记忆。");
	}
}

export function handleMemory(query, enabled, store = Storage, preview = false) {
	const result = memoryCommand(query,enabled,store);
	if (enabled === true) {
		try {
			store.setItem(STATUS,{at:Date.now(),...(preview && !sensitive.test(query) && {preview:query.slice(0,100)}),result:result || "普通对话，未识别为记忆口令"});
		} catch { /* 诊断写入失败不影响回答 */ }
	}
	return result;
}

export function recallNotes(query, store = Storage) {
	const lines = readNotes(store).text.split("\n").filter(Boolean);
	return lines.filter(line => {
		const key = line.split("：")[0];
		return key === "通用" || (phone.test(key) && query.includes("手机")) || query.toLowerCase().includes(key.toLowerCase());
	}).sort((a,b) => Number(b.startsWith("通用："))-Number(a.startsWith("通用："))).slice(0,3);
}
