import { loadArgs } from "./settings.mjs";
import { resolveConfig } from "./config.mjs";
import { getBalance } from "./balance.mjs";

// 仅修改已登录账号的显示字段，不读取请求头，不构造账号身份。
async function display() {
	const args = loadArgs();
	const mode = args.DisplayMode;
	if (!["custom","balance","brand"].includes(mode)) return {};
	const response = globalThis.$response;
	const status = Number(String(response?.statusCode ?? response?.status).match(/\b[1-5]\d{2}\b/)?.[0]);
	if (status !== 200 || typeof response.body !== "string") return {};
	const data = JSON.parse(response.body);
	if (!data?.id || typeof data.name !== "string") return {};
	let name = args.DisplayName?.trim();
	if (mode !== "custom") {
		const cfg = resolveConfig(args);
		if (!cfg.ok) return {};
		if (mode === "brand") name = "Siri Personal · " + cfg.label;
		else {
			const balance = await getBalance(cfg,{force:true,timeout:3,stale:false});
			const model = cfg.provider === "deepseek" && cfg.model === "deepseek-flash" ? "DeepSeek Flash" : cfg.model;
			name = [model,balance].filter(Boolean).join(" · ");
		}
	}
	if (!name || /[\r\n]/.test(name)) return {};
	return {body:JSON.stringify({...data,name})};
}
display().then(result => globalThis.$done(result), () => globalThis.$done({}));
