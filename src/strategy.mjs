export function needsSearch(query) {
	if (/\u4e0d(?:\u7528|\u8981|\u5fc5)?(?:\u8054\u7f51|\u641c\u7d22)|\u65e0\u9700\u8054\u7f51|\u79bb\u7ebf\u56de\u7b54/.test(query)) return false;
	return /\u8054\u7f51|\u641c\u7d22|\u67e5\u4e00\u4e0b|\u641c\u4e00\u4e0b|\u67e5\u67e5|\u6765\u6e90|\u6700\u65b0|\u6700\u8fd1|\u8fd1\u671f|\u73b0\u5728|\u76ee\u524d|\u4eca\u5929|\u660e\u5929|\u6628\u5929|\u4eca\u5e74|\u5b9e\u65f6|\u65b0\u95fb|\u4ef7\u683c|\u884c\u60c5|\u5929\u6c14|\u6bd4\u5206|\u6c47\u7387|\u73b0\u4efb|today|latest|news|search/i.test(query);
}

export function spoken(text) {
	if (text.includes("```")) return text;
	return text.replace(/^#{1,6}\s+/gm,"").replace(/\*\*([^*\n]+)\*\*/g,"$1")
		.replace(/\[([^\]]+)\]\(https?:\/\/[^\s)]+\)/g,"$1").replace(/`([^`\n]+)`/g,"$1").trim() || text;
}
