/**
 * 设置面板的网页端程序。它在手机的浏览器里运行，不在 Surge 里运行。
 *
 * 页面把这个函数的源码（toString）原样放进 <script>，所以它必须自给自足：
 * 不能引用本文件以外的任何变量、函数或模块，源码里也不能出现 </script 和 <!--。
 * 界面一律用 textContent / 文本节点生成（见 h），不用 innerHTML：
 * 服务商返回的模型名、错误说明、模型的回答都是外面来的文字，不能当成网页代码。
 *
 * 界面是一个「应用壳」：手机上底部是标签栏，宽屏上左边是侧栏；五个页面——概览、模型、提示词、接管、设置。
 * 只画当前这个页面的卡片；换页面不会丢失已经填的内容（它们都在 draft 里）。
 * 数据流：打开页面 → api("state") 取回当前设置 → 用户的修改先存进 draft（草稿）→
 * 「测试」「选择模型」把草稿一起交给 Surge 试用 → 点「保存」才真正写入。
 *
 * @param {{token:string,app?:string}} boot 页面启动时由服务端传入的信息（访问令牌；运行在哪个代理工具里，没传就当 Surge）
 */
export function client(boot) {
	"use strict";

	const SEP = " · ";
	const SVG_NS = "http://www.w3.org/2000/svg";
	const app = document.getElementById("app");
	const layer = document.getElementById("layer");
	const tool = boot.app || "Surge";
	/** 面板之外的另一份配置：Surge 的模块参数、Loon 的插件参数、Stash 的覆写参数；Quantumult X 和 Shadowrocket 没有，退回内置默认值 */
	const source = {
		Surge: { name: "模块参数", reset: "改用 Surge 模块参数里填的值" },
		Loon: { name: "插件参数", reset: "改用 Loon 插件参数里填的值" },
		Stash: { name: "覆写参数", reset: "改用 Stash 覆写参数里填的值" },
	}[tool] || { name: "默认值", reset: "恢复成默认值" };

	/** 服务端的最新数据（设置、服务商清单、接管项、统计、请求记录、运行状态） */
	let view = null;
	/** 改过但还没保存的项：名称 → 文字。密钥项为空字符串表示「要清除」 */
	let draft = {};
	let saving = false;
	let toastTimer = 0;
	/** 只属于界面的临时状态 */
	const ui = { page: "overview", open: {}, promptMode: {}, testText: "", testResult: null, testBusy: false, drawText: "", drawResult: null, drawBusy: false, balanceBusy: false, sheet: null };

	/** 要当成元素属性（而不是网页标签属性）来设置的几项，它们的当前值和用户的操作有关 */
	const LIVE = new Set(["value", "disabled", "selected"]);

	/**
	 * 生成一个元素。子元素里的字符串一律变成文本节点（不会被当成网页代码）。
	 * @param {string} tag 标签名
	 * @param {object} [props] class、on 开头的事件、value / disabled / selected，其余都按网页标签属性设置；值为 null / false 的忽略
	 * @param {...unknown} kids 子元素或文字，可以嵌套数组
	 * @returns {HTMLElement} 元素
	 */
	const h = (tag, props, ...kids) => {
		const node = document.createElement(tag);
		for (const [name, value] of Object.entries(props || {})) {
			if (value === undefined || value === null || value === false) continue;
			if (name === "class") node.className = value;
			else if (name.startsWith("on")) node.addEventListener(name.slice(2), value);
			else if (LIVE.has(name)) node[name] = value;
			else node.setAttribute(name, value === true ? "" : String(value));
		}
		node.append(...kids.flat(Infinity).filter(kid => kid !== undefined && kid !== null && kid !== false));
		return node;
	};

	/** 生成一个 SVG 元素（图标、进度条）。页面的内容安全策略不让写 style 属性，所以样式都靠 class 和 SVG 自己的属性 */
	const svg = (tag, attrs, ...kids) => {
		const node = document.createElementNS(SVG_NS, tag);
		for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, String(value));
		node.append(...kids);
		return node;
	};

	// ---------- 图标（线条风格，颜色跟随文字） ----------

	const ICONS = boot.icons;

	/** 画一个图标。size 是边长（像素） */
	const icon = (name, size) =>
		svg("svg", { viewBox: "0 0 24 24", width: size || 20, height: size || 20, fill: "none", stroke: "currentColor", "stroke-width": 1.8, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true", class: "ic" }, ...(ICONS?.[name] ?? []).map(([tag, attrs]) => svg(tag, attrs)));

	/** 细长的进度条：宽度写成百分比，放在 SVG 的属性里 */
	const meter = (percent, tone) =>
		svg("svg", { width: "100%", height: 4, class: "meter", role: "img", "aria-label": "成功率 " + percent + "%" }, svg("rect", { class: "track", width: "100%", height: 4, rx: 2 }), svg("rect", { class: "fill " + tone, width: percent + "%", height: 4, rx: 2 }));

	/**
	 * 调用 Surge 里的接口。永远不会抛出：失败时返回 { ok: false, error }。
	 * @param {string} action 操作名
	 * @param {object} [body] 提交的内容
	 * @returns {Promise<object>} 接口返回的内容
	 */
	const api = async (action, body) => {
		try {
			const response = await fetch("api/" + action, {
				method: "POST",
				credentials: "omit",
				cache: "no-store",
				headers: { "Content-Type": "application/json", "X-Siri-Token": boot.token },
				body: JSON.stringify(body || {}),
			});
			const data = await response.json().catch(() => ({ ok: false, error: "返回的内容看不懂。" }));
			if (response.status === 401) {
				expire();
				return { ok: false, error: data.error || "链接已过期。" };
			}
			return data;
		} catch {
			return { ok: false, error: "连不上 " + tool + "。请确认 " + tool + " 正在运行。" };
		}
	};

	// ---------- 数据 ----------

	const saved = name => view.values[name] ?? "";
	const val = name => (Object.hasOwn(draft, name) ? draft[name] : saved(name));
	const isSecret = name => Object.hasOwn(view.secrets, name);
	// 自定义服务商：编号清单和每一项设置都在 values 里（名字的规则见 src/custom.mjs），草稿里改了的也算
	const fieldName = (id, field) => "Custom_" + id + "_" + field;
	const idsOf = read => read("CustomIds").split(",").filter(Boolean);
	const formatInfo = id => view.formats.find(item => item.id === id) || view.formats[0];
	/** 一份自定义服务商，整理成和内置服务商差不多的样子（read 决定读草稿 val 还是读已保存的 saved）。OpenAI 兼容和 Responses 格式的能画图 */
	const customItem = (id, read) => {
		const format = read(fieldName(id, "Format")) || "openai";
		return { id: "custom:" + id, cid: id, custom: true, label: read(fieldName(id, "Name")) || "未命名服务商", arg: "Custom_" + id + "_", model: "", format, image: format === "openai" || format === "responses" ? { model: "" } : null };
	};
	const providers = read => [...view.providers, ...idsOf(read).map(id => customItem(id, read))];
	/** Provider 还指着一份已经删掉的自定义服务商 */
	const missingItem = raw => ({ id: raw, label: "已删除的服务商", arg: "Missing_", model: "", missing: true, image: null });
	const pickProvider = (read, name) => providers(read).find(item => item.id === read(name)) || (read(name).startsWith("custom:") ? missingItem(read(name)) : null);
	const provider = () => pickProvider(val, "Provider") || view.providers[0];
	const savedProvider = () => pickProvider(saved, "Provider") || view.providers[0];
	const imageProvider = () => providers(val).find(item => item.id === val("ImageProvider")) || null;
	const keyName = item => item.arg + "Key";
	const modelName = item => item.arg + "Model";
	/** 密钥可以不填：自己搭的中转、自定义服务商 */
	const keyOptional = item => item.relay || item.custom;
	const seconds = ms => (ms / 1000).toFixed(1) + " 秒";
	/** 这一项接管现在是不是打开（含还没保存的修改） */
	const featureOn = item => val(item.arg) !== "0";
	const featureName = id => view.features.find(item => item.id === id)?.name || id;

	/**
	 * 记下一项修改。改回原来的值就不再算修改；密钥项留空表示不动。
	 * @param {string} name 设置项名称
	 * @param {string} value 现在填的文字
	 */
	const edit = (name, value) => {
		if (isSecret(name) ? value === "" : value === saved(name)) delete draft[name];
		else draft[name] = value;
		syncBar();
	};

	// ---------- 通用小部件 ----------

	const label = text => h("span", { class: "label" }, text);
	const grow = (...kids) => h("div", { class: "grow" }, ...kids);
	const foot = text => h("p", { class: "foot" }, text);
	const row = (...kids) => h("div", { class: "row" }, ...kids);
	const list = rows => h("div", { class: "list" }, rows.filter(Boolean));
	const staticRow = (title, value, tone) => row(label(title), h("span", { class: "value " + (tone || "") }, value));
	const wait = text => h("div", { class: "row wait" }, h("span", { class: "spin" }), text);
	const badge = (text, tone) => h("span", { class: "badge " + (tone || "") }, text);
	const readAttr = (selector, attr) => document.querySelector?.(selector)?.getAttribute(attr) || "";
	const brandIcons = (() => {
		const light = readAttr('link[rel="icon"][media*="light"]', "href") || readAttr('link[rel="icon"]', "href");
		const dark = readAttr('link[rel="icon"][media*="dark"]', "href") || light;
		return light ? { light, dark } : null;
	})();
	const picture = (pair, cls) =>
		h(
			"picture",
			{ class: cls },
			h("source", { media: "(prefers-color-scheme: dark)", srcset: pair.dark }),
			h("img", { src: pair.light, alt: "" }),
		);
	const MODEL_BUILTINS = new Set(["gemini", "openai", "claude", "grok", "deepseek"]);
	const MODEL_RULES = [
		["gemini", /gemini|gemma|imagen|veo|learnlm/i],
		["claude", /claude|anthropic/i],
		["grok", /grok|\bx\.ai\b|\bxai\b/i],
		["deepseek", /deepseek/i],
		["openai", /\bgpt|chatgpt|openai|\bo[134](?:[-_]|$)|dall-e/i],
	];
	const resolveModelKey = (item, config) => {
		if (item && !item.relay && !item.custom && !item.missing && MODEL_BUILTINS.has(item.id)) return item.id;
		const url = item?.relay ? saved("RelayURL") : item?.custom ? saved(fieldName(item.cid, "URL")) : "";
		const text = [config?.model, config?.label, item?.label, url].filter(Boolean).join(" ");
		for (const [key, pattern] of MODEL_RULES) {
			if (pattern.test(text)) return key;
		}
		return "generic";
	};
	const chip = (name, tone) => h("span", { class: "chip" + (tone ? " " + tone : ""), "data-icon": name }, icon(name, 22));
	const modelChip = (item, config) => {
		const key = resolveModelKey(item, config);
		return h("span", { class: "chip", "data-model": key }, icon("model_" + key, 33));
	};
	const linkButton = (text, onclick) => h("button", { type: "button", class: "link", onclick }, text);

	/** 按钮。primary 是主要操作（实心），danger 是危险操作（红色），small 是小号；加载转圈时附加 iconic 类让文字保持正中不跳动 */
	const button = ({ text, onclick, primary, danger, small, disabled, busy }) =>
		h("button", { type: "button", class: "btn" + (primary ? " primary" : "") + (danger ? " danger" : "") + (small ? " small" : "") + (busy ? " iconic" : ""), disabled: Boolean(disabled || busy), onclick }, busy ? h("span", { class: "spin" }) : null, text);

	/** 一行按钮 */
	const actionRow = (...buttons) => h("div", { class: "row actions" }, ...buttons);

	/** 卡片：标题 + 说明 + 右上角的操作；后面是任意内容 */
	const card = ({ title, hint, action }, ...body) => h("section", { class: "card" }, title ? h("div", { class: "card-head" }, grow(h("h2", {}, title), hint ? h("p", { class: "hint" }, hint) : null), action || null) : null, ...body);

	/** 卡片 + 一组行 + 底部说明 */
	const group = (title, rows, footer, hint) => card({ title, hint }, list(rows), footer ? foot(footer) : null);

	/** 一行输入框：左边是名称，右边填内容 */
	const textRow = ({ title, name, placeholder, numeric, after, onedit }) => {
		const input = h("input", {
			type: "text",
			value: val(name),
			placeholder,
			autocomplete: "off",
			autocapitalize: "off",
			autocorrect: "off",
			spellcheck: "false",
			inputmode: numeric ? "numeric" : null,
			enterkeyhint: "done",
			oninput: () => {
				edit(name, input.value);
				onedit?.(input.value);
			},
		});
		return row(h("span", { class: "label", onclick: () => input.focus() }, title), input, after);
	};

	/** 密钥输入框：已保存的密钥只显示遮住的样子，留空表示不改；输入的内容在界面上用圆点遮住 */
	const secretRow = (title, item) => {
		const name = keyName(item);
		const info = view.secrets[name];
		const clearing = Object.hasOwn(draft, name) && draft[name] === "";
		let hint = keyOptional(item) ? "没有可以留空" : "必填";
		if (info) hint = "已填写" + (info.hint ? " " + info.hint : "");
		if (clearing) hint = "保存后会清除";
		const input = h("input", {
			type: "text",
			class: "secret",
			value: Object.hasOwn(draft, name) ? draft[name] : "",
			placeholder: hint,
			autocomplete: "off",
			autocapitalize: "off",
			autocorrect: "off",
			spellcheck: "false",
			enterkeyhint: "done",
			oninput: () => edit(name, input.value),
		});
		return row(h("span", { class: "label", onclick: () => input.focus() }, title), input);
	};

	/** 「清除密钥」按钮：只在这把密钥已经保存、而且这次还没动它的时候出现 */
	const clearKeyRow = (item, cardId) =>
		view.secrets[keyName(item)] && !Object.hasOwn(draft, keyName(item))
			? actionRow(
					button({
						text: "清除密钥",
						small: true,
						danger: true,
						onclick: () => {
							draft[keyName(item)] = "";
							syncBar();
							renderOne(cardId);
						},
					}),
				)
			: null;

	/** 下拉选择：点一下弹出系统自带的选择器 */
	const selectRow = ({ title, name, options, fallback, after, intercept }) => {
		const original = val(name) || fallback || "";
		const choices = options.some(option => option.value === original) ? options : [...options, { value: original, label: original }];
		const select = h(
			"select",
			{
				"aria-label": title,
				onchange: () => {
					// intercept 返回 true：选的这一项不是一个值（比如「添加服务商」），做它自己的事，下拉框退回原来的选择
					if (intercept?.(select.value)) {
						select.value = original;
						return;
					}
					edit(name, select.value);
					after();
				},
			},
			choices.map(option => h("option", { value: option.value, selected: option.value === original }, option.label)),
		);
		return h("div", { class: "row chevron" }, label(title), h("span", { class: "value" }, choices.find(option => option.value === original).label), select);
	};

	/** 分段选择（两三个选项） */
	const segmented = (options, current, onpick) =>
		h(
			"div",
			{ class: "segmented", role: "group" },
			options.map(option => h("button", { type: "button", "aria-pressed": option.value === current ? "true" : "false", onclick: () => onpick(option.value) }, option.label)),
		);

	/** 整行宽的多行输入框 */
	const areaRow = ({ title, hint, value, placeholder, readonly, rows, oninput }) =>
		h("div", { class: "row block" }, title ? h("p", { class: "sublabel" }, title) : null, h("textarea", { value, placeholder, rows, readonly: readonly ? true : null, spellcheck: "false", autocapitalize: "off", autocorrect: "off", "aria-label": title || null, oninput }), hint ? h("p", { class: "hint" }, hint) : null);

	/** 测试结果：第一行是状态，下面是内容 */
	const resultRow = ({ ok, meta, body, image }) =>
		h("div", { class: "row block result " + (ok ? "good" : "bad") }, h("div", { class: "meta" }, meta), body ? h("div", { class: "reply" }, body) : null, image ? h("img", { src: image, alt: "测试画出的图片" }) : null);

	/** 开关：点一下在打开和关闭之间切换 */
	const switchControl = (on, name, onchange) =>
		h("button", { type: "button", class: "switch", role: "switch", "aria-checked": on ? "true" : "false", "aria-label": name, onclick: () => onchange(!on) }, h("span", { class: "knob" }));

	/** 自定义的确认框：比浏览器自带的 confirm 好看，也不会写着「某某网站显示」。返回 Promise<boolean> */
	const ask = (title, message, options) =>
		new Promise(resolve => {
			const { confirm, danger } = { confirm: "确定", danger: false, ...options };
			const finish = answer => {
				mask.remove();
				resolve(answer);
			};
			const mask = h(
				"div",
				{
					class: "mask center",
					onclick: event => {
						if (event.target === mask) finish(false);
					},
				},
				h("div", { class: "dialog", role: "alertdialog", "aria-label": title }, h("h3", {}, title), h("p", {}, message), h("div", { class: "actions" }, button({ text: "取消", onclick: () => finish(false) }), button({ text: confirm, primary: !danger, danger, onclick: () => finish(true) }))),
			);
			layer.append(mask);
		});

	// ---------- 概览页 ----------

	/** 一类请求在界面上用的图标 */
	const FEATURE_ICON = { chat: "message", compose: "pen", vision: "eye", account: "user" };

	/** 测试结果（概览和模型页共用） */
	const testResultRow = result => {
		const meta = [result.ok ? "成功" : "失败", result.decision, result.ms === undefined ? "" : seconds(result.ms), result.sources ? result.sources + " 条来源" : "", result.label ? result.label + SEP + result.model : ""].filter(Boolean).join(SEP);
		return resultRow({ ok: result.ok, meta, body: result.ok ? result.reply || "（模型没有返回内容）" : result.error });
	};

	const dashboardSections = [
		["home","运行",["hero","handoff","activity"]],
		["logs","记录",["history","lab","stats"]],
		["options","偏好",["personal","takeover"]]
	];
	const dashboard = () => h("div",{class:"dashboard-nav"},
		segmented(dashboardSections.map(([value,label])=>({value,label})),ui.section || "home",section=>{
			ui.section = section;
			renderPage();
		}));
	const routingOn = read => read("AutoRoute")==="1" && read("RouteProvider")===read("Provider");
	const shortcutCard = () => {
		const name = h("input",{type:"text",value:"Siri 收件箱","aria-label":"快捷指令名称",autocomplete:"off"});
		const input = h("textarea",{rows:4,placeholder:"输入文字，或读取最近一次 Siri 回答","aria-label":"发送内容"});
		const load = async () => {
			const result = await api("answer");
			if (!result.ok) return toast(result.error,"bad");
			if (!input.value || window.confirm("覆盖已编辑的内容？")) input.value=result.text;
		};
		const share = async () => {
			const text = input.value.trim();
			if (!text) return toast("请先输入内容","bad");
			try { await navigator.share({text}); }
			catch (e) { if (e.name!=="AbortError") toast("无法打开系统分享","bad"); }
		};
		const run = () => {
			const text = input.value.trim(), target = name.value.trim();
			if (!text || !target) return toast("请填写名称和内容","bad");
			if (text.length>2000 || target.length>80) return toast("请将正文缩短至 2000 字以内，名称不超过 80 字","bad");
			if (window.confirm("将以下文字交给「"+target+"」运行？仅使用可信指令。\n\n"+text))
				location.href="shortcuts://run-shortcut?name="+encodeURIComponent(target)+"&input=text&text="+encodeURIComponent(text);
		};
		return card({title:"快捷指令",action:h("a",{href:"https://raw.githubusercontent.com/GRERAT666708/siri-personal/v2.4.0/shortcuts/Siri%20%E6%94%B6%E4%BB%B6%E7%AE%B1.shortcut",class:"link",rel:"noreferrer",referrerpolicy:"no-referrer"},"下载指令"),hint:"文字可存为备忘录、提醒或日程。文字通过 URL 传递，请勿填写敏感信息。"},
			row(label("指令名称"),grow(name)),row(grow(input)),
			row(val("PrivateMode")==="1" ? null : linkButton("读取最近回答",load),linkButton("清空",()=>input.value="")),
			actionRow(typeof navigator!=="undefined" && navigator.share ? button({text:"系统分享",onclick:share}) : null,button({text:"确认运行",primary:true,onclick:run})));
	};
	const heroCard = () => {
		const { config, status } = view;
		const item = savedProvider();
		const key = view.secrets[keyName(item)];
		const blank = item.relay ? "未填写（中转可以不填）" : item.custom ? "未填写（可以不填）" : "未填写";
		const rows = item.missing ? [] : [staticRow("密钥", key ? "已填写" + (key.hint ? " " + key.hint : "") : blank, key || keyOptional(item) ? "" : "bad")];
		if (status.balanceSupported) rows.push(row(label("余额"), h("span", { class: "value" }, ui.balanceBusy ? "查询中……" : status.balance || "查不到"), linkButton("刷新", refreshBalance)));

		rows.push(staticRow("绘图", config.image ? (config.image.ok ? config.image.label + SEP + config.image.model : config.image.error) : "未启用", config.image && !config.image.ok ? "bad" : ""));
		if (status.test) rows.push(staticRow("最近测试", status.test, status.testOk ? "good" : "bad"));
		return card(
			{},
			h("div", { class: "hero" }, modelChip(item, config), grow(h("p", { class: "eyebrow" }, config.label || "还没选好服务商"), h("p", { class: "big" }, config.model || "没有模型")), badge(config.ok ? "已就绪" : "未配置", config.ok ? "good" : "bad")),
			config.ok ? null : h("div", { class: "banner bad" }, icon("alert", 18), h("span", {}, config.error)),
			h("div",{class:"snapshot"},[
				["今日请求",comma(view.activity.today.calls)],
				["累计成功率",view.stats.rate === null ? "—" : view.stats.rate+"%"],
				["近期均耗时",view.stats.average || "—"]
			].map(([title,value])=>h("div",{},h("span",{},title),h("strong",{},value)))),
			row(grow(label("自动调度"),h("p",{class:"hint"},routingOn(saved) ? "推理 · "+saved("DeepModel") : "使用日常模型")),linkButton("配置",()=>go("models"))),
			h("details",{class:"connections"},h("summary",{},"连接详情"+(status.balance ? SEP+status.balance : "")),list(rows)),
			actionRow(button({ text: "测试连接", primary: true, busy: ui.testBusy, onclick: runTest }), button({ text: "模型设置", onclick: () => go("models") })),
			ui.testBusy ? wait("正在等待模型回答，最多 50 秒。") : ui.testResult ? testResultRow(ui.testResult) : null,
		);
	};

	const tile = (name, value, note, extra) => h("div", { class: "tile" }, h("p", { class: "k" }, name), h("p", { class: "v" }, value), extra || null, h("p", { class: "s" }, note));

	const statsCard = () => {
		const { stats, status } = view;
		const rate = stats.rate;
		return card(
			{ title: "数据" },
			h(
				"div",
				{ class: "stats" },
				tile("成功率", rate === null ? "—" : rate + "%", stats.total ? "成功 " + stats.ok + " 次" + SEP + "失败 " + stats.fail + " 次" : "还没有请求", rate === null ? null : meter(rate, rate >= 90 ? "good" : rate >= 60 ? "warn" : "bad")),
				tile("请求", String(stats.total), "原样交给千问 " + stats.passed + " 次"),
				tile("余额", status.balance || "—", status.balanceSupported ? "在运行页刷新" : "这家服务商查不了"),
				tile("平均耗时", stats.average || "—", "最近成功的请求"),
			),
		);
	};

	const choices = pairs => pairs.map(([value,label]) => ({ value, label }));
	const comma = n => n.toLocaleString("en-US");
	const money = cost => cost ? "¥" + cost.low.toFixed(5) + " – " + cost.high.toFixed(5) : "暂无估算";
	const personalCard = () => {
		const privacy = val("PrivateMode") === "1";
		const cap = searchCapability();
		const style = (title, name, pairs) => selectRow({title, name, options:choices(pairs), after:() => renderOne("personal")});
		const toggle = (title, name, hint) => row(grow(label(title), hint && h("p",{class:"hint"},hint)),
			switchControl(val(name) === "1", title, next => {
				edit(name, next ? "1" : "0");
				if (name === "PrivateMode") { notes = null; renderOne("memory"); renderOne("handoff"); }
				renderOne("personal");
			}));
		return card({title:"对话偏好", hint:"保存后生效，保留原有提示词"},
			list([
				style("人格预设", "VoiceStyle", [["default","原有风格"],["friendly","随和的朋友"],["coach","行动教练"],["expert","严谨的专家"]]),
				row(label("回答详略"), segmented(choices([["auto","自动"],["brief","简短"],["full","详细"]]), val("ReplyLength"), value => {
					edit("ReplyLength", value);
					renderOne("personal");
				})),
				privacy ? staticRow("上下文记忆","隐私模式下暂停") : style("上下文记忆","MemoryMinutes",[["0","关闭"],["5","5 分钟"],["15","15 分钟"],["60","1 小时"]]),
				...(cap ? [toggle("联网搜索","WebSearch",cap.hint + (cap.exclusive ? "，开启后暂停绘图" : ""))] : []),
				...(searchOn() && provider().id === "deepseek" ? [toggle("流式兼容","DeepSeekStream","仅改变联网响应的接收方式，不改变代理线路")] : []),
				...(searchOn() && provider().id === "deepseek" ? [
					toggle("智能联网","SmartSearch","仅时效词或明确搜索时提供联网工具，追问请带上“搜索”"),
					toggle("联网失败重试","SearchFallback","网络中断或工具被拒时尝试普通回答，可能额外计费")
				] : []),
				toggle("语音优化","Spoken","优先使用短句，简化常见排版符号"),
				toggle("长期记忆","LongMemory","在提示词页管理。匹配的内容会发给当前模型。"),
				toggle("隐私模式","PrivateMode","暂停长期记忆、本地会话、用量记录和对话绘图"),
			]),
			privacy ? foot("不读取旧会话，也不清除已有记录。请求仍会发送给模型服务商，系统和服务商可能留存数据。") : null);
	};

	// The selected period only changes the totals. The chart always shows seven calendar days.
	const activityCard = () => {
		const period = ui.period || "today";
		const a = view.activity[period];
		const trend = view.activity.trend;
		const fees = ui.chart === "cost";
		const amount = day => fees ? day.cost : day.calls;
		const max = Math.max(0.000001,...trend.map(amount));
		const metric = (name,value) => h("div",{},h("span",{},name),h("strong",{},value));
		return card({ title:"用量与费用", hint:"北京时间 · 不含放行和面板测试", action:linkButton("刷新", reloadStatus) },
			h("div",{class:"period"},segmented(choices([["today","今日"],["week","本周"],["month","本月"]]),period,value => {
				ui.period = value;
				renderOne("activity");
			})),
			h("div",{class:"numbers"},
				metric("已上报 Token",a.reports ? comma(a.tokens) : "—"),
				metric("请求次数",comma(a.calls)),
				metric("输入",a.split ? comma(a.input) : "—"),
				metric("输出",a.split ? comma(a.output) : "—")),
			h("div",{class:"bill"},h("span",{},"DeepSeek 费用估算"),h("strong",{},money(a.priced ? a : null))),
			h("details",{class:"coverage"},h("summary",{},a.reports+" 条有用量 · "+a.split+" 条有明细 · "+a.priced+" 条可估价"),
				foot("按 Flash 或 V4 Pro 的空闲与高峰单价给出区间。缓存命中未知时按全命中到全未命中估算。不含搜索、绘图和重试等额外费用。旧版仅能补入留存记录，实际金额见账单。")),
			h("div",{class:"trend"},row(grow(label("近七日")),segmented(choices([["calls","请求"],["cost","费用"]]),ui.chart || "calls",value=>{
					ui.chart=value;
					renderOne("activity");
				})),
				fees && foot("每日估算上限（元） · 横线表示缺少计价数据"),
				h("div",{class:"days"},trend.map(d => h("div",{},h("b",{},fees ? (d.cost == null ? "—" : Number(d.cost.toPrecision(2)).toString()) : String(d.calls)),
					svg("svg",{viewBox:"0 0 26 50",width:26,height:50,"aria-hidden":"true"},
						svg("rect",{y:50-48*amount(d)/max,width:26,height:48*amount(d)/max,rx:4,fill:"currentColor"})),
					h("span",{},d.label))))));
	};

	const routes = { plain: "未见前缀", named: "显式千问", follow: "追问" };
	const labCard = () => {
		const chats = view.history.filter(e => e.feature === "chat" && !e.pass);
		const timed = chats.filter(e => e.ok && Number.isFinite(e.ms));
		const mean = rows => rows.length ? seconds(rows.reduce((sum,e) => sum+e.ms,0) / rows.length) : "—";
		const max = Math.max(1,...timed.map(e => e.ms));
		const models = [...new Set(timed.map(e => e.model))];
		const routeRows = Object.entries(routes).map(([key, title]) => {
			const rows = chats.filter(e => e.route === key);
			return row(grow(label(title)),h("span",{class:"mean"},mean(timed.filter(e => e.route === key))),
				badge(rows.filter(e => e.ok).length + " 成功 / " + rows.length + " 条", rows.some(e => !e.ok) ? "bad" : rows.length ? "good" : "muted"));
		});
		return card(
			{ title: "Siri 直问实验", hint: "最近 20 条中的对话 · 成功请求平均耗时", action: linkButton("刷新记录", reloadStatus) },
			list(routeRows),
			timed.length ? h("div",{class:"trend"},
				h("p",{class:"sublabel"},"响应耗时 · 最高 "+seconds(max)),
				h("div", { class: "pulse" }, timed.slice().reverse().map(e => {
					const height = Math.max(3, 48 * e.ms / max);
					return svg("svg", { viewBox:"0 0 20 50", preserveAspectRatio:"none", height:50, role:"img", "aria-label":e.when+" "+seconds(e.ms) },
						svg("rect", { x:0, y:50-height, width:20, height, rx:3, fill:"currentColor" }));
				})),h("div",{class:"axis"},h("span",{}, "较早"),h("span",{},"最新"))) : null,
			list(models.map(model => {
				const entries = timed.filter(e => e.model === model);
				return h("div",{class:"model-line"},h("span",{},model || "未知模型"),h("span",{},mean(entries)+" 均值 · "+entries.length+" 次"));
			})),
			foot("只统计到达模块的请求。未见前缀不代表免确认，追问按会话路径识别。旧记录不参与分类。"),
		);
	};

	const takeoverCard = () =>
		card(
			{ title: "接管状态", action: linkButton("管理", () => go("features")) },
			list(visibleFeatures().map(item => row(chip(FEATURE_ICON[item.id], item.enabled ? "" : "muted"), grow(label(item.name)), badge(item.enabled ? "已开启" : "已关闭", item.enabled ? "good" : "")))),
		);

	const logRow = entry => {
		const tone = entry.pass ? "muted" : entry.ok ? "good" : "bad";
		const name = featureName(entry.feature) + (entry.kind === "image" ? SEP + "绘图" : "");
		const detail = entry.pass ? [entry.when, "原样交给千问"] : [entry.when, entry.decision, routes[entry.route], entry.seconds, entry.chars ? entry.chars + " 字" : "", entry.model];
		return h(
			"div",
			{ class: "row log" },
			chip(FEATURE_ICON[entry.feature] || "message", tone),
			grow(h("p", { class: "l1" }, name), h("p", { class: "l2" }, detail.filter(Boolean).join(SEP)), entry.error ? h("p", { class: "err" }, entry.error) : null,
				!entry.pass && h("details",{class:"request-detail"},
					h("summary",{},entry.tokens != null ? comma(entry.tokens)+" Token · 详情" : "请求详情"),
					h("p",{},entry.label || entry.model || "未标明服务商"),
					entry.memoryError && h("p",{},"本次未能读取长期记忆"),
					entry.retry && h("p",{},entry.retry + " · 已尝试普通回答"),
					entry.searchMode === "skip" ? h("p",{},"智能联网 · 未启用搜索工具") : entry.searchMode && h("p",{}, (entry.searchMode === "stream" ? "流式联网" : "标准联网") + SEP + (entry.sources ? entry.sources + " 条引用" : "未返回来源")),
					h("p",{},entry.usage ? "输入 "+comma(entry.usage.input)+" · 输出 "+comma(entry.usage.output) : "没有输入与输出明细"),
					entry.usage?.hit != null && h("p",{},"缓存命中 "+comma(entry.usage.hit)),
					h("p",{},money(entry.cost)))),
			badge(entry.pass ? "放行" : entry.ok ? "成功" : "失败", tone),
		);
	};

	const historyCard = () => {
		const items = view.history.slice(0, ui.allHistory ? 20 : 8);
		return card(
			{ title: "最近请求", hint: items.length ? "最近 " + items.length + " 条" : "", action: items.length ? linkButton("清除", clearStats) : null },
			items.length ? list(items.map(logRow)) : h("div", { class: "empty" }, h("p", { class: "t" }, "还没有请求"), h("p", {}, "用 Siri、写作工具或视觉智能问一次，这里就会有记录。")),
			view.history.length > 8 ? actionRow(linkButton(ui.allHistory ? "收起" : "显示全部记录", () => {ui.allHistory = !ui.allHistory;renderOne("history");})) : null,
		);
	};

	// ---------- 模型页 ----------

	const ADD = "__add__";
	const MODEL_HINT = "";

	/** 下拉框里要有的选项：内置的和自定义的；当前值指着一份已经删掉的自定义服务商时，补一项「已删除」，免得显示成一串编号 */
	const providerOptions = (name, first) => {
		const raw = val(name);
		const options = [...first, ...providers(val).filter(entry => name !== "ImageProvider" || entry.image).map(entry => ({ value: entry.id, label: entry.label }))];
		if (raw.startsWith("custom:") && !options.some(option => option.value === raw)) options.push({ value: raw, label: "（已删除，请重选）" });
		return options;
	};

	/** 对话用的服务商下拉框：最后一项「添加服务商」不是一个值，点它会弹出模板列表 */
	const providerRow = () =>
		selectRow({
			title: "服务商",
			name: "Provider",
			options: [...providerOptions("Provider", []), { value: ADD, label: "+ 添加服务商……" }],
			after: renderPage,
			intercept: value => {
				if (value !== ADD) return false;
				openTemplates();
				return true;
			},
		});

	/** 一份自定义服务商的卡片：名称、接口格式、地址、模型、密钥，高级选项折叠着，最后是删除 */
	const customCard = item => {
		const id = item.cid;
		const field = name => fieldName(id, name);
		const info = formatInfo(item.format);
		const open = Boolean(ui.open["adv:" + id]);
		const changed = ["Vision", "UserAgent", "Headers", "Body", "TokensField"].filter(name => val(field(name)) && val(field(name)) !== "auto").length;
		const toggleAdvanced = () => {
			ui.open["adv:" + id] = !open;
			renderOne("model");
		};
		// 改名字时，上面服务商下拉框里的名字跟着变（原地改文字，不重画整张卡片，免得输入框丢了焦点）
		const picker = providerRow();
		const shown = picker.querySelector(".value");
		const entry = [...picker.querySelector("select").children].find(option => option.value === item.id);
		const rename = text => {
			shown.textContent = text.trim() || "未命名服务商";
			entry.textContent = text.trim() || "未命名服务商";
		};
		const rows = [
			picker,
			textRow({ title: "名称", name: field("Name"), placeholder: "给它起个名字", onedit: rename }),
			selectRow({ title: "接口格式", name: field("Format"), options: view.formats.map(entry => ({ value: entry.id, label: entry.label })), fallback: "openai", after: () => renderOne("model") }),
			textRow({ title: "地址", name: field("URL"), placeholder: info.urlPlaceholder }),
			textRow({ title: info.modelTitle, name: field("Model"), onedit:()=>renderOne("routing"), placeholder: "必填", after: item.format === "azure" ? null : linkButton("选择", () => pickModel("chat")) }),
			secretRow("密钥", item),
			clearKeyRow(item, "model"),
			h(
				"div",
				{
					class: "row disclosure",
					role: "button",
					tabindex: "0",
					"aria-expanded": open ? "true" : "false",
					onclick: toggleAdvanced,
					onkeydown: event => {
						if (event.key !== "Enter" && event.key !== " ") return;
						event.preventDefault();
						toggleAdvanced();
					},
				},
				label("高级选项"),
				h("span", { class: "value" }, changed ? "已设置 " + changed + " 项" : "默认"),
				h("span", { class: "chev" }, icon("chevron", 18)),
			),
		];
		if (open) {
			rows.push(
				selectRow({
					title: "识图能力",
					name: field("Vision"),
					options: [
						{ value: "auto", label: "自动（按能识图处理）" },
						{ value: "yes", label: "能识图" },
						{ value: "no", label: "不能识图" },
					],
					fallback: "auto",
					after: () => {},
				}),
				textRow({ title: "User-Agent", name: field("UserAgent"), placeholder: view.defaults.userAgent }),
				areaRow({ title: "额外请求头", hint: "一行一个「名称: 值」，值只能是英文。", value: val(field("Headers")), placeholder: "HTTP-Referer: https://example.com\nX-Title: Siri", rows: 3, oninput: event => edit(field("Headers"), event.target.value) }),
				areaRow({ title: "额外请求体参数", hint: "写成 JSON 对象，会合并进每次请求，同名的以这里为准。\n推理模型想关掉思考，一般在这里加一个参数，具体看服务商的文档。", value: val(field("Body")), placeholder: '{"enable_thinking": false}', rows: 3, oninput: event => edit(field("Body"), event.target.value) }),
			);
			if (item.format === "openai" || item.format === "azure") {
				rows.push(
					selectRow({
						title: "长度字段",
						name: field("TokensField"),
						options: [
							{ value: "", label: "默认（max_tokens）" },
							{ value: "max_tokens", label: "max_tokens" },
							{ value: "max_completion_tokens", label: "max_completion_tokens" },
						],
						after: () => {},
					}),
				);
			}
		}
		rows.push(actionRow(button({ text: "删除这个服务商", small: true, danger: true, onclick: () => deleteCustom(id) })));
		return group("对话模型", rows, info.note + (open ? "\n「长度字段」只在设置了回答长度上限时才会用到。" : ""), MODEL_HINT);
	};

	const routingCard = () => {
		const item = provider();
		const active = routingOn(val);
		const toggle = switchControl(active,"自动调度",enabled=>{
			if (enabled && val("RouteProvider") !== item.id) {
				edit("RouteProvider",item.id);
				edit("DeepModel",item.id === "deepseek" ? "deepseek-v4-pro" : "");
			}
			edit("AutoRoute",enabled ? "1" : "0");
			renderOne("routing");
		});
		return card({title:"自动调度",hint:"同一服务商内按问题切换",action:toggle},
			active && list([
				staticRow("日常模型",val(modelName(item)) || item.model || "待填写"),
				textRow({title:"推理模型",name:"DeepModel",placeholder:"填写模型 ID",after:linkButton("选择",()=>pickModel("deep"))})
			]),
			active && foot("分析、编程、方案比较或 160 字以上的问题使用推理模型。图片和联网优先用日常模型。推理费用可能更高。"),
			active && actionRow(linkButton("填入日常示例",()=>trial("用一句话介绍彩虹")), linkButton("填入推理示例",()=>trial("分析彩虹形成的原因"))));
	};
	function trial(prompt) {
		ui.testText = prompt;
		ui.testResult = null;
		renderOne("test");
		slots.get("test")?.scrollIntoView?.({block:"center"});
	}
	const modelCard = () => {
		const item = provider();
		if (item.custom) return customCard(item);
		const rows = [providerRow()];
		if (item.missing) return group("对话模型", rows, "这个服务商已经删除了，请重新选一家。", MODEL_HINT);
		if (item.relay) {
			rows.push(textRow({ title: "地址", name: "RelayURL", placeholder: "https://example.com/v1" }));
			rows.push(
				row(
					label("接口格式"),
					segmented(
						[
							{ value: "openai", label: "OpenAI" },
							{ value: "responses", label: "Responses" },
							{ value: "anthropic", label: "Claude" },
						],
						val("RelayFormat") || "openai",
						pick => {
							edit("RelayFormat", pick);
							renderPage();
						},
					),
				),
			);
		}
		rows.push(textRow({ title: "模型", name: modelName(item), onedit:()=>renderOne("routing"), placeholder: item.model || "必填", after: linkButton("选择", () => pickModel("chat")) }));
		rows.push(secretRow("密钥", item), clearKeyRow(item, "model"));
		return group("对话模型", rows, item.relay ? "自己搭的中转不需要密钥时，密钥可以留空。\n地址写到 /v1 为止，只写域名会自动补上 /v1。" : "密钥在服务商的开发者平台创建。\n网页版订阅的登录用不了。", MODEL_HINT);
	};

	const testCard = () =>
		card(
			{ title: "测试连接", hint: "直接试用上方未保存的设置。" },
			list([
				areaRow({ value: ui.testText, placeholder: "问点什么，不填就问「只回复：pong」", rows: 2, oninput: event => (ui.testText = event.target.value) }),
				actionRow(button({ text: "发送测试", primary: true, busy: ui.testBusy, onclick: runTest })),
				ui.testBusy ? wait("正在等待模型回答，最多 50 秒。") : ui.testResult ? testResultRow(ui.testResult) : null,
			]),
			foot("会带上 Siri 对话的系统提示词。"),
		);

	const imageCard = () => {
		const item = imageProvider();
		const chat = provider();
		const rows = [selectRow({ title: "服务商", name: "ImageProvider", options: providerOptions("ImageProvider", [{ value: "", label: "不画图" }]), after: renderPage })];
		if (item) {
			rows.push(textRow({ title: "模型", name: "ImageModel", placeholder: item.image.model || "必填", after: linkButton("选择", () => pickModel("image")) }));
			if (item.id !== chat.id) rows.push(secretRow("密钥", item), clearKeyRow(item, "image"));
			rows.push(areaRow({ value: ui.drawText, placeholder: "画什么，不填就画一只小企鹅", rows: 2, oninput: event => (ui.drawText = event.target.value) }));
			rows.push(actionRow(button({ text: "画一张试试", primary: true, busy: ui.drawBusy, onclick: runDraw })));
			if (ui.drawBusy) rows.push(wait("正在等待画图，最多 55 秒。"));
			else if (ui.drawResult) {
				const result = ui.drawResult;
				const meta = [result.ok ? "成功" : "失败", result.decision, result.ms === undefined ? "" : seconds(result.ms), result.label ? result.label + SEP + result.model : "", result.ok ? result.width + "×" + result.height + SEP + Math.round(result.size / 1024) + " KB" : ""].filter(Boolean).join(SEP);
				rows.push(resultRow({ ok: result.ok, meta, body: result.ok ? "" : result.error, image: result.ok ? "data:" + result.mime + ";base64," + result.b64 : null }));
			}
		}
		const same = item && item.id === chat.id ? "和对话用的是同一把密钥。\n" : "";
		const searching = val("PrivateMode") === "1" ? "已启用隐私模式，Siri 对话绘图暂停。\n" : item && searchExclusiveOn() ? "联网搜索打开着，这时不能画图。\n" : "";
		return group("绘图", rows, item ? searching + same + "对话模型需要支持工具调用，才能自己决定要不要画图。\n图片要小于 9 MB。" : "选一家，就能让 Siri 画图。\n画图和对话用同一家的密钥。");
	};

	// ---------- 联网搜索 ----------

	/** 当前对话配置的接口格式（含中转和自定义服务商） */
	const chatFormat = () => {
		const item = provider();
		if (item.relay) return val("RelayFormat") || "openai";
		if (item.custom) return item.format || "openai";
		return item.id === "claude" ? "anthropic" : "openai";
	};

	/** 当前对话服务商能否开启联网搜索：支持 Responses、Claude 格式以及 DeepSeek；exclusive 表示与画图互斥 */
	const searchCapability = () => {
		const item = provider();
		const format = chatFormat();
		const model = val(modelName(item)) || item.model || "";
		if (item.id === "deepseek" && !/^deepseek-flash$/i.test(model)) return null;
		if (item.id === "deepseek") return { hint: "只有 deepseek-flash 支持", exclusive: true };
		if (format === "responses") return { hint: "使用 Responses 原生 web_search", exclusive: false };
		if (format === "anthropic") {
			const isGemini = /gemini/i.test(model);
			return { hint: isGemini ? "经 Claude 接口触发 Google 搜索" : "使用 Claude 原生 web_search", exclusive: isGemini };
		}
		return null;
	};

	/** 联网搜索现在是不是打开（含还没保存的修改） */
	const searchOn = () => Boolean(searchCapability()) && val("WebSearch") === "1";
	const searchExclusiveOn = () => Boolean(searchCapability()?.exclusive) && val("WebSearch") === "1";

	/** 联网搜索：开关 + 说明。当前服务商/格式不支持时不显示 */
	const searchCard = () => {
		const cap = searchCapability();
		if (!cap) return null;
		const on = val("WebSearch") === "1";
		return h(
			"section",
			{ class: "card" },
			h(
				"div",
				{ class: "card-head" },
				grow(h("h2", {}, "联网搜索"), h("p", { class: "hint" }, cap.hint)),
				switchControl(on, "联网搜索", next => {
					edit("WebSearch", next ? "1" : "0");
					renderPage();
				}),
			),
			on && provider().id === "deepseek" ? row(grow(label("流式兼容"),h("p",{class:"hint"},"实验选项。先测试带来源的问题，成功后再保存。")),switchControl(val("DeepSeekStream") === "1","流式兼容",next => {
				edit("DeepSeekStream",next ? "1" : "0");
				renderOne("search");
			})) : null,
			h(
				"div",
				{ class: "explain" },
				h("p", { class: "summary" }, "模型按需搜索。有引用时会附上来源卡片。"),
				h("p", { class: "state" + (on ? " active" : "") }, cap.exclusive ? "打开：这时 Siri 不能画图。" : "打开：可与画图同时使用。"),
				h("p", { class: "state" + (on ? "" : " active") }, "关闭：只用模型自己的知识回答。"),
			),
		);
	};

	// ---------- 提示词页 ----------

	/** 三份提示词：每一类请求一份 */
	const PROMPTS = {
		SystemPrompt: { title: "Siri 对话提示词", builtin: () => (val("ImageProvider") ? view.builtin.draw : view.builtin.plain), notes: "每次提问，手机上的当前时间会自动附在最后。" },
		ComposePrompt: { title: "写作工具提示词", builtin: () => view.builtin.compose, notes: "给写作工具里的「撰写」用。\n输出格式的要求（正文加三条修改建议）会自动附在后面，不用写。\n每次请求，手机上的当前时间会自动附在最后。" },
		VisionPrompt: { title: "视觉智能提示词", builtin: () => view.builtin.vision, notes: "给相机识图用，照片会连同提示词一起交给模型。\n每次请求，手机上的当前时间会自动附在最后。" },
	};

	/** 一份提示词：折叠着只显示是「内置」还是「自定义」，点开才能看和改。选自定义时先带出内置内容，方便在它的基础上改 */
	const promptCard = name => {
		const def = PROMPTS[name];
		const builtin = def.builtin();
		const mode = ui.promptMode[name] || (val(name) ? "custom" : "builtin");
		const open = Boolean(ui.open[name]);
		const toggleOpen = () => {
			ui.open[name] = !open;
			renderOne("prompt:" + name);
		};
		const head = h(
			"div",
			{
				class: "card-head click",
				role: "button",
				tabindex: "0",
				"aria-expanded": open ? "true" : "false",
				onclick: toggleOpen,
				onkeydown: event => {
					if (event.key !== "Enter" && event.key !== " ") return;
					event.preventDefault();
					toggleOpen();
				},
			},
			grow(h("h2", {}, def.title), h("p", { class: "hint" }, mode === "custom" ? "自定义" + SEP + Array.from(val(name) || builtin).length + " 字" : "使用内置")),
			badge(mode === "custom" ? "自定义" : "内置", mode === "custom" ? "accent" : ""),
			h("span", { class: "chev" }, icon("chevron", 18)),
		);
		const body = open
			? [
					list([
						row(
							segmented(
								[
									{ value: "builtin", label: "内置" },
									{ value: "custom", label: "自定义" },
								],
								mode,
								pick => {
									ui.promptMode[name] = pick;
									if (pick === "builtin") edit(name, "");
									renderOne("prompt:" + name);
								},
							),
						),
						mode === "custom" ? areaRow({ value: val(name) || builtin, rows: 12, oninput: event => edit(name, event.target.value) }) : areaRow({ value: builtin, rows: 9, readonly: true }),
					]),
					foot((mode === "custom" ? "上面是内置提示词，可以直接在它的基础上改。\n全部删掉就等于用内置的。\n" : "这是内置提示词。想自己写，点上面的「自定义」。\n") + def.notes),
				]
			: [];
		return h("section", { class: "card" + (open ? " open" : "") }, head, ...body);
	};

	// ---------- 接管页 ----------

	const introCard = () => h("div", { class: "intro" }, h("p", {}, "这里决定哪些请求交给你的模型。"), h("p", {}, "靠请求里的 User-Agent 认出是哪个功能发的。"), h("p", {}, "关掉的那一项，原样交给千问。"), h("p", {}, "默认全部打开，改完要点「保存」。"));

	/** 一类接管：开关 + 说明（做什么、打开会怎样、关闭会怎样）+ 识别依据。当前的状态那一条会高亮 */
	const featureCard = item => {
		const on = featureOn(item);
		return h(
			"section",
			{ class: "card" },
			h(
				"div",
				{ class: "card-head" },
				chip(FEATURE_ICON[item.id], on ? "" : "muted"),
				grow(h("h2", {}, item.name), h("p", { class: "hint" }, "识别：" + item.basis)),
				switchControl(on, item.name, next => {
					edit(item.arg, next ? "1" : "0");
					renderOne("feature:" + item.id);
				}),
			),
			h("div", { class: "explain" }, h("p", { class: "summary" }, item.summary), h("p", { class: "state" + (on ? " active" : "") }, item.on), h("p", { class: "state" + (on ? "" : " active") }, item.off)),
		);
	};

	// ---------- 设置页 ----------

	const generalCard = () => {
		const levels = [
			["OFF", "关闭"],
			["ERROR", "只记错误"],
			["WARN", "警告（默认）"],
			["INFO", "信息"],
			["DEBUG", "调试"],
			["ALL", "全部"],
		].map(([value, text]) => ({ value, label: text }));
		const rows = [
			textRow({ title: "最多等待（秒）", name: "Timeout", placeholder: String(view.limits.timeout.default), numeric: true }),
			textRow({ title: "回答长度上限", name: "MaxTokens", placeholder: "不限制", numeric: true }),
			textRow({ title: "请求策略", name: "Policy", placeholder: "自动" }),
			selectRow({ title: "日志等级", name: "LogLevel", options: levels, fallback: "WARN", after: () => {} }),
		];
		return group(
			"通用",
			rows,
			"最多等待：要等模型写完才会显示，范围 " + view.limits.timeout.min + " 到 " + view.limits.timeout.max + "。\n请求策略：连不上时，填你的代理策略组名称。",
		);
	};

	const maintenanceCard = () => {
		const count = view.saved.filter(name => !name.startsWith("Custom")).length;
		const customs = idsOf(saved).length;
		return card(
			{ title: "维护" },
			list([actionRow(button({ text: "清除统计", onclick: clearStats }), button({ text: "恢复为" + source.name, danger: true, onclick: resetAll }))]),
			foot([count ? "面板里保存了 " + count + " 项设置，它们优先于" + source.name + "。" : "还没有在面板里保存过设置，现在用的都是" + source.name + "。", customs ? "另有 " + customs + " 个自定义服务商，恢复时会保留。" : ""].filter(Boolean).join("\n")),
		);
	};

	const aboutCard = () => card({ title: "关于" }, list([staticRow("版本", view.version || "开发版"), staticRow("运行位置", "你的手机（" + tool + " 本地）")]), foot("接管的请求在手机本地处理，不会发给千问。\n只有你选的模型服务商会收到问题。"));

	// ---------- 外观 ----------

	// 没有 siriGlass（旧页面、测试）就不显示「外观」
	const glassApi = () => (typeof siriGlass === "undefined" ? null : siriGlass);

	const lookCard = () => {
		const api = glassApi();
		if (!api) return null;
		const minimal = api.look().theme === "minimal";
		const themeRow = row(
			label("主题"),
			segmented(
				[
					{ value: "glass", label: "高斯模糊" },
					{ value: "minimal", label: "简约" },
				],
				minimal ? "minimal" : "glass",
				pick => {
					api.set({ theme: pick });
					renderOne("look");
				},
			),
		);
		return card(
			{ title: "外观" },
			list([themeRow]),
			foot(minimal ? "简约主题使用纯色分组卡片并关闭背景动效，更省电。\n保存在当前浏览器，浅色与深色跟随系统。" : "高斯模糊主题使用半透明磨砂卡片与柔光动态背景。\n保存在当前浏览器，浅色与深色跟随系统。"),
		);
	};

	// ---------- 应用壳：页面、头部、导航 ----------

	/** 页面 → 里面的卡片（id 就是 renderOne 用的名字） */
	let notes = null;
	async function manageNotes(write) {
		const current = notes;
		if (!write && current && current.edit !== current.text) return toast("请先保存或放弃编辑","bad");
		if (write && !await ask("保存记忆","用编辑后的内容替换本地条目？删除的条目无法恢复。",{confirm:"保存"})) return;
		const result = await api("memory",write ? {before:current.text,text:current.edit} : {});
		if (!result.ok) return toast(result.error,"bad");
		if (!view || val("PrivateMode") === "1") return;
		if (notes !== current || (!write && current && current.edit !== current.text)) return;
		notes = {...result,edit:result.text};
		renderOne("memory");
		if (write) toast("记忆已保存");
	}
	const memoryCard = () => {
		if (val("PrivateMode") === "1" || saved("PrivateMode") === "1") {
			notes = null;
			return card({title:"长期记忆",hint:"隐私模式下暂停"});
		}
		return card({title:"长期记忆",hint:saved("LongMemory") === "1" ? "已开启 · 最多发送三条匹配记忆" : "已暂停 · 在概览开启并保存"},
			foot("仅存小火箭本地，未单独加密。不要填写敏感信息。清除应用数据可能丢失。"),
			notes ? list([
				row(grow(label("转写预览"),h("p",{class:"hint"},"本地保留上次开头 100 字，关闭并保存后清除")),switchControl(val("PreviewSpeech")==="1","转写预览",on=>{edit("PreviewSpeech",on?"1":"0");renderOne("memory");})),
				val("PreviewSpeech")==="1" && notes.last?.preview && foot(notes.last.preview),
				row(grow(label("最近一次 Siri 识别"),h("p",{class:"hint"},notes.last ? new Date(notes.last.at).toLocaleString()+SEP+notes.last.result : "尚无记录，请开启长期记忆后对 Siri 说“问千问，记住我的手机是苹果手机”")),linkButton("刷新记忆",()=>manageNotes(false))),
				areaRow({title:notes.count+" / 32 条 · 已存 "+notes.bytes+" / 8192 字节",rows:5,value:notes.edit,placeholder:"手机：使用苹果手机",
					hint:"每行一个关键词和内容，用冒号分隔。通用表示每次都带上。删行后保存即可删除。",oninput:e=>{ notes.edit=e.target.value; }}),
				actionRow(linkButton("关闭并放弃",()=>{notes=null;renderOne("memory");}),linkButton("保存记忆",()=>manageNotes(true))),
				areaRow({title:"口令试识别",value:notes.query || "",rows:2,placeholder:"记住，我的手机是苹果手机",oninput:e=>{notes.query=e.target.value;}}),
				actionRow(linkButton("测试口令（不写入）",async()=>{
					const result=await api("memory",{try:notes.query || ""});
					toast(result.result || result.error);
				}))
			]) : actionRow(linkButton("管理本地记忆",()=>manageNotes(false))));
	};
	const displayCard = () => group("千问账号显示",[
		selectRow({title:"显示方式",name:"DisplayMode",options:choices([["original","原账号"],["balance","模型与余额"],["brand","Siri Personal · 服务商"],["custom","自定义"]]),after:()=>renderOne("display")}),
		val("DisplayMode")==="custom" && textRow({title:"显示名",name:"DisplayName",placeholder:"最多 40 字"})
	],"保存后重新进入千问扩展。余额查询失败仅显示模型。");
	const PAGES = [
		{ id: "overview", label: "概览", glyph: "home", cards: ["hero", "handoff", "activity", "personal", "lab", "history", "stats", "takeover"] },
		{ id: "models", label: "模型", glyph: "cpu", cards: ["model", "routing", "search", "test", "image"] },
		{ id: "prompts", label: "提示词", glyph: "text", cards: ["memory", "prompt:SystemPrompt", "prompt:ComposePrompt", "prompt:VisionPrompt"] },
		{ id: "features", label: "接管", glyph: "toggle", cards: ["intro", "feature:vision", "feature:compose", "feature:chat","display"] },
		{ id: "settings", label: "设置", glyph: "sliders", cards: ["look", "general", "maintenance", "about"] },
	];

	const BUILDERS = { handoff:shortcutCard, routing:routingCard, display:displayCard, memory:memoryCard, hero: heroCard, personal:personalCard, activity:activityCard, lab: labCard, stats: statsCard, takeover: takeoverCard, history: historyCard, model: modelCard, search: searchCard, test: testCard, image: imageCard, intro: introCard, look: lookCard, general: generalCard, maintenance: maintenanceCard, about: aboutCard };

	/** 按 id 生成一张卡片 */
	const build = id => {
		if (id.startsWith("prompt:")) return promptCard(id.slice(7));
		if (id.startsWith("feature:")) return featureCard(view.features.find(item => item.id === id.slice(8)));
		return BUILDERS[id]();
	};

	const logo = () => (brandIcons ? picture(brandIcons, "logo") : h("span", { class: "logo" }, icon("bolt", 20)));

	/** 右上角的状态：没配好 / 接管项有关着的 / 运行中 */
	const visibleFeatures = () => view.features.filter(item => item.id !== "account");
	const statusPill = () => {
		if (saved("PrivateMode") === "1" && view.config.ok && visibleFeatures().some(item => item.enabled)) return {text:"隐私模式",tone:"good"};
		if (!view.config.ok) return { text: "未配置", tone: "bad" };
		const off = visibleFeatures().filter(item => !item.enabled).length;
		if (off === 0) return { text: "运行中", tone: "good" };
		return { text: off === visibleFeatures().length ? "已全部关闭" : "部分已关闭", tone: "warn" };
	};

	const headerKids = () => {
		const pill = statusPill();
		const page = PAGES.find(item => item.id === ui.page);
		return [
			h("div", { class: "brand" }, logo(), h("div", { class: "brand-text" }, h("p", { class: "app-name" }, "Siri Personal", h("small",{class:"hint"}," v" + (view.version || "2.1 dev"))), h("p", { class: "sub" }, view.config.label ? view.config.label + SEP + view.config.model : "还没选好服务商"))),
			h("h1", { class: "page-title" }, page.label),
			h("span", { class: "pill " + pill.tone }, pill.text),
		];
	};

	const navKids = () => [
		h("div", { class: "side-brand" }, logo(), h("span", {}, "Siri Personal", h("small",{class:"hint"}, " v" + (view.version || "2.1 dev")))),
		...PAGES.map(item => h("button", { type: "button", class: "tab", "aria-current": item.id === ui.page ? "page" : null, onclick: () => go(item.id) }, h("span", { class: "ico" }, icon(item.glyph, 22)), h("span", { class: "tab-label" }, item.label))),
	];

	/** 应用壳的三个部分，和当前页面里每张卡片的容器 */
	const chrome = {};
	const slots = new Map();

	/** 重画整个应用壳和当前页面（保存、恢复这类会改变设置的操作之后用） */
	function renderAll() {
		chrome.header = h("header", { class: "appbar" });
		chrome.nav = h("nav", { class: "tabs", "aria-label": "页面" });
		chrome.page = h("div", { class: "page" });
		app.replaceChildren(h("div", { class: "shell" }, chrome.nav, h("main", { class: "main" }, chrome.header, chrome.page)));
		renderChrome();
		renderPage();
	}

	function renderChrome() {
		chrome.header.replaceChildren(...headerKids());
		chrome.nav.replaceChildren(...navKids());
	}

	/** 重画当前页面里的全部卡片（服务商这类会改变页面结构的选项变化时用） */
	function renderPage() {
		slots.clear();
		const overview = ui.page === "overview";
		const visible = dashboardSections.find(section=>section[0] === (ui.section || "home"))[2];
		chrome.page.replaceChildren(
			...(overview ? [dashboard()] : []),
			...PAGES.find(item => item.id === ui.page).cards.flatMap(id => {
				const node = build(id);
				if (!node) return [];
				const slot = h("div", { class: "slot slot-"+id, hidden:overview && !visible.includes(id) }, node);
				slots.set(id, slot);
				return [slot];
			}),
		);
	}

	/** 只重画一张卡片（不打断别处正在输入的内容）；这张卡片不在当前页面、或者页面已经过期时什么也不做 */
	function renderOne(id) {
		if (view) slots.get(id)?.replaceChildren(build(id));
	}

	/** 换到另一个页面。草稿不受影响 */
	function go(id) {
		if (id === "overview") ui.section = "home";
		ui.page = id;
		renderChrome();
		renderPage();
		if (typeof window !== "undefined") window.scrollTo(0, 0);
	}

	// ---------- 保存栏、提示、过期 ----------

	const countEl = h("span", { class: "count" });
	const saveButton = h("button", { type: "button", class: "btn primary small", onclick: () => save() }, "保存");
	const bar = h("div", { class: "savebar", role: "region", "aria-label": "未保存的修改" }, countEl, h("button", { type: "button", class: "btn small", onclick: () => discard() }, "放弃"), saveButton);
	const toastEl = h("div", { class: "toast", role: "status" });
	layer.append(bar, toastEl);

	function syncBar() {
		const count = Object.keys(draft).length;
		bar.classList.toggle("show", count > 0 && view !== null);
		countEl.textContent = count + " 项未保存";
		saveButton.disabled = saving;
	}

	function toast(message, tone) {
		toastEl.textContent = message;
		toastEl.className = "toast show " + (tone || "");
		clearTimeout(toastTimer);
		toastTimer = setTimeout(
			() => {
				toastEl.className = "toast";
			},
			tone === "bad" ? 6000 : 2200,
		);
	}

	/** 没有设置数据可以显示时（载入中、过期、连不上）整个页面换成一张说明 */
	function notice(title, message) {
		app.replaceChildren(h("main", { class: "notice" }, logo(), h("h1", {}, title), h("p", {}, message)));
	}

	function expire() {
		view = null;
		closeSheet();
		syncBar();
		notice("链接已过期", "回到 iOS 设置，点千问的「反馈与申诉」。\n会重新打开设置面板。");
	}

	async function save() {
		saving = true;
		syncBar();
		const result = await api("save", { set: draft });
		saving = false;
		if (!result.ok) {
			syncBar();
			return toast(result.error, "bad");
		}
		view = result;
		if (notes?.last) delete notes.last.preview;
		draft = {};
		ui.promptMode = {};
		renderAll();
		syncBar();
		toast("已保存");
		refreshBalance();
	}

	function discard() {
		draft = {};
		ui.promptMode = {};
		renderPage();
		syncBar();
	}

	// ---------- 操作 ----------

	/** 把接口返回的运行信息放进 view，并重画受影响的卡片（不动设置项，不打断正在输入的内容） */
	function applyRuntime(result) {
		Object.assign(view, { status: result.status, config: result.config, stats: result.stats, history: result.history, activity:result.activity });
		for (const id of ["hero", "activity", "personal", "lab", "history", "stats", "takeover"]) renderOne(id);
		chrome.header.replaceChildren(...headerKids());
	}

	async function reloadStatus() {
		const result = await api("state");
		if (result.ok && view) applyRuntime(result);
		else if (view) toast(result.error || "刷新失败","bad");
	}

	async function refreshBalance() {
		if (!view || !view.status.balanceSupported) return;
		ui.balanceBusy = true;
		renderOne("hero");
		const result = await api("balance");
		ui.balanceBusy = false;
		if (result.ok && view) {
			view.status.balance = result.balance;
			if (result.accountName) view.status.accountName = result.accountName;
		}
		if (view) {
			renderOne("hero");
			renderOne("stats");
		}
	}

	async function runTest() {
		ui.testBusy = true;
		ui.testResult = null;
		renderOne("hero");
		renderOne("test");
		ui.testResult = await api("test", { values: draft, prompt: ui.page === "models" ? ui.testText : "" });
		ui.testBusy = false;
		renderOne("hero");
		renderOne("test");
		reloadStatus();
	}

	async function runDraw() {
		ui.drawBusy = true;
		ui.drawResult = null;
		renderOne("image");
		ui.drawResult = await api("draw", { values: draft, prompt: ui.drawText });
		ui.drawBusy = false;
		renderOne("image");
	}

	async function clearStats() {
		if (!(await ask("清除统计", "清除累计次数、请求记录、最近一次请求和测试结果？全部每日用量也会清除。", { confirm: "清除" }))) return;
		const result = await api("clear-stats");
		if (!result.ok) return toast(result.error, "bad");
		ui.testResult = null;
		applyRuntime(result);
		toast("已清除");
	}

	async function resetAll() {
		if (!(await ask("恢复为" + source.name, "清掉面板里保存的设置，" + source.reset + "？\n自定义服务商会保留。", { confirm: "恢复", danger: true }))) return;
		const result = await api("reset");
		if (!result.ok) return toast(result.error, "bad");
		view = result;
		if (notes?.last) delete notes.last.preview;
		draft = {};
		ui.promptMode = {};
		renderAll();
		syncBar();
		toast("已恢复");
	}

	// ---------- 弹层：选择模型、添加服务商 ----------

	function closeSheet() {
		ui.sheet = null;
		layer.querySelector(".sheet-mask")?.remove();
	}

	/** 从底部弹出一层（点遮罩或「取消」收起），返回放内容的容器 */
	function openSheet(title) {
		const body = h("div", { class: "sheet-body" });
		const mask = h(
			"div",
			{
				class: "mask bottom sheet-mask",
				onclick: event => {
					if (event.target === mask) closeSheet();
				},
			},
			h("div", { class: "sheet", role: "dialog", "aria-label": title }, h("div", { class: "sheet-head" }, h("strong", {}, title), linkButton("取消", closeSheet)), body),
		);
		layer.querySelector(".sheet-mask")?.remove();
		layer.append(mask);
		return body;
	}

	/**
	 * 向服务商取模型列表，弹出来让用户点选。
	 * 选对话模型时，名字看起来不是对话的（嵌入、语音、画图……）默认藏起来，列表最后有一行可以展开。
	 */
	async function pickModel(target) {
		const name = target === "deep" ? "DeepModel" : target === "image" ? "ImageModel" : modelName(provider());
		const sheet = { target, query: "", models: [], hidden: [], showAll: false };
		ui.sheet = sheet;
		const items = h("div", { class: "list boxed" });
		const search = h("input", {
			type: "search",
			class: "search",
			placeholder: "搜索",
			autocomplete: "off",
			autocapitalize: "off",
			autocorrect: "off",
			spellcheck: "false",
			oninput: () => {
				sheet.query = search.value;
				fill();
			},
		});
		const body = openSheet("选择模型");
		body.append(wait("正在向服务商获取模型列表……"));

		function fill() {
			const query = sheet.query.trim().toLowerCase();
			const pool = sheet.showAll ? [...sheet.models, ...sheet.hidden].sort() : sheet.models;
			const shown = pool.filter(id => id.toLowerCase().includes(query));
			const rows = shown.length
				? shown.slice(0, 200).map(id =>
						h(
							"button",
							{
								type: "button",
								class: "row pick",
								onclick: () => {
									edit(name, id);
									closeSheet();
									renderOne(target === "image" ? "image" : "model");
									renderOne("routing");
								},
							},
							id,
						),
					)
				: [h("div", { class: "row wait" }, pool.length || sheet.hidden.length ? "没有匹配的模型" : "服务商没有返回任何模型")];
			if (sheet.hidden.length && !sheet.showAll) {
				rows.push(
					h(
						"button",
						{
							type: "button",
							class: "row link-row",
							onclick: () => {
								sheet.showAll = true;
								fill();
							},
						},
						"显示另外 " + sheet.hidden.length + " 个（嵌入、语音、画图等）",
					),
				);
			}
			items.replaceChildren(...rows);
		}

		const result = await api("models", { values: draft, target });
		if (ui.sheet !== sheet) return;
		if (!result.ok) {
			body.replaceChildren(h("p", { class: "sheet-note bad" }, result.error));
			return;
		}
		sheet.models = result.models;
		sheet.hidden = result.hidden || [];
		body.replaceChildren(search, items);
		fill();
	}

	/** 添加服务商：弹出模板列表，点一个就照它新建一份自定义服务商（还只是草稿，点「保存」才写入） */
	function openTemplates() {
		ui.sheet = { target: "templates" };
		const body = openSheet("添加服务商");
		for (const group of ["通用", "常用服务", "本机"]) {
			body.append(
				h("p", { class: "group-title" }, group),
				h(
					"div",
					{ class: "list boxed" },
					view.templates
						.filter(item => item.group === group)
						.map(item =>
							h(
								"button",
								{ type: "button", class: "row tpl", onclick: () => addCustom(item) },
								grow(h("p", { class: "l1" }, item.name), h("p", { class: "l2" }, [item.name === formatInfo(item.format).label ? "" : formatInfo(item.format).label, item.note || item.url.replace(/^https?:\/\//, "")].filter(Boolean).join(SEP))),
								h("span", { class: "chev" }, icon("chevron", 16)),
							),
						),
				),
			);
		}
	}

	/** 照模板新建一份自定义服务商，并选用它；名字和已有的重复时加个序号 */
	function addCustom(template) {
		const ids = idsOf(val);
		closeSheet();
		if (ids.length >= view.limits.custom) return toast("最多添加 " + view.limits.custom + " 个自定义服务商。", "bad");
		let id = "";
		while (!id || ids.includes(id) || idsOf(saved).includes(id)) id = (Math.random().toString(36).slice(2) + "000000").slice(0, 6);
		const names = ids.map(other => val(fieldName(other, "Name")));
		let name = template.name;
		for (let number = 2; names.includes(name); number++) name = template.name + " " + number;
		edit("CustomIds", [...ids, id].join(","));
		edit(fieldName(id, "Name"), name);
		edit(fieldName(id, "Format"), template.format);
		if (template.url) edit(fieldName(id, "URL"), template.url);
		edit("Provider", "custom:" + id);
		renderPage();
	}

	/** 删除一份自定义服务商：先问一句；只是改草稿（把它从编号清单里去掉），点「保存」才真的删（它的设置、密钥由保存时一起清掉） */
	async function deleteCustom(id) {
		const name = customItem(id, val).label;
		if (!(await ask("删除服务商", "把「" + name + "」从列表里去掉？\n点「保存」后才真的删除，点「放弃」可以恢复。", { confirm: "删除", danger: true }))) return;
		for (const field of view.customFields) delete draft[fieldName(id, field)];
		edit("CustomIds", idsOf(val).filter(other => other !== id).join(","));
		if (val("Provider") === "custom:" + id) edit("Provider", view.providers[0].id);
		if (val("ImageProvider") === "custom:" + id) edit("ImageProvider", "");
		renderPage();
	}

	// ---------- 启动 ----------

	notice("正在载入", "稍等一下……");
	(async () => {
		const result = await api("state");
		if (!result.ok) {
			// 过期的提示已经由 api 画好了，只有还停在「载入中」才换成失败的原因
			if (view === null && app.querySelector("h1")?.textContent === "正在载入") notice("打不开", result.error || "加载失败。");
			return;
		}
		view = result;
		renderAll();
		syncBar();
		refreshBalance();
	})();
}
