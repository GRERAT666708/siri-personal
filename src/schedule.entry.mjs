import {complete} from "./log.mjs";
import {schedule} from "./schedule.mjs";
schedule(globalThis.$request).then(plan=>complete({response:{
	status:200,headers:{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"},body:JSON.stringify(plan)
}}));
