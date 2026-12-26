// A genuine HTTP client load simulation: every order is created, paid, moved to READY,
// accepted by a rider, picked up and delivered. Rider pings run throughout.
import { createHmac, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { createApp } from '../src/app.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const args=process.argv.slice(2);
const arg=(name,fallback)=>{const i=args.indexOf(name);return i>=0?args[i+1]:fallback;};
const riderCount=Number(arg('--riders','100')),orderCount=Number(arg('--orders','200'));
const durationMs=Number(arg('--timeout','120000'));
const capacity=Number(arg('--capacity','2'));
const external=arg('--url',process.env.BASE_URL);
const webhookSecret=process.env.PAYMENT_WEBHOOK_SECRET??(external?null:'whsec_aiopen_r2_test');
if(!webhookSecret)throw new Error('Set PAYMENT_WEBHOOK_SECRET for a remote simulator');
if(!Number.isInteger(riderCount)||riderCount<1||riderCount>500||!Number.isInteger(orderCount)||orderCount<1||orderCount>2000)throw new Error('Invalid simulator size');
const near={lat:Number(arg('--lat','22.5726')),lng:Number(arg('--lng','88.3639'))};
const maxConcurrent=Number(arg('--concurrency',external?'24':'200'));
const pollMs=Number(arg('--poll-ms',external?'1000':'350'));
if(!Number.isInteger(maxConcurrent)||maxConcurrent<1||maxConcurrent>500||!Number.isFinite(pollMs)||pollMs<100)throw new Error('Invalid concurrency or poll cadence');
if(!Number.isFinite(near.lat)||Math.abs(near.lat)>89.9||!Number.isFinite(near.lng)||Math.abs(near.lng)>179.9)throw new Error('Invalid simulator center');
const prefix='sim-'+randomUUID();
let backend,server,dir,base=external?.replace(/\/$/,'');
if(!external){
  dir=mkdtempSync(join(tmpdir(),'tomato-sim-'));
  backend=createApp({dbPath:join(dir,'sim.db'),jwtSecret:'local-simulator-secret-longer-than-32',webhookSecret,evalEnabled:true});
  server=backend.app.listen(0,'127.0.0.1');
  await new Promise(r=>server.once('listening',r));
  base='http://127.0.0.1:'+server.address().port;
}
let calls=0,violations=0,pings=0,finished=0,stop=false,riderLoops=[],readyCount=0;
const assignments=new Map(),latencies=[],readyTimes=new Map(),createdOrders=new Map();
const started=performance.now();
const now=()=>performance.now();
const deadline=()=>started+durationMs;
// Keep the remote runner's sockets bounded while still allowing genuine concurrent accepts.
let inFlight=0;
const waiters=[];
const acquire=async()=>{if(inFlight<maxConcurrent){inFlight++;return;}await new Promise(resolve=>waiters.push(resolve));};
const release=()=>{const next=waiters.shift();if(next)next();else inFlight--;};
const statusCounts={};
const request=async(method,path,token,body,headers={},allow=[])=>{
  await acquire();
  try{
    calls++;
    const r=await fetch(base+path,{method,headers:{...(token?{Authorization:'Bearer '+token}:{}),...(body!==undefined?{'Content-Type':'application/json'}:{}),...headers},body:body===undefined?undefined:(typeof body==='string'?body:JSON.stringify(body)),signal:AbortSignal.timeout(15000)});
    statusCounts[r.status]=(statusCounts[r.status]??0)+1;
    const raw=await r.text();let data;
    try{data=JSON.parse(raw);}catch{throw new Error(method+' '+path+' HTTP '+r.status+' returned invalid JSON ('+raw.length+' bytes)');}
    if(!r.ok&&!allow.includes(r.status))throw new Error(method+' '+path+' HTTP '+r.status+' '+JSON.stringify(data?.error??{}));
    return {status:r.status,data};
  }finally{release();}
};
const post=(path,token,body,headers)=>request('POST',path,token,body,headers);
const change=(id,token,status)=>post('/api/orders/'+id+'/status',token,{status});
const sign=(raw)=>{const t=Math.floor(Date.now()/1000);return 't='+t+',v1='+createHmac('sha256',webhookSecret).update(t+'.'+raw).digest('hex');};
const batch=async(items,n,fn)=>{
  for(let i=0;i<items.length;i+=n) await Promise.all(items.slice(i,i+n).map((item,j)=>fn(item,i+j)));
};
const point=(i,t)=>({lat:near.lat+Math.sin(i*2+t/4000)*.008,lng:near.lng+Math.cos(i*1.6+t/4000)*.008});
let loopError;
try{
  const {data:actors}=await post('/api/eval/actors',null,{riders:riderCount,restaurants:Math.min(10,orderCount),customers:Math.min(50,orderCount),near,rider_capacity:capacity});
  await batch(actors.riders,20,async(r,i)=>{await post('/api/riders/'+r.id+'/location',r.token,point(i??actors.riders.indexOf(r),now()));pings++;});
  // Limited poll cadence (2 calls/sec/rider); genuine parallel accepts across rider loops.
  riderLoops=actors.riders.map((rider,index)=>(async()=>{
    let nextPing=0;
    const active=new Map();
    while(!stop&&now()<deadline()){
      const t=now();
      if(t>=nextPing){await post('/api/riders/'+rider.id+'/location',rider.token,point(index,t));pings++;nextPing=t+5000;}
      const {data}=await request('GET','/api/riders/'+rider.id+'/offers',rider.token);
      for(const offer of data.offers){
        const accepted=await request('POST','/api/riders/'+rider.id+'/offers/'+offer.offer_id+'/accept',rider.token,{}, {},[409]);
        if(accepted.status!==200)continue;
        if(assignments.has(offer.order_id)&&assignments.get(offer.order_id)!==rider.id)violations++;
        if(!assignments.has(offer.order_id)){
          assignments.set(offer.order_id,rider.id);
          latencies.push(now()-(readyTimes.get(offer.order_id)??now()));
        }
        if(!active.has(offer.order_id)) active.set(offer.order_id,{phase:'pickup',due:now()+100+index%10*10});
        if(active.size>rider.capacity)violations++;
      }
      for(const [id,entry] of active){
        if(now()<entry.due)continue;
        if(entry.phase==='pickup'){await change(id,rider.token,'PICKED_UP');entry.phase='deliver';entry.due=now()+200+index%10*10;}
        else{await change(id,rider.token,'DELIVERED');active.delete(id);finished++;}
      }
      if(finished===orderCount)break;
      await sleep(pollMs+index%5*25);
    }
  })().catch(error=>{loopError??=error;stop=true;}));
  const indices=Array.from({length:orderCount},(_,i)=>i);
  await batch(indices,25,async i=>{
    const customer=actors.customers[i%actors.customers.length],restaurant=actors.restaurants[i%actors.restaurants.length],total=100+i%20;
    const {data:o}=await post('/api/orders',customer.token,{restaurant_id:restaurant.id,total,items:[{name:'Meal',quantity:1,price:total}],dropoff:{lat:near.lat+.012+(i%10)*.0003,lng:near.lng+.012+(i%6)*.0003}},{'Idempotency-Key':prefix+'-'+i});
    createdOrders.set(o.id,o);
    const raw=JSON.stringify({id:prefix+'-'+i,type:'payment.succeeded',data:{order_id:o.id,amount:total}});
    await post('/api/payments/webhook',null,raw,{'X-Signature':sign(raw)});
    await change(o.id,restaurant.token,'ACCEPTED');
    readyTimes.set(o.id,now());
    await change(o.id,restaurant.token,'READY');readyCount++;
  });
  while(finished<orderCount&&!loopError&&now()<deadline())await sleep(50);
  stop=true;
  await Promise.allSettled(riderLoops);
  if(loopError)throw loopError;
  if(backend){
    // Audit final database invariants, in addition to observations made by the HTTP clients.
    const duplicate=backend.db.prepare("SELECT order_id,count(*) n FROM offers WHERE status='ACCEPTED' GROUP BY order_id HAVING n>1").all();
    violations+=duplicate.length;
    const load=backend.db.prepare("SELECT r.id FROM actors r WHERE r.role='rider' AND (SELECT count(*) FROM orders o WHERE o.rider_id=r.id AND o.status IN ('READY','PICKED_UP'))+(SELECT count(*) FROM offers f WHERE f.rider_id=r.id AND f.status='PENDING' AND f.expires_at>?)>r.capacity").all(Date.now());
    violations+=load.length;
  }
  latencies.sort((a,b)=>a-b);
  const percentile=p=>latencies.length?Math.round(latencies[Math.min(latencies.length-1,Math.ceil(latencies.length*p)-1)]):null;
  const report={riders:riderCount,orders:orderCount,created:createdOrders.size,ready:readyCount,assigned:assignments.size,delivered:finished,location_pings:pings,http_requests:calls,double_assignment_or_capacity_violations:violations,assignment_p50_ms:percentile(.5),assignment_p95_ms:percentile(.95),max_assignment_ms:percentile(1),wall_seconds:Number(((now()-started)/1000).toFixed(2)),passed:finished===orderCount&&assignments.size===orderCount&&violations===0};
  console.log(JSON.stringify(report,null,2));
  if(!report.passed)process.exitCode=1;
}catch(error){
  console.error(JSON.stringify({passed:false,error:error.message,created:createdOrders.size,ready:readyCount,assigned:assignments.size,delivered:finished,http_requests:calls,http_statuses:statusCounts},null,2));
  process.exitCode=1;
}finally{
  stop=true;await Promise.allSettled(riderLoops);
  if(backend){backend.close();await new Promise(r=>server.close(r));rmSync(dir,{recursive:true,force:true});}
}
