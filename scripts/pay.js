import { createHmac,randomUUID } from 'node:crypto';
const [id,amount]=process.argv.slice(2),secret=process.env.PAYMENT_WEBHOOK_SECRET;
const base=(process.env.BASE_URL??'http://localhost:3000').replace(/\/$/,'');
if(!id||!Number.isFinite(Number(amount))||Number(amount)<=0||!secret)throw new Error('Usage: set PAYMENT_WEBHOOK_SECRET; node --env-file-if-exists=.env scripts/pay.js ORDER_ID AMOUNT');
const t=Math.floor(Date.now()/1000),raw=JSON.stringify({id:randomUUID(),type:'payment.succeeded',data:{order_id:id,amount:Number(amount)}});
const signature=createHmac('sha256',secret).update(t+'.'+raw).digest('hex');
const response=await fetch(base+'/api/payments/webhook',{method:'POST',headers:{'Content-Type':'application/json','X-Signature':'t='+t+',v1='+signature},body:raw});
console.log(response.status,await response.text());if(!response.ok)process.exitCode=1;
