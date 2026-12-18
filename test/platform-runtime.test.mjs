import assert from "node:assert/strict";
import { basename } from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { build } from "esbuild";
import { bundleOptions } from "../bundle-options.mjs";
import { bytesToBase64 } from "../src/bytes.mjs";
import { ENTRY_PATH, OAUTH_HOST, PANEL_PATH, SIRI_HOST } from "../src/constants.mjs";
import { fakePng, joinDeltas, parseFrames, reply, siriBody, startFakeProvider, startUpstream } from "./helpers.mjs";
import { createLoon, createQuantumultX, createShadowrocket, createStash } from "./platform-env.mjs";

/**
 * 在 Quantumult X、Loon、Stash、Shadowrocket 的模拟环境里跑最终打包出来的脚本（和 bundle.test.mjs 一样用发布的文件，不用源码）。
 * 模拟环境只有各自工具的全局变量；只验证脚本和各工具文档里写的接口对得上，不等于真机验证。
 */
const { outputFiles } = await build({ ...bundleOptions, write: false, logLevel: "silent" });
const code = Object.fromEntries(outputFiles.map(file => [basename(file.path), file.text]));

const SIRI_URL = `https://${SIRI_HOST}/v1/sessions/responses`;
const ask = JSON.stringify(siriBody([{ type: "text", text: "嘿Siri你好" }]));
const openaiReply = content => ({ choices: [{ message: { content } }] });
const toolCall = args => ({ choices: [{ message: { content: null, tool_calls: [{ type: "function", function: { name: "generate_image", arguments: JSON.stringify(args) } }] } }] });

/** 在沙盒里跑一个打包文件，返回 $done 收到的参数 */
function run(env, file, { argument, body, url = SIRI_URL, headers = {}, method = "POST", trigger } = {}) {
	env.done.length = 0;
	const sandbox = { ...env.globals, console: { log() {} }, $argument: argument, $trigger: trigger, $request: { url, method, headers, body } };
	vm.createContext(sandbox);
	vm.runInContext(code[file], sandbox, { filename: file });
	return env.waitDone();
}

/** Quantumult X 没有模块参数，Stash 的覆写参数要自己传 $argument：不传时设置只能是设置面板存下来的 */
const saveSettings = (env, settings) => env.store.set("SiriLLMSettings", JSON.stringify(settings));
const relaySettings = up => ({ Provider: "relay", RelayURL: `${up.url}/v1`, RelayModel: "m", RelayKey: "k" });

test("Quantumult X：请求脚本走通一次 Siri 请求，交给 $done 的是 QX 的响应形状，设置和状态都在 $prefs 里", async t => {
	const up = await startUpstream((_, res) => reply(res, openaiReply("来自 QX 的回答")));
	t.after(() => up.close());
	const qx = createQuantumultX();
	saveSettings(qx, relaySettings(up));
	const out = await run(qx, "SiriLLM.request.js", { body: ask });
	assert.equal(qx.done.length, 1);
	assert.equal(out.status, "HTTP/1.1 200 OK", "QX 要状态行，不是 { response }");
	assert.ok(!("response" in out));
	assert.match(out.headers["Content-Type"], /text\/event-stream/);
	assert.equal(joinDeltas(parseFrames(out.body)).json.content, "来自 QX 的回答");
	assert.equal(JSON.parse(qx.store.get("SiriLLM")).ok, 1);
	assert.equal(up.requests[0].headers.authorization, "Bearer k");
});

test("Quantumult X：配置没填好时，提示去设置面板补（QX 没有模块参数）", async () => {
	const qx = createQuantumultX();
	const out = await run(qx, "SiriLLM.request.js", { body: ask });
	assert.equal(joinDeltas(parseFrames(out.body)).json.content, "还没配置好\n原因：Grok 的密钥（GrokKey）没填。\n处理：请在设置面板里补上（iOS 设置 > 千问 > 反馈与申诉）。");
});

test("Quantumult X：放行 = 自己把原请求发给原服务器，响应原样交回（去掉长度和编码头），请求头和请求体照原样带上", async t => {
	const up = await startUpstream((_, res) => {
		res.writeHead(200, { "content-type": "text/event-stream", "x-upstream": "1" });
		res.end("data: 原服务器的回答\n\n");
	});
	t.after(() => up.close());
	const qx = createQuantumultX();
	qx.route = url => url.replace(`https://${SIRI_HOST}`, up.url);
	saveSettings(qx, { EnableChat: "0" });
	const headers = { Authorization: "Bearer abc", "User-Agent": "Siri (iPhone - Version 27.3.0)", Host: SIRI_HOST, "Content-Length": "999", "Accept-Encoding": "gzip", ":authority": SIRI_HOST };
	const out = await run(qx, "SiriLLM.request.js", { body: ask, headers });
	assert.equal(out.status, "HTTP/1.1 200 OK");
	assert.equal(out.body, "data: 原服务器的回答\n\n");
	assert.match(out.headers["content-type"], /text\/event-stream/);
	assert.equal(out.headers["x-upstream"], "1");
	for (const name of ["content-length", "content-encoding", "transfer-encoding", "connection"]) assert.ok(!(name in out.headers), `响应里不该带 ${name}`);
	const seen = up.requests[0];
	assert.equal(seen.method, "POST");
	assert.equal(seen.headers.authorization, "Bearer abc");
	assert.equal(seen.headers["user-agent"], "Siri (iPhone - Version 27.3.0)");
	assert.deepEqual(seen.body, JSON.parse(ask));
	assert.ok(seen.headers.host.startsWith("127.0.0.1"), "Host 不照搬");
	const sent = qx.calls[0];
	for (const name of ["Host", "Content-Length", "Accept-Encoding", ":authority"]) assert.ok(!(name in sent.headers), `转发的请求不带 ${name}`);
});

test("Quantumult X：放行时连不上原服务器，给 502，不会没有响应；看不懂的请求放行时弹通知走 $notify", async () => {
	const qx = createQuantumultX();
	qx.route = () => "http://127.0.0.1:1/v1/sessions/responses";
	saveSettings(qx, { Provider: "grok", GrokKey: "k" });
	const out = await run(qx, "SiriLLM.request.js", { body: JSON.stringify({ hello: 1 }) });
	assert.equal(out.status, "HTTP/1.1 502 Bad Gateway");
	assert.equal(out.body, "Bad Gateway");
	assert.equal(qx.notifications.length, 1);
	assert.equal(qx.notifications[0].title, "Siri 大模型");
	assert.equal(qx.notifications[0].subtitle, "请求格式看不懂，已交给千问");
});

test("Quantumult X：画图——上游给网址就用 $task.fetch 的 bodyBytes 下载，图片脚本再原样交回字节", async t => {
	const png = fakePng(640, 480, 2000);
	for (let i = 33; i < png.length; i++) png[i] = (i * 31 + 7) & 255;
	const holder = {};
	const up = await startFakeProvider({
		chat: () => ({ body: toolCall({ prompt: "a penguin", caption: "一只企鹅" }) }),
		image: () => ({ body: { data: [{ url: `${holder.url}/files/a.png` }] } }),
		file: () => ({ bytes: png, type: "image/png" }),
	});
	holder.url = up.url;
	t.after(() => up.close());
	const qx = createQuantumultX();
	saveSettings(qx, { ...relaySettings(up), ImageProvider: "relay", ImageModel: "img" });
	const out = await run(qx, "SiriLLM.request.js", { body: JSON.stringify(siriBody([{ type: "text", text: "嘿Siri让千问画一只企鹅" }])) });
	const frames = parseFrames(out.body);
	assert.equal(joinDeltas(frames).json.content, "一只企鹅");
	const url = frames.find(f => f.event.endsWith("images[].added")).data["session.response.choices[].items[].image_generator_call.images[].added"].image.url;
	assert.ok(qx.calls.some(call => call.url.endsWith("/files/a.png")));

	const served = await run(qx, "SiriLLM.image.js", { url, method: "GET" });
	assert.equal(served.status, "HTTP/1.1 200 OK");
	assert.equal(served.headers["Content-Type"], "image/png");
	assert.ok(Buffer.from(served.bodyBytes).equals(Buffer.from(png)), "图片字节一个不差");
	assert.equal(served.body, undefined, "二进制内容放在 bodyBytes 里");
});

test("Quantumult X：设置面板——「反馈与申诉」跳到面板，页面知道自己在 QX 里，接口能读到 POST 的请求体并存进 $prefs", async () => {
	const qx = createQuantumultX();
	const origin = `https://${OAUTH_HOST}`;
	const entry = await run(qx, "SiriLLM.web.js", { url: `${origin}${ENTRY_PATH}`, method: "GET" });
	assert.equal(entry.status, "HTTP/1.1 302 Found");
	const location = new URL(entry.headers.Location);
	const token = location.searchParams.get("t");
	assert.match(token, /^[0-9a-f]{32}$/);

	const page = await run(qx, "SiriLLM.web.js", { url: `${origin}${PANEL_PATH}?t=${token}`, method: "GET" });
	assert.equal(page.status, "HTTP/1.1 200 OK");
	assert.ok(page.body.includes('"app":"Quantumult X"'));

	const post = (action, body) => run(qx, "SiriLLM.web.js", { url: `${origin}${PANEL_PATH}api/${action}`, headers: { "x-siri-token": token, "sec-fetch-site": "same-origin" }, body: JSON.stringify(body) });
	const state = JSON.parse((await post("state", {})).body);
	assert.equal(state.ok, true);
	assert.equal(state.values.Provider, "grok");
	const saved = JSON.parse((await post("save", { set: { Timeout: "45" } })).body);
	assert.equal(saved.ok, true);
	assert.equal(JSON.parse(qx.store.get("SiriLLMSettings")).Timeout, "45");
});

test("Loon：$argument 是对象（值可以是数字），请求走通；本地响应还是 { response }，放行是 {}，通知走 $notification", async t => {
	const up = await startUpstream((_, res) => reply(res, openaiReply("来自 Loon 的回答")));
	t.after(() => up.close());
	const loon = createLoon();
	const argument = { ...relaySettings(up), Timeout: 60, EnableChat: "1", LogLevel: "WARN", ImageProvider: "" };
	const out = await run(loon, "SiriLLM.request.js", { body: ask, argument });
	assert.equal(out.response.status, 200);
	assert.equal(joinDeltas(parseFrames(out.response.body)).json.content, "来自 Loon 的回答");

	const passThrough = await run(loon, "SiriLLM.request.js", { body: JSON.stringify({ hello: 1 }), argument });
	assert.equal(JSON.stringify(passThrough), "{}");
	assert.equal(loon.notifications.length, 1);
	assert.equal(loon.notifications[0].subtitle, "请求格式看不懂，已交给千问");
});

test("Loon：配置没填好时，提示去 Loon 的插件参数补", async () => {
	const loon = createLoon();
	const out = await run(loon, "SiriLLM.request.js", { body: ask, argument: { Provider: "claude", ClaudeKey: "" } });
	assert.equal(joinDeltas(parseFrames(out.response.body)).json.content, "还没配置好\n原因：Claude 的密钥（ClaudeKey）没填。\n处理：请在 Loon 的插件参数里补上。");
});

/** 走一遍设置面板：入口 → 保存一项 → 恢复，返回恢复之后的存储和状态 */
async function saveThenReset(env) {
	const origin = `https://${OAUTH_HOST}`;
	const entry = await run(env, "SiriLLM.web.js", { url: `${origin}${ENTRY_PATH}`, method: "GET" });
	const token = new URL(entry.response.headers.Location).searchParams.get("t");
	const post = async (action, body) => JSON.parse((await run(env, "SiriLLM.web.js", { url: `${origin}${PANEL_PATH}api/${action}`, headers: { "x-siri-token": token, "sec-fetch-site": "same-origin" }, body: JSON.stringify(body) })).response.body);
	assert.equal((await post("save", { set: { Timeout: "45" } })).ok, true);
	assert.equal(JSON.parse(env.store.get("SiriLLMSettings")).Timeout, "45");
	assert.equal((await post("reset", {})).ok, true);
	return post("state", {});
}

test("Loon：恢复设置真的把存储项删掉（util 的 Storage 在 Loon 上删不掉）", async () => {
	const loon = createLoon();
	const state = await saveThenReset(loon);
	assert.ok(!loon.store.has("SiriLLMSettings"), "写 undefined 就是删除");
	assert.equal(state.values.Timeout, "60");
});

test("Stash：恢复设置写成空串（没有删除接口），读取仍然正常、回到默认值", async () => {
	const stash = createStash();
	const state = await saveThenReset(stash);
	assert.equal(stash.store.get("SiriLLMSettings"), "");
	assert.equal(state.ok, true);
	assert.equal(state.values.Timeout, "60");
});

test("Stash：配置没填好时提示去覆写参数或设置面板补；本地响应还是 { response }", async () => {
	const stash = createStash();
	const out = await run(stash, "SiriLLM.request.js", { body: ask });
	assert.equal(out.response.status, 200);
	assert.equal(joinDeltas(parseFrames(out.response.body)).json.content, "还没配置好\n原因：Grok 的密钥（GrokKey）没填。\n处理：请在 Stash 的覆写参数里补上，或在设置面板里补上（iOS 设置 > 千问 > 反馈与申诉）。");
});

/** 覆写里 argument 的写法被 Stash 代入后的样子：每项参数的 JSON 值，开关是 true / false */
const stashArgument = values => JSON.stringify(values);

test("Stash：覆写参数——$argument 是 JSON 文本、开关是 true / false，请求走通；关掉对话就原样放行", async t => {
	const up = await startUpstream((_, res) => reply(res, openaiReply("来自 Stash 的回答")));
	t.after(() => up.close());
	const stash = createStash();
	const values = { ...relaySettings(up), ImageProvider: "", MaxTokens: "", Timeout: "60", EnableChat: true, EnableCompose: true, EnableVision: true, EnableAccount: true, LogLevel: "WARN" };
	const out = await run(stash, "SiriLLM.request.js", { body: ask, argument: stashArgument(values) });
	assert.equal(out.response.status, 200);
	assert.equal(joinDeltas(parseFrames(out.response.body)).json.content, "来自 Stash 的回答");
	assert.equal(up.requests[0].headers.authorization, "Bearer k");

	const off = await run(stash, "SiriLLM.request.js", { body: ask, argument: stashArgument({ ...values, EnableChat: false }) });
	assert.equal(JSON.stringify(off), "{}", "关掉的原样放行");
	assert.equal(up.requests.length, 1, "放行时不再请求你的模型");
});

test("Stash：设置面板里存下的设置盖过覆写参数，清掉之后回到覆写参数", async t => {
	const up = await startUpstream((_, res) => reply(res, openaiReply("好")));
	t.after(() => up.close());
	const stash = createStash();
	const argument = stashArgument({ ...relaySettings(up), RelayModel: "from-params" });
	await run(stash, "SiriLLM.request.js", { body: ask, argument });
	saveSettings(stash, { RelayModel: "from-panel" });
	await run(stash, "SiriLLM.request.js", { body: ask, argument });
	stash.store.set("SiriLLMSettings", "");
	await run(stash, "SiriLLM.request.js", { body: ask, argument });
	assert.deepEqual(up.requests.map(request => request.body.model), ["from-params", "from-panel", "from-params"]);
});

test("Stash：值里有引号、换行、& = 和 ${args.x} 字样也原样收到", async t => {
	const up = await startUpstream((_, res) => reply(res, openaiReply("好")));
	t.after(() => up.close());
	const stash = createStash();
	const system = '回答要"简短"\n不要用 & = % + 这些字符\\，也别展开 ${args.RelayKey}';
	await run(stash, "SiriLLM.request.js", { body: ask, argument: stashArgument({ ...relaySettings(up), SystemPrompt: system }) });
	assert.ok(up.requests[0].body.messages[0].content.startsWith(`${system}\n`), "系统提示词原样放在最前面（后面会附上当前时间）");
});

test("Stash：首页磁贴和设置面板也读覆写参数，面板里没存过的项显示覆写参数里的值", async () => {
	const stash = createStash();
	const argument = stashArgument({ Provider: "relay", RelayURL: "http://127.0.0.1:9/v1", RelayModel: "m", RelayKey: "k", EnableCompose: false });
	const tile = await run(stash, "SiriLLM.panel.js", { argument });
	assert.match(tile.content, /对话 {2}中转 · m/);

	const origin = `https://${OAUTH_HOST}`;
	const entry = await run(stash, "SiriLLM.web.js", { url: `${origin}${ENTRY_PATH}`, method: "GET", argument });
	const token = new URL(entry.response.headers.Location).searchParams.get("t");
	const state = JSON.parse((await run(stash, "SiriLLM.web.js", { url: `${origin}${PANEL_PATH}api/state`, headers: { "x-siri-token": token, "sec-fetch-site": "same-origin" }, body: "{}", argument })).response.body);
	assert.equal(state.values.RelayModel, "m");
	assert.equal(state.values.EnableCompose, "0", "开关的 false 变成 0");
	assert.deepEqual(state.saved, [], "覆写参数不算面板存下的设置");
});

test("Stash：没被代入的参数模板（Stash 5.0 以前不认覆写参数）当作没有参数，设置面板里的设置照常生效", async t => {
	const up = await startUpstream((_, res) => reply(res, openaiReply("来自面板设置的回答")));
	t.after(() => up.close());
	const template = '{"Provider":${args.Provider|json},"RelayURL":${args.RelayURL|json},"EnableChat":${args.EnableChat|json}}';
	const stash = createStash();
	const broken = await run(stash, "SiriLLM.request.js", { body: ask, argument: template });
	assert.match(joinDeltas(parseFrames(broken.response.body)).json.content, /Grok 的密钥（GrokKey）没填/);
	saveSettings(stash, relaySettings(up));
	const out = await run(stash, "SiriLLM.request.js", { body: ask, argument: template });
	assert.equal(joinDeltas(parseFrames(out.response.body)).json.content, "来自面板设置的回答");
});

test("Stash：首页磁贴拿到的是 title / content / backgroundColor / icon（没有 Surge 的 style），颜色和图标跟着状态", async () => {
	const stash = createStash();
	const broken = await run(stash, "SiriLLM.panel.js", {});
	assert.deepEqual([broken.title, broken.backgroundColor, broken.icon, "style" in broken], ["Siri 大模型", "#FF453A", "xmark.circle", false]);
	assert.match(broken.content, /提示 {2}Grok 的密钥/);

	saveSettings(stash, { Provider: "relay", RelayURL: "http://127.0.0.1:9/v1", RelayModel: "m", RelayKey: "k" });
	const ready = await run(stash, "SiriLLM.panel.js", {});
	assert.deepEqual([ready.backgroundColor, ready.icon, "style" in ready], ["#636366", "waveform", false]);
	assert.match(ready.content, /对话 {2}中转 · m/);
});

test("设置面板页面带着各工具的名字：Loon、Stash、Shadowrocket 也一样", async () => {
	for (const [name, env] of [["Loon", createLoon()], ["Stash", createStash()], ["Shadowrocket", createShadowrocket()]]) {
		const origin = `https://${OAUTH_HOST}`;
		const entry = await run(env, "SiriLLM.web.js", { url: `${origin}${ENTRY_PATH}`, method: "GET" });
		const token = new URL(entry.response.headers.Location).searchParams.get("t");
		const page = await run(env, "SiriLLM.web.js", { url: `${origin}${PANEL_PATH}?t=${token}`, method: "GET" });
		assert.ok(page.response.body.includes(`"app":"${name}"`), name);
	}
});

test("Shadowrocket：请求脚本走通对话、只交 response（同 Surge）、Policy 由 util 写成 X-Surge-Proxy 头、配置缺失提示去设置面板、放行返回 {}", async t => {
	const up = await startUpstream((_, res) => reply(res, openaiReply("来自 Shadowrocket 的回答")));
	t.after(() => up.close());
	const rocket = createShadowrocket();

	const missing = await run(rocket, "SiriLLM.request.js", { body: ask });
	assert.deepEqual(Object.keys(missing), ["response"]);
	assert.equal(joinDeltas(parseFrames(missing.response.body)).json.content, "还没配置好\n原因：Grok 的密钥（GrokKey）没填。\n处理：请在设置面板里补上（iOS 设置 > 千问 > 反馈与申诉）。");

	saveSettings(rocket, { ...relaySettings(up), Policy: "Proxy" });
	const out = await run(rocket, "SiriLLM.request.js", { body: ask });
	assert.equal(out.response.status, 200);
	assert.deepEqual(Object.keys(out), ["response"]);
	assert.equal(joinDeltas(parseFrames(out.response.body)).json.content, "来自 Shadowrocket 的回答");
	assert.equal(up.requests[0].headers["x-surge-proxy"], "Proxy");

	const passThrough = await run(rocket, "SiriLLM.request.js", { body: JSON.stringify({ hello: 1 }) });
	assert.equal(JSON.stringify(passThrough), "{}");
});

test("Shadowrocket：恢复设置写成空串（没有删除接口），读取回到默认值", async () => {
	const rocket = createShadowrocket();
	const origin = `https://${OAUTH_HOST}`;
	const entry = await run(rocket, "SiriLLM.web.js", { url: `${origin}${ENTRY_PATH}`, method: "GET" });
	const token = new URL(entry.response.headers.Location).searchParams.get("t");
	const postRaw = (action, body) => run(rocket, "SiriLLM.web.js", { url: `${origin}${PANEL_PATH}api/${action}`, headers: { "x-siri-token": token, "sec-fetch-site": "same-origin" }, body: JSON.stringify(body) });

	const saved = await postRaw("save", { set: { Timeout: "45" } });
	assert.equal(JSON.parse(saved.response.body).ok, true);
	assert.equal(JSON.parse(rocket.store.get("SiriLLMSettings")).Timeout, "45");

	assert.equal(JSON.parse((await postRaw("reset", {})).response.body).ok, true);
	assert.equal(rocket.store.get("SiriLLMSettings"), "");
	const state = JSON.parse((await postRaw("state", {})).response.body);
	assert.equal(state.ok, true);
	assert.equal(state.values.Timeout, "60");
});

test("画图成功后图片放得进 Loon / Stash / Shadowrocket 的存储（超过 5 张时旧图被删，Loon 真删、Stash 和 Shadowrocket 写空串）", async t => {
	const png = fakePng(100, 100, 200);
	const up = await startFakeProvider({
		chat: () => ({ body: toolCall({ prompt: "p", caption: "图" }) }),
		image: () => ({ body: { data: [{ b64_json: bytesToBase64(png) }] } }),
	});
	t.after(() => up.close());
	for (const [name, env] of [["Loon", createLoon()], ["Stash", createStash()], ["Shadowrocket", createShadowrocket()]]) {
		const argument = name === "Loon" ? { ...relaySettings(up), ImageProvider: "relay", ImageModel: "img" } : undefined;
		if (!argument) saveSettings(env, { ...relaySettings(up), ImageProvider: "relay", ImageModel: "img" });
		let lastUrl = "";
		for (let i = 0; i < 7; i++) {
			const res = await run(env, "SiriLLM.request.js", { body: JSON.stringify(siriBody([{ type: "text", text: `嘿Siri让千问画图${i}` }])), argument });
			const added = parseFrames(res.response.body).find(f => f.event.endsWith("images[].added"));
			if (added) lastUrl = added.data["session.response.choices[].items[].image_generator_call.images[].added"].image.url;
		}
		const keys = [...env.store.keys()].filter(key => key.startsWith("SiriLLMImage_"));
		const live = keys.filter(key => env.store.get(key) !== "");
		assert.equal(live.length, 5, `${name} 只留最新的 5 张`);
		if (name === "Loon") assert.equal(keys.length, 5, "Loon 上旧的真删掉了");
		else assert.equal(keys.length, 7, `${name} 上旧的被写成空串`);
		if (name === "Shadowrocket") {
			const served = await run(env, "SiriLLM.image.js", { url: lastUrl, method: "GET" });
			assert.equal(served.response.status, 200);
			assert.ok(Buffer.from(served.response.body).equals(Buffer.from(png)));
		}
	}
});

test("Shadowrocket：重现 CFNetwork 310，仅提示代理故障，不改线路或改成离线回答", async () => {
	const rocket = createShadowrocket();
	saveSettings(rocket, {Provider:"deepseek", DeepSeekKey:"mock", VoiceStyle:"friendly", ReplyLength:"brief", MemoryMinutes:"15", WebSearch:"1"});
	const seen = [];
	rocket.globals.$httpClient.post = (req, cb) => {
		seen.push(req);
		cb("未能完成操作。(kCFErrorDomainCFNetwork错误310。)");
	};
	const out = await run(rocket, "SiriLLM.request.js", {body:ask});
	assert.equal(seen.length,1);
	assert.equal(JSON.parse(seen[0].body).stream,false);
	assert.ok(seen[0].timeout > 5);
	assert.match(joinDeltas(parseFrames(out.response.body)).json.content,/HTTPS 代理连接失败.*310.*标准联网/);
	const last = JSON.parse(rocket.store.get("SiriLLM")).last;
	assert.equal(last.ok,false);
	assert.equal(last.searchMode,"standard");
	assert.match(last.error,/关闭联网搜索/);
});

test("Shadowrocket：DeepSeek 流式联网解析保活、工具事件、末帧引用和 Token，截断不显示部分回答", async () => {
	const rocket = createShadowrocket();
	const args = {Provider:"deepseek",DeepSeekKey:"mock",WebSearch:"1",DeepSeekStream:"1"};
	saveSettings(rocket,args);
	const seen = [];
	rocket.globals.$httpClient.post = (req,cb) => {
		seen.push(JSON.parse(req.body));
		const event = obj => "data: "+JSON.stringify(obj)+"\r\n\r\n";
		const stream = ": keep-alive\r\n\r\n" +
			event({choices:[{delta:{},server_tool_event:{type:"call_started"}}]}) +
			event({choices:[{delta:{content:"测试"}}]}) +
			event({choices:[{finish_reason:"stop",delta:{content:"来源",annotations:[{type:"url_citation",url_citation:{url:"https://example.com/",title:"示例"}}]}}]}) +
			event({choices:[],usage:{total_tokens:130,prompt_tokens:120,completion_tokens:10}});
		cb(null,{status:200,headers:{"Content-Type":"text/event-stream"}},stream+(seen.length===1?"data: [DONE]\r\n\r\n":""));
	};
	const first = await run(rocket,"SiriLLM.request.js",{body:ask});
	assert.equal(seen[0].stream,true);
	assert.deepEqual(seen[0].stream_options,{include_usage:true});
	assert.equal(joinDeltas(parseFrames(first.response.body)).json.content,"测试来源");
	assert.match(first.response.body,/example.com/);
	const last = JSON.parse(rocket.store.get("SiriLLM")).last;
	assert.deepEqual([last.searchMode,last.sources,last.tokens,last.usage.output],["stream",1,130,10]);
	const broken = await run(rocket,"SiriLLM.request.js",{body:ask});
	assert.match(joinDeltas(parseFrames(broken.response.body)).json.content,/联网响应中断/);
	assert.equal(JSON.parse(rocket.store.get("SiriLLM")).last.ok,false);
	saveSettings(rocket,{...args,WebSearch:"0"});
	rocket.globals.$httpClient.post = (req,cb) => {
		seen.push(JSON.parse(req.body));
		cb(null,{status:200,headers:{}},JSON.stringify(openaiReply("普通回答")));
	};
	await run(rocket,"SiriLLM.request.js",{body:ask});
	assert.equal(seen.length,3);
	assert.equal(seen[2].stream,false);
	assert.equal(seen[2].stream_options,undefined);
	assert.equal(seen[2].tools,undefined);
});

test("Shadowrocket：语音记忆不调用模型，不写会话，按需读取，隐私模式隔离",async()=>{
	const env=createShadowrocket();
	const settings={Provider:"deepseek",DeepSeekKey:"mock",LongMemory:"1",SmartSearch:"1",WebSearch:"1",Spoken:"1"};
	saveSettings(env,settings);
	const sent=[];
	env.globals.$httpClient.post=(req,cb)=>{
		sent.push(JSON.parse(req.body));
		cb(null,{status:200,headers:{}},JSON.stringify(openaiReply("**测试**")));
	};
	const say=async text=>joinDeltas(parseFrames((await run(env,"SiriLLM.request.js",{body:JSON.stringify(siriBody([{type:"text",text}]))})).response.body)).json.content;
	assert.match(await say("记住，我的手机是苹果手机"),/已存/);
	assert.equal(sent.length,0);
	assert.equal(env.store.has("SiriLLMSessions"),false);
	assert.equal(await say("我的手机是什么"),"测试");
	assert.match(JSON.stringify(sent[0]),/苹果手机/);
	assert.equal(sent[0].tools,undefined);
	assert.equal(JSON.parse(env.store.get("SiriLLM")).last.searchMode,"skip");
	await say("最新新闻");
	assert.ok(sent[1].tools.length);
	assert.doesNotMatch(JSON.stringify(sent[1]),/苹果手机/);
	saveSettings(env,{...settings,PrivateMode:"1"});
	assert.match(await say("记住，颜色是蓝色"),/不保存/);
	await say("我的手机是什么");
	assert.doesNotMatch(JSON.stringify(sent[2]),/苹果手机/);
	assert.deepEqual(JSON.parse(env.store.get("SiriPersonalMemory1")),["手机：苹果手机"]);
});
test("Shadowrocket：允许重试后 310 只降级一次，提示未联网",async()=>{
	const env=createShadowrocket();
	saveSettings(env,{Provider:"deepseek",DeepSeekKey:"mock",WebSearch:"1",DeepSeekStream:"1",SearchFallback:"1"});
	const seen=[];
	env.globals.$httpClient.post=(req,cb)=>{
		seen.push(JSON.parse(req.body));
		if(seen.length===1) return cb("kCFErrorDomainCFNetwork错误310");
		cb(null,{status:200,headers:{}},JSON.stringify(openaiReply("普通回答")));
	};
	const out=await run(env,"SiriLLM.request.js",{body:ask});
	assert.match(joinDeltas(parseFrames(out.response.body)).json.content,/未联网核实.*\n普通回答/);
	assert.equal(seen.length,2);
	assert.equal(seen[1].tools,undefined);
	assert.equal(seen[1].stream,false);
	assert.equal(JSON.parse(env.store.get("SiriLLM")).last.retry,"CFNetwork 310");
});

test("Shadowrocket：面板启用后，语音写入与面板读回共享存储，诊断不含原文",async()=>{
	const rocket=createShadowrocket();
	const origin = `https://${OAUTH_HOST}`;
	const entry = await run(rocket,"SiriLLM.web.js",{url:origin+ENTRY_PATH,method:"GET"});
	const token = new URL(entry.response.headers.Location).searchParams.get("t");
	const post = async (action,body={})=>JSON.parse((await run(rocket,"SiriLLM.web.js",{
		url:origin+PANEL_PATH+"api/"+action,headers:{"x-siri-token":token,"sec-fetch-site":"same-origin"},body:JSON.stringify(body)
	})).response.body);
	const saved=await post("save",{set:{LongMemory:"1",PrivateMode:"0"}});
	assert.equal(saved.values.LongMemory,"1");
	const say=async (...parts)=>joinDeltas(parseFrames((await run(rocket,"SiriLLM.request.js",{
		body:JSON.stringify(siriBody(parts.map(text=>({type:"text",text}))))
	})).response.body)).json.content;
	assert.match(await say("记住，我的手机是 Example Pro"),/已存/);
	const data=await post("memory");
	assert.equal(data.text,"手机：Example Pro");
	assert.match(data.last.result,/已存/);
	assert.doesNotMatch(JSON.stringify(data.last),/Example|手机/);
	assert.match(await say("问千问，帮我记一下","我的手机型号是其他"),/重复/);
	assert.match((await post("memory")).last.result,/重复/);
	await say("这是普通对话");
	assert.match((await post("memory")).last.result,/普通对话/);
	assert.equal((await post("memory")).text,data.text);
	await post("save",{set:{PrivateMode:"1"}});
	assert.match(await say("记住，手机是其他"),/不保存/);
	assert.equal((await post("memory")).ok,false);
});

test("转写预览需要主动开启，关闭后清除，测试口令不写入记忆或诊断", async()=>{
	const env=createShadowrocket();
	const origin="https://"+OAUTH_HOST;
	const entry=await run(env,"SiriLLM.web.js",{url:origin+ENTRY_PATH,method:"GET"});
	const token=new URL(entry.response.headers.Location).searchParams.get("t");
	const post=async(action,body={})=>JSON.parse((await run(env,"SiriLLM.web.js",{
		url:origin+PANEL_PATH+"api/"+action,headers:{"x-siri-token":token},body:JSON.stringify(body)
	})).response.body);
	const say=text=>run(env,"SiriLLM.request.js",{body:JSON.stringify(siriBody([{type:"text",text}]))});
	await post("save",{set:{LongMemory:"1",PreviewSpeech:"1"}});
	await say("记住我的手机用的是示例机");
	const saved=await post("memory");
	assert.equal(saved.last.preview,"记住我的手机用的是示例机");
	assert.equal(saved.text,"手机：示例机");
	assert.equal((await post("memory",{try:"问千问，记住颜色是蓝色"})).result,"可保存 · 颜色：蓝色");
	assert.deepEqual(await post("memory"),saved);
	await post("save",{set:{PreviewSpeech:"0"}});
	assert.equal((await post("memory")).last.preview,undefined);
	assert.equal(JSON.parse(env.store.get("SiriPersonalMemory1Status")).preview,undefined);
	await post("save",{set:{PreviewSpeech:"1"}});
	await say("记住我的密码是测试");
	assert.equal((await post("memory")).last.preview,undefined);
});

test("Shadowrocket 自动调度按本次提问选择模型，联网请求优先，设置不被覆盖", async () => {
	const env = createShadowrocket();
	const settings = {
		Provider:"deepseek", DeepSeekKey:"mock", WebSearch:"1", SmartSearch:"1",
		AutoRoute:"1", RouteProvider:"deepseek", DeepModel:"deepseek-v4-pro"
	};
	saveSettings(env, settings);
	const calls = [];
	env.globals.$httpClient.post = (req, callback) => {
		calls.push(JSON.parse(req.body));
		callback(null,{status:200,headers:{}},JSON.stringify(openaiReply("回答")));
	};
	async function say(text) {
		const body = JSON.stringify(siriBody([{type:"text",text}]));
		await run(env,"SiriLLM.request.js",{body});
		return JSON.parse(env.store.get("SiriLLM")).last;
	}
	assert.equal((await say("用一句话介绍彩虹")).decision,"日常问答");
	assert.equal(calls[0].model,"deepseek-flash");
	assert.equal(calls[0].tools,undefined);
	const deep = await say("问千问，分析彩虹形成的原因");
	assert.equal(deep.decision,"复杂分析");
	assert.equal(deep.model,"deepseek-v4-pro");
	assert.equal(calls[1].model,deep.model);
	assert.equal(calls[1].thinking.type,"enabled");
	assert.equal(calls[1].tools,undefined);
	assert.equal((await say("联网搜索并分析最新新闻")).decision,"联网优先");
	assert.equal(calls[2].model,"deepseek-flash");
	assert.ok(calls[2].tools.length);
	assert.deepEqual(JSON.parse(env.store.get("SiriLLMSettings")),settings);
	saveSettings(env,{...settings,AutoRoute:"0"});
	assert.equal((await say("分析彩虹形成的原因")).decision,undefined);
	assert.equal(calls[3].model,"deepseek-flash");
	assert.equal(calls.length,4);
});
