import jwt from 'jsonwebtoken';
import { randomBytes, scryptSync, timingSafeEqual, createHmac } from 'node:crypto';
import { actor, fail } from './domain.js';

export function tokenFor(user,secret){
  return jwt.sign({role:user.role},secret,{subject:user.id,expiresIn:'7d',algorithm:'HS256',issuer:'tomato-live'});
}
export const hashPassword = password => {
  const salt=randomBytes(16).toString('hex');return salt+':'+scryptSync(password,salt,64).toString('hex');
};
export function verifyPassword(password,hash){
  if(!hash) return false;
  const [salt,hex]=hash.split(':');
  const expected=Buffer.from(hex,'hex'),actual=scryptSync(password,salt,64);
  return expected.length===actual.length&&timingSafeEqual(expected,actual);
}
export function authMiddleware(db,secret){
  return (req,res,next)=>{
    try{
      const token=req.get('Authorization')?.match(/^Bearer (.+)$/i)?.[1];
      if(!token) fail(401,'UNAUTHENTICATED','Bearer token required');
      let claims;
      try{claims=jwt.verify(token,secret,{algorithms:['HS256'],issuer:'tomato-live'});}
      catch{fail(401,'INVALID_TOKEN','Invalid or expired token');}
      const user=actor(db,claims.sub);
      if(!user||user.role!==claims.role) fail(401,'INVALID_TOKEN','Actor not found');
      req.user=user;next();
    }catch(error){next(error);}
  };
}
export function requireRole(...roles){
  return (req,res,next)=>roles.includes(req.user?.role)?next():next(Object.assign(new Error('Role is not allowed'),{status:403,code:'FORBIDDEN'}));
}
export function verifyWebhook(raw,header,secret,clock=Date.now()){
  if(!Buffer.isBuffer(raw)||typeof header!=='string') fail(401,'INVALID_SIGNATURE','Missing webhook signature');
  const pairs=Object.fromEntries(header.split(',').map(s=>s.trim().split('=')));
  if(!/^\d+$/.test(pairs.t??'')||!/^([0-9a-fA-F]{64})$/.test(pairs.v1??'')) fail(401,'INVALID_SIGNATURE','Malformed signature');
  if(Math.abs(Math.floor(clock/1000)-Number(pairs.t))>300) fail(401,'STALE_SIGNATURE','Webhook timestamp outside replay window');
  const expected=createHmac('sha256',secret).update(pairs.t+'.').update(raw).digest();
  const actual=Buffer.from(pairs.v1,'hex');
  if(!timingSafeEqual(expected,actual)) fail(401,'INVALID_SIGNATURE','Signature verification failed');
}
export function rateLimiter({limit=1200,windowMs=60000,key=(req)=>req.user?.id??req.ip}={}){
  const buckets=new Map();
  let lastCleanup=0;
  return (req,res,next)=>{
    const t=Date.now();
    if(t-lastCleanup>windowMs){
      for(const [k,b] of buckets) if(b.reset<=t) buckets.delete(k);
      lastCleanup=t;
    }
    const k=key(req);let b=buckets.get(k);
    if(!b||b.reset<=t){b={count:0,reset:t+windowMs};buckets.set(k,b);}
    b.count++;
    res.set('RateLimit-Limit',String(limit));res.set('RateLimit-Remaining',String(Math.max(0,limit-b.count)));
    if(b.count>limit){res.set('Retry-After',String(Math.ceil((b.reset-t)/1000)));return next(Object.assign(new Error('Too many requests'),{status:429,code:'RATE_LIMITED'}));}
    next();
  };
}
