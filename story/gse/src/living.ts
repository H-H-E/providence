import {readFileSync} from "node:fs";
import {parse} from "yaml";
import {simulate} from "./campaigns/living.js";
const [path,journal,seed,mode]=process.argv.slice(2);
if(!path || !journal || !seed || !Number.isSafeInteger(Number(seed))) throw Error("Supply rules, journal and integer seed");
const read=(p:string)=>parse(readFileSync(p,"utf8"));
const {history,...next}=simulate(read(path),Number(seed),read(journal),mode==="--next");
console.log(JSON.stringify(mode==="--next"?next:{history,...next},null,mode==="--next"?0:2));
