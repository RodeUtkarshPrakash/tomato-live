import { createHash, randomUUID } from 'node:crypto';
import { transaction, orderEvent } from './db.js';

export class ApiError extends Error {
  constructor(status, code, message) { super(message); this.status=status; this.code=code; }
}
export const fail = (status, code, message) => { throw new ApiError(status,code,message); };
export const now = () => Date.now();
export const readOrder = (db,id) => db.prepare('SELECT * FROM orders WHERE id=?').get(id);
export const actor = (db,id) => db.prepare('SELECT * FROM actors WHERE id=?').get(id);
export function mustOrder(db,id) { const o=readOrder(db,id); if(!o) fail(404,'ORDER_NOT_FOUND','Order not found'); return o; }
export function authOrder(user,order) {
  if (!user || !(user.role==='admin' || user.id===order.customer_id || user.id===order.restaurant_id || user.id===order.rider_id))
    fail(403,'FORBIDDEN','You cannot access this order');
}
export function orderJSON(o) {
  return {
    id:o.id, order_id:o.id, status:o.status, total:o.total_cents/100,
    customer_id:o.customer_id, restaurant_id:o.restaurant_id, rider_id:o.rider_id, assigned_rider_id:o.rider_id,
    payment_status:o.paid?'PAID':'PENDING', paid:Boolean(o.paid),
    items:JSON.parse(o.items), pickup:{lat:o.pickup_lat,lng:o.pickup_lng}, dropoff:{lat:o.dropoff_lat,lng:o.dropoff_lng},
    delivery_address:o.address, created_at:new Date(o.created_at).toISOString(), updated_at:new Date(o.updated_at).toISOString(),
    ready_at:o.ready_at?new Date(o.ready_at).toISOString():null, assigned_at:o.assigned_at?new Date(o.assigned_at).toISOString():null
  };
}
export function coords(value) {
  if (!value || typeof value!=='object') return null;
  const rawLat=value.lat??value.latitude, rawLng=value.lng??value.lon??value.longitude;
  if (typeof rawLat!=='number'||typeof rawLng!=='number'||!Number.isFinite(rawLat)||!Number.isFinite(rawLng)||Math.abs(rawLat)>90||Math.abs(rawLng)>180) return null;
  return {lat:rawLat,lng:rawLng};
}
export function cents(value) {
  if(typeof value!=='number'||!Number.isFinite(value)||value<=0||value>1e8||Math.abs(value*100-Math.round(value*100))>1e-5)
    fail(400,'INVALID_AMOUNT','Amount must be a positive number with at most two decimals');
  return Math.round(value*100);
}
const canonical = x=>Array.isArray(x)?x.map(canonical):x&&typeof x==='object'?Object.fromEntries(Object.keys(x).sort().map(k=>[k,canonical(x[k])])):x;
export function enqueue(db,id,due=now()) {
  db.prepare('INSERT INTO dispatch_jobs(order_id,due_at) VALUES(?,?) ON CONFLICT(order_id) DO UPDATE SET due_at=excluded.due_at').run(id,due);
}
export function createOrder(db,user,body,key) {
  if(user.role!=='customer') fail(403,'FORBIDDEN','Only customers create orders');
  if(typeof key!=='string'||!key.trim()||key.length>200) fail(400,'IDEMPOTENCY_KEY_REQUIRED','Provide Idempotency-Key (1–200 characters)');
  const hash=createHash('sha256').update(JSON.stringify(canonical(body))).digest('hex');
  return transaction(db,()=>{
    const prior=db.prepare('SELECT * FROM orders WHERE customer_id=? AND idempotency_key=?').get(user.id,key);
    if(prior){
      if(prior.request_hash!==hash) fail(409,'IDEMPOTENCY_CONFLICT','Key was already used with a different payload');
      return {order:prior,replayed:true};
    }
    const restaurantId=body.restaurant_id??body.restaurantId??body.restaurant;
    if(typeof restaurantId!=='string') fail(400,'INVALID_RESTAURANT','restaurant_id is required');
    const r=actor(db,restaurantId);
    if(!r||r.role!=='restaurant') fail(404,'RESTAURANT_NOT_FOUND','Restaurant not found');
    if((body.customer_id??body.customerId)&& (body.customer_id??body.customerId)!==user.id) fail(403,'FORBIDDEN','Customer mismatch');
    const items=body.items??[];
    if(!Array.isArray(items)||items.length>100||items.some(i=>!i||typeof i!=='object'||Array.isArray(i))) fail(400,'INVALID_ITEMS','items must be an array of objects (max 100)');
    const itemTotal=items.length&&items.every(i=>typeof(i.unit_price??i.price)==='number'&&Number.isInteger(i.quantity??i.qty??1)&&(i.quantity??i.qty??1)>0&&(i.unit_price??i.price)>0)
        ?items.reduce((s,i)=>s+(i.unit_price??i.price)*(i.quantity??i.qty??1),0):null;
    const amount=cents(body.total??body.amount??body.total_amount??itemTotal);
    const pickupInput=body.pickup??body.pickup_location??body.restaurant_location??body.restaurantLocation??(body.restaurant_lat!==undefined?{lat:body.restaurant_lat,lng:body.restaurant_lng}:undefined)??(body.pickupLat!==undefined?{lat:body.pickupLat,lng:body.pickupLng}:undefined)??(body.pickup_lat!==undefined?{lat:body.pickup_lat,lng:body.pickup_lng}:undefined);
    const dropInput=body.dropoff??body.dropoff_location??body.delivery??body.delivery_location??body.deliveryLocation??body.customer_location??body.destination??(body.dropoffLat!==undefined?{lat:body.dropoffLat,lng:body.dropoffLng}:undefined)??(body.customer_lat!==undefined?{lat:body.customer_lat,lng:body.customer_lng}:undefined)??(body.delivery_lat!==undefined?{lat:body.delivery_lat,lng:body.delivery_lng}:undefined)??(body.dropoff_lat!==undefined?{lat:body.dropoff_lat,lng:body.dropoff_lng}:undefined);
    const pickup=pickupInput===undefined?coords(r):coords(pickupInput);
    const dropoff=dropInput===undefined?(coords(body)??coords(user)):coords(dropInput);
    if(!pickup||!dropoff) fail(400,'INVALID_LOCATION','Valid pickup and dropoff coordinates are required');
    const rawAddress=body.delivery_address??body.address??null;
    const address=typeof rawAddress==='string'?rawAddress:rawAddress&&typeof rawAddress==='object'?JSON.stringify(rawAddress):null;
    const id=randomUUID(), t=now();
    db.prepare(`INSERT INTO orders(id,customer_id,restaurant_id,status,total_cents,items,pickup_lat,pickup_lng,dropoff_lat,dropoff_lng,address,created_at,updated_at,idempotency_key,request_hash)
      VALUES(?,?,?,'PLACED',?,?,?,?,?,?,?,?,?,?,?)`).run(id,user.id,r.id,amount,JSON.stringify(items),pickup.lat,pickup.lng,dropoff.lat,dropoff.lng,address,t,t,key,hash);
    orderEvent(db,id,'status',{status:'PLACED'});
    return {order:readOrder(db,id),replayed:false};
  });
}
const transitions={PLACED:['ACCEPTED','CANCELLED'],ACCEPTED:['READY','CANCELLED'],READY:['PICKED_UP','CANCELLED'],PICKED_UP:['DELIVERED'],DELIVERED:[],CANCELLED:[]};
export function changeStatus(db,user,id,target) {
  if(typeof target!=='string'||!Object.values(transitions).flat().includes(target)) fail(400,'INVALID_STATUS','Unknown order status');
  return transaction(db,()=>{
    const o=mustOrder(db,id);
    authOrder(user,o);
    if(o.status===target) return o;
    if(!transitions[o.status].includes(target)) fail(409,'ILLEGAL_TRANSITION',`Cannot change ${o.status} to ${target}`);
    const admin=user.role==='admin', restaurant=user.role==='restaurant'&&user.id===o.restaurant_id;
    const customer=user.role==='customer'&&user.id===o.customer_id;
    const rider=user.role==='rider'&&user.id===o.rider_id;
    if(['ACCEPTED','READY'].includes(target)&&!admin&&!restaurant) fail(403,'FORBIDDEN','Restaurant is responsible for this transition');
    if(['PICKED_UP','DELIVERED'].includes(target)&&!admin&&!rider) fail(403,'FORBIDDEN','Assigned rider is responsible for this transition');
    if(target==='ACCEPTED'&&!o.paid) fail(409,'PAYMENT_REQUIRED','Order must be paid before acceptance');
    if(target==='PICKED_UP'&&!o.rider_id) fail(409,'RIDER_REQUIRED','A rider must accept the offer first');
    if(target==='CANCELLED'&&!(admin||restaurant||(customer&&['PLACED','ACCEPTED'].includes(o.status)))) fail(403,'CANCELLATION_FORBIDDEN','Customer cancellation is allowed only before READY');
    const t=now();
    const timeColumn={ACCEPTED:'accepted_at',READY:'ready_at',PICKED_UP:'picked_up_at',DELIVERED:'delivered_at'}[target];
    db.prepare(`UPDATE orders SET status=?,updated_at=?${timeColumn?', '+timeColumn+'=?':''} WHERE id=?`).run(...(timeColumn?[target,t,t,id]:[target,t,id]));
    if(target==='READY') enqueue(db,id,t);
    if(target==='CANCELLED'){
      db.prepare("UPDATE offers SET status='CANCELLED' WHERE order_id=? AND status='PENDING'").run(id);
      db.prepare('DELETE FROM dispatch_jobs WHERE order_id=?').run(id);
    }
    orderEvent(db,id,'status',{status:target});
    return readOrder(db,id);
  });
}
export function updateLocation(db,id,point){
  db.prepare(`INSERT INTO rider_locations(rider_id,lat,lng,last_seen) VALUES(?,?,?,?)
    ON CONFLICT(rider_id) DO UPDATE SET lat=excluded.lat,lng=excluded.lng,last_seen=excluded.last_seen`).run(id,point.lat,point.lng,now());
}
export const EARTH_RADIUS=6371;
export function distance(a,b){
  const rad=x=>x*Math.PI/180, dlat=rad(b.lat-a.lat),dlng=rad(b.lng-a.lng);
  const h=Math.sin(dlat/2)**2+Math.cos(rad(a.lat))*Math.cos(rad(b.lat))*Math.sin(dlng/2)**2;
  return 2*EARTH_RADIUS*Math.asin(Math.sqrt(Math.min(1,h)));
}
export function locationFor(db,id){
  if(!id) return null;
  const loc=db.prepare('SELECT lat,lng,last_seen FROM rider_locations WHERE rider_id=?').get(id);
  return loc?{lat:loc.lat,lng:loc.lng,last_seen:new Date(loc.last_seen).toISOString(),online:now()-loc.last_seen<60000}:null;
}
// Build one feasible pickup-before-dropoff route for all active orders of a rider.
export function riderRoute(db,riderId){
  const loc=locationFor(db,riderId);
  const active=db.prepare("SELECT * FROM orders WHERE rider_id=? AND status IN ('READY','PICKED_UP') ORDER BY assigned_at,id").all(riderId);
  const pickupPending=new Set(active.filter(o=>o.status==='READY').map(o=>o.id));
  const remaining=new Set(active.map(o=>o.id));const stops=[];
  let current=loc?.online?{lat:loc.lat,lng:loc.lng}:null,km=0,minutes=0;
  while(remaining.size){
    const choices=active.filter(o=>remaining.has(o.id)).map(o=>pickupPending.has(o.id)
      ?{order_id:o.id,type:'PICKUP',lat:o.pickup_lat,lng:o.pickup_lng}
      :{order_id:o.id,type:'DROPOFF',lat:o.dropoff_lat,lng:o.dropoff_lng});
    // Nearest feasible stop; a dropoff cannot appear before its order's pickup.
    choices.sort((a,b)=>(current?distance(current,a)-distance(current,b):0)||a.order_id.localeCompare(b.order_id));
    const next=choices[0],leg=current?distance(current,next):0;
    km+=leg;
    minutes+=leg*1.3/22*60+(next.type==='PICKUP'?2:0);
    stops.push({...next,eta_minutes:loc?.online?Math.max(1,Math.ceil(minutes)):null});
    current=next;
    if(next.type==='PICKUP')pickupPending.delete(next.order_id);else remaining.delete(next.order_id);
  }
  return {rider_id:riderId,route_order_ids:active.map(o=>o.id),batched:active.length>=2,
    stops,estimated_distance_km:loc?.online?Number((km*1.3).toFixed(2)):null};
}
export function trackJSON(db,o){
  const loc=locationFor(db,o.rider_id);
  let eta=null;
  if(o.status==='DELIVERED') eta=0;
  else if(loc?.online&&['READY','PICKED_UP'].includes(o.status)){
    eta=riderRoute(db,o.rider_id).stops.find(s=>s.order_id===o.id&&s.type==='DROPOFF')?.eta_minutes??null;
  }
  return {order_id:o.id,status:o.status,rider_id:o.rider_id,rider_location:loc,location:loc,eta_minutes:eta,eta_seconds:eta===null?null:eta*60,eta:eta===null?null:eta*60,updated_at:new Date().toISOString()};
}
