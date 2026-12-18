// Keep the self-contained panel under the script size limit. Only the static
// stylesheet is packed. Each ~xxx reference encodes a distance and length.
import { STYLE } from "./src/web-style.mjs";

function pack(css) {
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
	const offsets = new Map();
	let result = "";
	for (let start = 0; start < css.length;) {
		const prefix = css.slice(start, start + 4);
		const previous = offsets.get(prefix);
		const distance = start - previous;
		let length = 0;
		if (distance <= 4095) {
			while (length < Math.min(distance, 67) && css[previous + length] === css[start + length]) length++;
		}
		if (length >= 5) {
			result += "~" + alphabet[distance >> 6] + alphabet[distance & 63] + alphabet[length - 4];
		} else {
			length = 1;
			result += css[start] === "~" ? "~~" : css[start];
		}
		for (let i = start; i < start + length; i++) offsets.set(css.slice(i,i+4), i);
		start += length;
	}
	return result;
}

function unpack(input) {
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
	let css = "";
	for (let i = 0; i < input.length; i++) {
		if (input[i] !== "~") css += input[i];
		else if (input[++i] === "~") css += "~";
		else {
			const start = css.length - (alphabet.indexOf(input[i]) * 64 + alphabet.indexOf(input[++i]));
			css += css.slice(start, start + alphabet.indexOf(input[++i]) + 4);
		}
	}
	return css;
}

export const packStyle = {
	name:"pack-style",
	setup(build) {
		build.onLoad({filter:/web-style\.mjs$/}, () => {
			const packed = pack(STYLE);
			if (unpack(packed) !== STYLE) throw Error("Stylesheet round trip failed");
			return {contents:"export const STYLE = (" + unpack.toString() + ")(" + JSON.stringify(packed) + ")"};
		});
	},
};
