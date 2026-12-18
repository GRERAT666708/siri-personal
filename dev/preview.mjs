// Local demo only. Dummy data and a fetch stub avoid external connections.
import {writeFileSync,readFileSync} from "node:fs";
import {surge} from "../test/surge-global.mjs";
import {argString} from "../test/helpers.mjs";
import {recordRequest} from "../src/state.mjs";
import {buildView} from "../src/web-api.mjs";
import {renderPanelPage} from "../src/web-page.mjs";
surge.reset();
globalThis.$argument = argString({Provider:"deepseek",DeepSeekKey:"demo", EnableVision:"0",EnableCompose:"0"});
const now = Date.now();
for (const [day,n] of [5,7,3,6,9,4,11].entries()) {
	Date.now = () => now - (6-day)*86400000;
	for(let i=0;i<n;i++){
		const input=222+40*i, output=94+12*i;
		recordRequest({feature:"chat",provider:"deepseek",model:"deepseek-flash",label:"DeepSeek",kind:"text",ok:true,ms:450+(i*707)%2900,chars:output,
			route:["named","plain","follow"][i%3],tokens:input+output,usage:{input,output,hit:120}});
	}
}
const data = buildView();
Object.assign(data.values, {AutoRoute:"1",RouteProvider:"deepseek",DeepModel:"deepseek-v4-pro"});
data.version = JSON.parse(readFileSync("package.json","utf8")).version;
data.status.balance = "模拟数据";
const preview = '<script>window.fetch=async url=>({status:200,json:async()=>url==="api/state"?'+JSON.stringify(data).replaceAll("<","\\u003c")+':url==="api/answer"?{ok:true,text:"明天下午三点，带上项目资料参加会议。"}:{ok:false,error:"离线预览，不能保存设置或连接服务商"}})</script>';
writeFileSync("../Siri-Personal-preview.html",renderPanelPage({token:"deed",nonce:"demo"}).replace("<body>",()=>"<body>"+preview));
