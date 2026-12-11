export const KILO_HOST_EVENTS = String.raw`
import {createConnection} from "node:net";
import {createInterface} from "node:readline";
function watchKilo(client, socketPath, key) {
  const socket = createConnection(socketPath);
  let root, chain = Promise.resolve(), pending = 0;
  const roles = new Map(), paths = new Map(), seen = new Map();
  const remember = (map,k,v) => {
    if (map.size >= 4096 && !map.has(k)) map.delete(map.keys().next().value);
    map.set(k,v);
  };
  async function write(event,data) {
    if(socket.destroyed)return;
    if(!socket.write(JSON.stringify({event,data})+"\n")){
      await new Promise(done=>{
        const finish=()=>{socket.off("drain",finish);socket.off("close",finish);done();};
        socket.once("drain",finish);socket.once("close",finish);
      });
    }
  }
  socket.on("error",()=>{});
  const frames = createInterface({input:socket});
  frames.on("error",()=>frames.close());
  frames.on("line",line=>{
    try {
      const frame = JSON.parse(line);
      if(frame.event==="challenge" && typeof frame.data==="string"){
        write("prove",createHmac("sha256",key).update("kilo-events:"+frame.data).digest("hex"));
      } else if(frame.event==="owned" && typeof frame.data?.root==="string" && !root) {
        root=frame.data.root;
        if(frame.data.restore) chain=chain.then(restore).catch(()=>{}).finally(()=>write("restored",null));
      }
    } catch {}
  });
  async function route(id) {
    if(paths.has(id)) return paths.get(id);
    const path=[];
    for(let next=id; next;){
      if(path.length>=16 || path.includes(next) || !/^ses_[a-zA-Z0-9]{8,100}$/.test(next))return;
      path.unshift(next);
      if(next===root){remember(paths,id,path);return path;}
      const row=(await client.session.get({path:{id:next}})).data;
      if(!row || row.id!==next)return;
      next=row.parentID;
    }
  }
  async function apply(event) {
    const p=event.properties, id=p?.sessionID;
    if(!root || typeof id!=="string" || id===root)return;
    const path=await route(id);
    if(!path || path.length<2)return;
    let status, meta, part;
    if(event.type==="session.created" || event.type==="session.updated"){
      const row=p.info;
      if(!row || row.id!==id || row.parentID!==path.at(-2))return;
      meta={title:row.title,cwd:row.directory};
      if(event.type==="session.created")status="created";
    }else if(event.type==="session.status"){
      status=p.status?.type==="busy"||p.status?.type==="retry"?"running":p.status?.type==="idle"?"completed":undefined;
      if(!status)return;
    }else if(event.type==="session.idle")status="completed";
    else if(event.type==="session.error")status="failed";
    else if(event.type==="message.updated"){
      const m=p.info;
      if(m?.sessionID===id && (m.role==="user"||m.role==="assistant")) remember(roles,id+":"+m.id,{role:m.role,created:m.time?.created});
      return;
    }else if(event.type==="message.part.updated"){
      const v=p.part;
      if(!v || v.sessionID!==id || typeof v.id!=="string" || v.synthetic || v.ignored)return;
      if(v.type==="text"){
        const message=roles.get(id+":"+v.messageID);
        const role=message?.role;
        if(!role || typeof v.text!=="string" || !v.text || role==="assistant"&&!v.time?.end)return;
        part={type:"text",id:v.id,text:v.text.slice(0,128*1024),role,at:v.time?.start??message.created};
      }else if(v.type==="tool"){
        const state=v.state;
        if(!state || !["completed","error"].includes(state.status))return;
        const output=state.status==="error"?state.error:state.output;
        const input={...state.input};
        delete input._pulsarKilo;
        part={type:"tool",id:v.id,at:state.time?.end??roles.get(id+":"+v.messageID)?.created,callId:v.callID,name:v.tool,input:JSON.stringify(input).length<=32768?input:undefined,
          error:state.status==="error",output:typeof output==="string"?output.slice(0,128*1024):""};
      }else return;
      if(seen.has(id+":"+v.id))return;
      remember(seen,id+":"+v.id,true);
    }else return;
    return write("child",{path,status,meta,part});
  }
  async function page(id,before) {
    const result=await client.session.messages({path:{id},query:{limit:30,...(before&&{before})}});
    if(!Array.isArray(result.data))throw Error("Kilo child messages unavailable");
    return {rows:result.data,next:result.response?.headers?.get("x-next-cursor")};
  }
  async function recoverMessages(id) {
    // Kilo pages newest-first and orders messages within each page oldest-first.
    // Keep only opaque cursors while finding the first page of the conversation.
    const cursors=[undefined], visited=new Set();
    let current=await page(id);
    while(current.next){
      if(socket.destroyed)return;
      const cursor=current.next;
      if(cursor.length>4096||visited.has(cursor)||cursors.length>=32768)return;
      visited.add(cursor);cursors.push(cursor);current=await page(id,cursor);
    }
    for(let i=cursors.length-1;i>=0;i--){
      if(socket.destroyed)return;
      if(i!==cursors.length-1)current=await page(id,cursors[i]);
      for(const message of current.rows){
        const info=message.info;
        if(!info || info.sessionID!==id || !Array.isArray(message.parts))continue;
        await apply({type:"message.updated",properties:{sessionID:id,info}});
        for(const part of message.parts){
          if(part.messageID!==info.id||part.sessionID!==id)continue;
          await apply({type:"message.part.updated",properties:{sessionID:id,part}});
        }
      }
    }
  }
  async function restore(){
    const queue=[root],found=new Set(queue);
    for(let i=0;i<queue.length && !socket.destroyed;i++){
      const parent=queue[i];
      const rows=await client.session.children({path:{id:parent}}).then(r=>r.data,()=>undefined);
      if(!Array.isArray(rows))continue;
      for(const row of rows){
        const id=row.id;
        if(found.has(id)||row.parentID!==parent||found.size>200)continue;
        const path=await route(id).catch(()=>undefined);
        if(!path || path[0]!==root || path.at(-2)!==parent)continue;
        found.add(id);queue.push(id);
        await apply({type:"session.created",properties:{sessionID:id,info:row}});
        await recoverMessages(id).catch(()=>{});
        const statuses=await client.session.status().then(r=>r.data,()=>undefined);
        if(statuses && typeof statuses==="object" && !Array.isArray(statuses))
          await apply({type:"session.status",properties:{sessionID:id,status:statuses[id]??{type:"idle"}}});
      }
    }
  }
  return ({event})=>{
    // Serialize provider events. An idle event must follow the final public part.
    if(!root || pending>=1024 || !["session.created","session.updated","session.status","session.idle","session.error","message.updated","message.part.updated"].includes(event.type))return;
    pending++;
    chain=chain.then(()=>apply(event)).catch(()=>{}).finally(()=>{pending--;});
    return chain;
  };
}
`;
