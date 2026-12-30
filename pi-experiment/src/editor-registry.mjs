// Register the actual application-side editor adapter with Pi.
// A production controller must supply a bounded, fresh authenticated RLS client;
// this experiment supplies a synthetic client only.
import {createPiEditorTools} from "../../src/server/pi-editor-tools.ts";
import {obj,str,num} from "@earendil-works/pi-schema";
const output = x => ({output:[{type:"text",text:JSON.stringify(x)}]});
export function registerEditorTools(registry,client,scope) {
 const tools=createPiEditorTools(client,scope);
 registry.install({name:"orivelo-editor-adapter",tools:[
  {name:"read_file",description:"Read a file in the pinned editor project",parameters:obj({path:str()}),replay:"safe",execute:async args=>output(await tools.read(args.path))},
  {name:"edit_file",description:"Save a file with expected revision and stable operation ID",parameters:obj({path:str(),content:str(),revision:num(),operationId:str()}),replay:"safe",execute:async args=>output(await tools.edit(args))}
 ]});
}
