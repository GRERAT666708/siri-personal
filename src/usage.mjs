// Only retain numeric usage fields. Provider-specific objects can include unrelated data.
const count = n => Number.isSafeInteger(n) && n >= 0;
export function readUsage(raw) {
	const input = raw?.prompt_tokens ?? raw?.input_tokens;
	const output = raw?.completion_tokens ?? raw?.output_tokens;
	const hit = raw?.prompt_cache_hit_tokens ?? raw?.prompt_tokens_details?.cached_tokens ?? raw?.input_tokens_details?.cached_tokens;
	const both = count(input) && count(output) && count(input + output);
	const tokens = count(raw?.total_tokens) ? raw.total_tokens : both ? input + output : undefined;
	if (tokens == null) return {};
	if (!both || tokens !== input + output) return { tokens };
	return { tokens, usage: { input, output, ...(count(hit) && hit <= input && { hit }) } };
}

// CNY per million tokens (cache hit, miss, output). High tariff is twice the low tariff.
// https://api-docs.deepseek.com/zh-cn/quick_start/pricing/  2026-12-17
export function priceRange(entry) {
	if (entry.provider !== "deepseek" || !entry.usage) return;
	const rates = entry.model === "deepseek-flash" ? [0.02, 1, 4] : entry.model === "deepseek-v4-pro" ? [0.15, 4.5, 13.5] : null;
	if (!rates) return;
	const {input, output, hit} = entry.usage;
	const price = cached => (cached * rates[0] + (input - cached) * rates[1] + output * rates[2]) / 1e6;
	return {low:price(hit ?? input), high:2 * price(hit ?? 0)};
}

const DAY = 86400000;
const localDay = t => Math.floor((t + 8 * 3600000) / DAY);
const empty = () => ({calls:0, reports:0, tokens:0, split:0, input:0, output:0, priced:0, low:0, high:0});

function accumulate(days, entry) {
	if (entry.pass || !Number.isFinite(entry.t)) return;
	const day = localDay(entry.t);
	const bucket = days[day] ??= empty();
	bucket.calls++;
	if (!count(entry.tokens)) return;
	bucket.reports++;
	bucket.tokens += entry.tokens;
	if (!entry.usage) return;
	bucket.split++;
	bucket.input += entry.usage.input;
	bucket.output += entry.usage.output;
	const price = entry.cost ?? priceRange(entry);
	if (price) {
		bucket.priced++;
		bucket.low += price.low;
		bucket.high += price.high;
	}
}

// Seed once from retained v2.0 history. No extrapolation for evicted records.
export function updateDays(state, entry, now = Date.now()) {
	const days = {...state.days};
	if (!state.days && Array.isArray(state.history)) for (const old of state.history) accumulate(days,old);
	if (entry) accumulate(days,entry);
	const today = localDay(now);
	for (const key of Object.keys(days)) if (+key < today - 61) delete days[key];
	return days;
}

export function summarizeDays(state, now = Date.now()) {
	const days = updateDays(state, null, now);
	const today = localDay(now);
	const date = new Date(today * DAY);
	const sum = first => {
		const result = empty();
		for (let day = first; day <= today; day++) {
			if (days[day]) for (const key of Object.keys(result)) result[key] += days[day][key];
		}
		return result;
	};
	const trend = Array.from({length:7},(_,i) => {
		const day = today - 6 + i;
		const d = new Date(day * DAY);
		const bucket = days[day] ?? empty();
		return {label:(d.getUTCMonth()+1)+"/"+d.getUTCDate(), calls:bucket.calls,
			cost:bucket.priced ? bucket.high : null};
	});
	return {today:sum(today), week:sum(today - (date.getUTCDay()+6)%7), month:sum(today-date.getUTCDate()+1), trend};
}
