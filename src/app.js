import express from 'express';
import swaggerUi from 'swagger-ui-express';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { openDatabase, transaction, orderEvent } from './db.js';
import { ApiError, actor, authOrder, cents, changeStatus, coords, createOrder, fail, mustOrder, now, orderJSON, readOrder, riderRoute, trackJSON, updateLocation } from './domain.js';
import { acceptOffer, riderLoad, startWorker, surgeZones } from './dispatch.js';
import { authMiddleware, hashPassword, rateLimiter, requireRole, tokenFor, verifyPassword, verifyWebhook } from './security.js';
import { askSupport, supportTools } from './support.js';
import { openapi } from './openapi.js';

const pointSchema=z.object({lat:z.number().min(-90).max(90),lng:z.number().min(-180).max(180)});
const actorSchema=z.object({
  riders:z.number().int().min(0).max(500).default(0),
  restaurants:z.number().int().min(0).max(500).default(0),
  customers:z.number().int().min(0).max(500).default(0),
  near:pointSchema.default({lat:22.5726,lng:88.3639}),
  rider_capacity:z.number().int().min(1).max(20).default(2)
});
const registerSchema=z.object({
  email:z.email().max(200),password:z.string().min(8).max(128),name:z.string().trim().min(1).max(100),
  role:z.enum(['customer','restaurant','rider']),location:pointSchema.optional(),capacity:z.number().int().min(1).max(20).optional()
});
const loginSchema=z.object({email:z.email().max(200),password:z.string().min(1).max(128)});
const webhookSchema=z.object({id:z.string().min(1).max(200),type:z.literal('payment.succeeded'),
  data:z.object({order_id:z.string().min(1),amount:z.number().positive()})});
const objectSchema=z.record(z.string(),z.unknown());
function parse(schema,value){
  const result=schema.safeParse(value);
  if(!result.success) fail(400,'VALIDATION_ERROR',result.error.issues.map(i=>i.path.join('.')+': '+i.message).join('; '));
  return result.data;
}
function addActor(db,{role,name,email=null,password_hash=null,capacity=0,point=null}){
  const id=randomUUID();
  db.prepare('INSERT INTO actors(id,role,name,email,password_hash,capacity,lat,lng,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(id,role,name,email,password_hash,capacity,point?.lat??null,point?.lng??null,now());
  return actor(db,id);
}
function seedAdmin(db){
  const email=process.env.ADMIN_EMAIL?.trim().toLowerCase(),password=process.env.ADMIN_PASSWORD;
  if(!email&&!password)return;
  if(!email||!password||password.length<12)throw new Error('ADMIN_EMAIL and ADMIN_PASSWORD (12+ characters) must both be configured');
  transaction(db,()=>{
    const existing=db.prepare('SELECT role FROM actors WHERE email=?').get(email);
    if(existing){if(existing.role!=='admin')throw new Error('ADMIN_EMAIL is already used by a non-admin');return;}
    addActor(db,{role:'admin',name:'Administrator',email,password_hash:hashPassword(password)});
  });
}
function seedDemo(db,config){
  if(!config.demoEnabled)return;
  const point={lat:22.5726,lng:88.3639};
  transaction(db,()=>{
    for(const role of ['customer','restaurant','rider','admin']){
      const email=role+'@tomato.demo';
      if(db.prepare('SELECT id FROM actors WHERE email=?').get(email))continue;
      // Demo credentials exist immediately, but the demo rider is offline
      // until that rider actually pings; otherwise it steals real test offers.
      addActor(db,{role,name:'Demo '+role,email,password_hash:hashPassword(config.demoPassword),capacity:role==='rider'?2:0,point});
    }
  });
}

export function createApp(options={}){
  const config={
    dbPath:process.env.DB_PATH??'./data/tomato.db',
    jwtSecret:process.env.JWT_SECRET,
    webhookSecret:process.env.PAYMENT_WEBHOOK_SECRET??process.env.WEBHOOK_SECRET,
    evalEnabled:/^(true|1)$/i.test(process.env.EVAL_ENABLED??process.env.ENABLE_EVAL??''),
    demoEnabled:/^(true|1)$/i.test(process.env.DEMO_ENABLED??''),
    demoPassword:process.env.DEMO_PASSWORD??'tomato-demo-only',
    geminiKey:process.env.GEMINI_API_KEY,
    radiusKm:Number(process.env.DISPATCH_RADIUS_KM??5),
    offerMs:30000,pollMs:150,retryMs:1000,
    batching:process.env.BATCHING_ENABLED!=='false',surgeAware:process.env.SURGE_ENABLED!=='false',
    ...options
  };
  if(!config.jwtSecret||config.jwtSecret.length<32) throw new Error('JWT_SECRET must contain at least 32 characters');
  if(!config.webhookSecret) throw new Error('PAYMENT_WEBHOOK_SECRET is required');
  if(!Number.isFinite(config.radiusKm)||config.radiusKm<=0||config.radiusKm>50) throw new Error('DISPATCH_RADIUS_KM must be between 0 and 50');
  const db=openDatabase(config.dbPath), app=express(), auth=authMiddleware(db,config.jwtSecret);
  const streams=new Map();
  let closed=false;
  seedAdmin(db);
  seedDemo(db,config);
  app.disable('x-powered-by');
  app.use((req,res,next)=>{res.set('X-Content-Type-Options','nosniff');res.set('X-Frame-Options','DENY');next();});

  // Webhook must precede JSON parser to verify the exact signed bytes.
  app.post('/api/payments/webhook',rateLimiter({limit:3000}),express.raw({type:'application/json',limit:'64kb'}),(req,res)=>{
    verifyWebhook(req.body,req.get('X-Signature'),config.webhookSecret);
    let input;
    try{input=JSON.parse(req.body.toString('utf8'));}catch{fail(400,'INVALID_JSON','Malformed JSON body');}
    const body=parse(webhookSchema,input), amount=cents(body.data.amount);
    const order=transaction(db,()=>{
      if(db.prepare('SELECT id FROM payment_events WHERE id=?').get(body.id)) fail(409,'DUPLICATE_WEBHOOK','Payment event already processed');
      const o=mustOrder(db,body.data.order_id);
      if(o.status==='CANCELLED') fail(409,'ORDER_CANCELLED','Cannot pay a cancelled order');
      if(o.total_cents!==amount)fail(400,'AMOUNT_MISMATCH','Payment amount does not match total');
      if(o.paid)fail(409,'PAYMENT_ALREADY_CONFIRMED','Order already paid');
      db.prepare('INSERT INTO payment_events(id,order_id,amount_cents,received_at) VALUES(?,?,?,?)').run(body.id,o.id,amount,now());
      db.prepare('UPDATE orders SET paid=1,updated_at=? WHERE id=?').run(now(),o.id);
      orderEvent(db,o.id,'payment',{status:'PAID',event_id:body.id});
      return readOrder(db,o.id);
    });
    publish(order.id,'payment');
    res.json({received:true,order:orderJSON(order)});
  });
  app.use(express.json({limit:'128kb'}));
  // API-only application; Swagger UI is built in and works without a remote CDN.
  app.get('/',(req,res)=>res.json({name:'Tomato Live',status:'healthy',docs:'/docs',health:'/health'}));
  app.get('/health',(req,res)=>{db.prepare('SELECT 1').get();res.json({status:'ok',dispatch_worker:'running'});});
  app.get('/openapi.json',(req,res)=>res.json(openapi));
  app.use('/docs',swaggerUi.serve,swaggerUi.setup(openapi,{customSiteTitle:'Tomato Live API',swaggerOptions:{persistAuthorization:true}}));

  app.post('/api/auth/register',rateLimiter({limit:20}),(req,res)=>{
    const b=parse(registerSchema,req.body);
    const a=transaction(db,()=>{
      const email=b.email.toLowerCase();
      if(db.prepare('SELECT id FROM actors WHERE email=?').get(email)) fail(409,'EMAIL_EXISTS','Email is already registered');
      const row=addActor(db,{role:b.role,name:b.name,email,password_hash:hashPassword(b.password),capacity:b.role==='rider'?(b.capacity??2):0,point:b.location??null});
      if(b.role==='rider'&&b.location)updateLocation(db,row.id,b.location);
      return row;
    });
    res.status(201).json({id:a.id,role:a.role,token:tokenFor(a,config.jwtSecret),capacity:a.capacity});
  });
  app.post('/api/auth/login',rateLimiter({limit:50}),(req,res)=>{
    const b=parse(loginSchema,req.body),a=db.prepare('SELECT * FROM actors WHERE email=?').get(b.email.toLowerCase());
    if(!a||!verifyPassword(b.password,a.password_hash))fail(401,'INVALID_CREDENTIALS','Invalid email or password');
    res.json({id:a.id,role:a.role,token:tokenFor(a,config.jwtSecret),capacity:a.capacity});
  });
  // Admin provisioning is private outside the demo/evaluation environment.
  app.post('/api/eval/actors',rateLimiter({limit:30}),(req,res)=>{
    if(!config.evalEnabled) fail(404,'NOT_FOUND','Endpoint not enabled');
    const b=parse(actorSchema,req.body);
    const result=transaction(db,()=>{
      const out={riders:[],restaurants:[],customers:[]};
      for(const [plural,role] of [['riders','rider'],['restaurants','restaurant'],['customers','customer']]){
        for(let i=0;i<b[plural];i++){
          const a=addActor(db,{role,name:'Eval '+role+' '+(i+1),capacity:role==='rider'?b.rider_capacity:0,point:b.near});
          if(role==='rider')updateLocation(db,a.id,b.near);
          const response={id:a.id,token:tokenFor(a,config.jwtSecret)};
          if(role==='rider')response.capacity=a.capacity;
          out[plural].push(response);
        }
      }
      return out;
    });
    res.status(201).json(result);
  });

  // All remaining routes require a signed actor JWT and per-actor rate limiting.
  app.use('/api',auth,rateLimiter({limit:1200}));
  const riderAccess=(req,res,next)=>{
    const id=req.params.id;
    if(req.user.role!=='admin'&&(req.user.role!=='rider'||req.user.id!==id)) return next(new ApiError(403,'FORBIDDEN','Cannot act for another rider'));
    if(actor(db,id)?.role!=='rider') return next(new ApiError(404,'RIDER_NOT_FOUND','Rider not found'));
    next();
  };
  app.post('/api/orders',requireRole('customer'),(req,res)=>{
    const body=parse(objectSchema,req.body),result=createOrder(db,req.user,body,req.get('Idempotency-Key'));
    res.set('Idempotency-Replayed',String(result.replayed));
    res.status(result.replayed?200:201).json(orderJSON(result.order));
  });
  app.get('/api/orders/:id',(req,res)=>{
    const order=mustOrder(db,req.params.id);authOrder(req.user,order);
    res.json({...orderJSON(order),tracking:trackJSON(db,order)});
  });
  app.post('/api/orders/:id/status',(req,res)=>{
    const body=parse(objectSchema,req.body),status=body.status??body.new_status??body.newStatus;
    const order=changeStatus(db,req.user,req.params.id,typeof status==='string'?status.toUpperCase():status);
    publish(order.id,'status');
    if(order.rider_id)publishRider(order.rider_id,'route');
    res.json(orderJSON(order));
  });
  app.post('/api/riders/:id/location',riderAccess,rateLimiter({limit:120,key:req=>req.params.id}),(req,res)=>{
    const body=parse(objectSchema,req.body),point=coords(body.location??body);
    if(!point) fail(400,'INVALID_LOCATION','Valid numeric lat and lng required');
    updateLocation(db,req.params.id,point);
    const orders=db.prepare("SELECT id FROM orders WHERE rider_id=? AND status IN ('READY','PICKED_UP')").all(req.params.id);
    for(const order of orders) publish(order.id,'location');
    res.json({rider_id:req.params.id,...point,online:true,received_at:new Date().toISOString()});
  });
  app.get('/api/riders/:id/offers',riderAccess,(req,res)=>{
    const offers=db.prepare("SELECT id AS offer_id,order_id,expires_at FROM offers WHERE rider_id=? AND status='PENDING' AND expires_at>? ORDER BY created_at,id").all(req.params.id,now());
    res.json({offers:offers.map(o=>({...o,expires_at:new Date(o.expires_at).toISOString()}))});
  });
  app.post('/api/riders/:id/offers/:offerId/accept',riderAccess,(req,res)=>{
    const result=acceptOffer(db,req.params.id,req.params.offerId);
    publish(result.order.id,'assigned');
    publishRider(req.params.id,'route');
    res.json({...orderJSON(result.order),offer_id:req.params.offerId,accepted:true,replayed:result.replayed});
  });
  app.get('/api/riders/:id/route',riderAccess,(req,res)=>res.json(riderRoute(db,req.params.id)));
  app.get('/api/orders/:id/track',(req,res)=>{
    const order=mustOrder(db,req.params.id);authOrder(req.user,order);
    res.set({'Content-Type':'text/event-stream','Cache-Control':'no-cache, no-transform','Connection':'keep-alive','X-Accel-Buffering':'no'});
    res.flushHeaders();
    const client={res,viewer:req.user,orderId:order.id,lastFingerprint:null};
    if(!streams.has(order.id))streams.set(order.id,new Set());
    streams.get(order.id).add(client);
    send(client,order,'snapshot',true);
    res.on('close',()=>{
      streams.get(order.id)?.delete(client);if(streams.get(order.id)?.size===0)streams.delete(order.id);
    });
  });
  app.post('/api/support/ask',async(req,res)=>{
    const b=parse(objectSchema,req.body),question=b.question??b.message??b.query;
    let orderId=b.order_id??b.orderId;
    // For a customer's generic question, an unambiguous latest active order is safe.
    if(!orderId&&req.user.role==='customer'){
      orderId=db.prepare("SELECT id FROM orders WHERE customer_id=? AND status NOT IN ('DELIVERED','CANCELLED') ORDER BY created_at DESC LIMIT 1").get(req.user.id)?.id;
    }
    if(typeof orderId!=='string'||!orderId)fail(400,'ORDER_ID_REQUIRED','Provide order_id');
    res.json(await askSupport(db,req.user,{orderId,question},config.geminiKey));
  });
  app.get('/api/admin/delays',requireRole('admin'),(req,res)=>{
    const orders=db.prepare("SELECT id FROM orders WHERE status IN ('PLACED','ACCEPTED','READY','PICKED_UP') ORDER BY created_at LIMIT 500").all();
    const classified=orders.map(o=>supportTools(db,req.user,o.id).classify_delay());
    res.json({orders:classified});
  });
  app.get('/api/admin/metrics',requireRole('admin'),(req,res)=>{
    const t=now();
    res.json({
      orders:db.prepare('SELECT status,count(*) AS count FROM orders GROUP BY status').all(),
      online_riders:db.prepare('SELECT count(*) n FROM rider_locations WHERE last_seen>?').get(t-60000).n,
      pending_offers:db.prepare("SELECT count(*) n FROM offers WHERE status='PENDING' AND expires_at>?").get(t).n,
      surge_zones:[...surgeZones(db,t).values()].filter(z=>z.ready_demand>0),
      queued_orders:db.prepare('SELECT count(*) n FROM dispatch_jobs').get().n,
      riders:db.prepare("SELECT id,capacity FROM actors WHERE role='rider'").all().map(r=>({...r,load:riderLoad(db,r.id,t)}))
    });
  });
  app.use((req,res)=>res.status(404).json({error:{code:'NOT_FOUND',message:'Route not found'}}));
  app.use((error,req,res,next)=>{
    if(res.headersSent)return next(error);
    let status=error.status??error.statusCode??500,code=error.code??'INTERNAL_ERROR',message=error.message;
    if(error.type==='entity.parse.failed'){status=400;code='INVALID_JSON';message='Malformed JSON';}
    if(error.type==='entity.too.large'){status=413;code='PAYLOAD_TOO_LARGE';message='Request body is too large';}
    if(status>=500){console.error(error);code='INTERNAL_ERROR';message='Internal server error';}
    res.status(status).json({error:{code,message}});
  });

  function send(client,order,kind,force=false){
    if(client.res.destroyed||client.res.writableEnded)return;
    if(!(client.viewer.role==='admin'||[order.customer_id,order.restaurant_id,order.rider_id].includes(client.viewer.id))){
      client.res.end();return;
    }
    const tracking=trackJSON(db,order);
    const fingerprint=JSON.stringify([tracking.status,tracking.rider_id,tracking.rider_location,tracking.eta_minutes,order.paid]);
    if(!force&&fingerprint===client.lastFingerprint)return;
    client.lastFingerprint=fingerprint;
    // Standard SSE default message event, with explicit event type in JSON.
    // Avoid buffering unbounded data for a slow subscriber.
    if(client.res.writableLength>65536){client.res.end();return;}
    client.res.write('data: '+JSON.stringify({type:kind,...tracking,payment_status:order.paid?'PAID':'PENDING'})+'\n\n');
  }
  function publish(id,type){
    const clients=streams.get(id);
    if(!clients?.size)return;
    const o=readOrder(db,id);
    if(o)for(const client of clients)send(client,o,type);
  }
  function publishRider(riderId,type){
    for(const row of db.prepare("SELECT id FROM orders WHERE rider_id=? AND status IN ('READY','PICKED_UP')").all(riderId))publish(row.id,type);
  }
  const heartbeat=setInterval(()=>{
    for(const [id,clients] of streams){
      const o=readOrder(db,id);
      for(const client of clients){
        if(o) send(client,o,'snapshot');
        if(!client.res.destroyed&&!client.res.writableEnded)client.res.write(': heartbeat\n\n');
      }
    }
  },5000);
  const worker=startWorker(db,{radiusKm:config.radiusKm,offerMs:config.offerMs,pollMs:config.pollMs,retryMs:config.retryMs,batching:config.batching,surgeAware:config.surgeAware});
  function close(){
    if(closed)return;closed=true;worker.stop();clearInterval(heartbeat);
    for(const clients of streams.values())for(const client of clients)client.res.end();
    streams.clear();db.close();
  }
  return {app,db,close,config,worker};
}
