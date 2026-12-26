import { authOrder, mustOrder, orderJSON, trackJSON, now, fail } from './domain.js';

// Tools return only authorized, current database facts. The response is rendered
// from those facts, not generated as unconstrained model prose.
export function supportTools(db,user,orderId){
  const get=()=>{
    const order=mustOrder(db,orderId);authOrder(user,order);
    return {order,tracking:trackJSON(db,order)};
  };
  return {
    get_order_status:()=>{const {order,tracking}=get();return {...orderJSON(order),tracking};},
    classify_delay:()=>{
      const {order:o,tracking:t}=get();const age=x=>x?Math.floor((now()-x)/60000):0;
      let reason='NO_DELAY_DETECTED';
      if(o.status==='CANCELLED') reason='CANCELLED';
      else if(o.status==='DELIVERED') reason='DELIVERED';
      else if(!o.paid) reason='PAYMENT_PENDING';
      else if(o.status==='PLACED') reason=age(o.created_at)>=5?'RESTAURANT_ACCEPTANCE_DELAY':'AWAITING_RESTAURANT_ACCEPTANCE';
      else if(o.status==='ACCEPTED') reason=age(o.accepted_at)>=20?'PREPARATION_DELAY':'PREPARING';
      else if(o.status==='READY'&&!o.rider_id) reason=age(o.ready_at)>=2?'RIDER_SHORTAGE':'AWAITING_RIDER';
      else if(o.rider_id&&!t.rider_location?.online) reason='RIDER_LOCATION_STALE';
      else if(o.status==='READY') reason='RIDER_EN_ROUTE_TO_PICKUP';
      else if(o.status==='PICKED_UP'&&age(o.picked_up_at)>=30) reason='IN_TRANSIT_DELAY';
      else if(o.status==='PICKED_UP') reason='IN_TRANSIT';
      return {order_id:o.id,reason,eta_minutes:t.eta_minutes,status:o.status};
    }
  };
}
const reasons={
  PAYMENT_PENDING:'Payment has not been confirmed.',
  RESTAURANT_ACCEPTANCE_DELAY:'The restaurant has not accepted the paid order within the expected time.',
  AWAITING_RESTAURANT_ACCEPTANCE:'The order is waiting for restaurant acceptance.',
  PREPARATION_DELAY:'Preparation has taken longer than the configured 20-minute threshold.',
  PREPARING:'The restaurant is preparing the order.',
  RIDER_SHORTAGE:'No rider has accepted the offer within the configured two-minute threshold.',
  AWAITING_RIDER:'The food is ready; dispatch is looking for an available rider.',
  RIDER_LOCATION_STALE:'The assigned rider has not sent a recent location. ETA is unavailable until a new ping arrives.',
  RIDER_EN_ROUTE_TO_PICKUP:'A rider is assigned and is expected to travel to the restaurant.',
  IN_TRANSIT_DELAY:'The order has been in transit for at least 30 minutes; the specific cause is not known.',
  IN_TRANSIT:'The rider has picked up the order and is delivering it.',
  DELIVERED:'The order has been delivered.', CANCELLED:'The order was cancelled.',
  NO_DELAY_DETECTED:'No operational delay is currently detected.'
};
async function chooseToolWithGemini(question,key){
  if(!key) return null;
  try{
    const url='https://generativelanguage.googleapis.com/v1beta/models/'+(process.env.GEMINI_MODEL||'gemini-2.5-flash')+':generateContent';
    const response=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json','x-goog-api-key':key},signal:AbortSignal.timeout(3500),body:JSON.stringify({
      contents:[{role:'user',parts:[{text:'Select the read-only tool for this order question. Never answer with facts: '+question}]}],
      tools:[{functionDeclarations:[
        {name:'get_order_status',description:'Fetch current order status and tracking',parameters:{type:'OBJECT',properties:{}}},
        {name:'classify_delay',description:'Classify delay from real order state',parameters:{type:'OBJECT',properties:{}}}
      ]}],toolConfig:{functionCallingConfig:{mode:'ANY',allowedFunctionNames:['get_order_status','classify_delay']}}
    })});
    if(!response.ok)return null;
    const data=await response.json();
    const chosen=data.candidates?.[0]?.content?.parts?.find(p=>p.functionCall)?.functionCall?.name;
    return ['get_order_status','classify_delay'].includes(chosen)?chosen:null;
  }catch{return null;}
}
export async function askSupport(db,user,{orderId,question},geminiKey){
  // Perform authorization before any model interaction. No order data is sent to Gemini.
  authOrder(user,mustOrder(db,orderId));
  if(typeof question!=='string'||!question.trim()||question.length>1000) fail(400,'INVALID_QUESTION','Question required (maximum 1000 characters)');
  const tools=supportTools(db,user,orderId);
  const modelChoice=await chooseToolWithGemini(question,geminiKey);
  const intent=/late|delay|taking so long|why|wait/i.test(question)?'classify_delay':'get_order_status';
  const choice=modelChoice??intent;
  const toolCalls=[];
  const invoke=name=>{const result=tools[name]();toolCalls.push({name,result});return result;};
  const first=invoke(choice);
  const second=invoke(choice==='classify_delay'?'get_order_status':'classify_delay');
  const delay=choice==='classify_delay'?first:second;
  const order=choice==='get_order_status'?first:second;
  const eta=order.tracking.eta_minutes===null?'A reliable delivery ETA is not available.':`Estimated delivery: ${order.tracking.eta_minutes} minute(s).`;
  return {answer:`Order ${order.id} is ${order.status}. ${reasons[delay.reason]} ${eta}`,order_id:order.id,status:order.status,eta_minutes:order.tracking.eta_minutes,delay_reason:delay.reason,tool_calls:toolCalls,mode:modelChoice?'gemini_tool_selection':'deterministic_tool_routing'};
}
