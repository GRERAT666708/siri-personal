import { resolveConfig } from "./config.mjs";
import { PROVIDERS } from "./providers.mjs";
import { customName, parseProviderId } from "./custom.mjs";
import { needsSearch } from "./strategy.mjs";

const analysis = new RegExp("分析|推理|推导|证明|论证|规划|制定.{0,12}计划|评估|对比|比较|权衡|设计.{0,12}方案|写.{0,10}代码|编程|调试|排查|算法|解方程|详细解释|深度思考|analy[sz]e|debug|prove|step by step","i");
const simple = new RegExp("^(简单说|简短回答|一句话|翻译|不用分析|不要分析)");
const drawing = new RegExp("画一|画个|画图|生成.{0,8}(图片|图像)|绘制|改图|draw |generate an image","i");

// Scope the second model to the service whose model list it came from.
export function routeChat(args, base, query, hasImage = false) {
	if (!base.ok || args.AutoRoute !== "1" || args.RouteProvider !== base.provider || !args.DeepModel) return base;
	const daily = reason => {
		const config = {...base, decision:reason};
		if (config.serverTools && config.provider === "deepseek" && args.SmartSearch === "1" && !needsSearch(query)) {
			delete config.serverTools;
			config.skipped = true;
		}
		return config;
	};
	if (hasImage || drawing.test(query)) return daily("图像任务");
	if (base.serverTools && needsSearch(query)) return daily("联网优先");
	if (simple.test(query)) return daily("简短任务");
	const complex = analysis.test(query);
	if (!complex && query.length < 160) return daily("日常问答");

	const custom = parseProviderId(base.provider);
	const field = custom ? customName(custom,"Model") : PROVIDERS[base.provider].arg + "Model";
	const deep = resolveConfig({...args,[field]:args.DeepModel,WebSearch:"0",ImageProvider:""});
	if (!deep.ok) return deep;
	if (deep.provider === "deepseek") deep.body = {...deep.body,thinking:{type:"enabled"}};
	deep.decision = complex ? "复杂分析" : "长问题";
	return deep;
}
