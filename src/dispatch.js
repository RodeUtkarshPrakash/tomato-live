import { randomUUID } from 'node:crypto';
import { transaction, orderEvent } from './db.js';
import { actor, distance, enqueue, fail, now, readOrder } from './domain.js';

export function riderLoad(db,id,t=now()){
  const assigned=db.prepare("SELECT count(*) n FROM orders WHERE rider_id=? AND status IN ('READY','PICKED_UP')").get(id).n;
  const reserved=db.prepare("SELECT count(*) n FROM offers WHERE rider_id=? AND status='PENDING' AND expires_at>?").get(id,t).n;
  return assigned+reserved;
}

function compatibleRoute(a,b){
  const pickupA={lat:a.pickup_lat,lng:a.pickup_lng},pickupB={lat:b.pickup_lat,lng:b.pickup_lng};
  const dropA={lat:a.dropoff_lat,lng:a.dropoff_lng},dropB={lat:b.dropoff_lat,lng:b.dropoff_lng};
  // Explicit pooling constraint: pickups within 750 m, destinations within 2 km.
  // Avoid grouping unrelated trips just because a rider has a spare slot.
  return distance(pickupA,pickupB)<=0.75 && distance(dropA,dropB)<=2;
}
function routeCompatible(db,riderId,order,t){
  const other=db.prepare(`SELECT o.* FROM orders o WHERE o.rider_id=? AND o.status IN ('READY','PICKED_UP')
    UNION SELECT o.* FROM offers f JOIN orders o ON o.id=f.order_id
    WHERE f.rider_id=? AND f.status='PENDING' AND f.expires_at>?`).all(riderId,riderId,t);
  return other.every(o=>compatibleRoute(o,order));
}

export function nearestRiders(db,order,radius,t,{batching=true,limit=Infinity}={}) {
  const center={lat:order.pickup_lat,lng:order.pickup_lng};
  const dLat=radius/110.5;
  const dLng=Math.min(360,radius/(110.0*Math.max(0.001,Math.cos(center.lat*Math.PI/180))));
  // R-tree bounding-box search first, then exact Haversine distance, then capacity.
  const crossing=center.lng-dLng< -180||center.lng+dLng>180;
  const rows=db.prepare(`SELECT l.rider_id,l.lat,l.lng,a.capacity
    FROM rider_geo g JOIN rider_locations l ON l.geo_id=g.geo_id JOIN actors a ON a.id=l.rider_id
    WHERE g.min_lat<=? AND g.max_lat>=? AND g.min_lng<=? AND g.max_lng>=?
    AND l.last_seen>? AND a.role='rider' AND a.capacity>0
    AND NOT EXISTS(SELECT 1 FROM offers o WHERE o.order_id=? AND o.rider_id=l.rider_id AND o.expires_at>?)`)
    .all(center.lat+dLat,center.lat-dLat,crossing?180:center.lng+dLng,crossing?-180:center.lng-dLng,t-60000,order.id,t-60000);
  // Rank by exact distance before consulting capacity/route constraints.
  // A dispatch only needs the first eligible rider, so stop once found.
  const ranked=rows.map(row=>({...row,km:distance(center,row)}))
    .filter(row=>row.km<=radius)
    .sort((a,b)=>a.km-b.km||a.rider_id.localeCompare(b.rider_id));
  const eligible=[];
  for(const row of ranked){
    const load=riderLoad(db,row.rider_id,t);
    if(load>=row.capacity||(batching&&load>0&&!routeCompatible(db,row.rider_id,order,t)))continue;
    eligible.push(row);
    if(eligible.length>=limit)break;
  }
  return eligible;
}

export function dispatchOne(db,id,{radiusKm=5,offerMs=30000,retryMs=1000,batching=true}={}){
  return transaction(db,()=>{
    const t=now(),job=db.prepare('SELECT * FROM dispatch_jobs WHERE order_id=? AND due_at<=?').get(id,t);
    if(!job) return null;
    const order=readOrder(db,id);
    if(!order||order.status!=='READY'||order.rider_id){
      db.prepare('DELETE FROM dispatch_jobs WHERE order_id=?').run(id); return null;
    }
    const pending=db.prepare("SELECT * FROM offers WHERE order_id=? AND status='PENDING'").get(id);
    if(pending){
      if(pending.expires_at>t){enqueue(db,id,pending.expires_at);return null;}
      db.prepare("UPDATE offers SET status='EXPIRED' WHERE id=? AND status='PENDING'").run(pending.id);
      orderEvent(db,id,'offer_expired',{offer_id:pending.id});
    }
    const nearest=nearestRiders(db,order,radiusKm,t,{batching,limit:1})[0];
    if(!nearest){
      db.prepare('UPDATE dispatch_jobs SET due_at=?,attempts=attempts+1 WHERE order_id=?').run(t+retryMs,id);
      return null;
    }
    const offerId=randomUUID(),expires=t+offerMs;
    db.prepare("INSERT INTO offers(id,order_id,rider_id,status,created_at,expires_at) VALUES(?,?,?,'PENDING',?,?)")
      .run(offerId,id,nearest.rider_id,t,expires);
    db.prepare('UPDATE dispatch_jobs SET due_at=?,attempts=attempts+1 WHERE order_id=?').run(expires,id);
    orderEvent(db,id,'offer_created',{offer_id:offerId,rider_id:nearest.rider_id,expires_at:expires});
    return {offerId,orderId:id,riderId:nearest.rider_id};
  });
}

export function acceptOffer(db,riderId,offerId){
  const result=transaction(db,()=>{
    const t=now();
    const offer=db.prepare('SELECT * FROM offers WHERE id=? AND rider_id=?').get(offerId,riderId);
    if(!offer) fail(404,'OFFER_NOT_FOUND','Offer not found for this rider');
    const order=readOrder(db,offer.order_id);
    if(offer.status==='ACCEPTED'&&order.rider_id===riderId) return {order,replayed:true};
    if(offer.status!=='PENDING') fail(409,'OFFER_INACTIVE','Offer is no longer active');
    if(offer.expires_at<=t){
      db.prepare("UPDATE offers SET status='EXPIRED' WHERE id=?").run(offer.id);
      if(order.status==='READY'&&!order.rider_id) enqueue(db,order.id,t);
      orderEvent(db,order.id,'offer_expired',{offer_id:offer.id});
      return {expired:true};
    }
    if(order.status!=='READY'||order.rider_id) fail(409,'ORDER_UNAVAILABLE','Order is no longer available');
    const rider=actor(db,riderId);
    if(!rider||rider.role!=='rider') fail(403,'FORBIDDEN','Rider required');
    const online=db.prepare('SELECT last_seen FROM rider_locations WHERE rider_id=?').get(riderId);
    if(!online||online.last_seen<=t-60000) fail(409,'RIDER_OFFLINE','Send a location ping first');
    // Reservation is already included in load. Converting it to an order is capacity-neutral.
    if(riderLoad(db,riderId,t)>rider.capacity) fail(409,'CAPACITY_EXCEEDED','Rider capacity exhausted');
    const update=db.prepare("UPDATE orders SET rider_id=?,assigned_at=?,updated_at=? WHERE id=? AND rider_id IS NULL AND status='READY'").run(riderId,t,t,order.id);
    if(update.changes!==1) fail(409,'ORDER_UNAVAILABLE','Order was assigned already');
    db.prepare("UPDATE offers SET status='ACCEPTED',accepted_at=? WHERE id=?").run(t,offer.id);
    db.prepare('DELETE FROM dispatch_jobs WHERE order_id=?').run(order.id);
    orderEvent(db,order.id,'assigned',{rider_id:riderId,offer_id:offer.id});
    return {order:readOrder(db,order.id),replayed:false};
  });
  if(result.expired) fail(409,'OFFER_EXPIRED','Offer expired; dispatch will select another rider');
  return result;
}

const zoneKey=(lat,lng)=>Math.floor(lat/0.025)+':'+Math.floor(lng/0.025);
export function surgeZones(db,t=now()){
  const zones=new Map();
  const get=(lat,lng)=>{const zone=zoneKey(lat,lng);if(!zones.has(zone))zones.set(zone,{zone,ready_demand:0,free_slots:0,pressure:0});return zones.get(zone);};
  for(const o of db.prepare("SELECT pickup_lat,pickup_lng FROM orders WHERE status='READY' AND rider_id IS NULL").all())get(o.pickup_lat,o.pickup_lng).ready_demand++;
  const riders=db.prepare("SELECT l.lat,l.lng,a.id,a.capacity FROM rider_locations l JOIN actors a ON a.id=l.rider_id WHERE l.last_seen>?").all(t-60000);
  for(const r of riders)get(r.lat,r.lng).free_slots+=Math.max(0,r.capacity-riderLoad(db,r.id,t));
  for(const z of zones.values())z.pressure=Number((z.ready_demand/Math.max(1,z.free_slots)).toFixed(3));
  return zones;
}
export function startWorker(db,{pollMs=150,surgeAware=true,...options}={}){
  // Durable jobs are created in the same transaction as READY, so no lost enqueue.
  // Worker runs on the background timer, never from the HTTP request handler.
  let running=false;
  const tick=()=>{
    if(running) return;running=true;
    try{
      const t=now();
      const jobs=db.prepare(`SELECT j.order_id,j.due_at,o.ready_at,o.pickup_lat,o.pickup_lng FROM dispatch_jobs j
        JOIN orders o ON o.id=j.order_id WHERE j.due_at<=? ORDER BY j.due_at LIMIT 200`).all(t);
      if(surgeAware&&jobs.length>1){
        const zones=surgeZones(db,t);
        // High-demand/low-supply zones get earlier dispatch attempts. Age still
        // increases without bound, preventing indefinite starvation.
        const priority=j=>Math.max(0,(t-(j.ready_at??j.due_at))/1000)+
          5*Math.min(5,zones.get(zoneKey(j.pickup_lat,j.pickup_lng))?.pressure??0);
        jobs.sort((a,b)=>priority(b)-priority(a)||a.due_at-b.due_at||a.order_id.localeCompare(b.order_id));
      }
      for(const job of jobs){
        try{dispatchOne(db,job.order_id,options);}
        catch(error){console.error('Dispatch failed',job.order_id,error.message);}
      }
    }finally{running=false;}
  };
  const timer=setInterval(tick,pollMs);
  return {stop:()=>clearInterval(timer),tick};
}
